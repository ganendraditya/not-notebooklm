import asyncio
import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from evaluation.metrics.alce_adapter import evaluate_alce_citation_quality
from evaluation.metrics.citation_verifier import verify_citation_fidelity
from evaluation.metrics.judge_contract import bool_field, score_field
from evaluation.metrics.standard_evaluator import evaluate_rag_turn
from evaluation import run_benchmark
from evaluation.metrics.standard_evaluator import TurnEvaluationResult
from evaluation.run_benchmark import load_benchmark_cases
from evaluation.scientific_run_artifacts import prepare_checkpoint, ragas_records, run_lock, write_json, write_report


class UnavailableJudge:
    async def acomplete(self, _prompt):
        raise RuntimeError("simulated judge outage")


class CapturingJudge:
    def __init__(self, result):
        self.result = result
        self.prompts = []

    async def acomplete(self, prompt):
        self.prompts.append(prompt)
        return SimpleNamespace(text=json.dumps(self.result))


def test_unsupported_short_answer_cannot_pass_during_judge_outage():
    result = asyncio.run(evaluate_rag_turn(
        sample_id="incorrect", category="single_fact", query="How many?", response="900 patients.",
        contexts=["The trial studied 45 patients."], ground_truth="45",
        source_docs_map={"1": "The trial studied 45 patients."}, llm=UnavailableJudge(),
    ))
    assert result.outcome == "unavailable"
    assert set(result.unavailable_metrics) == {"faithfulness", "relevancy", "correctness"}
    assert result.passed is False
    assert result.verbatim_fidelity_score == 0.0


def test_grounding_prompt_contains_only_actual_context():
    judge = CapturingJudge({"grounding_score": 0.0, "relevancy_score": 1.0, "correctness_score": 1.0})
    result = asyncio.run(evaluate_rag_turn(
        sample_id="context", category="single_fact", query="What was measured?", response="A response.",
        contexts=["observed generator context"], ground_truth="A response.",
        source_docs_map={"1": "exclusive source text that was never retrieved"}, llm=judge,
    ))
    assert result.outcome == "scored"
    assert result.faithfulness_score == 0.0
    assert "observed generator context" in judge.prompts[0]
    assert "exclusive source text" not in judge.prompts[0]


def test_citations_require_explicit_valid_support():
    documents = {"1": "The sample was 45 patients."}
    assert verify_citation_fidelity("The sample was 900 patients.", documents, citation_required=True).verbatim_fidelity_score == 0.0
    uncited = asyncio.run(evaluate_alce_citation_quality("The sample was 900 patients.", documents, UnavailableJudge()))
    assert uncited.citation_recall == uncited.citation_precision == 0.0
    cited = asyncio.run(evaluate_alce_citation_quality("The sample was 900 patients [1].", documents, UnavailableJudge()))
    assert cited.unavailable_statements == 1
    assert cited.citation_recall == 0.0


def test_judge_fields_distinguish_zero_missing_and_invalid():
    assert score_field({"value": 0.0}, "value") == 0.0
    for payload in ({}, {"value": "0.9"}, {"value": 1.5}, {"value": float("nan")}, {"value": True}):
        with pytest.raises((KeyError, ValueError)):
            score_field(payload, "value")
    with pytest.raises(ValueError):
        bool_field({"value": "false"}, "value")


def test_loader_selects_the_named_files_and_splits():
    combined, _ = load_benchmark_cases("full100", "all")
    half, path = load_benchmark_cases("full50", "test")
    assert len(combined) == 125 == len({row["id"] for row in combined})
    assert len(half) == 50
    assert path.name == "legacy_full50_benchmark.json"


def test_pilot_has_unique_ids_and_exact_fixture_evidence():
    pilot, path = load_benchmark_cases("pilot")
    assert len(pilot) == len({case["id"] for case in pilot}) == 24
    for case in pilot:
        for evidence in case.get("evidence", []):
            fixture = path.parent / "qasper_papers" / evidence["document"]
            assert evidence["quote"] in fixture.read_text(encoding="utf-8")


def test_report_uses_planned_denominator_effective_models_and_numeric_zero(tmp_path: Path):
    manifest = {
        "case_ids": ["scored", "failed", "missing"],
        "condition": "test condition",
        "generator": {"model": "effective-generator"},
        "judge": {"model": "effective-judge"},
    }
    rows = {
        "scored": {
            "id": "scored", "outcome": "scored", "trace": {"completion_ms": 3.0},
            "standard": {"passed": True, "faithfulness_score": 0.0},
            "framework": {"passed": True, "mean_correctness": 0.45},
        },
        "failed": {"id": "failed", "outcome": "execution_failed", "trace": {}},
    }
    report = write_report(tmp_path, manifest, rows, None).read_text(encoding="utf-8")
    assert "Passed: 1/3" in report
    assert "effective-generator" in report
    assert "standard faithfulness_score | 0.000 | 1/3" in report
    assert "framework mean_correctness | 0.450 | 1/3" in report
    assert "| missing | not_attempted" in report
    write_json(tmp_path / "checkpoint.json", rows)
    assert json.loads((tmp_path / "checkpoint.json").read_text(encoding="utf-8")) == rows


def test_resume_rejects_changed_model_and_foreign_case(tmp_path):
    manifest = {"case_ids": ["old"], "generator": {"model": "original"}}
    with run_lock(tmp_path):
        assert prepare_checkpoint(tmp_path, manifest, resume=False) == {}
        with pytest.raises(ValueError, match="run lock"):
            with run_lock(tmp_path):
                pytest.fail("duplicate run lock acquired")
    write_json(tmp_path / "checkpoint.json", {"old": {"outcome": "scored"}})
    assert "old" in prepare_checkpoint(tmp_path, manifest, resume=True)
    with pytest.raises(ValueError, match="provenance"):
        prepare_checkpoint(tmp_path, {**manifest, "generator": {"model": "changed"}}, resume=True)
    write_json(tmp_path / "checkpoint.json", {"foreign": {"outcome": "scored"}})
    with pytest.raises(ValueError, match="unexpected case"):
        prepare_checkpoint(tmp_path, manifest, resume=True)


def test_ragas_preserves_duplicate_question_ids_and_excludes_blank_answers():
    cases = [{"id": cid, "query": "Same question"} for cid in ("A", "B", "C")]
    rows = {
        cid: {"standard": {"raw_response": answer}, "trace": {"generator_context": "Evidence"}}
        for cid, answer in (("A", "Answer A"), ("B", "Answer B"), ("C", ""))
    }
    records = ragas_records(cases, rows)
    assert [(row["sample_id"], row["answer"]) for row in records] == [("A", "Answer A"), ("B", "Answer B")]


def test_concurrent_resume_accounts_for_cached_success_and_new_failure(tmp_path, monkeypatch):
    cases = [
        {"id": cid, "query": "Same question", "category": "single_fact"}
        for cid in ("cached", "fresh", "fails")
    ]
    manifest = {
        "case_ids": [case["id"] for case in cases],
        "condition": "test", "generator": {"model": "g"}, "judge": {"model": "j"},
    }
    prepare_checkpoint(tmp_path, manifest, resume=False)
    cached = TurnEvaluationResult(sample_id="cached", query="Same question", category="single_fact",
                                  raw_response="cached answer")
    write_json(tmp_path / "checkpoint.json", {
        "cached": {"id": "cached", "trace": {"generator_context": "cached evidence"},
                   "outcome": "scored", "standard": cached.model_dump()},
    })
    observed = []
    invalid_started = asyncio.Event()

    async def benchmark(case, _generator, _judge, trace):
        observed.append(case["id"])
        if case["id"] == "fails":
            invalid_started.set()
            raise RuntimeError("synthetic failure")
        await invalid_started.wait()
        trace["generator_context"] = "fresh evidence"
        return TurnEvaluationResult(
            sample_id="fresh", query=case["query"], category=case["category"], raw_response="fresh answer",
        )

    async def ragas(records):
        assert {record["sample_id"] for record in records} == {"cached", "fresh"}
        return {"available": False}

    monkeypatch.setattr(run_benchmark, "run_workspace_rag_benchmark_case", benchmark)
    monkeypatch.setattr(run_benchmark, "evaluate_batch_with_ragas", ragas)

    async def resume():
        args = SimpleNamespace(resume=True, cross_framework=False, fast=False, include_ragas=True)
        await run_benchmark.run_in_directory(args, cases, object(), object(), asyncio.Semaphore(2), tmp_path, manifest)

    asyncio.run(resume())
    assert sorted(observed) == ["fails", "fresh"]
    rows = json.loads((tmp_path / "checkpoint.json").read_text(encoding="utf-8"))
    assert {cid: row["outcome"] for cid, row in rows.items()} == {
        "cached": "scored", "fresh": "scored", "fails": "execution_failed",
    }
    assert "Passed: 2/3" in (tmp_path / "report.md").read_text(encoding="utf-8")

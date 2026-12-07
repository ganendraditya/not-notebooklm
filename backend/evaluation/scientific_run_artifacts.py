"""Reproducible, credential-free artifacts for scientific evaluation runs."""
import hashlib
import json
import os
import re
import subprocess
from collections import Counter
from contextlib import contextmanager
from importlib.metadata import distributions
from pathlib import Path
from statistics import median
from typing import Any


def digest(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def build_manifest(backend: Path, args: Any, dataset: Path, cases: list[dict], generator: Any, judge: Any) -> dict:
    source_paths = sorted(
        path for directory in ("evaluation", "rag", "utils")
        for path in (backend / directory).rglob("*.py")
    )
    fixtures = {
        name: digest(backend / "evaluation" / "datasets" / "qasper_papers" / name)
        for name in sorted({name for case in cases for name in case.get("target_documents", [])})
        if (backend / "evaluation" / "datasets" / "qasper_papers" / name).is_file()
    }
    commit = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=backend, text=True).strip()
    return {
        "schema": 1,
        "commit": commit,
        "dataset": args.dataset,
        "split": args.split,
        "dataset_file": dataset.name,
        "dataset_sha256": digest(dataset),
        "selection_sha256": hashlib.sha256(json.dumps(cases, sort_keys=True).encode()).hexdigest(),
        "case_ids": [case["id"] for case in cases],
        "fixtures": fixtures,
        "source_hashes": {p.relative_to(backend).as_posix(): digest(p) for p in source_paths},
        "dependencies": sorted([dist.metadata.get("Name", ""), dist.version] for dist in distributions()),
        "retrieval": {key: os.getenv(key) for key in (
            "EMBEDDING_MODEL", "RERANKER_TOP_N", "RERANKER_MODEL", "ENABLE_HYBRID_SEARCH",
        )},
        "generator": describe_model(generator, args.generator_profile),
        "judge": describe_model(judge, args.judge_profile),
        "concurrency": args.concurrency,
        "fast": args.fast,
        "cross_framework": args.cross_framework,
        "ragas": args.include_ragas or args.cross_framework or args.fast,
        "condition": "workspace synthesis with supplied documents",
    }


def describe_model(model: Any, profile: str | None) -> dict:
    endpoint = str(getattr(model, "api_base", None) or getattr(model, "base_url", None) or "")
    return {
        "model": getattr(model, "model", None) or getattr(model, "model_name", None),
        "client": type(model).__name__,
        "profile": profile,
        "endpoint_sha256": hashlib.sha256(endpoint.encode()).hexdigest() if endpoint else None,
        "temperature": getattr(model, "temperature", None),
        "max_tokens": getattr(model, "max_tokens", None),
        "timeout": getattr(model, "timeout", None),
        "max_retries": getattr(model, "max_retries", None),
    }


def write_json(path: Path, payload: dict) -> None:
    pending = path.with_suffix(".pending")
    pending.write_text(json.dumps(payload, ensure_ascii=False, indent=2, allow_nan=False), encoding="utf-8")
    pending.replace(path)


@contextmanager
def run_lock(output: Path):
    lock_file = output / "running.lock"
    try:
        handle = lock_file.open("x", encoding="utf-8")
    except FileExistsError:
        raise ValueError("This output directory already has a run lock") from None
    try:
        with handle:
            handle.write(str(os.getpid()))
        yield
    finally:
        lock_file.unlink(missing_ok=True)


def prepare_checkpoint(output: Path, manifest: dict, resume: bool) -> dict:
    manifest_path = output / "manifest.json"
    checkpoint_path = output / "checkpoint.json"
    if resume:
        if not manifest_path.is_file() or json.loads(manifest_path.read_text(encoding="utf-8")) != manifest:
            raise ValueError("Resume provenance mismatch")
        if not checkpoint_path.is_file():
            return {}
        rows = json.loads(checkpoint_path.read_text(encoding="utf-8"))
        if not isinstance(rows, dict) or not rows.keys() <= set(manifest["case_ids"]):
            raise ValueError("Checkpoint contains unexpected case IDs")
        return rows
    if manifest_path.exists() or checkpoint_path.exists():
        raise ValueError("Choose a fresh output directory or explicitly resume that run")
    write_json(manifest_path, manifest)
    return {}



def ragas_records(cases: list[dict], rows: dict) -> list[dict]:
    records = []
    for case in cases:
        row = rows[case["id"]]
        answer = re.sub(
            r"<!--.*?-->", "", row.get("standard", {}).get("raw_response", ""), flags=re.DOTALL,
        ).strip()
        context = row["trace"].get("generator_context")
        if answer and context and not case.get("unanswerable") and case.get("category") != "negative_unanswerable":
            records.append({
                "sample_id": case["id"], "question": case["query"], "answer": answer,
                "contexts": [context], "ground_truth": case.get("ground_truth", ""),
            })
    return records



def write_report(output: Path, manifest: dict, rows: dict, ragas: dict | None) -> Path:
    planned = manifest["case_ids"]
    cases = [rows.get(cid, {"id": cid, "outcome": "not_attempted", "trace": {}}) for cid in planned]
    counts = Counter(row["outcome"] for row in cases)
    scored = [row for row in cases if row["outcome"] == "scored"]
    passed = sum(
        row.get("standard", {}).get("passed", False)
        and row.get("framework", {}).get("passed", True)
        for row in scored
    )
    lines = [
        "# NotbookLM scientific benchmark",
        "",
        f"Condition: {manifest['condition']}.",
        f"Generator: {manifest['generator']['model']}. Judge: {manifest['judge']['model']}.",
        f"Planned: {len(planned)}. Attempted: {len(planned) - counts['not_attempted']}. Scored: {len(scored)}. Passed: {passed}/{len(planned)}.",
        "Outcomes: " + ", ".join(f"{name}={count}" for name, count in sorted(counts.items())) + ".",
        "",
        "| Metric | Mean | Coverage |",
        "| --- | ---: | ---: |",
    ]
    for view, metric in (
        ("standard", "faithfulness_score"), ("standard", "relevancy_score"),
        ("standard", "correctness_score"), ("standard", "verbatim_fidelity_score"),
        ("framework", "deepeval_faithfulness"), ("framework", "trulens_groundedness"),
        ("framework", "promptfoo_faithfulness"), ("framework", "mean_correctness"), ("framework", "alce_citation_recall"),
        ("framework", "alce_citation_precision"), ("framework", "llamaindex_faithfulness"),
    ):
        values = [
            value for row in scored
            if (value := row.get(view, {}).get(metric)) is not None
            and (metric != "verbatim_fidelity_score" or row.get("category") != "negative_unanswerable")
        ]
        mean = f"{sum(values)/len(values):.3f}" if values else "Unavailable"
        lines.append(f"| {view} {metric} | {mean} | {len(values)}/{len(planned)} |")
    lines.append("")
    for metric in ("first_text_ms", "completion_ms"):
        values = sorted(row["trace"][metric] for row in cases if metric in row["trace"])
        if values:
            lines.append(f"- {metric} median {median(values):.2f} ms (n={len(values)}).")
    usages = [row["trace"]["usage"]["total_tokens"] for row in cases
              if "total_tokens" in row["trace"].get("usage", {})]
    if usages:
        lines.append(f"- Provider-reported total tokens median {median(usages):.0f} (n={len(usages)}).")
    model_ids = sorted({row["trace"]["reported_model"] for row in cases if row["trace"].get("reported_model")})
    if model_ids:
        lines.append("- Provider-reported generator IDs: " + ", ".join(model_ids) + ".")
    total_gold_spans = sum(row["trace"].get("gold_spans", 0) for row in cases)
    if total_gold_spans:
        observed = sum(row["trace"].get("gold_spans_in_prompt", 0) for row in cases)
        lines.append(f"- Labeled evidence spans present in assembled context: {observed}/{total_gold_spans}.")
    statuses = Counter(
        (observation["role"], observation["status"])
        for row in cases for observation in row["trace"].get("provider_calls", [])
    )
    if statuses:
        lines.append("- Observed HTTP responses: " + ", ".join(
            f"{role} {status} × {count}" for (role, status), count in sorted(statuses.items())
        ) + ".")
    if ragas is not None:
        valid = sum(value is not None for value in ragas.get("case_faithfulness_by_id", {}).values())
        lines.append(f"- Ragas faithfulness: {ragas.get('ragas_faithfulness')}; {valid}/{len(planned)} measured.")
    lines.extend(["", "## Case outcomes", "", "| Case | Outcome | Evidence mode |", "| --- | --- | --- |"])
    for row in cases:
        lines.append(f"| {row['id']} | {row['outcome']} | {row['trace'].get('mode', 'Unavailable')} |")
    path = output / "report.md"
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return path

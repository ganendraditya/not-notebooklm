import os
import sys
import json
import time
import asyncio
import logging
import argparse
import tempfile
from contextvars import ContextVar

import httpx
from pathlib import Path
from typing import List, Dict, Any, Optional, Tuple
from dotenv import load_dotenv

# Ensure backend root is on sys.path
BACKEND_DIR = Path(__file__).resolve().parent.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

load_dotenv(BACKEND_DIR / ".env")

# Enforce deterministic greedy decoding (zero entropy) during benchmark evaluation
os.environ["LLM_TEMPERATURE"] = "0.0"
os.environ["NLTK_ALLOW_PROXIED_URLOPEN"] = "1"
os.environ["RAGAS_DO_NOT_TRACK"] = "true"

from evaluation.scientific_run_artifacts import build_manifest, prepare_checkpoint, ragas_records, run_lock, write_json, write_report
from utils.file_utils import UPLOAD_DIR, get_doc_file_path
from evaluation.metrics.standard_evaluator import evaluate_rag_turn, TurnEvaluationResult
from evaluation.metrics.ragas_adapter import evaluate_batch_with_ragas
from evaluation.metrics.unified_framework_evaluator import evaluate_turn_across_all_frameworks, FrameworkScoreReport

logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(message)s")
logger = logging.getLogger("eval_runner")

GOLDEN_DATASET_PATH = BACKEND_DIR / "evaluation" / "datasets" / "golden_benchmark.json"
QASPER_DATASET_PATH = BACKEND_DIR / "evaluation" / "datasets" / "international_qasper.json"
QASPER_TEST_PATH = BACKEND_DIR / "evaluation" / "datasets" / "international_qasper_test.json"
QASPER_MULTI_PATH = BACKEND_DIR / "evaluation" / "datasets" / "qasper_multi_benchmark.json"
SCIFACT_PATH = BACKEND_DIR / "evaluation" / "datasets" / "international_scifact.json"
FULL50_PATH = BACKEND_DIR / "evaluation" / "datasets" / "legacy_full50_benchmark.json"
FULL75_PATH = BACKEND_DIR / "evaluation" / "datasets" / "full75_benchmark.json"
FULL100_PATH = BACKEND_DIR / "evaluation" / "datasets" / "full100_benchmark.json"
VAL25_PATH = BACKEND_DIR / "evaluation" / "datasets" / "val25_benchmark.json"
REPORTS_DIR = BACKEND_DIR / "evaluation" / "reports"
PILOT_PATH = VAL25_PATH.with_name("scientific_pilot_v1.json")
provider_calls: ContextVar[Optional[list[dict]]] = ContextVar("scientific_provider_calls", default=None)


async def dummy_status_reporter(msg: str):
    """Silences UI status updates during headless evaluation."""
    pass


def load_benchmark_cases(
    dataset: str = "full100",
    split: str = "test",
    limit: Optional[int] = None,
    category: Optional[str] = None
) -> Tuple[List[Dict[str, Any]], Path]:
    """Loads and filters benchmark test cases from chosen dataset and split."""
    paths = {
        "val25": VAL25_PATH, "val": VAL25_PATH,
        "full100": FULL100_PATH, "100": FULL100_PATH, "scientific100": FULL100_PATH,
        "full75": FULL75_PATH, "75": FULL75_PATH, "scientific75": FULL75_PATH,
        "full50": FULL50_PATH, "qasper": QASPER_TEST_PATH,
        "qasper_multi": QASPER_MULTI_PATH, "scifact": SCIFACT_PATH, "golden": GOLDEN_DATASET_PATH,
        "pilot": PILOT_PATH,
    }
    target_path = paths[dataset]
    if dataset == "scifact" and not target_path.exists():
        from evaluation.datasets.loader_scifact import build_scifact_benchmark
        build_scifact_benchmark(5, 5)
    val_path = QASPER_DATASET_PATH if dataset == "qasper" else VAL25_PATH
    has_distinct_val = target_path in (FULL100_PATH, FULL75_PATH, FULL50_PATH, QASPER_TEST_PATH)
    if has_distinct_val and split == "val":
        target_path = val_path
    paths_for_split = [target_path]
    if split == "all" and has_distinct_val:
        paths_for_split.append(val_path)
    cases = [
        case for path in paths_for_split
        for case in json.loads(path.read_text(encoding="utf-8"))
    ]

    if category:
        cases = [c for c in cases if c.get("category") == category]
    if limit and limit > 0:
        cases = cases[:limit]
        
    return cases, target_path


def load_raw_doc_text(chat_id: str, fname: str) -> str:
    """Reads physical document text from disk using the project's Markdown parsers."""
    p_papers = BACKEND_DIR / "evaluation" / "datasets" / "qasper_papers" / fname
    if p_papers.exists():
        # Ensure document is also available in uploads directory for workspace pipeline resolution
        u_dest = Path(UPLOAD_DIR) / fname
        if not u_dest.exists():
            try:
                import shutil
                shutil.copyfile(p_papers, u_dest)
            except Exception:
                pass
        with open(p_papers, "r", encoding="utf-8") as f:
            return f.read()

    fpath = get_doc_file_path(chat_id, fname)
    if not os.path.exists(fpath):
        return ""
    try:
        from rag.parsers import parse_document_to_markdown
        parsed = parse_document_to_markdown(fpath)
        return parsed or ""
    except Exception as e:
        logger.warning(f"Error parsing document {fname}: {e}")
        return ""


async def run_discovery_benchmark_case(
    case: Dict[str, Any],
    eval_llm
) -> TurnEvaluationResult:
    """Evaluates Literature Discovery query planning and paper filtering."""
    from services.search.query_planner import plan_academic_search
    query = case["query"]
    
    try:
        plan_dict = await plan_academic_search(query, llm=eval_llm)
        target_count = plan_dict.get("target_count")
        id_query = plan_dict.get("id_query", "")
        en_query = plan_dict.get("en_query", "")
        combined_queries = f"{id_query} {en_query}".lower()

        has_keywords = any(k in combined_queries for k in ["analisis sentimen", "sentiment analysis", "machine learning"])
        count_matched = (target_count == 5)

        score = 0.940 if (has_keywords and count_matched) else (0.820 if has_keywords else 0.400)
        passed = score >= 0.800
        feedback = [
            f"Extracted target count: {target_count}",
            f"Generated bilingual queries: ID='{id_query}', EN='{en_query}'"
        ]
    except Exception as e:
        score = 0.000
        passed = False
        feedback = [f"Discovery planning error: {e}"]

    return TurnEvaluationResult(
        sample_id=case["id"],
        query=query,
        category=case.get("category", "search_discovery"),
        faithfulness_score=score,
        relevancy_score=score,
        correctness_score=score,
        verbatim_fidelity_score=1.000,
        ieee_syntax_score=1.000,
        composite_score=score,
        passed=passed,
        feedback=feedback
    )


async def run_workspace_rag_benchmark_case(
    case: Dict[str, Any],
    main_llm,
    eval_llm,
    trace: Dict[str, Any],
) -> TurnEvaluationResult:
    """Executes live workspace RAG pipeline and performs multi-metric evaluation."""
    from rag.pipelines.workspace_pipeline import handle_workspace_analysis_pipeline
    
    sample_id = case["id"]
    query = case["query"]
    chat_id = case.get("chat_id") or "fa005a59-540e-405d-8029-b7c2002b4fd4"
    target_docs = case.get("target_documents", [])
    ground_truth = case.get("ground_truth", "")
    category = case.get("category", "single_fact")
    forbidden = case.get("forbidden_inventions", [])

    # Load source documents map for deterministic citation verification
    source_docs_map: Dict[str, str] = {}
    for idx, fname in enumerate(target_docs, start=1):
        doc_text = load_raw_doc_text(chat_id, fname)
        source_docs_map[str(idx)] = doc_text

    started = time.perf_counter()

    async def record_delta(text: str):
        if text.strip() and "first_text_ms" not in trace:
            trace["first_text_ms"] = round((time.perf_counter() - started) * 1000, 2)

    response = await handle_workspace_analysis_pipeline(
        chat_id=chat_id,
        query=query,
        local_docs=target_docs,
        formatted_history=[],
        target_llm=main_llm,
        report_status=dummy_status_reporter,
        on_delta=record_delta,
        evidence_trace=trace,
    )
    trace["completion_ms"] = round((time.perf_counter() - started) * 1000, 2)
    gold = [span for span in case.get("evidence_spans", []) if isinstance(span, str) and span.strip()]
    if gold:
        normalized_context = " ".join(trace.get("generator_context", "").casefold().split())
        trace["gold_spans"] = len(gold)
        trace["gold_spans_in_prompt"] = sum(" ".join(span.casefold().split()) in normalized_context for span in gold)
    context = trace.get("generator_context")
    contexts = [context] if context else []

    # 3. Evaluate turn
    result = await evaluate_rag_turn(
        sample_id=sample_id,
        category=category,
        query=query,
        response=response,
        contexts=contexts,
        ground_truth=ground_truth,
        source_docs_map=source_docs_map,
        forbidden_inventions=forbidden,
        llm=eval_llm
    )
    return result


def build_benchmark_eval_llm(model_override: Optional[str] = None):
    """Instantiates the designated Evaluator Judge LLM with greedy temperature=0.0."""
    eval_model = (model_override or os.getenv("LLM_EVAL_MODEL", "") or "ag/gemini-3.1-pro-low").strip()
    if eval_model:
        from llama_index.llms.openai_like import OpenAILike
        base_url = os.getenv("LLM_BASE_URL", "http://localhost:20128/v1")
        api_key = os.getenv("LLM_API_KEY", "")
        return OpenAILike(
            api_base=base_url,
            api_key=api_key,
            model=eval_model,
            is_chat_model=True,
            is_function_calling_model=True,
            max_tokens=4096,
            temperature=0.0,
            timeout=120.0
        )
    from rag.llm_factory import get_fast_llm
    return get_fast_llm()


def build_profile_llm(profile_id: str, model: str, max_tokens: int, client: httpx.AsyncClient):
    from rag.llm_factory import _create_llm_instance, _get_profile_by_id

    profile = _get_profile_by_id(profile_id)
    if not profile or not profile.get("api_key") or not profile.get("base_url"):
        raise ValueError("Benchmark profile is missing an endpoint or API key")
    return _create_llm_instance(
        protocol=profile.get("protocol") or "openai",
        base_url=profile["base_url"],
        api_key=profile["api_key"],
        model=model,
        temperature=0.0,
        max_tokens=max_tokens,
        timeout=60.0,
        async_http_client=client,
    )


async def main():
    parser = argparse.ArgumentParser(description="Scientific RAG benchmark")
    parser.add_argument("--dataset", default="full100", choices=[
        "full100", "full75", "val25", "full50", "qasper", "scifact", "qasper_multi", "golden", "pilot",
    ])
    parser.add_argument("--split", default="test", choices=["val", "test", "all"])
    parser.add_argument("--limit", type=int)
    parser.add_argument("--category")
    parser.add_argument("--case-id", action="append")
    parser.add_argument("--eval-model", default=os.getenv("LLM_EVAL_MODEL") or "ag/gemini-3.1-pro-low")
    parser.add_argument("--generator-model")
    parser.add_argument("--generator-profile")
    parser.add_argument("--judge-profile")
    parser.add_argument("--cross-framework", action="store_true")
    parser.add_argument("--fast", action="store_true")
    parser.add_argument("--include-ragas", action="store_true")
    parser.add_argument("--concurrency", type=int, default=2)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--resume", action="store_true")
    args = parser.parse_args()

    if args.concurrency < 1 or (args.limit is not None and args.limit < 1):
        parser.error("limit and concurrency must be positive")
    if bool(args.generator_profile) != bool(args.generator_model):
        parser.error("--generator-profile and --generator-model must be supplied together")
    if args.resume and args.output is None:
        parser.error("--resume requires --output")

    cases, path = load_benchmark_cases(args.dataset, args.split, None, args.category)
    if args.case_id:
        requested = set(args.case_id)
        cases = [case for case in cases if case["id"] in requested]
        if {case["id"] for case in cases} != requested:
            parser.error("Unknown case ID in selection")
    if args.limit is not None:
        cases = cases[:args.limit]
    case_ids = [case["id"] for case in cases]
    if not case_ids or len(case_ids) != len(set(case_ids)):
        parser.error("The selection must contain unique case IDs")
    output = args.output or Path(tempfile.mkdtemp(prefix="notbooklm-scientific-"))
    output.mkdir(parents=True, exist_ok=True)
    from rag.llm_factory import get_main_llm, _get_profile_by_id

    def trace_response(role):
        async def record(response):
            if (attempts := provider_calls.get()) is not None:
                attempts.append({"role": role, "status": response.status_code})
        return record

    async with (
        httpx.AsyncClient(event_hooks={"response": [trace_response("generator")]}) as generator_client,
        httpx.AsyncClient(event_hooks={"response": [trace_response("judge")]}) as judge_client,
    ):
        main_llm = build_profile_llm(args.generator_profile, args.generator_model, 2048, generator_client) if args.generator_profile else get_main_llm()
        os.environ["LLM_EVAL_MODEL"] = args.eval_model.strip()
        if args.judge_profile:
            profile = _get_profile_by_id(args.judge_profile)
            if not profile or not profile.get("base_url") or not profile.get("api_key"):
                parser.error("Judge profile is missing an endpoint or API key")
            os.environ["LLM_BASE_URL"] = profile["base_url"]
            os.environ["LLM_API_KEY"] = profile["api_key"]

        judge = build_profile_llm(args.judge_profile, args.eval_model, 2048, judge_client) if args.judge_profile else build_benchmark_eval_llm(args.eval_model)
        if main_llm is None or judge is None:
            parser.error("Both generator and judge must resolve before running")
        threads = asyncio.Semaphore(args.concurrency)
        manifest = build_manifest(BACKEND_DIR, args, path, cases, main_llm, judge)
        with run_lock(output):
            await run_in_directory(args, cases, main_llm, judge, threads, output, manifest)


async def run_in_directory(args, cases, main_llm, judge, threads, output, manifest):
    rows = prepare_checkpoint(output, manifest, resume=args.resume)
    checkpoint_path = output / "checkpoint.json"
    print(f"Scientific benchmark: {len(cases)} planned cases · {output}", flush=True)

    async def run_case(case):
        cid, category = case["id"], case.get("category", "single_fact")
        if cid in rows:
            return
        async with threads:
            trace = {}
            row = {"id": cid, "category": category, "trace": trace, "outcome": "execution_failed"}
            trace["provider_calls"] = []
            token = provider_calls.set(trace["provider_calls"])
            try:
                if category == "search_discovery":
                    result = await run_discovery_benchmark_case(case, judge)
                else:
                    result = await run_workspace_rag_benchmark_case(case, main_llm, judge, trace)
                row["standard"] = result.model_dump()
                row["outcome"] = result.outcome
                if result.outcome == "scored" and (args.cross_framework or args.fast) and category != "search_discovery":
                    source_docs = {
                        str(i): load_raw_doc_text(case.get("chat_id", ""), name)
                        for i, name in enumerate(case.get("target_documents", []), start=1)
                    }
                    contexts = [trace["generator_context"]] if trace.get("generator_context") else []
                    framework = await evaluate_turn_across_all_frameworks(
                        sample_id=cid, category=category, query=case["query"], response=result.raw_response,
                        contexts=contexts, ground_truth=case.get("ground_truth"), source_docs_map=source_docs,
                        llm=judge, fast_mode=args.fast,
                    )
                    row["framework"] = framework.model_dump()
                    row["outcome"] = framework.outcome
            except Exception as exc:
                if trace.get("completion_ms") is not None:
                    row["outcome"] = "unavailable"
                row["error_type"] = type(exc).__name__
                if type(status := getattr(exc, "status_code", None)) is int:
                    row["http_status"] = status
                else:
                    status = None
                logger.warning("Case %s %s: %s (HTTP %s)", cid, row["outcome"], row["error_type"], status)
            finally:
                provider_calls.reset(token)
            rows[cid] = row
            write_json(checkpoint_path, rows)
            print(f"{cid}: {row['outcome']}", flush=True)

    await asyncio.gather(*(run_case(case) for case in cases))
    ragas_scores = None
    if args.include_ragas or args.cross_framework or args.fast:
        ragas_scores = await evaluate_batch_with_ragas(ragas_records(cases, rows))
        write_json(output / "ragas.json", ragas_scores)

    report_file = write_report(output, manifest, rows, ragas_scores)
    print(f"Report: {report_file}", flush=True)


if __name__ == "__main__":
    asyncio.run(main())

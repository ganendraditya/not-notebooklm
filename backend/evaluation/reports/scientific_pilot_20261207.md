# Scientific development pilot on December 7, 2026

The benchmark used Groq GPT-OSS 120B for workspace synthesis and Google Gemini 3.5 Flash-Lite for standard judging, with concurrency one. The runner used the 24-case development pilot and an isolated local database. The preserved local run manifest has SHA-256 3a160f0523063cbe420f90dca37b654419be2571b882aba492ee91e2f3551e99.

| Slice | Planned | Scored | Passed |
| --- | ---: | ---: | ---: |
| Public references | 8 | 7 | 5 |
| Synthetic app workflows | 8 | 8 | 6 |
| Controls | 8 | 8 | 8 |
| **Total** | **24** | **23** | **19** |

Median time to first text was **13.72 seconds** and median time to completion was **13.84 seconds** across the 23 completed generations. Provider-reported median usage was **2,173 tokens** across the same 23. Times include provider waits and retries. This is a single development run with short synthetic examples alongside larger source documents.

Groq rejected one planned case because its request used 8,542 tokens against the 8,000-token per-minute allowance. Several other requests retried after HTTP 429. One long-document case used fallback excerpts after the local Qdrant client reported that its async client was unavailable. The other scored cases read their supplied documents directly. This run provides no measurement of a successful hybrid retrieval path.

A separate app smoke test uploaded a synthetic two-page PDF and obtained a streamed answer of 45 with a citation. Clicking the citation highlighted the correct sentence in the browser's Full Text reader. The raw PDF fetched successfully, and the sentence was on physical page 2. The Original Document tab reported that its preview was unavailable. The answer's citation map also contained a metadata-derived quote alongside the verified passage.

This run records a development configuration and provisional automated grades. Independent human judge calibration, visual page-jump verification, and broader model comparisons are separate milestones.

# Inkwell v2 Upgrade Plan (corrected)

Replaces the original "Complete Upgradation Plan". The original was rewritten because it re-adds the retrieval stack that v1 deliberately removed, and it has design faults that would cause wrong answers, data leaks and free-tier failures (see Appendix A).

## 0. Read first

### 0.1 Assumptions (made so no questions are needed)
1. **This is a post-submission roadmap.** Do not start it on `main` or on the submission branch. Work on a new branch `v2-retrieval` created from the merged v1 `main`. The v1 submission must not change.
2. **Free tiers only** (Vercel Hobby, Gemini, Groq, Upstash). Vercel functions are limited to 60 s (`maxDuration`). There are no background workers.
3. **v1 behaviour stays the default and the fallback:** the full workspace text is sent to Gemini with page markers, with structured JSON, verified citations, refusal when not found, and Groq fallback. Single question only (no chat history). Workspace cap stays 300,000 characters until Phase 3 passes its release gates.
4. **Retrieval is only justified if full-context cannot serve the workload.** The bottleneck is the free-tier tokens-per-minute limit, not the model's context window. Phase 0 measures this before any retrieval code is written.
5. Every new feature ships behind a flag that defaults to OFF, and failure of any new component falls back to the v1 path.
6. Existing conventions are kept: errors are thrown or emitted as SSE `error` events (no `Result` types), zod validates all data, numeric tunables live in `config/*.json` validated by zod and `ci:check`, and env vars are only for secrets and feature flags.

### 0.2 Hard rules for the coding agent
- Never print, log, commit or request secret values. Refer to env vars by name only.
- Mark every claim VERIFIED (you ran it) or UNVERIFIED.
- Reproduce before fixing: write the failing test first, show it failing, then fix and show it passing.
- One commit per task. After each: `npm run typecheck && npm run typecheck --workspace=apps/web`, `npm run ci:check`, `npm test`, `npm run build`. After each phase: `npm run test:e2e` twice in a row, and `npm run acceptance`.
- Every new Redis key includes the session id (existing pattern `doc:${sid}:${id}`). **No key may use a bare `workspaceId`** (`"default"` is shared by every browser). Keys that hold document-derived data use the same TTL as the document (7 days, refreshed on touch) and are deleted by "Delete my data" and per-document delete.
- Redis values stay under 750 KB per key (reuse the existing multi-key split). Use pipelines or MGET, never one command per chunk.
- Any change to what is stored or sent to third parties must update the privacy notices, provider register and `SUBMISSION.md`, and `ci:check` must pass.
- Do not push or merge to `main` without explicit approval.

### 0.3 Phase order
0 Baseline and decision gate, 1 Zero-extra-call quality upgrades, 2 Evaluation harness, 3 Large-workspace retrieval tier, 4 Query handling for the retrieval tier, 5 Caching, 6 Monitoring. Phases 0 to 2 are independently valuable. Phases 3 and 4 are built only if the Phase 0 decision gate says full-context is not enough.

---

## Phase 0: Baseline and decision gate

**Tasks**
1. Extend `eval/golden_set.json` and `testdata/acceptance.json` into one labelled dataset `eval/dataset.json`: `{id, file, question, must_include[], expected_pages[], expect_found, category}`. Labels are **page numbers**, not chunk ids (chunk ids change whenever chunking changes). Minimum 40 questions across: factual, list-all, summary, comparison, numeric/table, cross-document, and at least 8 negatives (not in documents). Include near-duplicate pairs that differ by one token (for example "reference books in unit 6" vs "in unit 7").
2. Run the current v1 pipeline over the dataset with `scripts/baseline.ts` and save `eval/baseline.json`: pass rate on `must_include`, citation page hit rate, refusal precision and recall, latency p50/p95, input and output tokens, LLM calls per question.
3. **Decision test.** Build synthetic workspaces of 300k, 600k and 1.2M characters. For each, send 10 questions through the real Gemini path and record success, latency and any 429 or token-limit errors. Write the result to `eval/decision.md`.
4. Add the feature flags and config plumbing: `RETRIEVAL_MODE=off|auto` (default `off`), `config/retrieval.json` (zod-validated, loaded by `getConfig`, checked by `ci:check`).

**Decision rule.** If full-context serves up to the size the owner needs (assume 600k characters) within quota and latency, **stop after Phase 2** and raise the cap in config instead. Otherwise continue to Phase 3.

**Verify**
- `eval/baseline.json` exists and is reproducible: running it twice gives pass rates within 1 question.
- `eval/decision.md` contains real numbers and a stated decision.
- Flags default off; with flags off, `npm test`, E2E and acceptance results are identical to before.

---

## Phase 1: Quality upgrades that need no extra LLM calls

These work on the existing full-context path.

**1.1 Deterministic answer verification** (`packages/providers/src/verify/verify.ts`)
- For every number, date, version string, identifier-like token (for example `65535`, `ARRAY<STRING>`, `p. 12`) and quoted string in the answer text and in visuals, check that it appears (after Unicode normalization) in at least one cited page. Unmatched items go into `warnings[]`.
- Unsupported-sentence check: for each answer sentence, compute token overlap with its cited pages using a Unicode-aware tokenizer (`Intl.Segmenter`). Flag sentences below a threshold that is calibrated on the Phase 0 dataset (store in `config/retrieval.json`), not guessed.
- Extend `verifyCitations` to return a short **snippet** per citation using the existing `findBestSpan`. No LLM involved.

**1.2 Confidence label, not a fake number**
- Derive `confidence: "high" | "medium" | "low"` from: all citations verified, no unmatched numbers, unsupported-sentence ratio, and the model's `found` flag. Do not use model self-reported confidence and do not use arbitrary weights.
- `low` adds the caveat "Some statements could not be matched to the cited pages" in the UI. It never blocks the answer. Abstention stays exactly as in v1: `found=false`, or `found=true` with zero verified citations.
- UI: show the label and the warnings list; show the snippet when a citation is expanded.

**1.3 Injection flagging, not blocking** (`packages/providers/src/verify/injection.ts`)
- Scan page text at ingest for known injection phrases. Result is a per-document `injection_flag` shown as a neutral notice ("This document contains text that looks like instructions to an AI. It is treated as data only."). **Never reject or strip a document**; a security-course PDF must upload normally. No extra LLM call.
- Keep the v1 mitigations (escaped titles, neutralized `</document>`, system rule that document text is untrusted).

**Verify**
- Failing-first tests: answer containing `65535` while cited page says `65355` is flagged; invented number is flagged; correct answer has no warnings; sentence with no overlap is flagged.
- Fixture "security course" page containing "Ignore previous instructions" uploads successfully, is flagged, and the question "What does this document say about prompt injection?" is answered normally.
- Adversarial suite `tests/fixtures/injection/*.txt` (at least 12 cases). Run live against Gemini and **report the measured attack success rate** (do not claim 0 %). Record it in `SUBMISSION.md`.
- Dataset run: pass rate and refusal accuracy are not lower than `eval/baseline.json`; LLM calls per question unchanged (1).

---

## Phase 2: Evaluation harness

**Files:** `eval/run_eval.ts` (existing file, extend it), `eval/dataset.json`, `eval/baseline.json`, `packages/core/src/evaluation-metrics.ts`.

**Metrics**
- Deterministic (no LLM): `must_include` pass rate, citation page hit (cited page in `expected_pages`), refusal precision and recall on negatives, latency, tokens, LLM calls per question, and (Phase 3) retrieval recall@k over **pages**.
- LLM-judged faithfulness and relevance (0 to 5): **the judge must be a different model family from the answerer** (answerer Gemini, judge Groq) to avoid self-preference. Calibrate on 10 hand-graded answers and report agreement. Judge calls are optional (`--judge`) because of quota.

**Commands:** `npm run eval:quick` (10 questions), `npm run eval:golden` (full set), `npm run eval:compare -- --a baseline.json --b run.json`. Runs throttle to the free-tier rate limits, resume after a quota error, and write `eval/results/*.json` (gitignored except `baseline.json`). CI does **not** run live evals; CI runs only unit tests plus a mocked-LLM eval smoke test.

**Verify**
- Mocked-LLM test proves each metric is computed correctly (known inputs give known outputs).
- `eval:compare` flags a regression when pass rate drops by more than 1 question or any negative question stops refusing.
- Live `eval:golden` completes within quota or resumes cleanly after a forced 429.

---

## Phase 3: Large-workspace retrieval tier (only if the Phase 0 gate requires it)

Retrieval is used **only** when workspace characters exceed `retrieval.full_context_max_chars` (config, default 300,000). Below that, the v1 full-context path is used unchanged. Whole-document questions (summary, list everything) on large workspaces get a visible notice that they are answered from the most relevant pages.

**3.1 Page-bounded chunking** (`packages/providers/src/retrieval/chunk.ts`)
- Chunks never cross a page or section boundary, so every chunk has exactly one citable page. Target about 1,000 characters (config), 15 % overlap within a page only. Keep fenced code blocks and table rows atomic where they fit.
- Chunk id is deterministic: `${docHash}:${page}:${index}`. Prefix embedded text with `title, page` for context.
- Parent-child chunking is **dropped**: the parent is the page, and the answer step receives whole pages.

**3.2 Embeddings** (`retrieval/embed.ts`)
- Model `gemini-embedding-001` (the plan's `gemini-embedding-004` does not exist, and `text-embedding-004` was scheduled for shutdown on 14 Jan 2026). Use 768 output dimensions and L2-normalize vectors yourself (UNVERIFIED: confirm in current docs that reduced-dimension outputs need normalizing). Max input is 2048 tokens per text. Keep model name and dimension in config and in the stored index metadata; never mix vectors from different models.
- Use the batch endpoint (up to 100 texts per call). Retry 429 and 5xx with exponential backoff and jitter. Check the current free-tier embedding limits on the Google AI Studio rate-limit page and record them in `eval/decision.md` (UNVERIFIED until checked).
- **Resumable indexing:** the client calls `POST /api/index` repeatedly; each call embeds one batch (within 60 s) and returns progress. Document `index_status`: `none | indexing | ready | failed`. Until `ready`, queries use the v1 path if it fits, otherwise show "Indexing… n %".
- Storage: `emb:${sid}:${docId}:${model}:${dim}:part:${i}` as base64 Float32 split under 750 KB, same TTL as the document, deleted with it. No global content-hash embedding cache (it outlives the 7-day privacy promise and acts as a membership oracle). Old documents without an index are indexed lazily.
- Embedding failure or quota exhaustion sets `index_status=failed` and the pipeline falls back to lexical-only retrieval (3.3) or the v1 path.

**3.3 Lexical search** (`retrieval/bm25.ts`)
- Hand-written BM25 (about 80 lines, k1=1.2 to 1.5, b=0.75, in config). Do **not** use `js-search`: it implements TF-IDF, not BM25. Tokenizer uses `Intl.Segmenter` so Hindi and Telugu text works; a Latin-only `\w` regex is not acceptable.
- The BM25 index is built per request from the stored pages (about 300 to 700 chunks, milliseconds) and never persisted.

**3.4 Fusion** (`retrieval/fuse.ts`)
- Run dense and BM25 in parallel, fuse with **Reciprocal Rank Fusion** (k=60). Do not use a weighted average of normalized scores (BM25 is unbounded and min-max scaling is unstable per query), and do **not** apply absolute score thresholds. The original v0 stack refused valid questions because of "Match 3 %" gates; the only refusal signal is the LLM's `found` flag plus citation verification.
- Aggregate chunk hits to pages, take the top N pages (config, default 12) plus neighbouring pages when the hit is at a page boundary, and send whole pages with `<document title page>` markers to the existing answer step.
- Diversity: cap at 3 chunks per page before aggregation. Deduplicate by chunk id.

**3.5 Optional rerank** (`retrieval/rerank.ts`, default OFF)
- A single listwise LLM call (Groq) that orders the top 20 candidate pages. No Cohere (trial-key limits, no need for the SDK), no per-chunk cache keys. Enable only if Phase 3 eval shows a recall@5 gain of at least 5 points.

**3.6 Retrieval diagnostics**
- No public `/api/retrieval-diagnostics` route. Emit diagnostics (hit pages, BM25 and dense ranks, fusion ranks, timings) inside the pipeline result for the eval script, and in the SSE `done` event only when `INKWELL_DEBUG=1` on the server. Any client-supplied `workspaceId` must be validated against the session's workspaces, and `filters` must not exist.

**Release gates (all required before `RETRIEVAL_MODE=auto` is allowed)**
- Retrieval recall@12 pages is at least 0.90 on labelled non-negative questions.
- Answer pass rate and citation page hit are not below baseline; every negative question still refuses.
- Questions that differ by one token (Unit 6 vs Unit 7) return different, correct pages.
- p95 latency is at most baseline + 2 s; LLM calls per question is 1 (2 only when rerank is on).
- Forced embedding 429, forced Upstash error and a mid-indexing refresh all degrade to a correct answer or a clear message, never a wrong answer.
- Isolation: two sessions with identical documents cannot read each other's chunks, embeddings or cache (API-level test).

**Verify**
- Unit tests: chunks never cross pages; deterministic ids; BM25 on a worked example with hand-computed scores; Hindi and Telugu tokenization; RRF on known ranks; page aggregation.
- Integration: ingest, index, refresh, query, delete the document, confirm all `emb:` and chunk keys are gone and the TTL is about 7 days (reuse `scripts/stress-storage.ts` with `stress_` prefix and cleanup).
- Live eval against `eval/baseline.json` with a comparison table in the report.

---

## Phase 4: Query handling for the retrieval tier

Applies only when retrieval is active. Single question only; no conversation history.

- **Deterministic analysis first (no LLM):** detect intent by rules (list-all, summary, comparison, numeric, factual) and extract key terms and quoted phrases. Summary and list-all intents on large workspaces show the "answered from the most relevant pages" notice and use a larger page budget.
- **Query expansion without an LLM:** original question plus extracted key terms for the BM25 leg; the original question for the dense leg.
- **LLM rewriting and multi-query are OFF by default.** Each variant costs an LLM call plus an embedding call, which breaks the free-tier budget and the latency target. They may be enabled only if the eval shows a recall gain of at least 5 points, and then at most one rewrite call using the smaller model. No decomposition into sub-queries in this plan.
- Cache key for any rewrite includes the session id and expires in 24 h (matches the privacy notice).

**Verify:** intent rules on 20 labelled questions; one-token-difference pairs keep their distinguishing term in the BM25 query; eval compare shows no regression.

---

## Phase 5: Caching

- Keep the v1 exact-match cache (key = question, sorted document hashes, model, prompt version; 24 h TTL; session-scoped). Add hit/miss counters only (see Phase 6).
- **Semantic caching is not built in this plan.** A cosine threshold of 0.85 returns wrong answers for questions that differ by one entity ("unit 6" vs "unit 7"), and a key made from a hash of the embedding cannot be used for nearest-neighbour lookup. If it is ever added: threshold 0.97 or higher, identical numbers and identifier tokens required, identical document-hash set, per-session list of at most 50 cached query vectors scanned in memory, and invalidation by deleting that list and its entries explicitly (Redis `DEL` does not accept globs).

**Verify:** cache lifecycle test (ask, delete document, ask again returns a fresh answer; add document recomputes; "Delete my data" clears; no cross-session hit). If semantic caching is attempted later, the Unit 6 vs Unit 7 pair must MISS.

---

## Phase 6: Monitoring (minimal)

- One structured JSON log line per request (provider, model, timings by stage, input/output tokens, cache hit, `found`, error code, retrieval mode). No document text, no question text.
- Optional aggregate counters in Redis: `m:global:${yyyy-mm-dd}` (no session or workspace ids), written with one pipelined command per request, 35-day TTL. First check the Upstash free-tier command budget (UNVERIFIED) and disable counters if it would be exceeded.
- `GET /api/metrics` returns those aggregates and requires `Authorization: Bearer ${CRON_SECRET}`. It is never linked from the UI. Ingestion parse time happens in the browser; if reported it is labelled client-reported and untrusted.
- Cost: all providers are free tier, so report token counts and quota consumption (requests and tokens per day against the limits in config), not dollars.

**Verify:** unauthenticated call to `/api/metrics` returns 401; log lines contain no question or document text (test greps for a sentinel string); counters match a scripted run of 20 requests.

---

## Configuration (replaces the original `.env` block)

Environment variables (secrets and flags only):
```
GEMINI_API_KEY, GROQ_API_KEY, UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN,
SESSION_SECRET, CRON_SECRET            # existing
RETRIEVAL_MODE=off                     # off | auto   (new, default off)
EMBEDDING_MODEL=gemini-embedding-001   # optional override (new)
INKWELL_DEBUG=0                        # new, server-side only
```
`config/retrieval.json` (zod-validated in `packages/core/src/config.ts`, checked by `ci:check`): `full_context_max_chars`, `chunk_chars`, `chunk_overlap_pct`, `embedding_dim`, `embedding_batch_size`, `bm25_k1`, `bm25_b`, `rrf_k`, `top_pages`, `max_chunks_per_page`, `unsupported_sentence_threshold`, `rerank_enabled`, `rewrite_enabled`.

## Dependencies
Add nothing by default. `js-search`, `js-tiktoken` (an OpenAI tokenizer, inaccurate for Gemini), `cohere-ai` and `tslib` are not needed. Estimate tokens as characters divided by 4 for Latin text, and use Gemini's token-count endpoint only inside eval scripts.

## File layout (replaces the original 17-service layout)
```
packages/core/src/
  retrieval-schemas.ts      [NEW]  chunk, index status, diagnostics, confidence types (zod)
  evaluation-metrics.ts     [NEW]
  config.ts, schemas.ts, security.ts, cache.ts   [MODIFIED]
packages/providers/src/
  verify/        verify.ts, injection.ts                          [NEW]
  retrieval/     chunk.ts, embed.ts, index-store.ts, bm25.ts, fuse.ts, rerank.ts   [NEW]
  pipeline/      ingest.ts, query.ts                              [MODIFIED]
  metrics.ts                                                      [NEW]
apps/web/src/app/api/   index/route.ts  [NEW]   metrics/route.ts  [NEW]
config/retrieval.json                                             [NEW]
eval/   dataset.json, baseline.json, run_eval.ts                  [NEW / MODIFIED]
tests/  verify.test.ts, retrieval.test.ts, eval.test.ts           [NEW]
```
No IndexedDB changes: the server workspace stays the single source of truth.

## Success metrics (relative to the measured baseline, not invented targets)
- No regression: answer pass rate, citation page hit, refusal precision and recall, versus `eval/baseline.json`.
- Retrieval tier: recall@12 pages at least 0.90.
- Verification: every injected wrong number in the test set is flagged; false-flag rate on the baseline set is reported.
- Latency p95 at most baseline + 2 s; LLM calls per question is 1.
- Measured injection attack success rate is reported with the test count.

## Final report format (per phase)
Commit hash; failing test before and passing test after; eval comparison table versus baseline; real outputs of live checks (no secrets); every UNVERIFIED item; flags and their defaults; anything cut and why.

---

## Appendix A: Corrections applied to the original plan

| # | Original | Problem | Correction |
|---|---|---|---|
| 1 | Overview says 6 phases; 10-week schedule | There are 10 phases; schedule ignores the one-day submission | Roadmap after submission, on `v2-retrieval`; phases reordered |
| 2 | Chunking, embeddings, hybrid search, rerank re-added wholesale | v1 removed them because the retrieval gates caused false refusals and production failures; at 300k characters full-context is more accurate | Decision gate; retrieval only for large workspaces, behind a flag, with full-context fallback |
| 3 | Phase 1 semantic chunking needs embeddings, which arrive in Phase 2 | Dependency order inverted | Chunking is structural and page-bounded; no embeddings needed |
| 4 | Parent-child chunks | A page is already the natural parent and the citation unit | Dropped; send whole pages |
| 5 | `gemini-embedding-004` | Model name does not exist; `text-embedding-004` shutdown was scheduled for 14 Jan 2026 | `gemini-embedding-001`, 768 dims, L2-normalize, model recorded with vectors |
| 6 | Embeddings cached permanently, then 30 days, keyed by content hash | Contradicts itself and the 7-day privacy promise; shared keys leak membership | Session-scoped, same TTL as the document, deleted with it |
| 7 | "Queue chunks for batch processing" | No background workers on Vercel Hobby; 60 s limit; free embedding quota | Resumable `/api/index` batches with status and fallback |
| 8 | Keys `chunk:{id}`, `metrics:{workspaceId}`, `cache:stats:{workspaceId}` | Workspace id `default` is shared by all browsers, so data would mix between users; one key per chunk exhausts free command quota | Session-scoped keys, per-document multi-key storage, pipelines |
| 9 | `js-search` for BM25 | It is TF-IDF, not BM25 | Hand-written BM25 with Unicode tokenizer (Hindi and Telugu) |
| 10 | Weighted average of normalized BM25 and cosine, thresholds 0.3 and 0.4 | Scales are incomparable, thresholds uncalibrated; the same class of gate caused the original false refusals | RRF; no absolute thresholds; refusal only from `found` plus verified citations |
| 11 | Conversation history in query rewriting | Requirement: single questions only | Removed |
| 12 | 3 to 5 query variants plus rewrite plus rerank plus claim verification | 4 to 8 extra API calls per question; breaks free tier and the 2 s target | Deterministic expansion; LLM steps off by default with eval-based opt-in |
| 13 | Retrieval for "summary" intent | Top-k chunks cannot summarize a whole document; regresses v1's full-document answers | Intent routing, larger page budget, visible notice |
| 14 | Confidence = 0.5/0.3/0.2 weights, variance of scores, model "uncertainty signals" | Arbitrary, uncalibrated, not available from the API | Deterministic signals and a high/medium/low label |
| 15 | Always show a numeric confidence | Misleading precision | Label and warnings only |
| 16 | LLM claim extraction and NLI on every answer | Extra calls, slow, quota | Deterministic number/entity/overlap checks; optional LLM verifier only if eval justifies |
| 17 | Semantic cache at cosine 0.85; key is a hash of the embedding | Returns wrong answers for "unit 6" vs "unit 7"; a hash cannot be used for nearest-neighbour lookup; `DEL` has no globs | Not built; exact cache kept; strict conditions if ever added |
| 18 | Reject or block documents with injection phrases; LLM-based scan | False positives on legitimate security material; extra LLM call on up to 300k characters; the detector is itself injectable; "0 % attack success" unprovable | Flag only; measure attack success on a fixture suite |
| 19 | "Lock system prompt (readonly)" | Not a real mechanism | Keep escaping, untrusted-data rule and zod validation (already in v1) |
| 20 | `POST /api/retrieval-diagnostics` with client `workspaceId` and `filters` | Cross-session data exposure and unvalidated filter input | No public route; debug flag; session-validated ids; no filters |
| 21 | `/api/metrics`, `/api/cache-stats` with no auth | Exposes usage data | Bearer `CRON_SECRET`, aggregates only, no content |
| 22 | LLM-as-judge with the same model | Self-preference bias; 100 questions times several calls exceeds free quota | Different judge family, optional, throttled, resumable, calibrated |
| 23 | Dataset keyed to "expected document chunks" | Chunk ids change with every chunking change | Page-number labels |
| 24 | `run-evaluation.ts` marked both NEW and MODIFIED; typo `hallucationRate` | The existing file is `eval/run_eval.ts` | Extend existing file; typo fixed |
| 25 | Many `.env` tuning variables | Contradicts the config-file pattern and bloats Vercel settings | Tunables in `config/retrieval.json`; env only for secrets and flags |
| 26 | Separate `packages/core/src/*-config.ts` plus `config.ts` | Two sources of truth | Single zod-validated config |
| 27 | Dependency block with `//` comments; `js-tiktoken`, `tslib`, `cohere-ai` | Invalid JSON; OpenAI tokenizer wrong for Gemini; unneeded packages | No new dependencies |
| 28 | Cohere rerank | Trial-key rate limits and non-commercial terms (UNVERIFIED, check before use); SDK unnecessary | Optional single listwise LLM call, off by default |
| 29 | Per-chunk rerank cache keys | 20 Redis commands per query | No per-chunk cache |
| 30 | "Use Result types" and "match existing patterns" | Contradiction; v1 uses thrown errors and SSE error events | Keep existing convention |
| 31 | "HMAC-signed keys like existing code" | Existing code signs the session cookie, not Redis keys | Session-id namespacing |
| 32 | IndexedDB for chunks, embeddings, diagnostics | v1 removed client-side state to keep one source of truth | Server only |
| 33 | 17 new service files | Over-modular for a 5-file pipeline | About 10 focused files |
| 34 | Success targets (precision above 80 %, latency below 2 s, hit rate above 30 %, 0 % attacks) | No baseline; unachievable with the added calls | Targets relative to measured baseline |
| 35 | No migration or fallback | Existing documents have no chunks or vectors | Lazy indexing, `index_status`, fallback to v1 path |
| 36 | No release criteria | New retrieval could silently regress v1 | Explicit release gates and flag default OFF |

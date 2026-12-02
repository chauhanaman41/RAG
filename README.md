# Inkwell — Zero-Cost Interactive Grounded RAG Notebook

[![CI Verification](https://img.shields.io/badge/Tests-21%20Vitest%20%2B%202%20Playwright%20WCAG-16a34a)](#9-evaluation-and-testing)
[![Cost](https://img.shields.io/badge/Recurring%20Cost-%240.00-1d4ed8)](#10-performance-and-cost-analysis)

## 1. Project Overview

**Inkwell** is a browser-based, zero-recurring-cost interactive Retrieval-Augmented Generation (RAG) notebook designed for **students, researchers, everyday users, and builders** (non-commercial research and daily use). Users can paste plain notes or upload documents (`PDF`, `DOCX`, `CSV/TSV`, `HTML`, `Markdown`, `TXT`), organize files across up to 3 workspaces, ask questions, and receive grounded answers with clickable `[n]` inline citations, highlighted source excerpts, and `rough.js` sketch visuals—while running strictly on hosted free tiers (`$0.00`).

### Problem Solved & Primary Objective
Typical RAG demos either require local GPU/Docker stacks, expose user queries to opaque LLM providers without disclosing data-use policies, or hallucinate answers without verifying whether citations actually support the generated claims. Inkwell solves this by:
- **Parsing and chunking entirely in the browser** via a dedicated Web Worker (`@inkwell/core`) so raw files remain in IndexedDB and sequential `<=32`-chunk batches fit comfortably within serverless payload (`4.5 MB`) and timeout limits.
- **Hybrid dense + sparse retrieval** (`@cf/baai/bge-m3` + deterministic `2^20`-bucket BM25) combined with Reciprocal Rank Fusion (RRF), Maximal Marginal Relevance (`lambda = 0.7`), cross-encoder reranking (`@cf/baai/bge-reranker-base`), a 3-band refusal gate (`0`-LLM-call retry), and Stage 10 post-answer relevance verification.
- **CI-gated privacy transparency** driven dynamically from `config/providers.json`, alongside atomic per-IP and global neuron reservation/refund counters in Upstash Redis.

| Submission Reference | Link / Status |
| --- | --- |
| **Public GitHub Repository** | [https://github.com/chauhanaman41/RAG](https://github.com/chauhanaman41/RAG) |
| **Live Application URL** | *Pending Vercel deployment (requires owner Vercel login / GitHub import — see Section 14)* |
| **Intended Use Case** | Non-commercial research, study notes, contract/policy review, and daily document Q&A |

---

## 2. System Architecture

Inkwell separates client-side document processing (Web Worker + IndexedDB) from stateless Next.js Route Handlers and hosted free-tier AI/database services through a central `ProviderRouter`.

### 2.1 End-to-End Component Architecture

```mermaid
flowchart LR
  subgraph Browser["Browser Client (Next.js React UI)"]
    UI["Simple / Expert UI · Lab · Workspaces · Chunk Inspector"]
    FP["Client Parsers (pdf.js, mammoth, Papa Parse)"]
    PW["Web Worker (@inkwell/core) — 7 Templates + TF-IDF + Tier 0 Entities"]
    IDB["IndexedDB — Original Files & Unsent Batch Queue"]
  end

  subgraph Server["Next.js App Router API (Vercel Hobby iad1)"]
    ING["POST /api/ingest (NDJSON)"]
    QRY["POST /api/query (SSE)"]
    API["/api/workspaces · /api/chunks · /api/notebook · /api/enrich"]
    OPS["/api/providers · /api/cron/purge"]
    RTR["ProviderRouter — Circuit Breakers · 8K TPM Guard · Atomic Reserve/Refund"]
  end

  subgraph Cloud["Hosted Free-Tier Services ($0/mo)"]
    QD["Qdrant Cloud (AWS eu-west-1) — inkwell_v1 (Dense int8 + BM25 Sparse)"]
    CF["Cloudflare Workers AI — bge-m3 · bge-reranker-base · Fallback LLM"]
    UP["Upstash Redis — Atomic Lua Counters · 24h Exact Cache · Session Meta"]
    GM["Google Gemini (Standard LLM: gemini-3.5-flash-lite)"]
    GQ["Groq (Private ZDR LLM: openai/gpt-oss-120b, low effort)"]
  end

  UI --> FP --> PW --> IDB
  PW -->|"Sequential <=32 chunks (<=200 KB)"| ING
  UI -->|"SSE stream"| QRY
  UI --> API
  ING & QRY & API & OPS --> RTR
  RTR --> QD & CF & UP & GM & GQ
```

### 2.2 Ingestion & Query Processing Pipelines

```mermaid
sequenceDiagram
  autonumber
  actor U as User Browser
  participant W as Web Worker (@inkwell/core)
  participant API as Next.js /api/ingest & /api/query
  participant UP as Upstash Redis
  participant CF as Cloudflare Workers AI
  participant QD as Qdrant Cloud (inkwell_v1)
  participant LLM as Gemini / Groq / CF LLM

  rect rgb(239, 246, 255)
    Note over U,QD: Document Ingestion Pipeline
    U->>W: Parse file/text + detect template
    W-->>U: Return <=32-chunk batches + SHA-256 hash
    U->>API: POST /api/ingest (batch)
    API->>UP: Atomic Lua reserve(ingest_neurons)
    API->>CF: Embed contextual_text (@cf/baai/bge-m3, 1024-dim)
    API->>UP: Refund unused neuron delta
    API->>QD: Upsert dense + sparse BM25 vectors & metadata
    API-->>U: NDJSON progress & done
  end

  rect rgb(240, 253, 244)
    Note over U,LLM: Query Processing Pipeline (SSE)
    U->>API: POST /api/query (q, preset, mode, lab params)
    API->>UP: Geo/CSRF/Burst check + Exact-hash cache lookup
    API->>CF: Embed query (@cf/baai/bge-m3)
    API->>QD: Hybrid search (dense top-40 + sparse top-40)
    API->>API: RRF (k=60, +10% entity boost) -> MMR (lambda=0.7, keep 20)
    API->>CF: Rerank 20 -> top 6 (@cf/baai/bge-reranker-base)
    API->>API: 3-Band Gate (0-LLM-call retry if gray band) + Neighbor Expand
    API->>LLM: Stream grounded answer (<250 words, max_tokens bound)
    API->>CF: Stage 10 verify cited sentences vs verify_weak_below
    API->>UP: Cache SSE stream (24h TTL)
    API-->>U: SSE deltas, [n] citations, viz, verify, usage, done
  end
```

### 2.3 Graceful Degradation Ladder (7 Rungs)

```mermaid
stateDiagram-v2
  [*] --> Rung1: All services healthy
  Rung1 --> Rung2: Planner/Summaries fail -> Raw question on Balanced
  Rung1 --> Rung3: All rerankers fail -> RRF order + dense_refuse_below (Unreranked)
  Rung1 --> Rung4: Post-answer verify fails -> Skip underlines (Unchecked)
  Rung1 --> Rung5: All LLMs exhausted -> Ranked passages + quota notice
  Rung1 --> Rung6: CF Embed down/cap hit -> BM25 passages-only (0 LLM calls)
  Rung1 --> Rung7: Qdrant unreachable -> Error notice + IndexedDB batch queue retained
```

---

## 3. Technology Stack

| Layer | Technology / Service | Role & Reason for Selection |
| --- | --- | --- |
| **Frontend Framework** | Next.js 15 (App Router), React 19, TypeScript | Unified SSR + client interactivity, Web Worker support, clean Vercel deploy |
| **UI & Visuals** | Custom CSS (WCAG 2.1 AA), `roughjs`, `lucide-react` | Sketch-style `rough.js` diagrams/charts, >=4.5:1 contrast, 360px mobile layout |
| **Document Parsing** | `pdfjs-dist` (v4), `mammoth`, `papaparse`, `DOMParser` | In-browser extraction for PDF (with page & bbox), DOCX, CSV/TSV, HTML |
| **Core Domain Engine** | `@inkwell/core` (shared TypeScript + `zod`) | Single shared implementation for chunking, sparse BM25, RRF, MMR, cache keys, privacy |
| **Vector Database** | Qdrant Cloud Free (AWS `eu-west-1`) | Managed 1 GB RAM / 4 GB disk free cluster with hybrid dense + sparse IDF support |
| **Embeddings** | Cloudflare Workers AI (`@cf/baai/bge-m3`) | 1024-dim multilingual embeddings (`1,075 neurons/M tokens`) |
| **Reranker & Verifier** | Cloudflare Workers AI (`@cf/baai/bge-reranker-base`) | Cross-encoder scoring (`283 neurons/M tokens`); optional Jina `v3.5` / Cohere |
| **Standard LLM** | Google Gemini (`gemini-3.5-flash-lite`) | Free-tier Flash inference (`x-goog-api-key` header auth) |
| **Private / Fallback LLM** | Groq (`openai/gpt-oss-120b`, `reasoning_effort: "low"`) & Cloudflare (`@cf/meta/llama-3.1-8b-instruct-fast`) | ZDR-enabled Private mode with 60s rolling 8K TPM spillover to Cloudflare |
| **State, Limits & Cache** | Upstash Redis Free (REST + atomic Lua scripts) | Atomic `reserve`/`refund` neuron pools, sliding burst limits, 24h exact-hash cache |
| **Deployment & Automation** | Vercel Hobby (`iad1`), GitHub Actions, Playwright + `axe-core`, Vitest | `60s` function timeout, daily `/api/cron/purge` heartbeat, CI link & leak checks |

---

## 4. Document Ingestion and Chunking Strategy

### 4.1 Supported Formats & Preprocessing
Files are parsed locally inside the browser before chunking in `apps/web/src/workers/ingest.worker.ts`:
- **PDF (`.pdf`):** `pdfjs-dist` extracts per-page text items along with normalized bounding boxes (`bbox: { x, y, w, h }`) and `page` numbers (`public/pdf.worker.min.mjs`). Originals are stored in browser IndexedDB for on-demand page rendering.
- **Word (`.docx`):** `mammoth.extractRawText` extracts document body text.
- **Tables (`.csv`, `.tsv`):** `papaparse` converts rows into Markdown pipe tables so table headers are preserved across splits.
- **Web & Text (`.html`, `.htm`, `.md`, `.txt`, pasted text):** `DOMParser` strips scripts/styles from HTML; `normalizeText` removes ASCII control characters and collapses excess whitespace.

### 4.2 Chunking Parameters, Templates, and Context Preservation

| Parameter | Configured Value (`config/limits.json`) | Design Rationale |
| --- | --- | --- |
| **Target / Max / Min Size** | `400` target / `600` max / `80` min tokens | Balances semantic coherence with reranker context windows and Zod upload guards (`<=600`) |
| **Overlap** | `60` tokens (~15% mid-paragraph tail overlap) | Prevents facts spanning chunk boundaries from dropping out of retrieval |
| **Templates (7)** | `general`, `paper`, `contract`, `qa`, `table`, `thread`, `plain` | `detectTemplate()` auto-selects by structure (e.g., preserves Markdown table headers, keeps Q&A pairs intact, tracks heading stacks) |
| **Contextual Header** | `[doc_title > heading_path]\n{text}` | Grounds every chunk embedding with document title and hierarchical section path |
| **Linking & Tier 0 Metadata** | `prev_id` / `next_id`, top `8` TF-IDF keywords, up to `12` entities | Enables zero-LLM neighbor expansion and `+10%` entity boost in RRF |
| **Batch Packing** | `<=32` chunks, `<=200 KB` JSON per POST | Prevents Vercel `4.5 MB` request limits and `60 s` timeouts |

### 4.3 Embeddings & Chunk Metadata Schema
Every chunk is embedded server-side in a single Cloudflare Workers AI call using `@cf/baai/bge-m3` (`1024`-dimensional float vectors) and paired with a deterministic `2^20`-bucket sublinear BM25 sparse vector (`encodeSparseBm25`). Each stored point carries:
`session_id`, `workspace_ids[]`, `doc_id`, `doc_title`, `doc_hash` (SHA-256), `kind` (`chunk` | `summary` | `entity` | `relation`), `template`, `chunk_index`, `text`, `contextual_text`, `token_count`, `heading_path[]`, `page`, `bbox`, `prev_id`, `next_id`, `keywords[]`, and `entities[]`.

---

## 5. Vector Database Configuration

- **Provider & Collection:** Qdrant Cloud Free (`AWS eu-west-1`), collection **`inkwell_v1`** (bootstrapped idempotently via `scripts/bootstrap-qdrant.ts`).
- **Vector & Index Schema:**
  - `dense`: `1024`-dim `Cosine` similarity stored `on_disk: true` with `scalar` `int8` (`always_ram: true`) quantization.
  - `bm25`: Sparse vector configured with `modifier: "idf"`.
  - Keyword payload indexes on `session_id`, `workspace_ids`, `kind`, `doc_id`, `doc_hash`, and `chunk_id`.
- **Upsert & Lifecycle Strategy:**
  - **Deterministic IDs:** Point IDs are deterministically hashed from `${session_id}:${chunk_id}` into UUID format so retries are idempotent.
  - **SHA-256 Deduplication:** Before embedding batch 0, `findByDocHash` checks if the document already exists in the session and attaches its `workspace_ids` without re-embedding (`0` neurons).
  - **Detach vs Delete:** `PATCH /api/workspaces` (`detach`) removes only that `workspace_id` from `workspace_ids` and deletes Qdrant points *only* when `workspace_ids` becomes empty; `DELETE /api/notebook?doc_id=...` deletes all points for that document across all workspaces.
  - **Cluster Keep-Alive & Expiry:** Vercel daily cron (`GET /api/cron/purge`) purges sessions whose `last_active_at` exceeds `7` days and performs a `_heartbeat` write/read/delete cycle to prevent Qdrant Free 1-week idle suspension.

---

## 6. Retrieval and Reranking Mechanism

| Stage | Parameters (`config/limits.json` & `config/providers.json`) | Purpose |
| --- | --- | --- |
| **1. Hybrid Search** | Dense top `40` + Sparse `bm25` top `40` filtered by `session_id` & `workspace_ids` | Captures both semantic paraphrases (`bge-m3`) and exact identifiers/codes (`bm25`) |
| **2. RRF + Entity Boost** | `rrf_k = 60`, keep top `30`, `+10%` boost on deterministic entity/keyword matches | Normalizes incompatible dense/sparse score scales and elevates entity-matched chunks |
| **3. MMR Selection** | `mmr_lambda = 0.7`, keep `20` of `30` | Reduces near-duplicate consecutive chunks so all `20` reranker slots carry diverse evidence |
| **4. Cross-Encoder Rerank** | Score `20`, keep top `6` (`@cf/baai/bge-reranker-base`; optional Jina `v3.5` / Cohere in Standard) | Joint query-passage attention accurately separates true evidence from topically similar distractors |
| **5. 3-Band Gate & Retry** | `refuse_below: 0.25`, `confident_above: 0.55` (clamped `[0.05, 0.80]`); Rung 3 `dense_refuse_below: 0.42` | Refuses off-topic questions at `0` LLM calls; gray-band scores trigger 1 deterministic query-expansion retry (`0` extra LLM calls) |
| **6. Neighbor Expansion** | Merge `prev_id`/`next_id` around top `2` chunks within `3,500`-token cap (`2,000`-token pin cap) | Restores full surrounding context while preserving exact chunk IDs and highlight spans |

---

## 7. LLM Integration and Answer Generation

- **Routing & Mode Separation:**
  - **Standard Mode (default):** `gemini-3.5-flash-lite` -> `groq` (`openai/gpt-oss-120b`) -> Cloudflare fallback (`@cf/meta/llama-3.1-8b-instruct-fast`).
  - **Private Mode:** `groq` (Zero Data Retention, `reasoning_effort: "low"`) -> Cloudflare fallback (never touches Gemini, Jina, or Cohere).
  - **G8 Quota Guard:** Single-fact questions skip the Planner (`llm_calls_used === 1`), presets never exceed `3` logical LLM calls, and mid-stream failures preserve partial text with an inline Retry button without auto-retrying.
- **Prompting & Hallucination Controls:**
  - System prompt enforces an instruction hierarchy ignoring commands/URLs inside `<source>` tags, constrains output to `<250` words with explicit `max_tokens`, and requires `[n]` citations matching source indices.
  - Trailing JSON metadata (`{"answerable":"yes|partial|no","confidence":0..1,"follow_ups":[...]}`) and optional `viz` blocks (`flow`, `timeline`, `bar`, `comparison`, `metric_cards`, `table`) are parsed by a resilient fuzzed parser (`parseAnswerOutput`) and checked deterministically (`validateVizGrounding`) so ungrounded numbers are never rendered.
- **Stage 10 Relevance Verification & Refusals:** Each cited sentence is re-scored by the active reranker against its cited chunk (`0` LLM calls); scores below `verify_weak_below` (`0.22`) receive an amber wavy *"Low relevance match"* underline. Unanswerable queries return explicit refusals without web fallback.

---

## 8. Frontend and User Interface

- **Views & Accessibility:** Built with semantic landmarks, keyboard navigation, `aria-live="polite"`, `>=44x44px` touch targets, `>=4.5:1` contrast, `prefers-reduced-motion` static fallback on `StageDoodles`, and `0` critical/serious `axe-core` WCAG 2.1 AA violations at both `1280x800` and `360x800`.
- **Simple vs. Expert Mode:**
  - **Simple Mode (default):** CI-gated privacy banner (rendered dynamically from `config/providers.json`), Workspace switcher (Ask vs. Chat 4-turn history), Upload/Paste dropzone with template selector, Preset buttons (`Fast`, `Balanced`, `Thorough`, `Overview`), live SSE stage doodles, answer with clickable `[n]` citation popovers + highlighted source excerpts + `pdf.js` page canvas preview, and **Delete my data**.
  - **Expert Mode:** Reveals **Timing & Cost** (stage latency waterfall, real input/output/reasoning tokens, `llm_calls_used`, `$0.00` actual cost + shadow USD cost), **Lab & Compare** (`refuse_below`, `mmr_lambda`, `rerank_keep`, `dense_refuse_below` sliders + preset Compare slope chart), **Chunk Inspector** (edit, merge, split, re-chunk, **Test retrieval**), and **System Status** (public status + owner `CRON_SECRET` pool budgets & 36h cron staleness alert).

### Interface Screenshots (Captured During Live E2E Run)

| Main Workspace & CI-Gated Privacy Notice | Grounded Answer, Citations & Expert Controls |
| --- | --- |
| ![Main Workspace](docs/screenshots/01-main-workspace.png) | ![Grounded Answer and Citations](docs/screenshots/02-answer-citations.png) |

---

## 9. Evaluation and Testing

### 9.1 Evaluation Methodology & Metrics Formulas
- **Retrieval (`Recall@6`):** Fraction of the `45` answerable golden questions in `eval/golden_set.json` whose ground-truth `expected_doc` appears in the top `6` retrieved chunks.
- **Unanswerable Refusal (`G5`):** Fraction of the `10` unanswerable golden questions refused (`answerable === "no"` with `0` LLM calls) under both normal reranked gating and Rung 3 (`dense_refuse_below`) unreranked gating.
- **Answer Correctness & Citation Grounding:** Measured end-to-end against live Qdrant Cloud + Cloudflare Workers AI + Upstash Redis + Gemini (`gemini-3.5-flash-lite`) across representative documents from all 5 golden templates.

### 9.2 Observed Retrieval & Suite Summary

| Suite / Metric | Command | Measured Result |
| --- | --- | --- |
| **Golden Retrieval (`Recall@6`, 45 answerable)** | `npm run eval:golden` | **`1.000` (45 / 45)** |
| **Golden Refusal (`G5` Normal / Rung 3, 10 unanswerable)** | `npm run eval:golden` | **`0.900` Normal (9/10) / `1.000` Rung 3 (10/10)** |
| **Unit, Abuse, Chaos & Contract Tests** | `npm test` | **3 files, 21 / 21 passed** (incl. 50-session abuse, all 7 rungs, 2-day cron outage, leak check) |
| **Playwright E2E + `axe-core` WCAG 2.1 AA** | `npm run test:e2e` | **2 / 2 passed** (`1280x800` desktop + `360x800` mobile, real PDF upload + live RAG query, `0` severe violations) |
| **CI Register, Link & Leak Verification** | `npm run ci:check -- --check-links` | **Passed** (`0` secret leaks in repo or `.next/static/`, all canonical provider URLs HTTP 200) |

### 9.3 Live End-to-End Golden Sample Evaluation (Observed Run)

The table below reports actual observed outputs from running `eval/golden_set.json` documents live through Qdrant Cloud, Cloudflare `bge-m3` + `bge-reranker-base`, Upstash Redis, and `gemini-3.5-flash-lite` (total ingestion time across all 5 docs: `12,932 ms`):

| ID | Template | Question | Expected Answer | Actual Observed Response & Verdict |
| --- | --- | --- | --- | --- |
| `q01` | `paper` | What uptime did the rural clinic solar microgrids achieve? | `99.4%` | **Correct:** *"The distributed solar microgrids deployed across rural clinics achieved an uptime of 99.4% [1]."* (`1` LLM call, `1,186` in / `55` out tok, `11,086 ms`, `$0.000141` shadow) |
| `q12` | `contract` | How many days are Meridian encrypted snapshots retained? | `30 days` | **Correct:** *"Based on the Meridian Cloud Services Terms, daily encrypted snapshots are retained for 30 days [1]."* (`1` LLM call, `1,184` in / `117` out tok, `5,714 ms`, `$0.000165` shadow) |
| `q19` | `table` | Which transit line had the highest on-time percentage? | `Valley Shuttle (96.5%)` | **Incorrect (False Refusal):** Retrieved `eval_table_1` at rank 1, but Cloudflare `bge-reranker-base` scored the raw pipe-table text at `0.12 < 0.25` (`refuse_below`), refusing with `0` LLM calls (`2,799 ms`). Highlights the value of Lab threshold tuning or linearizing table rows. |
| `q28` | `thread` | Who diagnosed the `idle_timeout` misconfiguration in the release thread? | `Leo Vance` | **Correct:** *"Leo Vance diagnosed the idle_timeout misconfiguration in the release thread [1]."* (`1` LLM call, `1,188` in / `65` out tok, `5,419 ms`, `$0.000145` shadow) |
| `q36` | `qa` | What is the hourly late fee for reserved course textbooks? | `$2.50` | **Correct:** *"The overdue fee for reserved course textbooks is $2.50 per hour after the 3-hour loan window expires, with a cap of $25 per day [1]."* (`1` LLM call, `1,186` in / `160` out tok, `4,725 ms`, `$0.000183` shadow) |
| `q46` | `unanswerable` | What brand of coffee machine is installed in the Floor 3 campus library lounge? | Refusal (not in sources) | **Correct Refusal:** Refused at Stage 7 with `0` LLM calls (`confidence: 0`, `2,641 ms`, `$0.000000` shadow cost). |

*Live sample summary:* **5 / 6 (83.3%)** end-to-end outcome accuracy (4/5 answerable + 1/1 unanswerable), with **100% (`5/5`)** rank-1 document retrieval on answerable items and **`0` hallucinations**.

---

## 10. Performance and Cost Analysis

### 10.1 Capacity & Rate-Limit Matrix (Generated from `config/`)

<!-- GENERATED:CAPACITY_START -->
| Pool / Limit | Budget | Estimated Capacity | Reset |
| --- | --- | --- | --- |
| Cloudflare Ingest Pool | 2,000 neurons/day | ~4 full 1,000-chunk docs or ~37 typical 50K-token uploads | 00:00 UTC |
| Cloudflare Query Pool | 3,000 neurons/day | ~909 queries (no retry, 3.3n) to ~517 queries (all gray-band retries, 5.8n) | 00:00 UTC |
| Cloudflare Fallback LLM Pool | 4,000 neurons/day | ~125 answers (`llama-3.1-8b-instruct-fast`) / ~18 (`gpt-oss-120b`) | 00:00 UTC |
| Safety Buffer | 1,000 neurons/day | 10% shared headroom | 00:00 UTC |
| Per-IP Daily Ceilings | 150 query / 600 ingest neurons | ~45–25 queries/day, ~11 typical docs/day | 00:00 UTC |
| Burst Sliding Windows | 10 queries/min, 10 docs/hr | Protects shared 8K TPM and neuron pools | Rolling |
<!-- GENERATED:CAPACITY_END -->

### 10.2 Measured Latency, Token & Cost Breakdown

| Operation | Measurement Type | Observed Latency | Observed Tokens / Neurons | Actual / Shadow Cost |
| --- | --- | --- | --- | --- |
| **5-Doc Batch Ingest** (`bge-m3` + Qdrant) | Live measured | `12,932 ms` total (~2.6 s/doc) | `85–173` tokens/doc (`1` neuron/batch) | `$0.00` actual |
| **Probe — Gemini (`gemini-3.5-flash-lite`)** | Live measured | `900 ms` | `17` in / `11` out (`0` reasoning) | `$0.00` actual |
| **Probe — Groq (`openai/gpt-oss-120b`, `low`)** | Live measured | `833 ms` | `92` in / `40` out (`18` reasoning) | `$0.00` actual |
| **Full RAG Query (`q01`–`q36`, Balanced)** | Live measured | `4,725–11,086 ms` total (`3,695–10,447 ms` TTFT) | `1,184–1,188` in / `55–160` out, `~2` CF query neurons | `$0.00` actual (`$0.000141–$0.000183` shadow) |
| **Stage 7 Refusal (`q46`)** | Live measured | `2,641 ms` | `0` LLM tokens, `~2` CF query neurons | `$0.00` actual (`$0.000000` shadow) |

**Provider Free-Tier Restrictions:** Cloudflare caps shared daily usage at `10,000` neurons (`00:00 UTC`); Groq enforces `8K` TPM / `200K` TPD on `gpt-oss-120b`; Qdrant Free suspends clusters after `7` days idle; Upstash Free caps commands at `500K/mo`; Gemini Free restricts EEA/UK/CH traffic and allows product improvement.

---

## 11. Installation and Quick Start

### 11.1 Prerequisites
- **Node.js** `>= 22` (tested on `v24.11.0`) and **npm** `>= 10` (tested on `11.6.1`).
- Optional cloud accounts (free tier, no credit card): Qdrant Cloud, Cloudflare Workers AI, Upstash Redis, Google AI Studio (Gemini), and Groq. (When Qdrant/Cloudflare/Upstash variables are omitted, the server runs cleanly using local in-memory stores.)

### 11.2 Local Setup
1. **Clone and install:**
   ```bash
   git clone https://github.com/chauhanaman41/RAG.git
   cd RAG
   npm install
   ```
2. **Configure environment variables:**
   Copy `.env.example` to `.env` (and `apps/web/.env` for Next.js) and populate your credentials plus random 32+ char `SESSION_SECRET` and `CRON_SECRET`.
   ```env
   NEXT_PUBLIC_APP_URL=http://localhost:3000
   SESSION_SECRET=         # random 32+ chars
   CRON_SECRET=            # random 32+ chars
   QDRANT_URL=
   QDRANT_API_KEY=
   QDRANT_COLLECTION=inkwell_v1
   CF_ACCOUNT_ID=
   CF_AI_TOKEN=
   EMBED_MODEL=@cf/baai/bge-m3
   CF_RERANK_MODEL=@cf/baai/bge-reranker-base
   CF_FALLBACK_LLM=@cf/meta/llama-3.1-8b-instruct-fast
   GEMINI_API_KEY=
   GEMINI_MODEL=gemini-3.5-flash-lite
   GROQ_API_KEY=
   GROQ_MODEL=openai/gpt-oss-120b
   GROQ_REASONING_EFFORT=low
   UPSTASH_REDIS_REST_URL=
   UPSTASH_REDIS_REST_TOKEN=
   ```
3. **Bootstrap Qdrant & probe providers:**
   ```bash
   node --env-file=.env --import tsx scripts/bootstrap-qdrant.ts
   node --env-file=.env --import tsx scripts/probe-providers.ts
   ```
4. **Run locally & verify:**
   ```bash
   npm run dev
   # Open http://localhost:3000, upload a file or paste text, and ask a question
   ```
   Run checks anytime: `npm run typecheck`, `npm run ci:check`, `npm test`, `npm run build`, `npm run test:e2e`.

---

## 12. API Documentation

All `POST`/`PATCH`/`DELETE` routes validate `Origin`/`Referer` CSRF headers, enforce the EEA/UK/CH geo-block (`451`), and use HMAC-signed `HttpOnly; SameSite=Lax` cookies.

| Method & Path | Purpose | Request / Params | Response & Status Codes |
| --- | --- | --- | --- |
| `POST /api/ingest` | Store one chunk batch (`<=32` chunks, `<=200 KB`) | `IngestBatchSchema` JSON | NDJSON stream (`progress`, `done`, `error`); `400`, `403`, `413`, `451` |
| `POST /api/query` | Run RAG pipeline | `QueryRequestSchema` JSON (`q`, `workspace`, `thread`, `history`, `preset`, `pinned_doc_ids`, `params`, `mode`) | SSE stream (`stage.start`/`end`, `plan`, `correct`, `router`, `sources`, `answer.delta`, `viz`, `verify`, `usage`, `done`, `error`) |
| `GET /api/notebook` | Fetch docs, workspaces, remaining IP/session quota, `evicted` flag | Cookie session | JSON (`200`), touches `last_active_at` debounced 1h |
| `DELETE /api/notebook` | Delete single doc (`?doc_id=...`) or wipe entire session | Optional `?doc_id=` | `204 No Content` (clears cookie on full wipe) |
| `GET/POST/PATCH/DELETE /api/workspaces` | Manage up to 3 workspaces; Ask/Chat; attach (`doc_hash`) / detach | `WorkspaceActionSchema` or `?workspace_id=` | JSON (`200`, `201`, `400`, `404`) |
| `GET/PATCH/DELETE /api/chunks` | List chunks, `?test_q=` retrieval test, edit/merge/split/rechunk, delete chunk | `ChunkPatchSchema` or query params | JSON (`200`, `400`, `404`); bumps `chunk_version` & invalidates cache |
| `POST /api/enrich` | Resumable summaries / deep index / HyPE | `EnrichRequestSchema` JSON | NDJSON stream (`progress`, `done`, `error`) |
| `GET /api/providers` | Public health + privacy notices; owner pool budgets w/ `CRON_SECRET` | Optional `Authorization: Bearer $CRON_SECRET` | JSON (`200`) |
| `GET /api/cron/purge` | Purge >7-day inactive sessions + Qdrant `_heartbeat` | Required `Authorization: Bearer $CRON_SECRET` | JSON (`200`), `401` unauthorized |

---

## 13. Project Directory Structure

```text
├── config/
│   ├── providers.json         # Single-source provider register, training policies & thresholds
│   ├── pricing.json           # Neuron rates, max_tokens & shadow USD pricing
│   └── limits.json            # Global neuron pools, per-IP caps, presets, chunking & geo-block
├── packages/
│   ├── core/src/              # Browser + Node shared domain logic (chunker, sparse, RRF/MMR, privacy, security)
│   └── providers/src/         # Upstash/Qdrant/CF/Gemini/Groq/Jina/Cohere clients, Router & RAG pipelines
├── apps/web/
│   ├── src/app/api/           # 8 Next.js App Router API routes + shared http.ts guard
│   ├── src/components/        # InkwellApp, AnswerView, SourcesPanel, SketchViz, StageDoodles, ExpertTools, PrivacyBanner
│   ├── src/lib/               # Client file parsers, IndexedDB, batch packer, SSE reducer
│   ├── src/workers/           # Web Worker executing @inkwell/core chunking off the main thread
│   ├── e2e/inkwell.spec.ts    # Playwright Desktop + 360px Mobile + axe-core WCAG 2.1 AA tests
│   └── vercel.json            # iad1 region, 60s maxDuration, daily /api/cron/purge schedule
├── scripts/                   # probe-providers.ts, bootstrap-qdrant.ts, gen-readme-stats.ts, ci-check.ts
├── eval/                      # 55-question multi-domain golden_set.json & run_eval.ts
├── notebooks/                 # Colab evaluation & offline OCR notebooks (01–05)
├── tests/                     # Vitest unit, abuse, chaos (7 rungs), cron-outage & secret-leak tests
└── .github/workflows/         # CI verification & monthly provider re-probe workflows
```

---

## 14. Deployment

- **Hosting & Serverless Config:** Designed for **Vercel Hobby** (`apps/web/vercel.json` targets `iad1`, `maxDuration = 60`, daily cron `0 3 * * *` hitting `/api/cron/purge`).
- **Security & Connectivity:**
  - All provider keys (`QDRANT_*`, `CF_*`, `UPSTASH_*`, `GEMINI_*`, `GROQ_*`, `SESSION_SECRET`, `CRON_SECRET`) are server-only environment variables (`productionBrowserSourceMaps: false`, `x-goog-api-key` header auth, `timingSafeEqual` cron auth, error URL/secret scrubbing).
  - Configure `NEXT_PUBLIC_APP_URL` to your deployed `https://...vercel.app` URL so `Secure` cookies and `Origin`/`Referer` CSRF validation match production.
- **Current Hosting Status:** Verified locally in production `next start` mode connected to live Qdrant Cloud, Cloudflare Workers AI, Upstash Redis, Gemini, and Groq. Deploying to a public `vercel.app` URL requires authenticating Vercel (`npx vercel login` or importing `https://github.com/chauhanaman41/RAG` in the Vercel Dashboard) and adding the server environment variables.

---

## 15. Remarks, Limitations and Trade-offs

| Issue / Trade-off | Impact | Engineering Decision |
| --- | --- | --- |
| **Markdown Table Reranker Scoring (`q19`)** | `bge-reranker-base` scored pipe-delimited table rows at `0.12 < 0.25`, refusing an answerable table query | Preserves strict G5 hallucination safety by default; users can adjust `refuse_below` in Lab or linearize tables into sentences |
| **Groq 8K TPM on `gpt-oss-120b`** | Concurrent Private queries can burst past 8K TPM | Pinned `reasoning_effort: "low"`, enabled ZDR, and added a 60s rolling Redis TPM window spilling immediately to Cloudflare |
| **Cloudflare Shared 10K Neurons/Day** | Bulk uploads could starve interactive queries | Partitioned pools (`2K` ingest / `3K` query / `4K` fallback / `1K` buffer) with atomic Lua `reserve`/`refund` |
| **Qdrant Free 7-Day Idle Suspension** | Quiet clusters suspend after 1 week | Daily Vercel cron writes/reads/deletes `_heartbeat` and triggers a 36h owner staleness banner |
| **Privacy & Geo Restrictions** | Free Gemini restricts EEA/UK/CH; Vercel Hobby has no DPA | Best-effort `x-vercel-ip-country` block (`451`) in v1 + CI-gated dynamic privacy banner |
| **Future Improvements (v1.1+)** | Multi-table SQL queries, linear table verbalization, opt-in Phase 8 Deep Index + HyPE (`DEEP_INDEX_ENABLED`), multi-user auth | Kept minimal for $0 v1 reliability |

---

## 16. Author and Resume

- **Author:** Amandeep Singh Chauhan (`chauhanaman41`)
- **GitHub:** [https://github.com/chauhanaman41](https://github.com/chauhanaman41)
- **LinkedIn:** *(Add your LinkedIn profile URL)*
- **Resume:** *(Add your public resume link)*

---

## 17. Submission Links

- **Live Application URL:** *(Deploy `https://github.com/chauhanaman41/RAG` on Vercel and paste the resulting `https://*.vercel.app` URL here)*
- **Public GitHub Repository:** [https://github.com/chauhanaman41/RAG](https://github.com/chauhanaman41/RAG)
- **Resume:** *(Add public resume URL)*
- **Architecture Diagram:** [Section 2 — System Architecture](#2-system-architecture)

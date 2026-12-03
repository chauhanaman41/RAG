# Inkwell

[![Tests](https://img.shields.io/badge/Tests-52%20Vitest%20%2B%2059%20Guard%20%2B%20Playwright-16a34a)](#6-verification)
[![Cost](https://img.shields.io/badge/Recurring%20Cost-%240.00-1d4ed8)](#5-free-tier-limits--capacity)

Minimal, browser-parsed, strictly document-grounded Q&A notebook built with Next.js 15, React 19, TypeScript, Upstash Redis, Google Gemini, and Groq.

---

## 1. Architecture

```mermaid
flowchart LR
  User["Browser (React 19, pdfjs-dist, mammoth, roughjs)"] -->|"POST /api/ingest"| API["Next.js App Router (Vercel Hobby iad1)"]
  User -->|"POST /api/query (SSE)"| API
  User -->|"GET / DELETE /api/notebook, /api/workspaces"| API
  User -.->|"Original PDFs"| IDB["Browser IndexedDB (Page Preview)"]
  API <-->|"Docs (7d TTL), Cache (24h), Rate Limits"| Redis["Upstash Redis REST"]
  API -->|"Primary (up to 300k chars, JSON)"| Gemini["Google Gemini"]
  API -->|"Fallback on 429 / 5xx (up to 18k chars)"| Groq["Groq LLM"]
  Cron["Vercel Cron (03:00 UTC)"] -->|"GET /api/cron/purge"| API
```

| Layer | Technology | Role |
| --- | --- | --- |
| **UI & Parsers** | Next.js 15, React 19, `pdfjs-dist`, `mammoth`, `roughjs` | Client-side PDF/DOCX/MD/TXT parsing, workspace meter, clickable `[n]` citations, `SketchViz` |
| **Primary LLM** | Google Gemini (`gemini-2.5-flash` default) | Full-workspace page-marked Q&A with strict Zod JSON & optional visual output |
| **Fallback LLM** | Groq (`openai/gpt-oss-120b` default) | Automatic fallback on Gemini `429`/quota or `5xx` errors (`<=18k` keyword-matched chars) |
| **State & Cache** | Upstash Redis REST (local fallback: `MemoryStateStore`) | HMAC-signed session data (`7d` TTL), multi-key `<=750 KB` docs, `24h` query cache, IP limits |
| **Hosting** | Vercel Hobby (`iad1`, `maxDuration = 60`) | Serverless App Router API + daily `/api/cron/purge` |

---

## 2. Document Ingestion Flow

```mermaid
flowchart TD
  Input["File Upload (PDF, DOCX, MD, TXT <= 15 MB) or Paste"] --> Parse["Client Parse (pdfjs-dist / mammoth / text)"]
  Parse -->|"Encrypted, Scanned PDF, Corrupt DOCX, Unsupported, > 15 MB, Empty"| Reject["Client Error (Nothing Stored)"]
  Parse -->|"Valid Pages / ~2.5k-char Virtual Sections"| Ingest["POST /api/ingest"]
  Ingest --> Guard["Zod + Text Clean + SHA-256 Dedup + 300k Cap + 10 docs/hr Limit"]
  Guard -->|"Duplicate"| Dedup["200 Already Uploaded / Linked"]
  Guard -->|"Over Cap / Rate Limit"| Err["413 / 429 Error"]
  Guard -->|"New Document"| Store["Save doc:sid:id (<= 750 KB parts, 7d TTL) + Clear Query Cache"]
```

---

## 3. Query & Grounding Flow

```mermaid
sequenceDiagram
  autonumber
  participant U as Browser UI
  participant A as POST /api/query (SSE)
  participant R as Upstash Redis
  participant G as Google Gemini
  participant Q as Groq Fallback

  U->>A: Question + workspace + signed session cookie
  A->>A: Geo check (451 EEA/UK/CH) + IP burst check (10/min)
  A->>R: Load session metadata & pages (refresh 7d TTL)
  alt Metadata query (page count, doc list, char count)
    A-->>U: Deterministic answer from metadata (0 LLM calls)
  else Exact 24h cache hit
    R-->>A: Cached SSE events
    A-->>U: Stream cached answer & sources (cache_hit=true)
  else Content query
    A->>G: Page-marked workspace (up to 300k chars) + JSON schema (1 retry on invalid JSON)
    alt Gemini succeeds
      G-->>A: Structured JSON (found, answer, citations, visual)
    else Gemini 429 or 5xx
      A->>Q: Keyword-matched pages (up to 18k chars) + TPM/TPD check
      Q-->>A: Structured JSON or "Free quota exhausted, try again later"
    end
    A->>A: Verify cited doc+page, remap [n], refuse if not found, ground numeric visuals
    A->>R: Store 24h query cache (when found and not aborted)
    A-->>U: SSE stream (sources, answer.delta, viz, usage, done)
  end
```

---

## 4. API & Configuration

### API Routes
| Route | Methods | Purpose |
| --- | --- | --- |
| `/api/ingest` | `POST` | Validate/clean document text & pages, enforce `300k` cap & SHA-256 dedup, save to Redis |
| `/api/query` | `POST` | Stream SSE answer (`stage.*`, `router`, `sources`, `answer.delta`, `viz`, `usage`, `done`, `error`) |
| `/api/notebook` | `GET`, `DELETE` | Fetch session docs/workspaces/stats, delete single doc (all Redis parts + cache), or wipe session |
| `/api/workspaces` | `GET`, `POST`, `PATCH`, `DELETE` | Manage workspaces (max `3`), attach by SHA-256 hash, detach/delete |
| `/api/providers` | `GET` | Provider config status and CI-audited privacy notices |
| `/api/cron/purge` | `GET` | Purge sessions inactive `> 7` days (`Authorization: Bearer CRON_SECRET`) |

### Environment Variables ([`.env.example`](.env.example))
| Variable | Required | Purpose |
| --- | --- | --- |
| `GEMINI_API_KEY` | Yes (primary LLM) | Google Gemini API key (`x-goog-api-key`) |
| `GROQ_API_KEY` | Yes (fallback LLM) | Groq API key for Gemini `429`/`5xx` fallback |
| `UPSTASH_REDIS_REST_URL` | Yes (`VERCEL=1`) | Upstash Redis REST URL (local uses `MemoryStateStore` when unset) |
| `UPSTASH_REDIS_REST_TOKEN` | Yes (`VERCEL=1`) | Upstash Redis REST token |
| `SESSION_SECRET` | Yes (`VERCEL=1`) | `32+` char secret for HMAC-signed `HttpOnly` cookies |
| `CRON_SECRET` | Yes (prod cron) | Bearer secret for `/api/cron/purge` and owner `/api/providers` |
| `GEMINI_MODEL` | Optional | Override Gemini model (default `gemini-2.5-flash`) |
| `GROQ_MODEL` | Optional | Override Groq model (default `openai/gpt-oss-120b`) |
| `GROQ_REASONING_EFFORT` | Optional | `low` \| `medium` \| `high` (default `low`) |
| `NEXT_PUBLIC_APP_URL` | Optional | Canonical origin for `Secure` cookies and CSRF origin checks |

---

## 5. Free-Tier Limits & Capacity

<!-- GENERATED:CAPACITY_START -->
| Resource / Quota | Free-Tier Cap | Details | Reset |
| --- | --- | --- | --- |
| Workspace Text Cap | 300,000 chars/workspace | Up to 3 workspaces/session, max 15 MB file upload | Per workspace |
| Primary LLM (Gemini) | 300k chars full context | Sends full workspace page-marked text with JSON schema enforcement | Midnight PT |
| Fallback LLM (Groq) | 8,000 TPM / 200,000 TPD | Triggered on Gemini 429/5xx; trims to 18k keyword-matched chars | Daily 00:00 UTC |
| Storage & Cache (Upstash Redis) | 7-day session TTL | Stores per-page doc text + 24h exact-query cache; hourly activity refresh | Rolling |
| Per-IP Rate Limits | 10 queries/min, 10 docs/hr | Protects Gemini/Groq free quotas and Redis writes | Sliding window |
<!-- GENERATED:CAPACITY_END -->

---

## 6. Verification

```bash
npm install
npm run typecheck
npm run typecheck --workspace=apps/web
npm run ci:check
npm test
node scripts/hooks/guard.test.mjs
npm run build
npm run test:e2e
npm run acceptance
```

- **Vitest (`npm test`):** `52` tests across `5` files ([`tests/core.test.ts`](tests/core.test.ts): 14, [`tests/providers-pipeline.test.ts`](tests/providers-pipeline.test.ts): 17, [`tests/api-routes.test.ts`](tests/api-routes.test.ts): 11, [`tests/file-formats.test.ts`](tests/file-formats.test.ts): 8, [`tests/pdf-parser.test.ts`](tests/pdf-parser.test.ts): 2).
- **PreToolUse Guard (`node scripts/hooks/guard.test.mjs`):** `59` tests verifying shell/file secret guards and `.git`/hook protection.
- **Playwright E2E (`npm run test:e2e`):** Desktop (`1280x800`) + mobile (`360x800`) flow, `0` horizontal overflow, and `axe-core` WCAG 2.1 AA checks.

---

## 7. Quick Start & Limitations

```bash
git clone https://github.com/chauhanaman41/RAG.git
cd RAG
npm install
cp .env.example .env   # Add local keys (never commit .env*)
npm run dev
```

- **Text-Based PDFs Only:** Scanned/vector-outlined PDFs with zero text items are rejected (no OCR).
- **Literal Source Fidelity:** Source typos or values (e.g., `65355`) are reported as written without silent edits.
- **Geo-Block:** EEA, UK, and CH requests return HTTP `451` per Gemini free-tier terms; India (`IN`) and US (`US`) are allowed.

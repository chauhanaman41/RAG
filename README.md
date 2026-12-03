# Inkwell — Zero-Cost Document-Grounded Q&A Notebook

[![Tests](https://img.shields.io/badge/Tests-52%20Vitest%20%2B%20Playwright%20WCAG-16a34a)](#6-testing-and-verification)
[![Cost](https://img.shields.io/badge/Recurring%20Cost-%240.00-1d4ed8)](#5-free-tier-limits--capacity)

Inkwell is a zero-cost, browser-parsed, strictly document-grounded Q&A web application built with Next.js 15, React 19, TypeScript, Upstash Redis, Google Gemini, and Groq.

## 1. Architecture

```mermaid
flowchart LR
  Browser["Browser (pdfjs-dist, mammoth, roughjs, IndexedDB)"] -->|"POST /api/ingest (JSON text + pages)"| API["Next.js App Router (Vercel Hobby iad1)"]
  Browser -->|"POST /api/query (SSE stream)"| API
  API --> Redis["Upstash Redis (Sessions, Docs, 24h Cache, Rate Limits)"]
  API -->|"Full workspace page-marked JSON prompt (<=300k chars)"| Gemini["Google Gemini Flash"]
  API -->|"Fallback on Gemini 429/5xx (<=18k keyword pages)"| Groq["Groq LLM"]
```

### How It Works
1. **Browser-Side Document Parsing:** Files (`PDF`, `DOCX`, `MD`, `TXT`, or pasted text) are parsed directly in the browser via `pdfjs-dist` (with `cmaps/` and `standard_fonts/` and y-coordinate line grouping) and `mammoth`. Original PDFs remain in browser IndexedDB for page canvas preview. Scanned/image-only PDFs with zero extractable text items are rejected cleanly (`"This PDF appears to be scanned images; text-based PDFs only."`).
2. **Server Persistence & Deduplication:** `POST /api/ingest` validates and cleans text, enforces a `300,000`-character cap per workspace, deduplicates via SHA-256 within the workspace, and stores per-page document text in Upstash Redis under an HMAC-signed `HttpOnly` session cookie with a `7`-day inactivity TTL.
3. **Structured JSON Answering & Citation Verification:**
   - Metadata questions (page count, document list, character count) are answered directly from stored workspace metadata with `0` LLM calls.
   - Content questions send page-marked workspace documents (`<document title="..." page="N">`) to Gemini requiring strict JSON `{ found, answer, citations: [{ doc, page }], visual }` (validated with Zod; invalid JSON retries once).
   - Server verification checks that every cited `{ doc, page }` exists in the workspace, remaps inline `[n]` markers cleanly, drops invalid citations, and refuses out-of-scope questions with `"This isn't covered in your uploaded documents."` and no citations.
4. **Grounded Visuals (`rough.js` + Tables):** Supports `table`, `bar`, `line`, and `flow` visuals (`SketchViz`). Every number in a `table`, `bar`, or `line` visual is verified against the cited page text before rendering; ungrounded or malformed visuals are dropped while keeping the verified answer.
5. **Automatic Quota Fallback:** On Gemini HTTP `429` or `5xx`, the pipeline falls back to Groq. For workspaces over `18,000` characters, keyword-matched pages are selected and labeled `"Limited answer (fallback model)"`. When both fail due to quota limits, Inkwell returns `"Free quota exhausted, try again later"`.

---

## 2. Tech Stack & Service Roles

| Component | Technology | Role |
| --- | --- | --- |
| **Frontend** | Next.js 15 App Router, React 19, TypeScript, `roughjs`, `lucide-react` | Single-question UI, workspace docs meter, clickable `[n]` citations, `SketchViz` |
| **Document Parsers** | `pdfjs-dist`, `mammoth` | Client-side PDF per-page text/canvas extraction & DOCX text extraction |
| **Primary LLM** | Google Gemini (`gemini-2.5-flash` / `gemini-3.5-flash-lite`) | Full-context JSON grounded Q&A and optional visual generation |
| **Fallback LLM** | Groq (`openai/gpt-oss-120b` or configured `GROQ_MODEL`) | Automatic fallback on Gemini `429`/quota or `5xx` errors |
| **Persistence & Cache** | Upstash Redis REST (`7`-day session TTL, `24h` query cache) | Per-browser workspace docs, sliding-window rate limits, cached SSE answers |
| **Hosting** | Vercel Hobby (`iad1`, `maxDuration = 60`, daily cron `/api/cron/purge`) | Zero-cost serverless deployment |

---

## 3. Environment Variables

Configure these variables in `.env` / `.env.local` locally or in Vercel Project Settings (never commit secret values):

| Variable Name | Required | Purpose |
| --- | --- | --- |
| `GEMINI_API_KEY` | Yes (for primary LLM) | Google Gemini API key (`x-goog-api-key` header) |
| `GROQ_API_KEY` | Yes (for fallback LLM) | Groq API key used on Gemini quota/5xx fallback |
| `UPSTASH_REDIS_REST_URL` | Yes (for persistence) | Upstash Redis REST endpoint |
| `UPSTASH_REDIS_REST_TOKEN` | Yes (for persistence) | Upstash Redis REST token |
| `SESSION_SECRET` | Yes (production) | Random 32+ char secret signing `HttpOnly` session cookies |
| `CRON_SECRET` | Yes (production) | Bearer secret protecting `/api/cron/purge` and owner `/api/providers` |
| `GEMINI_MODEL` | Optional | Overrides default Gemini model (default: `gemini-2.5-flash`) |
| `GROQ_MODEL` | Optional | Overrides default Groq model (default: `openai/gpt-oss-120b`) |
| `GROQ_REASONING_EFFORT` | Optional | Groq reasoning effort (`low`, `medium`, `high`; default `low`) |
| `NEXT_PUBLIC_APP_URL` | Optional | Canonical origin for `Secure` cookies and Origin CSRF checks |

---

## 4. API Routes

| Route | Method | Description |
| --- | --- | --- |
| `/api/ingest` | `POST` | Validate/clean uploaded document text & pages, check 300k char cap & SHA-256 dedup, store in Redis |
| `/api/query` | `POST` | Stream SSE answer (`stage.*`, `router`, `sources`, `answer.delta`, `viz`, `usage`, `done`, `error`) |
| `/api/notebook` | `GET`, `DELETE` | Fetch workspaces/documents/`workspace_stats`/`evicted` flag, or delete doc / wipe session |
| `/api/workspaces` | `GET`, `POST`, `PATCH`, `DELETE` | Create/switch workspaces (max 3), attach by SHA-256 hash, detach/delete |
| `/api/providers` | `GET` | Return provider configuration health and CI-checked privacy notices |
| `/api/cron/purge` | `GET` | Purge inactive sessions older than 7 days (`Authorization: Bearer CRON_SECRET`) |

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

## 6. Testing and Verification

```bash
npm install
npm run typecheck
npm run typecheck --workspace=apps/web
npm run ci:check
npm test
npm run build
npm run test:e2e
npm run acceptance
```

- **Vitest (`npm test`):** `52` tests across `5` files ([tests/core.test.ts](tests/core.test.ts): 14, [tests/providers-pipeline.test.ts](tests/providers-pipeline.test.ts): 17, [tests/api-routes.test.ts](tests/api-routes.test.ts): 11, [tests/file-formats.test.ts](tests/file-formats.test.ts): 8, [tests/pdf-parser.test.ts](tests/pdf-parser.test.ts): 2).
- **Playwright E2E & WCAG (`npm run test:e2e`):** `5 passed, 1 skipped` across `1280x800` desktop and `360x800` mobile verifying scanned & encrypted PDF rejection, DOCX/MD/TXT/corrupt-file handling, `section N` vs `p. N` labels, `table`/`bar`/`line`/`flow` visuals, per-document delete, zero overflow, `axe-core` WCAG 2.1 AA (`0` critical/serious violations), and `Delete my data`.
- **Acceptance Harness (`npm run acceptance`):** Runs cases from `testdata/acceptance.json` and built-in checks against PDFs in `testdata/`; fails (`WEAK TEST`, non-zero exit) when a listed file is missing or `expect_found: true` has empty `must_include`. Currently `5/9` pass (`4/9` fail due to missing `testdata/Unit 6 and 7 (text).pdf` and empty `must_include`).

---

## 7. Known Limitations

- **Text-Based PDFs Only:** Scanned/image-based or vector-outlined PDFs with zero extractable text items are rejected with `"This PDF appears to be scanned images; text-based PDFs only."` (no OCR).
- **Literal Document Fidelity:** Source document typos or errors (e.g., documented `VARCHAR` max `65355` or malformed code comments in sample PDFs) are reported faithfully as written without invented corrections.
- **Free-Tier Quotas:** Heavy bursts can exhaust free Gemini/Groq RPM/TPM/TPD quotas, returning `"Free quota exhausted, try again later"`.
- **EEA / UK / CH Geo-Block:** Traffic from EEA/UK/CH regions receives HTTP `451` due to Gemini free-tier terms.

## 8. Quick Local Setup

```bash
git clone https://github.com/chauhanaman41/RAG.git
cd RAG
npm install
cp .env.example .env   # Fill required keys locally (never commit .env)
npm run dev
```

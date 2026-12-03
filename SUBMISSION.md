# Inkwell — Project Submission Summary

**Repository:** `chauhanaman41/RAG` (branch `v1-simplify`) · **Stack:** Next.js 15 App Router, React 19, TypeScript, Upstash Redis, Google Gemini, Groq · **Recurring Cost:** `$0.00` (Vercel Hobby `iad1`)

## 1. Architecture
1. **Browser Parsing (`pdfjs-dist`, `mammoth`):** PDF, DOCX, MD, TXT, and pasted notes are parsed in-browser (`cmaps/` + `standard_fonts/`, y-coordinate line grouping preserving tables/code). Raw PDFs stay in browser IndexedDB for page canvas preview; scanned/vector-outlined PDFs with zero text items are rejected upfront.
2. **Redis Persistence (`/api/ingest`, `/api/notebook`, `/api/workspaces`):** Uploaded text and per-page maps are sanitized, capped at `300,000` chars per workspace, SHA-256 deduplicated, and stored in Upstash Redis under an HMAC-signed `HttpOnly` cookie (`7`-day inactivity TTL, `24h` query cache).
3. **Grounded JSON Answering & Groq Fallback (`/api/query`):** Metadata queries (`page count`, `document list`, `char count`) resolve directly from Redis metadata (`0` LLM calls). Content queries send page-marked `<document title="..." page="N">` text to Gemini Flash requiring strict Zod-validated JSON (`{ found, answer, citations, visual }`) with 1 retry on malformed JSON, server verification of every `{ doc, page }` citation, and inline `[n]` remapping. On Gemini `429`/quota or `5xx`, the pipeline falls back to Groq (filtering to `<= 18,000` keyword-matched chars with `"Limited answer (fallback model)"`), returning `"Free quota exhausted, try again later"` if both exhaust.

## 2. Requirements Coverage (1–10)
| # | Requirement | How Met |
| :--- | :--- | :--- |
| **1** | Zero recurring cost | Free tiers only: Vercel Hobby, Upstash Redis Free, Gemini Flash Free, Groq Free (`$0.00`). |
| **2** | Multi-format upload + paste | PDF (`pdfjs-dist`), DOCX (`mammoth`), MD, TXT, and inline paste notes. |
| **3** | Readable PDF layout & code | Y-coordinate line grouping preserves code indentation, comments, and Markdown tables. |
| **4** | Per-browser persistence & cap | HMAC session cookie + Upstash Redis `7`-day TTL, max 3 workspaces, `300k` char cap, SHA-256 dedup. |
| **5** | Strict page-level citations | Structured JSON schema + server existence check on `{ doc, page }` + clickable `[n]` pills/panel. |
| **6** | Zero hallucinated/wrong refs | Drops unverified citations (flags unverified if `0` survive); `found: false` returns exact refusal & `Sources (0)`. |
| **7** | Metadata without LLM waste | Page count, doc list, and char count answered deterministically (`llm_calls_used === 0`). |
| **8** | Quota resilience | Gemini `429`/`5xx` falls back to Groq (`<=18k` keyword pages); clear error when both hit quota. |
| **9** | Grounded visual aids | Supports `table`, `bar`, `line`, and `flow` (`SketchViz`); server validates numbers against cited pages & node labels. |
| **10** | Clean accessible UI & privacy | Removed Expert/Private/Presets/Chat clutter; 360px mobile responsive, WCAG 2.1 AA, dynamic privacy modal, `Delete my data`. |

## 3. Limits & Guardrails
- **Capacity & File Bounds:** `300,000` chars per workspace, max `3` workspaces and `20` files advisory, `15 MB` client file advisory, `1.5 MB` `/api/ingest` extracted JSON payload limit.
- **Free-Tier Quotas & Rate Limits:** Gemini context capped at `300k` chars (`midnight PT` reset); Groq fallback capped at `8,000` TPM / `200,000` TPD and `18,000` keyword-matched chars; per-IP burst windows (`10 queries/min`, `10 docs/hr`).
- **Format & Compliance Limits:** Text-based PDFs only (`no OCR`); EEA/UK/CH requests return HTTP `451` per Gemini free-tier terms.

## 4. Verification Results (Real Measured Runs)
- **Typechecks & CI (`npm run typecheck`, `apps/web` typecheck, `npm run ci:check`):** `0` TypeScript errors; verified 4-provider register (`gemini`, `groq`, `upstash`, `vercel`), privacy notices, capacity config, and zero leaked secrets.
- **Unit & Pipeline Suite (`npm test`):** **`31 / 31` passed** across 4 Vitest files (`tests/core.test.ts`: 14, `tests/providers-pipeline.test.ts`: 11, `tests/api-routes.test.ts`: 4, `tests/pdf-parser.test.ts`: 2).
- **Production Build (`npm run build`):** Succeeded cleanly (`8` routes, `/` bundle `85.1 kB`, First Load JS `188 kB`).
- **Playwright E2E + Axe WCAG 2.1 AA (`npm run test:e2e`):** **`2 / 2` passed (`38.1s`)** on `1280x800` desktop (`17.5s`) and `360x800` mobile (`13.9s`) — verified scanned rejection, upload/dedup/reload persistence, metadata (`11 pages`), cited answer, refusal, `0` horizontal overflow, `0` critical/serious WCAG violations, and `Delete my data`.
- **Live Gemini Visual Checks (`gemini-3.5-flash-lite` on Big Data PDF):** Produced grounded `table` (`4963ms`, `page 3–4`) and `flow` (`3559ms`, `page 10`).
- **Acceptance Harness (`npm run acceptance`):** **`5 / 9` passed** (`Unit 6 and 7.pdf` 6-page scanned rejection + all 4 `big_data_analytics_syllabus_deepdive_qa.pdf` cases covering `11 pages` / `35,799 chars`, watermarks p. `10`, Hive `65355` p. `5`, Mars refusal); **`4 / 9` failed** strictly because `testdata/Unit 6 and 7 (text).pdf` is not present on disk.

## 5. Known Issues
- **Scanned / Vector-Outlined PDFs:** `Unit 6 and 7.pdf` contains vector outlines with zero PDF text items and is rejected (`"This PDF appears to be scanned images; text-based PDFs only."`) since OCR is excluded.
- **Source Document Errors Preserved Verbatim:** Typos/bugs inside uploaded documents (e.g., Hive `VARCHAR` `65355` or malformed SQL comments inside Python snippets) are reproduced faithfully as written rather than altered.
- **Free-Tier Exhaustion & Pending Text PDF:** Burst requests can exhaust free Gemini/Groq quotas (`"Free quota exhausted, try again later"`), and `testdata/acceptance.json` cases for `Unit 6 and 7 (text).pdf` await placement of that file in `testdata/`.

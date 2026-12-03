# Agent log

Keep this file current. The agent updates it during work; the owner answers Open questions here.

## Decisions
| Date | Decision | Decided by | Reason |
|---|---|---|---|

## Open questions (agent stops that task until answered)
| # | Question | Options | Recommended default | Owner answer |
|---|---|---|---|---|

## UNVERIFIED items
| # | Claim | What would verify it |
|---|---|---|
| 1 | End-to-end browser verification (`npm run test:e2e`) and live acceptance (`npm run acceptance`) on `v1-hardening` | Owner runs `npm run test:e2e` and `npm run acceptance` against separate test database / live keys (explicitly skipped in this task). |
| 2 | Live Upstash TTL check on `doc:` and `:part:` keys on `v1-hardening` | Owner runs `npm run stress-storage` or inspects TTLs on test Upstash database (`packages/providers/src/stores/state.ts:650-661` sets `EX 604800` by code inspection and mocked-fetch unit tests). |
| 3 | PreToolUse payload shapes for `run_workflow` and `invoke_subagent` | Inspect Antigravity hook payloads if/when those tools are added to `.agents/hooks.json` matcher (currently uncovered by `inkwell-guard`). |

## Out-of-scope findings (not changed)
| # | Finding | File | Suggested follow-up |
|---|---|---|---|
| 1 | Unused `capEmbeddingText` helper and v0 comment examples mentioning `"Cloudflare Workers AI"` and `"QDRANT"` remain | `packages/core/src/text.ts:108,214,218` | Remove `capEmbeddingText` and update comments if desired during cleanup. |
| 2 | Legacy v0 evaluation notebooks still mention `Rung 3` and `presets` | `notebooks/01_ablation_and_eval.ipynb:13,43`, `notebooks/02_chunk_sweep_and_calibration.ipynb:14,27`, `notebooks/05_deep_index_eval.ipynb:23` | Archive or update notebooks when Phase 2 evaluation harness lands. |
| 3 | Global `sessions:index` Redis Set (`SADD`) has no TTL (per-doc `doc:*` keys all have 7-day TTL) | `packages/providers/src/stores/state.ts:639` | Intended for cron session enumeration; cleaned via `SREM` in `deleteSessionMeta` and `listSessionIds`. |
| 4 | `apps/web/next.config.ts:27` loads repo-root `.env.local` with `override = true` when `VERCEL` is unset, overriding shell env vars | `apps/web/next.config.ts:25-28` | Ensure `.env.local` does not hold prod Upstash creds when running E2E against memory store or a separate test DB. |
| 5 | `run_workflow` and `invoke_subagent` are not in `.agents/hooks.json` PreToolUse matcher (payload shapes unknown) | `.agents/hooks.json:5` | Capture live hook payload shapes before adding them to matcher/guard.mjs. |

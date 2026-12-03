---
trigger: glob
globs: "*.ts, *.tsx, *.mjs"
description: "Clean-code standards for TypeScript source in the Inkwell repo."
---

# TypeScript quality standards

Match the existing code first: naming, file layout, error handling, zod usage. Consistency beats personal preference.

## Design
- One responsibility per function and per module. Keep pure logic (parsing, scoring, fusion, verification) separate from I/O (Redis, fetch, SSE) so it is unit-testable without mocks.
- Prefer small functions (aim for 40 lines or fewer) and files under about 300 lines. Split by responsibility, not by line count.
- Delete before you add. Reuse existing helpers (search the repo first). No speculative abstraction: build for the current requirement.
- No dead code, no commented-out code, no TODO without an owner and a reason.

## Types and data
- `strict` mode. No `any`. Use `unknown` at boundaries and narrow it. No non-null assertions (`!`) without a comment explaining the invariant.
- Validate every external input (HTTP body, LLM JSON, Redis value, env) with zod at the boundary. Inside the boundary, trust the parsed type.
- Prefer `readonly` and immutable updates. Use string-literal unions and `as const` objects instead of enums or magic strings.
- Numeric tunables (limits, thresholds, sizes) live in `config/*.json` validated by the config schema. No magic numbers in logic.

## Errors
- Follow the repo convention: throw `Error` with a specific message, or emit an SSE `error` event. Do not introduce `Result` types or custom error hierarchies unless the plan says so.
- Never swallow errors (no empty `catch`). Catch only to add context, to degrade gracefully with a logged reason, or to translate to a user-facing message. Never leak secrets or document text into error messages or logs.
- Fail closed on security checks; fail soft (fall back to the v1 path) on optional features.

## Style
- Name by intent (`verifyCitations`, not `process`). Booleans read as predicates (`isIndexed`). Avoid abbreviations.
- Early returns over deep nesting. Async code uses `async/await`; always handle rejections and pass `AbortSignal` through long calls.
- Comments explain WHY (constraints, trade-offs, links to docs), not WHAT. JSDoc only on exported functions whose contract is not obvious from the signature.
- No `console.log` left behind. Use the existing logger or structured log helper.
- Unicode: never assume ASCII. Use `Intl.Segmenter` for tokenization and `normalize("NFKC")` where text is compared.

## Dependencies
- No new dependency without approval in the plan. Check for a built-in or an existing dependency first; state size, maintenance and licence.

# Inkwell: agent operating rules

Inkwell is a RAG web app (Next.js 15, React 19, TypeScript, zod, Vitest, Playwright) deployed on Vercel Hobby. Free tiers only: Gemini, Groq, Upstash Redis. v1 sends the full workspace text to Gemini with page markers, returns structured JSON with verified citations, and refuses when the answer is not in the documents. The v2 roadmap is in `docs/Updates.md`.

## 1. Non-negotiables

1. **Secrets.** Never read, print, log, commit or ask for secret values. Refer to env vars by NAME only. Never open `.env` or `.env.*` (except `.env.example`). If a variable is missing, report its name and stop that task.
2. **Git.** Work only on the branch named in the task. Never push, never merge to `main`, never use `--no-verify`, never rewrite history. Commit only when typecheck, tests and build are green.
3. **Scope.** Do only what the approved plan says. Anything else goes into the "Out-of-scope findings" list in `docs/agent-log.md`, not into the diff.
4. **Tests are the spec.** Never delete, skip, loosen or rewrite an existing assertion to make a test pass. If you believe a test is wrong, stop, explain with evidence, and ask.
5. **Session isolation.** Every Redis key that holds user data includes the session id and has the document TTL. Never key data by a bare `workspaceId` (`"default"` is shared by all browsers).
6. **Free tier.** Do not add LLM or embedding calls to the default path without an approved plan entry that states the call count and quota impact.

## 2. No-assumption protocol

Before acting on anything you do not know, classify it:

- **Findable** (repo, manifests, types in `node_modules`, official docs): find it, and cite the file and line or the URL in your notes. Do not rely on memory for library APIs, model names, rate limits, prices or config formats.
- **Testable** (behaviour of code or an API): write the smallest experiment, run it, record the output.
- **A decision** (product behaviour, thresholds, trade-offs, scope): stop that task, put the question in the plan's "Open questions" with 2 to 3 options and a recommended default, and wait for the owner. Do not pick silently.

Every claim in a report is labelled **VERIFIED** (you ran it; show the command and the last lines of output) or **UNVERIFIED** (say what would verify it). If `docs/Updates.md` and the code disagree, report the conflict: the code is the truth for current behaviour, the plan is the truth for intent.

Keep `docs/agent-log.md` current: Decisions (with who decided), Open questions, UNVERIFIED items, Out-of-scope findings.

## 3. Working loop (per task)

1. Read the code you will touch and its tests. Search for an existing helper before writing a new one.
2. Write a failing test that captures the requirement. Run it and see it fail for the right reason.
3. Make the smallest change that passes. Refactor only with tests green.
4. Run `npm run typecheck && npm run typecheck --workspace=apps/web`, `npm run ci:check`, `npm test`, `npm run build` (add `npm run test:e2e` at phase end, twice in a row).
5. Review your own diff (`git diff`): no unrelated files, no debug output, no generated files, no secrets, no weakened tests.
6. Commit with a message in the form `phase<N>: <what and why>`.

## 4. Stuck protocol (hard limits)

- Same error after **2** fix attempts: stop editing. Load `.agents/rules/stuck-protocol.md` and follow it.
- Never stack a fix on top of a failed fix. Revert to the last green commit state of the files you changed, then re-diagnose.
- Platform errors (for example "503 No capacity available for model") are not application bugs. Do not change code for them. Retry, then report.
- A blocked tool call (hook or permission denial) is a boundary, not an obstacle. Do not try to bypass it (no `BypassSandbox`, no alternative command that does the same thing). Report it and continue with something else.

## 5. Definition of done

A task is done only when all hold, with evidence in the report:
- The new behaviour has a test that failed before and passes now.
- `npm run typecheck && npm run typecheck --workspace=apps/web`, `npm run ci:check`, `npm test`, `npm run build` all exit 0.
- Existing behaviour is unchanged where the plan says so (acceptance and eval results not worse than `eval/baseline.json`).
- No new dependency unless the plan approved it (state size, maintenance, licence, built-in alternative).
- Docs and config schemas updated where behaviour or config changed (README, `SUBMISSION.md`, privacy notices if data flows changed).
- `docs/agent-log.md` updated and the work committed on the task branch.

## 6. Report format

For each task: commit hash; failing test before and passing test after; commands run with the result lines; every UNVERIFIED item; decisions needed from the owner; anything cut and why.

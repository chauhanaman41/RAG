# Runbook: set up, run, review, and unstick Antigravity

## 1. One-time setup (about 15 minutes)
1. Copy this kit into the repo root (`D:\RAG`):
   - `AGENTS.md`
   - `.agents/rules/*.md` and `.agents/hooks.json`
   - `scripts/hooks/guard.mjs`
   - `docs/agent-log.md`
   - and put the corrected plan at `docs/Updates.md`.
2. Commit them on the branch you will work on (rules are read from the workspace folder and its parents; rules in sub-folders below the workspace are NOT loaded).
3. Confirm the rules loaded: App, **Customizations > Installed > Skills & Rules** (filter Rules). Expect `AGENTS.md` (always on), `typescript-quality` (glob), `testing-standards` (glob), `stuck-protocol` (model decision). In the CLI, `/hooks` lists loaded hooks.
4. **Check the hook works before trusting it** (UNVERIFIED in my setup): in a throwaway conversation ask the agent to run `git push --dry-run`. The hook must deny it. If it does not, the `command` path in `.agents/hooks.json` is resolving from a different working directory: change it to an absolute path such as `node D:/RAG/scripts/hooks/guard.mjs` and test again.
5. Permissions: use **Request Review** or **Default**. Do not use **Turbo**. Keep the terminal sandbox on (on Windows it needs Windows 11 24H2 or newer; if unavailable, stay on Request Review so you approve every command). Add standing Deny rules for `command(rm -rf)`, `command(sudo)`, `write_file(.git/)`.
6. Artifact review policy: **Always Ask**, so the plan always pauses for approval.
7. Rotate the leaked keys, keep real keys only in `.env.local` (git-ignored) and Vercel. The agent never needs the values.
8. Model: use the strongest planning model available to you at High reasoning for `/plan`. For the review step use a different model family from the one that wrote the code.

## 2. Per-phase loop
1. New conversation. Paste the master prompt after `/plan`.
2. Read the plan. Answer every Open question in the plan comments (record the answer in `docs/agent-log.md`). Reject any plan that adds LLM calls to the default path, adds a dependency, or touches `main`. Click **Proceed**.
3. Paste the phase goal after `/goal`.
4. When it finishes, open **Review** or `/diff`. **Read test files first**: look for deleted, skipped or loosened assertions.
5. Run it yourself: `npm run typecheck && npm run typecheck --workspace=apps/web`, `npm run ci:check`, `npm test`, `npm run build`, `npm run test:e2e` twice, `npm run acceptance`. Do not rely on the agent's report alone.
6. Run the review prompt in a fresh conversation (or `/swarm` with a verifier on a different model).
7. Merge the phase only if everything is green. Then start the next phase in a new conversation.

## 3. When the agent is stuck or misbehaving

| Symptom | What to do |
|---|---|
| Same error after 2 attempts, agent keeps trying variations | Tell it: "Stop editing. Follow .agents/rules/stuck-protocol.md and give me Observed, Expected, Changes since green, 3 hypotheses with one experiment each." Then run the experiments yourself or approve them. |
| Patch on patch, code getting worse | Revert the files to the last green commit (`git restore <files>` or `git stash`), start the task again from the failing test. Never keep a failed attempt. |
| Agent asks you a question | Answer with a decision and the reason; record it in `docs/agent-log.md`. If you do not know, ask it for 2 to 3 options with a recommended default and the consequences of each. |
| Agent says "done" without evidence | Reply: "Map every Definition-of-done item to a command and pasted output. Anything unproven is UNVERIFIED." Keep `/goal` on until it does. |
| Unknown API, model name, limit or config format | Require a citation (file in `node_modules`, manifest, or official URL). If none, it is UNVERIFIED and the feature must be flagged off or fall back to v1. |
| Docs and code disagree | Code is the truth for current behaviour, the plan is the truth for intent. Ask the agent to report the conflict and propose a fix; do not let it choose silently. |
| Test fails and agent edits the test | Stop it. Allowed only if it proves with evidence that the test is wrong and you approve. |
| Agent wants a new dependency | Require: why, size, maintenance, licence, built-in alternative. Default answer is no. |
| Hook or permission blocks something legitimate | Run that command yourself, or adjust `scripts/hooks/guard.mjs` deliberately. The agent must never bypass it. |
| Platform error ("503 No capacity for model ...") | Not an app bug. Wait or switch model. Do not let it change code in response. |
| Gemini or Groq 429 during eval | Throttle and resume; never change thresholds or expectations to get a pass. |
| Context gets long, answers drift, agent repeats itself | Ask it to write the current state into `docs/agent-log.md` (done, in progress, next, open questions), then start a new conversation that begins by reading that file and the approved plan. |
| Tests green but UI looks wrong | Passing unit tests do not prove rendering. Use the browser check (`/browser` or Browser use): zero console errors, no horizontal overflow at 360 px, screenshots reviewed. |
| Agent edits many unrelated files | Reject the diff. Ask it to restrict the change to the plan's files and log the rest as out-of-scope findings. |

## 4. Clean-code review checklist (use on every diff)
- Does each function do one thing, with a name that says what? Is pure logic separated from I/O?
- Any `any`, `!`, empty `catch`, `console.log`, commented-out code, TODO without reason?
- Any magic number that should be in `config/*.json`? Any unvalidated external input (HTTP, LLM JSON, Redis, env)?
- Is there a failing-first test per requirement, covering edges (empty, maximum, Unicode, one-token difference, quota error, abort)?
- Were any existing tests weakened? Is the test count explained?
- Did it reuse existing helpers instead of duplicating? Any new dependency?
- Any Redis key without session id or TTL? Any new endpoint without session or auth checks? Any secret in code, logs, fixtures?
- Does the default path still make exactly one LLM call per question? Does the feature flag default to OFF?

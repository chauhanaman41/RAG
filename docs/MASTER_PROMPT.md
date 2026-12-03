# Master prompt for Antigravity (Inkwell v2)

Built from the Antigravity docs: rules (`AGENTS.md`, `.agents/rules`), `/plan` (read-only discovery, then a plan you approve), `/goal` (runs until every deliverable is proven with evidence), hooks (deterministic guards), and the verification guidance (type checks, tests, browser checks, diff review with test files first).

## How to use it
1. Do ONE phase per conversation. Start a new conversation for the next phase and let `docs/agent-log.md` carry the memory.
2. Paste the **Master prompt** with `/plan`. Read the plan, answer every Open question, comment inline, then **Proceed**.
3. Paste the matching **Goal** with `/goal`. It must contain the evidence list, because goal mode stops only when each item is proven.
4. At the end, run the **Review prompt**, then review the diff yourself (test files first).

---

## Master prompt (paste after `/plan`)

```
You are implementing ONE phase of docs/Updates.md in the Inkwell repo. Phase: <PHASE NUMBER AND NAME>. Branch: v2-retrieval (create it from the current main if it does not exist; never touch main).

SOURCES OF TRUTH, read in this order before you write the plan:
1. AGENTS.md and .agents/rules (already loaded; follow them).
2. docs/Updates.md: section 0 (assumptions and hard rules) and the section for this phase only.
3. package.json files, config/*.json, and the code you will touch, plus its existing tests.
4. eval/baseline.json and testdata/acceptance.json when they exist.
Do not use memory for library APIs, model names, rate limits or config formats. Read the type definitions in node_modules or the official docs, and cite the file or URL.

SCOPE: this phase only. If you find something outside it, log it under "Out-of-scope findings" in docs/agent-log.md and do not change it.

PLAN REQUIREMENTS (produce this as the Implementation Plan artifact, then stop for my approval):
A. Findings: what exists today that this phase touches (files, functions, current behaviour, current test count). Evidence only.
B. Open questions: every fact or decision you cannot establish from the repo or docs, each with 2 to 3 options and a recommended default. Do not proceed past an open question.
C. Task list in dependency order. For each task: files and functions to add or change, interfaces (zod schemas / types), the failing test you will write first, the command that verifies it, and how to roll it back.
D. Verification checkpoints: after which tasks you run typecheck, ci:check, test, build; when you run E2E (twice in a row) and acceptance; what result counts as "not worse than baseline".
E. Risks and what you will NOT do (including any call-count or quota impact, privacy-notice changes, and anything that could affect the v1 submission behaviour).
F. A "Definition of done" checklist mapped to evidence (command plus expected result).

EXECUTION RULES after approval:
- Follow the working loop in AGENTS.md section 3. Failing test first. One commit per task.
- Two failed attempts at the same error: stop and follow .agents/rules/stuck-protocol.md. Never guess; never loosen a test; never work around a blocked tool call.
- Keep docs/agent-log.md current. Label every claim VERIFIED (command and output lines) or UNVERIFIED.
- Never print, read or request secret values; env var names only.

Begin with discovery only. Do not edit any file until I approve the plan.
```

---

## Goal prompts (paste after `/goal`, after the plan is approved)

### Phase 0: Baseline and decision gate
```
/goal Complete Phase 0 of docs/Updates.md on branch v2-retrieval, following the approved plan. Done only when ALL of these are proven with evidence in your final report:
1. eval/dataset.json exists with at least 40 questions in the schema from the plan, validated by a zod test that fails on a missing field; at least 8 negatives and at least 2 one-token-difference pairs; non-negative questions have non-empty must_include and expected_pages.
2. scripts/baseline.ts runs the CURRENT v1 pipeline over the dataset and writes eval/baseline.json; two consecutive runs differ by at most 1 question in pass count (paste both summaries).
3. eval/decision.md contains the measured results for 300k, 600k and 1.2M character workspaces (success, latency, any 429 or token-limit errors) and a stated decision per the decision rule in docs/Updates.md.
4. RETRIEVAL_MODE and config/retrieval.json exist, are zod-validated, ci:check validates them, and the default behaviour is unchanged: npm test, npm run test:e2e (twice in a row) and npm run acceptance give the same results as before this phase.
5. npm run typecheck && npm run typecheck --workspace=apps/web, npm run ci:check, npm test and npm run build all exit 0 (paste the result lines).
6. docs/agent-log.md lists every decision, open question, UNVERIFIED item and out-of-scope finding; git status shows no unrelated or secret files; everything is committed on v2-retrieval; nothing pushed.
If any item cannot be proven, stop and report exactly which and why. Do not mark the goal complete on partial evidence.
```

### Phase 1: Quality upgrades without extra LLM calls
```
/goal Complete Phase 1 of docs/Updates.md on branch v2-retrieval, following the approved plan. Done only when ALL are proven:
1. Failing-first tests exist and pass for: wrong number flagged (65355 vs 65535 style), invented number flagged, correct answer has no warnings, unsupported sentence flagged, citation snippet returned via findBestSpan.
2. The security-course fixture containing "Ignore previous instructions" uploads successfully, is flagged (not blocked), and a question about prompt injection is answered normally (test output pasted).
3. tests/fixtures/injection has at least 12 cases; a live run against Gemini reports the measured attack success rate with the test count (no claim of 0 percent).
4. The dataset run is not worse than eval/baseline.json on pass rate, citation page hit and refusal accuracy; LLM calls per question is still 1 (paste the comparison table).
5. Confidence is a high/medium/low label and warnings list in the SSE result and UI; abstention behaviour is unchanged (found=false or zero verified citations only).
6. typecheck, ci:check, test, build exit 0; E2E passes twice in a row; acceptance not worse than baseline.
7. Privacy notices, README and SUBMISSION.md updated if data flows changed; docs/agent-log.md current; committed on v2-retrieval; nothing pushed.
```

### Phase 2: Evaluation harness
```
/goal Complete Phase 2 of docs/Updates.md on branch v2-retrieval, following the approved plan. Done only when ALL are proven:
1. Each metric (must_include pass rate, citation page hit, refusal precision and recall, latency, tokens, LLM calls per question) has a mocked-LLM unit test with known inputs and known expected outputs.
2. npm run eval:quick, eval:golden and eval:compare exist; eval:compare exits non-zero when pass rate drops by more than 1 question or a negative question stops refusing (demonstrated by a test using two fixture result files).
3. A forced 429 during eval:golden is handled by throttle and resume (test or recorded run, pasted).
4. If --judge is implemented: the judge model family differs from the answerer, and agreement with 10 hand-graded answers is reported; otherwise the judge is explicitly left out and logged.
5. typecheck, ci:check, test, build exit 0; CI contains no live-API eval; committed on v2-retrieval; nothing pushed; agent-log current.
```

### Later phases (template)
```
/goal Complete Phase <N> of docs/Updates.md on branch v2-retrieval, following the approved plan. Done only when: (1) every task's failing-first test now passes (list test names); (2) every release gate for this phase in docs/Updates.md is met with pasted evidence; (3) typecheck, ci:check, test, build exit 0 and E2E passes twice in a row; (4) acceptance and eval results are not worse than eval/baseline.json (paste the comparison); (5) the feature flag for this phase defaults to OFF and the default path is unchanged; (6) privacy notices, README, SUBMISSION.md and docs/agent-log.md are updated; (7) committed on v2-retrieval, nothing pushed.
```

---

## Review prompt (after a goal completes; fresh conversation or `/swarm` with a verifier on a different model)

```
Act as an independent reviewer for Phase <N> on branch v2-retrieval. Do not modify code. Review `git diff main...HEAD` and report:
1. Test integrity: any test deleted, skipped, loosened or rewritten (list file and line). Test files first.
2. Requirement coverage: each Definition-of-done item mapped to evidence, or "missing".
3. Clean-code violations: any, non-null assertions, swallowed errors, magic numbers, dead code, functions over about 40 lines, duplicated helpers, unvalidated external input.
4. Security and isolation: any secret in code, logs or fixtures; any Redis key without a session id; any new endpoint without session or auth checks.
5. Free-tier impact: extra LLM or embedding calls on the default path.
6. Claims in the agent's report that are not backed by pasted command output.
Return a pass/fail verdict per item and a list of required fixes.
```

---
trigger: model_decision
description: "Apply when a command or test fails twice for the same reason, an error is not understood, instructions or docs conflict, or you feel tempted to guess a value, API, or behaviour."
---

# Stuck protocol: diagnose, do not guess

Stop editing code. Write the following into `docs/agent-log.md` (and in your reply), then act on it.

1. **Observed**: the exact command, the exact error text, and the last lines of output.
2. **Expected**: what should have happened and which requirement or test says so.
3. **What you changed since the last green state**: list files and intent.
4. **Hypotheses** (maximum 3), each with one cheap experiment that would prove or kill it. Rank by likelihood.
5. Run the experiments one at a time, smallest first. Record the result of each. Change nothing else while experimenting.

Then choose by evidence:
- **Root cause found**: revert the failed attempts, apply one targeted fix, re-run the failing test and the full suite.
- **Unknown fact** (API shape, limit, config format): read the source of truth (package types in `node_modules`, the manifest, official docs). Cite it. If you cannot verify it, mark UNVERIFIED and design so that the unknown cannot cause a wrong answer (feature flag off, fallback path).
- **Requirement ambiguity or a trade-off**: stop the task, add an Open question with 2 to 3 options and a recommended default, and continue with a different task.
- **Environment or platform fault** (503 capacity, network, Redis timeout): retry once with backoff, then report; do not change application code.
- **Still unclear after three hypotheses**: write a minimal reproduction (smallest input and test that shows the problem), report it, and ask the owner. Do not keep trying variations.

Forbidden: guessing a value, loosening a test, catching and ignoring the error, adding a retry loop to hide a failure, pinning a random version, disabling a check, working around a blocked tool call.

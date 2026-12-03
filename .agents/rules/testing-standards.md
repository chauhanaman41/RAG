---
trigger: glob
globs: "**/*.test.ts, **/*.spec.ts, tests/**, eval/**, scripts/**"
description: "Rules for writing and changing tests, eval scripts and acceptance data."
---

# Testing standards

- Write the failing test first, run it, and confirm it fails for the right reason (not a typo or import error).
- One behaviour per test, named as a sentence (`drops a citation whose page does not exist`). Arrange, act, assert.
- Unit tests are deterministic and offline: mock LLMs and network, inject the clock and randomness. Live-API checks belong in scripts (`eval/`, `scripts/`) and are reported, not run in CI.
- Test the edges the requirement implies: empty input, one item, maximum size, Unicode (Hindi and Telugu), near-duplicate inputs that differ by one token, quota and timeout errors, abort mid-stream.
- Never delete, skip (`.skip`, `.only`), loosen or rewrite an existing assertion to get green. If an assertion looks wrong, stop and explain with evidence.
- Prefer asserting on behaviour and outputs over implementation details. Snapshot tests only for stable, reviewed output.
- Tests that touch Redis use the in-memory store or a `stress_`-prefixed session id with guaranteed cleanup. Never touch real user keys.
- Eval and acceptance data: expectations are page numbers and `must_include` words. A non-negative question with an empty `must_include` is a WEAK TEST and must fail the run.
- After adding tests, report the test count before and after and why each removed or replaced test (if any) was removed.

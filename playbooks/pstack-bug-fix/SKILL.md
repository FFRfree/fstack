---
name: pstack-bug-fix
description: Scientific bug reproduction, binary-search root cause analysis, minimal fix, and runtime verification.
disable-model-invocation: true
upstream: https://github.com/cursor/plugins/blob/main/pstack/skills/poteto-mode/playbooks/bug-fix.md
---

### Bug fix

**You own this task. Plan, review, verify.** Delegate noisy exploration or isolated reproduction/implementation to clean subagents (starting with `principles/worker.md`), staying in the lead.

Be scientific. Every shipped line traces to runtime evidence. Belt-and-suspenders that "might help" is a hypothesis, not a fix. It does not ship. When evidence refutes a hypothesis, revert what it motivated. The smallest change the evidence justifies ships, nothing more.

1. **Reproduce it yourself** on the matching surface (CLI, HTTP endpoint, or test runner). Ask the user only when the local environment genuinely cannot reach the target after driving it as far as it goes. If it won't reproduce directly, tighten conditions or build a tight reproducer (see `playbooks/matt-diagnose/SKILL.md` for hard/flaky bugs).
2. **Binary-search the cause.** Form candidate hypotheses, then rule them out until one survives. Seed them with a trace of the affected subsystem and `playbooks/pstack-investigate/why.md` for regression history. Each pass, take the split that cuts the most remaining problem space, gather runtime evidence, and eliminate. When program state is unclear, instrument and read actual state rather than guessing.
3. **Plan the minimal fix.** If the fix crosses module boundaries or changes public interfaces, consult `playbooks/matt-codebase-design/SKILL.md` first.
4. **Verify on the same surface.** The original repro must now pass. "Inconclusive" or wrong-surface is not a pass.
5. **Test behavior, not implementation.** Add or update regression tests covering the failing case (failing before fix, passing after fix) and run the full repo test suite.

**Reply:** what was broken, root cause, fix, and exact failing-then-passing verification output.

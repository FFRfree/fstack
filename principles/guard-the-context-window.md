---
name: principle-guard-the-context-window
description: "Apply when context is filling up: large outputs, long files, repeated reads, fan-out planning. Route bulk to subagents; keep summaries in the main thread, not raw payloads."
disable-model-invocation: true
upstream: https://github.com/cursor/plugins/blob/main/pstack/skills/principle-guard-the-context-window/SKILL.md
---

# Guard the Context Window

**Why:** Context overflow degrades reasoning quality, creates compression artifacts, and halts progress.

**Pattern:**
- **Size phases and cap scope.** Limit files per phase, set turn budgets, account for mechanism costs.
- **Filter before reading.** Collapse large logs or multi-step queries in a script (such as `fstack run`) first; keep raw payloads out of the main thread.
- **Isolate noisy work in fresh subagents.** Offload broad scans, long files, independent fan-out, and retries to clean subagents (native subagents or `fstack paseo`), passing file pointers rather than pasted context.
- **Keep coupled work with one owner.** Do not split tightly coupled edits across parallel workers just for the sake of fan-out.

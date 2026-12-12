---
name: pstack-investigate
description: Read-only codebase and design investigation producing a cited explanation or recommendation.
disable-model-invocation: true
upstream: https://github.com/cursor/plugins/blob/main/pstack/skills/poteto-mode/playbooks/investigation.md
---

### Investigation

**You own the answer. Plan, route, write.**

Investigation requests are read-only. They produce a cited explanation or a recommendation, not a code change.

1. Trace the code the question is about (delegate broad file/log sweeps to a read-only subagent with `principles/worker.md`). For motivation/history questions, also follow `playbooks/pstack-investigate/why.md`.
2. Produce the output (Overview / Key Concepts / How It Works / Where Things Live / Gotchas), or a recommendation with a tradeoffs table if the request is a decision between alternatives.
3. Apply `playbooks/pstack-unslop/SKILL.md` before sending the final reply.

No edits or PRs unless the user asks to transition to implementation (if fixing a bug, route to `playbooks/pstack-bug-fix/SKILL.md`).

**Reply:** the investigation output with cited file paths and line numbers. For "are we sure?" answers, give your real judgment with reasons and push back if the premise is wrong.

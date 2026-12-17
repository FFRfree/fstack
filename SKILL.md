---
name: fstack
description: Personal fstack runtime, CLI/SDK capabilities, and playbooks (bm, session, web, browser, px0, cpr, dashboard, jobs, events, paseo, wecom, ops). Use for engineering tasks, reviews, debugging, and personal stack operations.
---

# fstack

本机状态在 `$FSTACK_HOME`（默认 `~/.fstack/`），能力均为 opt-in；先跑 `fstack caps` 查启用状态，CLI 参数看 `fstack <能力> --help`，SDK 导出看 `fstack api <能力>`。

## 路由

- **侧效**：排障/决策/工具摩擦查重后记入 `bm`；里程碑结论发 `wecom`（未启用静默跳过）；向用户汇报本机目录、文件改动或代码行时，调 `fstack px0 <path[:line]>` 生成可点击审阅 URL。
- **Web 三层**：公开检索/正文用 `fstack web`；161+ 已知站点/短链用 `opencli <site>`；自研 React SPA / 交互调试用 `fstack browser`（先 `inspect` 再 `run`，抓包/Mock 用 `network`；详见 [browser/README.md](capabilities/browser/README.md)）。
- **Subagent**：派发调研、大文件或重扫 subagent 时，首行附 `Read ./principles/worker.md before anything else.`（按安装路径展开）。

## Capabilities

CLI：`fstack <能力> ...`；多步编排用 `fstack run -` / `fstack -e` 以裸深路径 `fstack/capabilities/<能力>/<模块>.mjs` 直接 import（返回 Promise 或经 `withSessionDb` 同步取数，必须 `await`）：

```bash
fstack run - <<'EOF'
import { bmSearch } from 'fstack/capabilities/bm/bm.mjs';
import { withSessionDb, searchSessions } from 'fstack/capabilities/session/session.mjs';
const hits = await withSessionDb({ query: 'migration', since: '14d' }, (db, timeZone) =>
  searchSessions(db, { timeZone, query: 'migration', since: '14d' }));
const note = await bmSearch({ query: 'migration', mode: 'title' });
EOF
```

- 工作站：`bm`（[README](capabilities/bm/README.md)）· `session`（[README](capabilities/session/README.md) · [schema](capabilities/session/schema.md)）· `web`（[README](capabilities/web/README.md)）· `browser`（[README](capabilities/browser/README.md)）· `px0`（[px0/README.md](capabilities/px0/README.md)）· `paseo`（[README](capabilities/paseo/README.md)）· `ops`（`doctor|link|caps|api`，[README](capabilities/ops/README.md)）
- 宿主 ops（仅宿主机启用）：`cpr`（[README](capabilities/cpr/README.md)）· `dashboard`（[README](capabilities/dashboard/README.md)）· `jobs`（[README](capabilities/jobs/README.md)）· `events`（[README](capabilities/events/README.md)）· `wecom`（[README](capabilities/wecom/README.md)）

## Playbooks（按需读取 `./playbooks/<name>/SKILL.md`）

`matt-grill-me`（显式拷问）· `matt-codebase-design`（模块切缝）· `matt-improve-architecture`（显式架构报告）· `matt-code-review`（显式双轴审查）· `matt-diagnose`（硬 bug 复现）· `pstack-investigate`（只读深挖）· `pstack-bug-fix`（二分修根因）· `pstack-unslop`（去 AI 腔）· `pstack-in-your-own-words`（显式复述目标）· `forge-my-stack`（工作栈设计）· `doctor`（诊断修复）

## omp / 有状态 Eval Kernel 宿主适配

eval JS cell / `%load` 直接 `await import('file:///root/.agents/skills/fstack/capabilities/<能力>/<模块>.mjs')`（零机器全局注册）；`fstack run`/`-e` 用 `fstack/capabilities/<能力>/<模块>.mjs`。browser/web/subagent 优先 omp 原生；其余能力直调 SDK。改 `exports` / `bin/fstack.mjs` / `SKILL.md` / 能力实现后跑 `npm test && npm run eval:blackbox`。

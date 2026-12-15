---
name: fstack
description: Personal fstack orchestrator combining local runtime capabilities (bm memory, session lookup, web search/fetch, browser automation/SPA debugging, px0 code review URLs, cpr router, dashboard, jobs/events, paseo subagent orchestration, WeCom push, ops doctor/link) with curated engineering principles and playbooks (forge-my-stack, matt-grill-me, matt-codebase-design, matt-improve-architecture, matt-code-review, matt-diagnose, pstack-investigate, pstack-bug-fix, pstack-unslop, pstack-in-your-own-words, doctor). Use as the single entry point for engineering tasks, design reviews, debugging, architecture refinement, and personal stack operations.
---

# fstack

跨机工作栈主入口（`fstack`）。本仓库存放通用技能与运行时代码，本机状态、密钥与配置统一存放在 `$FSTACK_HOME`（默认 `~/.fstack/`），所有能力均需在 `$FSTACK_HOME/config.json` 中显式启用（opt-in）。

## 核心习惯

- **先查后干，先懂再改**：若启用了 `bm` / `session`，涉及本机设施或既有项目时先查历史结论与代码现状（必要时走 `pstack-investigate`），搞明白前不动手。
- **简单高效，治根因**：追求最小可行改动与第一性原理设计，拒绝过度封装与“以防万一”的糊弄补丁；交付前必须拿真实运行证据验证。
- **保护上下文与 Subagent**：大文件阅读、全仓扫描、双轴审查、返工重试默认派发**干净的新 subagent**；每次派发首行附带 `Read ./principles/worker.md before anything else.`（按 `fstack` 实际安装路径展开），主线程只留精炼结论与决策。
- **反迎合**：认为前提有误、需求过度或设计不值当时，直接给真实判断并说不。
- **读当前工作区规矩**：若当前工作目录存在 `AGENTS.md`，新建或改动项目文件前先阅读以确定归位，不往无关目录散落临时文件。
- **阶段沉淀与汇报**：若启用了 `bm`，排障修坑、架构决策或工具摩擦（`ops/friction`）当场查重后沉淀；若启用了 `wecom`，里程碑或收尾时发一句结论与下一步（未启用则静默跳过）。
- **审阅直达 `px0`**：若启用了 `px0`，向用户汇报本机目录、文件改动或具体代码行并方便对方在浏览器里点开查看时，调 `fstack px0 <path[:line]>` 生成可点击审阅 URL，而非只做口述。
- **按能力路由**：先看 `$FSTACK_HOME/config.json` 启用的能力。

## Principles（按需阅读）

命中场景时按路径读取 `./principles/<file>`。平时静默遵守；仅当某条原则**真正改变了方案、砍掉了抽象或推翻了假设**时，在回复中简短点明一句即可。

| 原则 | 触发场景 | 文档 |
|---|---|---|
| Laziness Protocol | 评估 diff 大小、想抽新抽象/新层级时，偏删减与最小改动 | [laziness-protocol.md](principles/laziness-protocol.md) |
| Foundational Thinking | 写逻辑前先定核心数据结构、边界与并发共享关系 | [foundational-thinking.md](principles/foundational-thinking.md) |
| Redesign from First Principles | 新需求塞进老设计感觉别扭时，按第一性原理重想 | [redesign-from-first-principles.md](principles/redesign-from-first-principles.md) |
| Attack the Premise | 基于同一前提修两次仍未过关时，停手直接验证前提本身 | [attack-the-premise.md](principles/attack-the-premise.md) |
| Subtract Before You Add | 重构或叠新功能前，先删死代码和历史包袱 | [subtract-before-you-add.md](principles/subtract-before-you-add.md) |
| Minimize Reader Load | 代码难读难追时，折叠单调用者薄包装、缩小可变状态作用域 | [minimize-reader-load.md](principles/minimize-reader-load.md) |
| Fix Root Causes | 排障时顺藤摸瓜到第一个出错点修根因，不打掩盖症状的补丁 | [fix-root-causes.md](principles/fix-root-causes.md) |
| Prove It Works | 宣称完成前，用真实产物与运行结果证明，不靠“能编译” | [prove-it-works.md](principles/prove-it-works.md) |
| Test Behavior, Not Implementation | 写/改测试时断言外部可观测行为，不锁死内部实现 | [test-behavior-not-implementation.md](principles/test-behavior-not-implementation.md) |
| Guard the Context Window | 大输出、长文件、扇出探索时，把脏活隔离到 subagent | [guard-the-context-window.md](principles/guard-the-context-window.md) |
| Encode Lessons in Structure | 同一条规则提醒第二次时，固化成脚本、检查、结构或 `bm` | [encode-lessons-in-structure.md](principles/encode-lessons-in-structure.md) |
| Worker Guardrails | 派发任何执行/调研型 subagent 时首行要求先读 | [worker.md](principles/worker.md) |

## Playbooks（按需路由）

全部剧本均可在需要时直接读取 `./playbooks/...` 使用；`$FSTACK_HOME/config.json` 中的 `expose_playbooks` 仅控制是否将对应剧本软链暴露为独立顶层技能（如 `fstack-doctor`）。标注「显式」的强交互/重扫描剧本默认由用户点名触发，或在大改动前先征询再进入；其余可按场景自然进入。

| 剧本名 | 适用场景 | 触发 | 入口 |
|---|---|---|---|
| `matt-grill-me` | 沿决策树逐轮深度拷问方案与边界，自带推荐项 | 显式 | [playbooks/matt-grill-me/SKILL.md](playbooks/matt-grill-me/SKILL.md) |
| `matt-codebase-design` | Deep Module 词汇与模块接口/切缝设计 | 按需 | [playbooks/matt-codebase-design/SKILL.md](playbooks/matt-codebase-design/SKILL.md) |
| `matt-improve-architecture` | 扫 git 热点找浅薄模块，出 Before/After HTML 报告再拷问 | 显式 | [playbooks/matt-improve-architecture/SKILL.md](playbooks/matt-improve-architecture/SKILL.md) |
| `matt-code-review` | Standards vs Spec 双轴并行 subagent 审查 diff | 显式 | [playbooks/matt-code-review/SKILL.md](playbooks/matt-code-review/SKILL.md) |
| `matt-diagnose` | 硬 bug / 性能回退：先死磕极速必现复现闭环 | 按需 | [playbooks/matt-diagnose/SKILL.md](playbooks/matt-diagnose/SKILL.md) |
| `pstack-investigate` | 只读深挖“怎么跑的 / 当年为什么这么设计”（含 `why`） | 按需 | [playbooks/pstack-investigate/SKILL.md](playbooks/pstack-investigate/SKILL.md) |
| `pstack-bug-fix` | 科学二分定位根因、最小修复、同表面红变绿验证 | 按需 | [playbooks/pstack-bug-fix/SKILL.md](playbooks/pstack-bug-fix/SKILL.md) |
| `pstack-unslop` | 去除回复、文档或改动中的 AI 腔与冗余废话 | 按需 | [playbooks/pstack-unslop/SKILL.md](playbooks/pstack-unslop/SKILL.md) |
| `pstack-in-your-own-words` | 动手前用自己的话复述理解到的用户目标与要解决的问题 | 显式 | [playbooks/pstack-in-your-own-words/SKILL.md](playbooks/pstack-in-your-own-words/SKILL.md) |
| `forge-my-stack` | CLI + 深路径 SDK、上下文成本、状态分离与跨机工作栈设计启发 | 按需 | [playbooks/forge-my-stack/SKILL.md](playbooks/forge-my-stack/SKILL.md) |
| `doctor` | 诊断并修复本机 `fstack` 软链、配置与能力状态 | 按需 | [playbooks/doctor/SKILL.md](playbooks/doctor/SKILL.md) |

> 注：内置剧本保留 frontmatter `upstream:` 溯源链接，所有 Cursor/Claude 专属命令与缺失技能引用均已就地适配为 `fstack` 本地路径与当前 harness subagent 工具。

## Capabilities

统一入口 `fstack <能力> ...`（已挂到 `~/.local/bin/fstack`）；多步编排或预设不合用时，用 `fstack run` / `fstack -e` 以深路径 `fstack/capabilities/<能力>/<模块>.mjs` 直接 import capability 模块的一等函数组合：

```bash
fstack run - <<'EOF'
import { bmSearch } from 'fstack/capabilities/bm/bm.mjs';
import { withSessionDb, searchSessions } from 'fstack/capabilities/session/session.mjs';

const hits = await withSessionDb({ query: 'migration', since: '14d' }, (db, timeZone) =>
  searchSessions(db, { timeZone, query: 'migration', since: '14d' }));
const note = await bmSearch({ query: 'migration', mode: 'title' });
// 组合查询/筛选/沉淀/通知，一次执行返回精炼结果；模块函数返回 Promise 或经 withSessionDb 同步取数，必须 await
EOF
```

（也支持 `fstack -e "<code>"` 与 `fstack run script.mjs`；第三方 `opencli` 仅在 `web.fetch` 自动兜底集成，多步交互/站点子命令直接调原生 `opencli <站点> ...`；启用 `events` / `session.sync` 后，由 `fstack jobs sync` 统一托管与回收相关 systemd timer/service，包括 `fstack-event-dispatch.timer` 与 `fstack-sync-sessions.timer`。）

**工作站工具**（任意工作机按需启用；本机未启用即入口报 `disabled`，agent 遇到应跳过）：

| 能力 | CLI / 模块路径 | 常用命令与核心函数 | 详细说明 |
|---|---|---|---|
| 记忆 `bm` | `fstack bm` · `fstack/capabilities/bm/bm.mjs` | `search` / `read` / `write` / `observe` / `edit` / `delete` / `ls` / `recent` / `status` / `projects` · `bmSearch` / `bmRead` / `bmWrite` / `bmObserve` / `bmEdit` / `bmLs` / `bmRecent` / `bmStatus` / `bmDelete` | [bm/README.md](capabilities/bm/README.md) |
| 会话 `session` | `fstack session` · `fstack/capabilities/session/session.mjs`（同目录 `export.mjs` / `import.mjs`） | `list` / `projects` / `show` / `transcript` / `search` / `calls` / `grep` / `stats` / `import` / `export` · `withSessionDb` + `listSessions` / `searchSessions` / `showSession` / `transcriptSession` / `queryCalls` / `grepParts` / `statsSessions` / `listProjects` · `exportSession` · `runImport` | [session/README.md](capabilities/session/README.md) · [schema.md](capabilities/session/schema.md) |
| 联网 `web` | `fstack web` · `fstack/capabilities/web/web.mjs` | `search` / `fetch` · `webSearch` / `webFetch` | [web/README.md](capabilities/web/README.md) |
| 浏览器 `browser` | `fstack browser` · `fstack/capabilities/browser/browser.mjs` | `inspect` / `run` / `network`（`show` / `mock`） / `snapshot` / `cmd`（底层 `@playwright/cli`） · `browserInspect` / `browserRun` / `browserNetwork` / `browserSnapshot` / `browserScreenshot` / `browserCmd` / `browserClose` / `browserSessions` | [browser/README.md](capabilities/browser/README.md) |
| 编排 `paseo` | `fstack paseo` · `fstack/capabilities/paseo/paseo.mjs` | `status` / `providers` / `models` / `run` / `send` / `wait` / `logs` / `ls` · `paseoFanOut` / `paseoRun` / `paseoSend` / `paseoWait` / `paseoInspect` / `paseoLogs` / `paseoStatus` / `paseoStop` / `paseoArchive` / `paseoLs` / `paseoModels` / `paseoProviders` / `paseoWorkspaces` | [paseo/README.md](capabilities/paseo/README.md) |
| 代码审阅 `px0` | `fstack px0` · `fstack/capabilities/px0/px0.mjs` | `url` / `open` / `ls` / `stop` · `px0Url` / `px0Open` / `px0State` / `px0Stop` | [px0/README.md](capabilities/px0/README.md) |
| 运维 `ops` | `fstack doctor` · `fstack link` · `fstack/capabilities/ops/doctor.mjs` / `link.mjs` | `doctor [--fix]` · `link [--dry-run\|--check]` · `runDoctor` / `syncLinks` | [ops/README.md](capabilities/ops/README.md) · [playbooks/doctor/SKILL.md](playbooks/doctor/SKILL.md) |

**宿主 ops**（仅在托管对应数据/服务的那台机启用，如 VPS：`cpr` 路由与账本、`session` 汇库、订阅账号都在宿主机上；其他机器启用也只会看到空数据，不要尝试）：

| 能力 | CLI / 模块路径 | 常用命令与核心函数 | 详细说明 |
|---|---|---|---|
| 路由 `cpr` | `fstack cpr` · `fstack/capabilities/cpr/cpr.mjs` | `serve` / `status` · `resolveCprConfig` / `CprLedger` / `createCprServer` | [cpr/README.md](capabilities/cpr/README.md) |
| 看板 `dashboard` | `fstack dashboard` · `fstack/capabilities/dashboard/dashboard.mjs` | `[--host 127.0.0.1] [--port 8745]` · `resolveDashboardConfig` / `createDashboardServer` | [dashboard/README.md](capabilities/dashboard/README.md) |
| 任务与事件 `jobs` · `events` | `fstack jobs` · `fstack events` · `fstack/capabilities/jobs/...` · `fstack/capabilities/events/...` | `jobs list\|status\|run\|sync\|disable\|enable\|remove` · `events emit\|list\|dispatch\|prune` · `loadJobs` / `execJob` / `fireJobTrigger` / `syncJobUnits` / `setJobDisabled` / `removeJob` · `emitEvent` / `listEvents` / `dispatchEvents` / `pruneEvents` | [jobs/README.md](capabilities/jobs/README.md) · [events/README.md](capabilities/events/README.md) |
| 通知 `wecom` | `fstack wecom` · `fstack/capabilities/wecom/send.mjs` | `"<text>"` / `--file <path\|->` / `--dry-run` · `pushWecom` / `postWecomPayload` | [wecom/README.md](capabilities/wecom/README.md) |

**Web 三层路由与 React SPA 铁律**：
1. 检索 / 公开静态正文 → `fstack web search|fetch`（Exa）；
2. 161+ 已知站点 / 分享短链 → `opencli <site>`（或 `fstack web fetch --via opencli`）；
3. 自研前端 App / React SPA 调试 / OpenCLI 未覆盖站点交互 → `fstack browser`（底层 `@playwright/cli`）：
   - 先 `fstack browser inspect <url>` **1 次**拿到精简交互树 + console error + 失败请求（勿分 4 步调 open/snapshot/console/requests）；
   - 多步表单 / 状态流转 / 列表提取用 `fstack browser run`（`run-code`）**1 次跑完**，勿逐点来回；React 受控输入用 `fill()` / `type()`，勿用 JS 改 `.value`；
   - 网络抓包 / 请求体查看 / 路由 Mock 用 `fstack browser network`（`list` / `show <idx>` / `mock <pattern>`）；每次改动 `browser` 能力或相关 skill 后必须运行 `npm test && npm run eval:browser`。

## omp / 有状态 Eval Kernel 宿主适配

omp 宿主内组合 fstack 走机制而非记忆，零机器全局注册（不写 /node_modules 或 $HOME/node_modules）：eval JS cell 与 `%load` 脚本里直接用 file:// 绝对路径引用 capability 模块，如 `await import('file:///root/.agents/skills/fstack/capabilities/session/session.mjs')`（模块一等函数即 SDK，对象参数，必须 await；session 经 `withSessionDb`）；CLI 组合入口 `fstack run` / `fstack -e` 内则写裸深路径 `fstack/capabilities/<能力>/<模块>.mjs`（`bin/fstack.mjs` 的 `resolveFstackSpecifier` hook 解析，任意 cwd 可用）。改动该机制（package.json exports 通配、`bin/fstack.mjs` `resolveFstackSpecifier`）后必须运行 `npm test && npm run eval:omp`。选路：browser/web/subagent 优先 omp 原生（`browser` 全局、`web_search`、`task`/`workpool`）；bm/session/events/jobs/cpr/dashboard/paseo/px0/wecom 为增量能力照常直调。

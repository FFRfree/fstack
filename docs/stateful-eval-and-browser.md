# 有状态 Eval 与浏览器中继（Hold 备忘）

> **状态**：`Hold`（暂不实施）  
> **记录时间**：2026-12-13  
> **参考调研**：`can1357/oh-my-pi`（本地克隆调研，不直接引入主仓）

---

## 1. 暂缓原因与架构原则取舍

经对照 `oh-my-pi`（`eval/js` + `tools/browser` + `browser-relay`）源码与 `fstack` 定位，**不建议整包移植 OMP 源码**：

- **定位冲突**：OMP 是完整的 Agent Harness（掌控对话循环、TUI、工具返回流与多模态注入）；`fstack` 是寄生在任意外部 Harness（Claude Code / Codex / Antigravity / Hermes）之上的零三方依赖 CLI/SDK。
- **重耦合与维护成本**：OMP 浏览器与 Eval 栈强绑定 Bun、`@babel/parser`、832 行 `puppeteer-core` 私有补丁与 `@oh-my-pi/pi-natives` Rust 原生模块，引入会破坏 `fstack` 纯 Node（`>= 22.18.0`）零依赖、跨机免编译的优势。

当前继续保持 `fstack run` / `fstack -e` 的**无状态原生 ESM 短跑模式**。

---

## 2. 未来重启时的备选路线

### 2.1 若需要「有状态 JS Eval」（跨轮保留局部变量）

1. **起步方案（零三方依赖）**：
   - 本地轻量 Daemon（Unix Socket，按 `sessionId` 隔离上下文 + 空闲 TTL 回收 + 单会话串行锁）。
   - 使用 Node 内置 `node:repl` 的编程式 `replServer.eval(code, context, ...)`（而非按行往 stdin 灌文本），并将 `fstack/capabilities/<能力>/<模块>.mjs` 深路径 import 的模块函数（如 `bmSearch`、`withSessionDb`、`webSearch`、`REPO_ROOT`）预注入到 `context` 全局变量。
   - 已在 `Node v22.23.4` 实测确认：`replServer.eval` 原生支持多行脚本、顶层 `await`、以及 `const` 声明的变量在下一轮继续访问；动态加载模块可用 `await import(...)`。
   - **已知限制**：不支持静态 `import ... from` 语法；重复声明同名 `const`/`let` 会报 `SyntaxError`（且原生 `r.eval` 遇 `SyntaxError` 不会走正常回调，Daemon 必须做好输出流拦截与异常兜底）。
2. **进阶方案（仅在重复 `const`/静态 `import` 成为高频摩擦时引入）**：
   - 破例引入 1 个纯 JS、无原生编译的 AST Parser（如 `acorn` 或 `meriyah`，可独立为 opt-in 子包），借鉴 OMP `rewrite-imports.ts` 思路：只对顶层 AST 做静态 `import` 重写和 `const`/`let`/`class`/`function` 全局绑定提升；TS 类型可直接使用 Node 22 内置的 `node:module` `stripTypeScriptTypes`。

### 2.2 若仅需要「有状态浏览器 / 长连接复用」

- **资源常驻 + Eval 短跑（最契合 `fstack`）**：
  - Eval 保持无状态短跑，仅将浏览器进程/Tab 会话托管进独立本地 Daemon（参考 `capabilities/cpr/router.mjs` 模式），返回 `handleId` 供多次 `fstack run` 及 `paseo` 子代理接力复用。
- **可独立复用的低耦合设计 / 组件**：
  - **页面快照**：直接复用 Playwright 的 `aria-snapshot.bundle.txt`（Apache-2.0，纯 JS 零依赖，41 KB）生成高信噪比无障碍树与元素 ref。
  - **紧凑输出**：复杂返回对象实现 `Symbol.for("nodejs.util.inspect.custom")`，在 `fstack -e` 打印时输出精简摘要而非整块原始 JSON。
  - **富媒体回传**：现阶段继续采用「本地落盘路径 + 外部 Harness 读图工具」两步法；仅当确需执行后免额外工具调用直接看图时，再考虑独立极薄的 opt-in MCP 图片桥，不做全量 MCP 化。
  - **接管日常已登录 Chrome（如确有需要）**：不搬 OMP 的 React Side Panel 与 `pi-natives` Chrome 配置篡改器，仅参考其 `relay/protocol.ts` 剥离出纯净版 Chrome Extension（手动加载一次）+ 纯 Node WebSocket/HTTP CDP Relay Bridge。

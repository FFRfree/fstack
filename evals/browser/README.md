# Browser Evals

真实 Chromium + `fstack browser` 的端到端回归评测集。每次修改 [capabilities/browser/browser.mjs](../../capabilities/browser/browser.mjs) 中的模块 API、或本 skill 浏览器路由规范后，都必须重新运行。

## 运行命令

```bash
# 1. 快速单元测试（stubbed CLI）
npm test

# 2. 真实浏览器 Evals（隔离 $FSTACK_HOME + 临时 cwd + ephemeral localhost 靶场）
npm run eval:browser

# 可选：单跑某个用例 / 附带公网 live 检查
node evals/browser/run-browser-evals.mjs --case complex-dom
node evals/browser/run-browser-evals.mjs --live --json
```

## 用例覆盖矩阵

| 用例 | 覆盖能力与回归保护 |
|---|---|
| `spa-debug` | 异步水合等待、`consoleErrors` / `failedRequests` 捕获、`run --check` 增量去重（防止历史 422/503 污染后续校验步骤）、React/受控输入 `fill()`、全页截图落盘隔离 |
| `complex-dom` | 30 层嵌套包装、Open Shadow DOM 解锁与默认快照文本保留、同源 `<iframe>` 内容预览与交互、`--find` 忽略 `[ref=...]` 误命中、`--find dialog` 子树上下文返回、`--all --max-lines` 字符上限自适应 |
| `network-capture-mock` | `network` 结构化列表、`network show <idx>` 单轮返回 headers + 请求/响应体、`cmd route --help` 透传、`network mock` 改写 403 -> 200 并验证 reload 后无历史 403 误报 |
| `sdk-composition` | `import { browserInspect, browserNetwork, browserRun, browserClose } from 'fstack/capabilities/browser/browser.mjs'` 深路径模块端到端组合调用（`inspect` / `network` / `run` / `close`） |
| `hygiene-check` | 确认 `cwd` 零文件污染、全部浏览器会话已关闭 |

## Subagent 黑盒轨迹评测（按需）

当需要评估 Agent 对工具的自发现与上下文效率时，可分别派发 3 个干净 subagent（首行要求先读 `principles/worker.md` 与 `capabilities/browser/README.md`），禁止读取 `evals/browser/fixtures.mjs` 源码，仅给本地靶场 URL 或真实站点，并在完成后检查各自 `transcript.jsonl`：
- 总工具调用次数与非零退出次数
- 单步输出字符峰值（应 <= 6KB 常规摘要）
- 最终上下文 Token 增量与是否遗漏清理会话

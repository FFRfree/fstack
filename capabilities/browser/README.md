# Browser 交互与 React SPA 调试

基于 `@playwright/cli` 的高速、低上下文占用浏览器能力（`fstack browser` 或 SDK `browser` / `fstack/browser`）。会话产物隔离在 `$FSTACK_HOME/data/browser/sessions/<session>`，不会污染项目工作目录。

## 前置条件

1. 安装全局 CLI：`npm install -g @playwright/cli`（若默认 `chromium` 未安装可配置 `browser: "chrome"` 使用本机 Chrome）。
2. 在 `$FSTACK_HOME/config.json` 中启用能力：

```json
{
  "capabilities": { "browser": true },
  "browser": {
    "command": "playwright-cli",
    "browser": "chromium",
    "headed": false,
    "allow_local": true,
    "idle_timeout_ms": 1800000,
    "timeout_ms": 30000,
    "default_session": "default",
    "snapshot": { "depth": 6, "max_lines": 120, "max_chars": 6000 }
  }
}
```

> Linux `root` 容器下若未显式配置 `sandbox: true`，自动设置 `PLAYWRIGHT_MCP_SANDBOX=false`。

## 核心命令

| 命令 | 用途 | 关键参数 |
|---|---|---|
| `fstack browser inspect <url>` | 单轮完成打开/跳转、等待水合、精简可交互节点（含 Shadow DOM/同源 iframe 文本）及错误收集 | `-s session`, `--wait selector`, `--wait-text text`, `--depth N`, `--all`, `--max-lines N`, `--timeout ms`, `--json` |
| `fstack browser run` | 单轮执行多步 Playwright 脚本，可选附带增量错误检查与快照 | `-s session`, `<code\|->`, `--file path`, `--snapshot`, `--check`, `--interactive`, `--all`, `--max-lines N`, `--timeout ms`, `--json` |
| `fstack browser open <url>` | 启动或重启会话并打开页面 | `-s session`, `--headed`, `--browser chromium\|chrome\|firefox\|webkit\|msedge`, `--persistent`, `--extension`, `--json` |
| `fstack browser snapshot` | 抓取并裁剪页面可访问性快照（`--find` 自动忽略 `[ref=...]` 并带出小子树） | `-s session`, `[target]`, `--depth N`, `--all`, `--find text`, `--max-lines N`, `--json` |
| `fstack browser screenshot` | 截图落盘到 `$FSTACK_HOME/data/browser/shots/`（不输出 base64） | `-s session`, `[target]`, `--filename path`, `--full-page`, `--json` |
| `fstack browser network` | 结构化抓包列表、单请求详情（headers + 请求/响应体）与路由 Mock | `list\|show <idx>\|mock <pattern>\|mocks\|unmock [pattern]`, `-s session`, `--filter regex`, `--failed`, `--static`, `--clear`, `--json` |
| `fstack browser close` | 关闭指定或全部会话 | `-s session`, `--all`, `--json` |
| `fstack browser sessions` | 列出当前活跃会话 | `--all`, `--json` |
| `fstack browser cmd <subcommand>` | 透传其他 `playwright-cli` 子命令（完整转发子命令 `--help`）并沿用安全环境与 URL 校验 | `-s session`, `[args...]`, `--json` |

## React SPA 一站式调试示例

### CLI 用法

```bash
# 1) 单次调用完成：打开本地 React App、等待主列表挂载、提取精简 refs + console/network 错误
fstack browser inspect http://127.0.0.1:5173/dashboard \
  -s app --wait "[data-testid='orders-table']" --max-lines 80

# 2) 单次调用完成：填写筛选框、点击提交、等待响应，并一并返回错误检查与最新交互快照
fstack browser run -s app --check --interactive - <<'EOF'
async (page) => {
  await page.getByPlaceholder('Search').fill('pending');
  await page.getByRole('button', { name: 'Apply' }).click();
  await page.waitForResponse((r) => r.url().includes('/api/orders'));
  return { rows: await page.locator('tbody tr').count() };
}
EOF

# 3) 网络抓包与 Mock（1 轮拿全请求头 + 请求/响应体，支持路由 Mock）
fstack browser network -s app --json
fstack browser network show 10 -s app --json
fstack browser network mock "**/api/config" -s app --status 200 --content-type application/json --body '{"ok":true}'

# 4) 调试完毕关闭会话
fstack browser close -s app
```

> 提示：`fstack browser snapshot <ref>` 会将当前会话的活跃 ref 映射收缩为该子树；若仅需局部检索而不破坏全局 refs，优先使用 `--find <text>`。

### SDK 用法（`fstack run` / `fstack -e`）

```js
import {
  browserInspect,
  browserRun,
  browserNetwork,
  browserScreenshot,
  browserClose,
} from 'fstack/capabilities/browser/browser.mjs';

const page = await browserInspect({
  url: 'http://127.0.0.1:5173',
  session: 'spa',
  waitText: 'Welcome',
});

if (page.consoleErrors.length === 0 && page.failedRequests.length === 0) {
  const step = await browserRun({ session: 'spa', code: `async (p) => {
    await p.getByRole('button', { name: 'New Item' }).click();
    return { url: p.url() };
  }` }, { check: true, snapshot: true });
  console.log(step.result, step.newFailedRequests, step.snapshotFile);
}

const net = await browserNetwork({ session: 'spa', failed: true });
console.log(net.requests);

await browserScreenshot({ session: 'spa', fullPage: true });
await browserClose({ session: 'spa' });
```

## 安全校验

- `assertBrowserUrl(url, { allowLocal })` 仅允许 `http:` / `https:`，硬拦截 `file:`、`chrome:`、`javascript:`、`data:`、含账号密码 URL、云元数据 `169.254.*` 及非回环内网地址。
- 默认 `allow_local: true` 放行 `localhost`、`127.0.0.1`、`[::1]` 便于本地前端调试；`allow_local: false` 时一并拒绝。

## 回归验证

每次修改本能力实现或 SKILL 文档后，必须运行单元测试与真实浏览器端到端测试（`test/browser.test.mjs`、`test/browser-e2e.test.mjs`）：

```bash
npm test
```

单 Skill Agent 黑盒评测（`browser-spa-debug`）见 [evals/blackbox/README.md](../../evals/blackbox/README.md)。

# Web 联网检索与抓取

统一入口 `fstack web`（或 SDK `import { webSearch, webFetch } from 'fstack/capabilities/web/web.mjs'`）：

- **全网搜索**：`fstack web search "<查询>" [--num 5] [--text 800] [--type auto] [--timeout ms]`（直连 Exa）。
- **静态公开页**：`fstack web fetch <url> [--text 8000] [--live] [--timeout ms]`（默认走 Exa 缓存，`--live` 强制现抓）。
- **分享短链 / 动态渲染 / 抓空兜底**：`--via auto`（默认）识别 `gemini.google.com/share/`、`chatgpt.com/share/`、`v.douyin.com`、`xhslink.com`、`mp.weixin.qq.com` 或 Exa 返回空正文/`CRAWL_EMPTY_CONTENT` 时，若本机启用 `web.opencli` 且存在 `opencli`，自动转调 `opencli web read`（`opencli` 路径超时下限强制 `45s`），并自动拦截 Chrome 错误页（如 `DNS_PROBE_FINISHED_NXDOMAIN`）按失败返回非零退出码；截断结果会在字段（`truncated: true`）与 CLI 输出中标注。
- **需登录态或多步交互页面**：直接使用原生 `opencli <站点> ...` 或 `opencli browser <session> ...`。
- **自研前端 App / React SPA 调试 / OpenCLI 未覆盖站点交互**：从 `web` / `opencli` 切换到 [`fstack browser`](../browser/README.md)（底层 `@playwright/cli`，用 `inspect` + `run` 合并轮次）。
- **模块函数（`fstack/capabilities/web/web.mjs`）**：`webSearch({ query, numResults })` / `webFetch({ urls: [...] })` 及底层 `resolveExaKey`、`callExa`、`exaSearch`、`exaFetch`、`fetchViaOpencli`、`assertPublicHttpUrl`、`isOpencliErrorPage`。

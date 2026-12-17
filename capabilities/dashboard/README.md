# Web Dashboard (`capabilities/dashboard`)

零依赖轻量管理界面（纯静态 HTML/CSS/JS + 只读 HTTP API），汇总展示 `cpr` 路由用量与 `sessions.db` 会话检索回放。

## 启动与安全边界

```bash
fstack dashboard [--host 127.0.0.1] [--port 8745]
```

- **威胁模型**：Dashboard API（含 `/api/turns`、`request_preview`/`response_preview` 与会话详情）无内置鉴权，默认仅绑定 `127.0.0.1` 回环地址；切勿在无反代鉴权的情况下暴露到非回环网卡。

## 配置与 SDK（`fstack/capabilities/dashboard/server.mjs`）

- 配置（`$FSTACK_HOME/config.json` -> `dashboard`）：`listen`、`cpr_db`、`sessions_db`（兼容既有 `data.db`）。
- SDK：`import { resolveDashboardConfig, createDashboardServer } from 'fstack/capabilities/dashboard/server.mjs'` 后使用 `resolveDashboardConfig(opts)`、`createDashboardServer(cfg)`，以及底层 `openCprReadOnly`、`queryCprSummary`、`queryCprTurns`、`queryCprUsageByDay`（`fstack api dashboard` 查全量签名）。

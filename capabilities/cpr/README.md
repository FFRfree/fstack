# Coding Plan Router (`cpr`)

轻量级多后端模型路由网关（零三方依赖，OpenAI `/v1/chat/completions` 透传 + SSE 流式 + 粘性会话 + 内存 60s 冷却故障转移 + SQLite 记账）。

## 命令

```bash
fstack cpr [serve] [--host 127.0.0.1] [--port 8744] [--strict]
fstack cpr status [--json]
```

- 启动时检查所有配置了 `key_env` 的后端环境变量是否就绪（缺失会打印告警，`--strict` 直接退出；运行期缺失则本地返回 `503 missing_backend_key` 而非无头透传）；`cooldown` 为纯内存态（重启清零），非重试 4xx 错误体同样记入 `ledger.response_preview`。
- 威胁模型：默认仅监听 `127.0.0.1`，若配置到公网/局域网接口需自行在外层加反代鉴权。

## 配置与 SDK（`fstack/cpr` · `cpr.atoms`）

- 配置（`$FSTACK_HOME/config.json` -> `cpr`）：`listen`、`tenants`、`backends`（可选 `session_header` 指定向上游透传会话 ID 的请求头）、`models`、`db_path`。
- SDK：`cpr.config(opts)`、`cpr.ledger(dbPath)`、`cpr.createServer(cfg, opts)` 及 `cpr.atoms`（`resolveIdentity`、`parseUsageFields`、`createStreamCollector`、`extractRequestPreview`、`validateBackendKeys`）。

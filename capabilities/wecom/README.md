# WeCom Private Push (`wecom`)

统一入口 `fstack wecom`（或 SDK `import { pushWecom } from 'fstack/capabilities/wecom/send.mjs'` 的 `pushWecom(msg, opts)`），向 `webhook-wechat-push` 发送签名 JSON `{ text }`：

```bash
fstack wecom "<text>" | --file <path|-> [--dry-run] [--strict] [--json]
```

- `--check` 为 `--dry-run` 别名，校验配置与长度上限而不实际发送 HTTP 请求。
- **目标与签名**：`hook_url` 优先级为 `options.hookUrl` > `FSTACK_WECOM_HOOK_URL` > `config.wecom.hook_url`（无默认地址，未配置时报错）；若配置了 `secret_file`（可用 `FSTACK_WECOM_SECRET_FILE` / `config.wecom.secret_file` 指定），以 HMAC-SHA256 写入 `x-hook-signature`（超时 `8000ms`）。
- **字节上限**：硬限制 `WECOM_MAX_BYTES = 2048`（UTF-8 字节），超限在实时发送与 `--dry-run` 下均直接失败；长文本需先用 `truncateUtf8Bytes` 截断。
- **禁用行为**：`capabilities.wecom === false` 时返回 `{ ok: false, skipped: true, reason: 'disabled' }`，CLI 默认退出码 `0`（加 `--strict` 返回 `1`）。
- **模块函数（`fstack/capabilities/wecom/send.mjs`）**：`pushWecom` 及底层 `WECOM_MAX_BYTES`、`truncateUtf8Bytes`、`resolveWecomTarget`、`readWecomSecret`、`signWecomPayload`、`postWecomPayload`。

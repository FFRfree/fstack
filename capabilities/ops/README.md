# Ops (`doctor` · `link` · `caps` · `api`)

统一入口 `fstack doctor|link|caps|api`（SDK：`fstack/capabilities/ops/doctor.mjs` · `link.mjs` · `introspect.mjs`）：

```bash
fstack doctor [--fix] [--json]
fstack link [--dry-run] [--check] [--json]
fstack caps [--json]
fstack api [capability] [--json]
```

- **`doctor`**：体检 Node 版本（`>=22.18.0`）、`fstack` PATH/软链、`$FSTACK_HOME/config.json`、harness 软链与已启用能力（未启用 `SKIP`）。`--fix` 自动补齐目录、最小配置、CLI 与 harness 软链。
- **`link`**：探测本机 harness（`.agents`、`.gemini/config`、`.claude`、`.cursor`、`.codex`、`.hermes`、`.pi/agent`、`.omp/agent`），为 `fstack` 与 `expose_playbooks` 建安全软链（不覆盖非软链实体）。
- **`caps` / `api`**：即时读取本机启用的能力并动态内省模块导出签名，代替文档手写清单。

# Ops (`doctor` · `link`)

统一入口 `fstack doctor` / `fstack link`（或 SDK `import { runDoctor } from 'fstack/capabilities/ops/doctor.mjs'` / `import { syncLinks } from 'fstack/capabilities/ops/link.mjs'`）：

```bash
fstack doctor [--fix] [--json]
fstack link [--dry-run] [--check] [--json]
```

- **`doctor`**：体检 Node 版本（`>=22.18.0`）、`fstack` PATH/软链、`$FSTACK_HOME/config.json`、各 harness 技能软链，以及 `config.capabilities` 中已显式启用的能力（未启用的能力自动 `SKIP`）。加 `--fix` 自动初始化 `$FSTACK_HOME/{data,config.json}`、`~/.local/bin/fstack` 与各 harness 软链。
- **`link`**：自动探测本机已安装的 Agent harness 目录（`.agents`、`.gemini/config`、`.claude`、`.cursor`、`.codex`、`.hermes`、`.pi/agent`、`.omp/agent`），为 `fstack` 与 `config.expose_playbooks` 创建安全软链（从不覆盖非软链实体）。
- **模块函数（`fstack/capabilities/ops/doctor.mjs` / `link.mjs`）**：`runDoctor(opts)` / `syncLinks(opts)` 及底层 `findExecutable`、`detectHarnesses`、`desiredEntries`、`inspectLink`。

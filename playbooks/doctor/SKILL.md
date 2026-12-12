---
name: fstack-doctor
description: Diagnose and repair the local fstack environment, symlinks, and enabled capabilities.
disable-model-invocation: true
---

# fstack-doctor

直接运行统一体检命令（不依赖工作目录）：

```bash
fstack doctor
```

- 仅修软链与缺失骨架时加 `--fix`；需要结构化输出时加 `--json`。
- 检查 `$FSTACK_HOME/config.json`（默认 `~/.fstack/config.json`）里启用的能力开关与路径，分项排查：
  - `fstack-cli` 警告：将 `~/.local/bin` 加入 `PATH` 或确认软链有效。
  - `links` 失败：确认目标目录是否有同名非软链实体阻挡（`link` 不会覆盖真实目录，需手动处理 `conflict`）。
  - `web.exa` 失败：在 `~/.fstack/.env` 或 `config.env_file` 补齐 `EXA_API_KEY`。
  - `web.opencli` 失败：跑 `opencli doctor`，确认扩展已连上本地 daemon。
  - `bm` 失败：确认 `bm` 在 `PATH` 或 `~/.local/bin` 可执行。
  - `session` 失败：确认 `session.db_path` 指向有效 `sessions.db` 且包含 `source_sessions`。
  - `wecom` 失败：检查 `wecom.hook_url` 服务进程与端口连通性。
  - `cpr` / `dashboard` 失败：检查对应服务是否启动（`fstack cpr status` / `fstack dashboard`）及监听端口。
  - `events` / `jobs` 异常：确认 `$FSTACK_HOME/data/events.db` 与 `$FSTACK_HOME/jobs/` 目录，以及 systemd timer 状态。

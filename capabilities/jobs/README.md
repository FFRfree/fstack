# Scheduled & Event Jobs (`jobs`)

统一入口 `fstack jobs`（或 SDK `jobs` / `fstack/jobs`），扫描 `$FSTACK_HOME/jobs/<name>/`（`FSTACK_JOBS_DIR` / `config.jobs.dir` / `--jobs-dir`，排除 `config.jobs.exclude`、`.` 开头目录与 `runs/`）下的 `job.mjs` / `job.ts`：

```bash
fstack jobs list [--jobs-dir dir] [--json]
fstack jobs status [--jobs-dir dir] [--json]
fstack jobs run <name> [--jobs-dir dir] [--json]
fstack jobs sync [--unit-dir dir] [--jobs-dir dir] [--dry-run] [--no-activate] [--json]
fstack jobs disable <name> [--unit-dir dir] [--jobs-dir dir] [--dry-run] [--json]
fstack jobs enable <name> [--unit-dir dir] [--jobs-dir dir] [--dry-run] [--json]
fstack jobs remove <name> --yes [--unit-dir dir] [--jobs-dir dir] [--dry-run] [--json]
```

## 声明式对账与回收（`sync` / `disable` / `remove`）

- **`sync` 托管范围**：Linux 下 `root` 默认写入 `/etc/systemd/system`，非 `root` 默认写入 `~/.config/systemd/user`（可用 `--unit-dir` 覆盖；仅对带 `# Managed by fstack` 头或托管清单内的 unit 做对账）：
  - 全部启用中的 `fstack-job-<name>.service` 及对应 `.timer` / `-t<idx>.service`；
  - 若 `config.capabilities.events === true`，自动托管 `fstack-event-dispatch.{service,timer}`（每 60s 心跳消费事件）；
  - 若 `config.capabilities.session === true` 且配置了 `session.sync.sources`，自动托管 `fstack-sync-sessions.{service,timer}`；
  - 统一失败告警模板 `fstack-job-fail@.service`。
- **自动回收**：当 job 被删除、停用或移除触发器，或某项内置能力被关闭时，再次运行 `fstack jobs sync` 会自动 `systemctl stop` + `disable` 并清理多余的 unit 文件，同时忽略用户手写的无关 unit。
- **停用与删除分离**：`disable <name>` 仅创建 `.disabled` 标记并回收对应 systemd unit，保留脚本、`prompt.md` 与 `runs/` 历史；`remove <name> --yes` 会删除整个 job 目录并同步回收 systemd unit。

## 任务声明格式（`export default { ... }`）

- **基础字段**：`enabled`（默认 `true`）、`workdir`、`timeout`（默认 `30m`）、`report: 'stdout' | 'file'`、`deliver: 'wecom' | 'none'`、`onSuccess({ runId, runDir, jobDir, env, reportText })`。
- **执行器**：`command`（POSIX `sh -c` / Windows `cmd.exe`）或 `runner`（`driver: 'dsh' | 'agy'`，配合 `prompt` / `promptFile`（默认 `prompt.md`）、`mode`、`permissionMode`、`approvalPolicy`、`profile`、`bin`、`dshHome`）。
- **统一触发器（`triggers: [...]`）**：
  - `{ type: 'cron', cron: '0 12 * * *', timezone?, mode?, cooldown?, maxPerDay?, gate? }`
  - `{ type: 'every', every: '5m', bootDelay?, accuracy?, mode?, cooldown?, maxPerDay?, gate? }`
  - `{ type: 'event', event: 'bm.mutated', subject?, filter?, debounce?, cooldown?, maxPerDay?, mode?, ignoreSelf?, dedupeKey?, gate? }`
  - `cron` / `every` 若配置了 `gate` / `cooldown` / `maxPerDay` / `mode: 'single'`，由 timer 直接经 `_fire` 过漏斗与审计，无需额外 `-tick.service` 中转。
- **运行产物**：每次执行写入 `runs/<runId>/`（`output.log`、`report.md`、`event.json`），自动保留最近 10 次并追加 `WORKLOG.md`。
- **模块函数（`fstack/capabilities/jobs/jobs.mjs`）**：`loadJobs`、`execJob(name, opts)`、`fireJobTrigger(name, idx, opts)`、`syncJobUnits(opts)`、`setJobDisabled(name, bool, opts)`、`removeJob(name, opts)` 及底层 `MANAGED_HEADER`、`resolveJobsConfig`、`resolveDefaultUnitDir`、`cronToOnCalendar`、`composeJobPrompt`、`runSubprocess`、`rotateRuns`。

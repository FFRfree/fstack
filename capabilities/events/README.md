# Event Bus & Dispatch (`events`)

统一入口 `fstack events`（或 SDK `import { emitEvent, listEvents, dispatchEvents, pruneEvents } from 'fstack/capabilities/events/events.mjs'`），基于 `$FSTACK_HOME/data/events.db`（`FSTACK_EVENTS_DB` / `config.events.db_path`）提供持久化事件账本、4 级漏斗调度与 `evaluations` 审计：

```bash
fstack events emit <type> [--source s] [--subject sub] [--dedupe-key k] [--data json] [--json]
fstack events list [--limit 20] [--type t] [--json]
fstack events dispatch [--dry-run] [--job name] [--json]
fstack events prune [--before 7d|YYYY-MM-DD] [--type t] [--json]
```

- 全部子命令均支持 `--db <path>`。启用 `capabilities.events` 后，通过 `fstack jobs sync` 自动托管每 60s 消费一次的 `fstack-event-dispatch.timer`。
- **规则格式（`job.triggers[]` 中 `type: 'event'` 项）**：`event`（`.` 分段 `*`/`**` 通配）、`subject`（路径通配）、`filter(ev)`、`dedupeKey`、`ignoreSelf`（默认忽略 `job:<name>`）、`debounce`（`500ms`/`30s`/`2m`/`1h`/`7d`）、`cooldown`、`maxPerDay`（默认 `20`，按 `config.timezone` 或系统本地自然日计）、`mode: 'single'`、`gate({ event, batchedEvents, jobName, env, now })` 返回 `{ fire, reason, context }`。
- **漏斗阶段**：`collectMaturedBuckets`（匹配与 debounce 攒批）→ `evaluateBucket`（`cooldown` → `budget` → `lock` → `gate` → `exec` 并记录 `evaluations`）。
- **模块函数（`fstack/capabilities/events/events.mjs`）**：`emitEvent({ type, ... })`、`listEvents`、`dispatchEvents`、`pruneEvents` 及底层 `withDb`、`openDb`、`resolveDbPath`、`rowToEvent`、`parseDurationMs`、`computeRuleKey`、`startOfDayInTimeZone`、`collectMaturedBuckets`、`evaluateBucket`。

# `sessions.db` Schema & 查询口径

只读会话账本（SQLite + WAL + FTS5 trigram），由 `fstack session`（`capabilities/session/session.mjs`）经 Node 内置 `node:sqlite` 只读查询；SDK 通过深路径 `import { withSessionDb, searchSessions, ... } from 'fstack/capabilities/session/session.mjs'` 导入。

## 核心表

- `sources(id, kind, root, format_version, last_scan_at, meta_json)`：导入源（`dsh` / `antigravity`）。
- `source_sessions(id, source_id, native_id, parent_native_id, tenant, title, cwd, model, started_at, ended_at, turn_count, status, source_hash, first_seen_at, last_seen_at, meta_json)`：各源原生会话记录（`native_id` 即查询使用的会话 `id`）。
- `turns(id, source_session_id, seq, native_turn_id, ts, model, status, error_kind, translated_model, subscription, ms, ttft_ms, prompt_tokens, completion_tokens, cache_tokens, cache_write_tokens, request_hash, inherited_count, meta_json)`：单轮请求/响应。
- `messages(id, turn_id, seq, role, name, tool_call_id, origin, meta_json)`：协议消息（`role ∈ system|user|assistant|tool`）。
- `parts(id, message_id, idx, type, text, blob_hash, meta_json)`：消息分片（`text|reasoning|tool_call|tool_result|image|other`）。
- `parts_fts`：对 `parts.type = 'text'` 建的 `fts5(..., tokenize='trigram')` 虚表。
- `conversations` / `conversation_links` / `import_runs`：跨源链接与同步游标。

## 查询与导出口径

- **搜索**：所有词元 ≥ 3 字且仅查 `text` 时走 `parts_fts MATCH`（默认全历史，可加 `--since`/`--until` 限定）；任一词元 `< 3` 字、查 `tool_result`/`reasoning` 等非 `text` 分片或指定 `--slow` 时自动降级 `LIKE`（默认 90 天热窗，可传 `--all` 或 `--since` 覆盖）。`searchSessions` 同时匹配 `source_sessions.title` 并按会话聚合多条片段。
- **预算化回放与列表**：`list` / `projects` / `search` / `calls` / `grep` / `stats` 支持 `--project`（`cwd` 过滤，`*` 表示全部）与相对时间窗（`90m` / `36h` / `8d` / `2w` / `YYYY-MM-DD` 本地午夜）。`show` / `transcript` / `export` 支持 `native_id` 唯一前缀；`transcript` 默认 `budget=4000`、`detail=auto`（沿阶梯降级，合并连续只读查找为路径树，超限时从中间向两端丢弃并留锚点）。
- **工具行为分析**：`calls` 配对 `tool_call` 与 `tool_result`（支持工具名、参数/结果正则、错误过滤）；`grep` 支持跨 `user|assistant|thinking|args|result` 正则检索；`stats --by tool|day|model|tenant|project|session` 按维度聚合调用数与报错数。
- **导出**：`export <id>` 默认不截断单条消息正文，按 `--tools` / `--thinking` / `--full` 过滤轮次并在 Markdown 头部保留隐藏轮数提示；支持 `--jsonl` 或 SDK `{ format: 'jsonl' }`。
- **核心函数（`fstack/capabilities/session/session.mjs`）**：`withSessionDb`、`resolveSessionId`、`readConversation`、`renderTranscript`、`cleanMessageText`、`truncateMiddle`、`queryParts`、`queryTurns`、`queryCalls`、`grepParts`、`listProjects`、`buildFtsMatch`、`extractSnippet`。

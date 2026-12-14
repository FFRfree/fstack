# fstack

Skill-first 的个人工作栈运行时：把通用工程原则、诊断/审查剧本（Playbooks）以及零第三方依赖的 Node.js CLI / SDK 能力收进同一个仓库，而将本机状态、密钥与调度数据彻底隔离在 `$FSTACK_HOME`（默认 `~/.fstack/`）。

## 特性

- **零三方依赖**：仅依赖 Node.js（`>= 22.18.0`，内置 `node:sqlite`、`node:zlib`、`node:test`）。
- **状态与代码分离**：仓库内不存任何私钥与本机状态；所有能力均采用 **opt-in** 门控，未在 `$FSTACK_HOME/config.json` 中显式启用的能力不会触发外部调用。
- **CLI + SDK 双入口**：支持 `fstack <capability> ...` 子命令，也支持 `fstack run <file|->` / `fstack -e "<code>"` 以 ESM 门面及 `.atoms` 原子在单次执行中组合多步编排。
- **跨 Harness 软链**：`fstack doctor --fix` / `fstack link` 自动为 `.agents`、`.claude`、`.codex`、`.cursor`、`.gemini/config`、`.hermes` 等目录挂接软链，不覆盖已有实体。
- **声明式任务与事件调度**：`jobs` 与 `events` 统一基于 `triggers`（`cron` / `every` / `event`），`fstack jobs sync` 自动对账生成并回收 systemd timer/service（含 `event-dispatch` 与 `sync-sessions` 底座）。

## 快速开始

```bash
git clone <your-repo-url> ~/.agents/skills/fstack
node ~/.agents/skills/fstack/bin/fstack.mjs doctor --fix
```

`doctor --fix` 会完成以下初始化：
1. 创建 `~/.fstack/data/` 与最小配置 `~/.fstack/config.json`（所有可选能力默认关闭）。
2. 创建 `~/.local/bin/fstack` 软链。
3. 为本机检测到的 Agent harness 目录挂接 `fstack` 与 `expose_playbooks` 软链。

按需参考 [config.example.json](config.example.json) 在 `~/.fstack/config.json` 中开启需要的能力，并将密钥写入 `~/.fstack/.env`。

## 能力目录

| 能力 | CLI / 子路径 | 说明文档 |
|---|---|---|
| `bm` | `fstack bm` · `fstack/bm` | [capabilities/bm/README.md](capabilities/bm/README.md) |
| `session` | `fstack session` · `fstack/session` | [capabilities/session/README.md](capabilities/session/README.md) · [schema.md](capabilities/session/schema.md) |
| `web` | `fstack web` · `fstack/web` | [capabilities/web/README.md](capabilities/web/README.md) |
| `browser` | `fstack browser` · `fstack/browser` | [capabilities/browser/README.md](capabilities/browser/README.md) |
| `px0` | `fstack px0` · `fstack/px0` | [capabilities/px0/README.md](capabilities/px0/README.md) |
| `cpr` | `fstack cpr` · `fstack/cpr` | [capabilities/cpr/README.md](capabilities/cpr/README.md) |
| `dashboard` | `fstack dashboard` · `fstack/dashboard` | [capabilities/dashboard/README.md](capabilities/dashboard/README.md) |
| `jobs` | `fstack jobs` · `fstack/jobs` | [capabilities/jobs/README.md](capabilities/jobs/README.md) |
| `events` | `fstack events` · `fstack/events` | [capabilities/events/README.md](capabilities/events/README.md) |
| `paseo` | `fstack paseo` · `fstack/paseo` | [capabilities/paseo/README.md](capabilities/paseo/README.md) |
| `wecom` | `fstack wecom` · `fstack/wecom` | [capabilities/wecom/README.md](capabilities/wecom/README.md) |
| `ops` | `fstack doctor` · `fstack link` · `fstack/ops` | [capabilities/ops/README.md](capabilities/ops/README.md) |

## SDK 编排示例

```bash
fstack run - <<'EOF'
import { session, events } from 'fstack';

console.log(events.list({ limit: 5 }));
EOF
```

## 测试

```bash
npm test
```

## 设计备忘

- [有状态 Eval 与浏览器中继（Hold 备忘）](docs/stateful-eval-and-browser.md)

## 许可与致谢

- 主仓库采用 [MIT License](LICENSE)。
- 内置工程原则与部分剧本改编自上游开源项目，详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

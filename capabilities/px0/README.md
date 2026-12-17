# px0 代码审阅链接与 Workbench 管理

面向 Agent 与脚本的 `px0` Workbench 集成（CLI `fstack px0` 或 SDK 深路径 `fstack/capabilities/px0/px0.mjs` 的 `px0Url` / `px0Open` / `px0State` / `px0Stop`）：自动把本地目录、Git 仓库文件或具体行号登记到本机 `px0` Workbench，并生成可直接分享的审阅链接。

## 前置条件

1. 本机运行 `px0` Workbench（无末位目录参数启动，如 `px0 -host 127.0.0.1 -port 8423 -no-open -no-update -no-telemetry -no-agent -quiet`）。
2. 在 `$FSTACK_HOME/config.json` 中启用能力并配置地址：

```json
{
  "capabilities": { "px0": true },
  "px0": {
    "local_url": "http://127.0.0.1:8423",
    "public_url": "https://px0.example.com",
    "timeout_ms": 5000
  }
}
```

> 若未配置 `public_url`，默认回退输出 `local_url`。也支持环境变量 `FSTACK_PX0_LOCAL_URL`、`FSTACK_PX0_PUBLIC_URL`、`FSTACK_PX0_TIMEOUT_MS`。

## 核心命令

| 命令 | 用途 | 关键参数 |
|---|---|---|
| `fstack px0 url <path[:line]>` | 解析路径、自动归属 Git 仓库根、登记 Workbench 并输出直达 URL（可简写为 `fstack px0 <path[:line]>`） | `--line N`, `--exact`, `--json` |
| `fstack px0 open <dir\|pr-url>` | 打开目录或 GitHub/GitLab/Forgejo PR URL | `--clone <dir\|managed>`, `--json` |
| `fstack px0 ls` | 列出 Workbench 已登记工作区、运行状态与对应 URL | `--json` |
| `fstack px0 stop <id>` | 停止指定工作区子进程 | `--json` |

### 路径归属规则

- **默认（不加 `--exact`）**：若目标在 Git 仓库内，自动以 `git rev-parse --show-toplevel` 作为工作区根，并计算相对路径拼成 `?path=...&line=...`，确保打开后 Git 状态与 Diff 面板可用。
- **非 Git 目录或传入 `--exact`**：以目标目录本身（若是文件则以其父目录）作为工作区根。

## SDK 用法（`fstack run` / `fstack -e`）

```js
import { px0Url, px0State } from 'fstack/capabilities/px0/px0.mjs';

// 生成直达文件某行的审阅链接
const res = await px0Url('/path/to/repo/src/main.ts', { line: 42 });
console.log(res.url);

// 列出 Workbench 已登记工作区
const state = await px0State({});
console.log(state.items);
```

### 模块函数（`fstack/capabilities/px0/px0.mjs`）

- `px0Url(target, opts)`、`px0Open(target, opts)`、`px0State(opts)`、`px0Stop(id, opts)`
- 底层：`resolvePx0Config`、`parseTargetSpec`、`resolveWorkspaceTarget`、`buildPx0Url`、`requestWorkbench`、`runPx0Cli`

## 回归验证

每次修改本能力实现或 `SKILL.md` 路由提示后，运行确定性测试（`test/px0.test.mjs`、`test/px0-contract.test.mjs`）：

```bash
npm test
```

单 Skill Agent 黑盒评测（`px0-review-link`、`px0-dir-review`）见 [evals/blackbox/README.md](../../evals/blackbox/README.md)。

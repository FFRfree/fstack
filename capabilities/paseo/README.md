# Paseo 多 Agent 编排规程

通过 `fstack paseo`（CLI）或 `import { paseoRun, paseoFanOut, ... } from 'fstack/capabilities/paseo/paseo.mjs'` 统一调度本机或远端 Paseo Daemon，无需挂载 MCP server。

## Subagent 选路约定

通过 Paseo 派发 subagent 时，默认优先按任务复杂度在快档、均衡、重推理模型间路由（具体可用 provider 与模型以 `fstack paseo models <provider>` 输出为准）：

| 档位 | `provider/model` 示例 | 适用场景 |
|---|---|---|
| 轻量快档 | `<provider>/<fast-model>` | 批量只读扫描、摘要整理、简单测试/修改、省额度高频任务 |
| 均衡主力 | `<provider>/<balanced-model>` | 日常编码实现、多模态/视觉理解、常规独立子任务 |
| 重推理 | `<provider>/<reasoning-model>` | 复杂架构分析、疑难排障、高要求双视角审查 |

## CLI 常用命令

```bash
# 查看 daemon 状态与可用 provider / 模型
fstack paseo status
fstack paseo providers
fstack paseo models <provider>

# 拉起子 Agent 并等待结果（自动防呆：显式传了不同 --cwd 时自动配 --new-workspace local）
fstack paseo run --provider <provider>/<fast-model> --cwd /path/to/repo "只读检查 README"

# 在隔离 Git worktree 中拉起子 Agent（跑完自动归档）
fstack paseo run --provider <provider>/<balanced-model> --worktree --new-branch fix-bug --archive "修复测试"

# 异步派发 + 完成后自动唤醒当前父会话（需在 Paseo 托管会话内，读取 PASEO_AGENT_ID）
fstack paseo run --provider <provider>/<reasoning-model> --no-wait --notify-parent "后台深度审查架构"

# 多轮续聊 / 查日志 / 停止 / 归档
fstack paseo send <agent-id> "继续检查边界条件"
fstack paseo logs <agent-id> --tail 20 --filter text
fstack paseo archive <agent-id>
```

## `fstack run` 编排用法（并行扇出）

```bash
fstack run - <<'EOF'
import { paseoFanOut } from 'fstack/capabilities/paseo/paseo.mjs';

const results = await paseoFanOut([
  { title: '审架构', provider: '<provider>/<reasoning-model>', prompt: '只读审查 auth.ts' },
  { title: '审边界', provider: '<provider>/<balanced-model>', prompt: '只读检查 auth.ts 边界与测试' },
  { title: '扫调用点', provider: '<provider>/<fast-model>', prompt: '只读列出 auth.ts 全部调用点' },
], { cwd: process.cwd(), concurrency: 3, archive: true });

console.log(results.map((r) => ({ title: r.title, ok: r.ok, reply: r.reply })));
EOF
```

## 配置（`$FSTACK_HOME/config.json`）

```json
{
  "capabilities": { "paseo": true },
  "paseo": {
    "command": "paseo",
    "home": "",
    "host": "",
    "default_provider": "",
    "default_mode": "",
    "timeout_ms": 600000
  }
}
```

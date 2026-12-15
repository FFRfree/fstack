# px0 Skill-Discovery & CLI Evals

用于验证：
1. **Skill 路由契约**：`SKILL.md` 与 `capabilities/px0/README.md` 明确把“生成可点击的本机代码/改动网页链接”路由到 `fstack px0`。
2. **CLI 与 SDK 行为**：在隔离 `$FSTACK_HOME` + 临时 Git 仓库 + 本地 Mock Workbench 服务下，验证 `file:line`、仓库内子目录、非 Git `--exact` 与 `import { px0Url } from 'fstack/capabilities/px0/px0.mjs'` 深路径均能精确生成 URL。
3. **黑盒单 Skill Agent 评测**：通过 `omp --skills=fstack --no-session --no-lsp --tools=read,bash --mode=json`，确保仅加载 `fstack` 一个 Skill 且提示词**不提及 `px0`** 时，Agent 能主动发现并执行 `fstack px0` 把目标链接吐给用户。

## 运行命令

```bash
# 运行完整 px0 Evals（含真实单 Skill Agent 黑盒评测）
npm run eval:px0

# 仅跑无 LLM 离线用例（适合无模型环境的 CI）
node evals/px0/run-px0-evals.mjs --no-agent

# 单跑指定用例 / 附带本机线上 px0 冒烟 / JSON 输出
node evals/px0/run-px0-evals.mjs --case agent-file-line --json
node evals/px0/run-px0-evals.mjs --live
```

## 用例清单

| 用例 | 类型 | 校验重点 |
|---|---|---|
| `skill-contract` | 静态契约 | `SKILL.md` 索引与习惯说明包含 `fstack px0` 路由；`capabilities/px0/README.md` 文档完整 |
| `cli-and-sdk` | 确定性端到端 | `fstack px0 <file:line>`、`subdir`、`--exact`、`import { px0Url } from 'fstack/capabilities/px0/px0.mjs'` |
| `agent-file-line` | 黑盒 Agent | 仅加载 `fstack`，不提 `px0` 让其返回改动文件第 8 行链接，校验工具轨迹、Mock `/api/wb/open` 与最终 URL |
| `agent-dir-review` | 黑盒 Agent | 仅加载 `fstack`，不提 `px0` 让其返回项目目录审阅链接，校验工具轨迹、Mock `/api/wb/open` 与最终 URL |
| `live-smoke` | 可选线上冒烟 | `--live` 时检查本机线上 `px0` Workbench (`fstack px0 ls --json`) |

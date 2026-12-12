---
name: forge-my-stack
description: Design heuristics for building a personal, portable, terminal-first tool stack for AI agents. Use when wrapping local services, scripts, or data into CLI commands and importable functions, deciding between CLI and MCP, separating code from machine state, or reducing agent context cost.
---

# Forge my stack

把个人工具做成本地 CLI 命令和可导入的 JavaScript 函数，让 AI agent 在终端里直接调用。这份文档列出一组设计问题与约束，用来评估接口与目录取舍。

## CLI 命令与可编程函数

Agent 已经具备 shell 和代码运行时。接入新能力前，先考虑命令行与脚本组合，再评估是否需要 MCP server 或后台常驻进程。

- 高频单步操作做成直接的 CLI 子命令，例如 `tool <capability> <action>`。
- 提供 `tool run` 和 `tool -e` 执行多步筛选与循环脚本。Agent 在一次终端调用里完成处理，只向标准输出打印最终结果。
- 仅在需要服务端主动推送、维持长连接或挂载宿主机界面时，再使用 MCP server 或后台守护进程。
- 封装一项能力时导出两层接口。顶层函数带安全默认值，覆盖常见调用；底层函数挂在不可枚举的 `.atoms` 属性或子路径导出例如 `pkg/session` 下，供复杂脚本组合而不污染 `Object.keys()`。
- 优先使用运行时内置模块，例如 Node 的 `node:sqlite` 和 `node:http`，避免引入第三方运行时依赖。
- `--help` 必须输出用户和 Agent 可直接执行的命令，不要输出仓库内部脚本路径。报错信息必须写明缺失的配置项、非法参数或具体的修复命令。

## 上下文成本

按占用多少上下文 token 和需要几轮对话来评估每个接口。

- 主 `SKILL.md` 只保留能力索引表和核心约束。Schema 说明、长示例和专项流程拆到独立文件，由 Agent 按需读取。
- 目录职责保持清楚，主入口、能力实现、工程原则与剧本各自归位，借鉴或改写外部规范时保留来源链接。
- 默认隐藏高噪字段。除非调用方传入 `--full`、`--tools` 或 `--all`，否则默认省略推理过程、原始工具返回和全量历史。
- 列表和搜索命令默认设置数量上限或时间窗口，防止单次调用向标准输出写入数兆文本。
- 把重复出现的使用规范写进参数校验、事件钩子或 `doctor` 检查命令，不要靠不断加长提示词约束。

## 代码与本机状态分离

把所有机器相关状态收敛到统一的 `$STACK_HOME` 目录，保持仓库本身可跨机复用。

- 仓库内只放干净的配置示例模板，不保留本机绝对路径、密钥或业务数据。`config.json`、`.env`、SQLite 数据库和日志统一放在 `$STACK_HOME` 下。
- 在 `config.json` 中为每项能力提供开关。命令和 `doctor` 遇到已禁用的能力时直接跳过，不报失败。
- 支持 `$STACK_HOME/local/` 本地覆盖目录，允许在不修改上游仓库代码的情况下替换单机脚本。
- 模块导出表例如 `package.json` 中的 `exports` 只维护一份，常规 `import` 与 `run` 模块解析器共用同一份映射。

## 多客户端分发与自愈

让同一份仓库代码在多个 AI 客户端之间共享，不复制文件。

- 检测本机已安装的 AI 客户端技能目录并建立软链。遇到非软链的同名目录时保留原目录并报冲突，不自动覆盖。
- 判断脚本是否作为 CLI 主入口直接运行时，使用 `fs.realpathSync` 比对真实路径，避免通过 `~/.local/bin` 软链调用时判断失效。
- 默认只向各客户端暴露主入口技能。其余子技能仅在 `config.json` 显式列出时才创建软链。
- 提供幂等的 `doctor --fix` 命令，按顺序补齐 `$STACK_HOME` 缺失目录、生成最小 `config.json`、修复软链并检查已启用的能力。

## 约束与边界

- 先做出第一个真实可用的能力，再抽取公共的 `env`、CLI 分发器和统一入口模块。第二个能力有复用需求时再合并公共代码。
- 没有其他脚本组合调用的内部辅助函数，保持内聚即可，不要为了凑 `.atoms` 强行拆出单调用者包装。
- 仅在当前机器成立的临时绕过或路径映射，放进 `$STACK_HOME/local/` 或 `config.json`，不提交回主仓库。
- 改动代码后跑通测试套件，并用隔离的临时 `$STACK_HOME` 目录实际运行命令、验证报错输出。

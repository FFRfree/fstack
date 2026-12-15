# fstack × omp eval kernel 评测

`node evals/omp/run-omp-evals.mjs`（`npm run eval:omp`）验证 fstack 在 omp 有状态 eval kernel 宿主内的机制契约。

## 机制背景

omp eval kernel 的运行点不在 fstack 包内，且 omp 扩展 API 无 prelude 注入口。fstack 的适配原则是**零机器全局状态**（不在 `/` 或 `$HOME` 下创建 node_modules 注册位）：

- **kernel 侧**：eval JS cell / `%load` 脚本用 file:// 绝对路径直达活仓库（`await import('file:///root/.agents/skills/fstack/capabilities/<能力>/<模块>.mjs')`），任意 cwd、任意运行时可用。
- **CLI 侧**：`fstack run` / `fstack -e` 内用裸深路径 `fstack/capabilities/...`（`bin/fstack.mjs` `resolveFstackSpecifier` hook 解析）。
- **包面**：package.json exports 仅 `./capabilities/*` 通配，无 `.` 出口（`import 'fstack'` 裸名报错是设计使然）；capability 模块一等函数即 SDK（对象参数、自开资源），返回 Promise 必须 await（session 经 `withSessionDb` 同步取数）。

## 用例矩阵

| 用例 | 类型 | 验证 |
|---|---|---|
| skill-contract | 离线 | SKILL.md 保留 omp 适配段（file:// kernel import 形态、CLI 深路径 hook、宿主原生优先、回归命令）|
| cli-and-sdk | 离线 | 任意 cwd `fstack -e` self-reference 经 hook 解析深路径模块；file:// 模块 import 从无关 cwd 解析到活仓库（REPO_ROOT 指纹一致）；probe 脚本 awaited 调用命中种子库（session `withSessionDb + listSessions/searchSessions`、bm `bmSearch`）|
| file-resolution | 离线 | package.json exports 仅 `./capabilities/*` 通配且根 barrel 已删；file:// import 从无关 cwd 解析（零全局注册）；`fstack -e` 裸深路径任意 cwd 经 hook 解析 |
| agent-sdk-in-eval | 黑盒 agent | 仅给 `--skills=fstack --tools=eval,read`：agent 在 eval 内按 SKILL 指引用 file:// 组合模块 API，零失败 cell、零 bash 兜底、终答正确、cwd 零残留 |
| live-smoke（`--live`）| 离线 + 真实 `$FSTACK_HOME` | file:// 模块 API 对真实数据可用 |

## 运行

```bash
npm run eval:omp                                          # 全部（含黑盒 agent，需 omp）
node evals/omp/run-omp-evals.mjs --no-agent                # 仅离线用例
node evals/omp/run-omp-evals.mjs --case agent-sdk-in-eval # 单跑黑盒
node evals/omp/run-omp-evals.mjs --live                   # 追加 live-smoke
```

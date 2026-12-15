# omp 宿主适配（eval kernel 机制层）

不靠提示词教 agent 特殊姿势，而是用机制让「最自然的写法」直接成立。原则：**零机器全局状态**——不在 `/` 或 `$HOME` 下创建任何 node_modules 注册位。

1. **file:// kernel 契约**：eval JS cell / `%load` 脚本里直接 `await import('file:///root/.agents/skills/fstack/capabilities/<能力>/<模块>.mjs')`——绝对路径直达活仓库，任意 cwd、任意 kernel 运行时（Bun/Node）可用，与模块解析链无关。
2. **CLI 深路径 hook**（`bin/fstack.mjs` `resolveFstackSpecifier`）：`fstack run` / `fstack -e` 内可用裸深路径 `fstack/capabilities/<能力>/<模块>.mjs`，任意 cwd 解析到仓库真实文件。
3. **包面收敛**：package.json `exports` 只保留 `{"./capabilities/*": "./capabilities/*"}` 通配，无根级 barrel / shim / 命名出口（omp kernel 对「命名 exports + 子目录目标」报 `Cannot find package` 的 bug 从此与 fstack 无关，仍已报告 omp）；裸包名 `fstack` 可解析但 `import 'fstack'` 因无 `.` 出口报错——设计使然，不是 bug。

## 已知限制（记档）

- omp eval kernel 的 ESM 模块缓存按解析后路径缓存：仓库代码升级后需 cell `reset` 重新加载——omp 内核行为，对所有依赖一致。

## 验证

```bash
npm test                                      # 包面不变量（exports 仅通配、零注册回归）
npm run eval:omp                              # file-resolution + 黑盒 agent-sdk-in-eval
node evals/omp/run-omp-evals.mjs --case agent-sdk-in-eval   # 黑盒单跑
```

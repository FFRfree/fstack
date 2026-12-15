# Basic Memory (`bm`) 记忆规程

统一通过 `fstack bm`（或 SDK `import { bmSearch, bmRead, ... } from 'fstack/capabilities/bm/bm.mjs'`）调用，自动注入本机 `bm.config_dir`、域映射并发送 `bm.mutated` 事件触发复盘闭环（**禁止**写操作绕过 `fstack bm` 直接调原生 `bm`，否则不会发射 `bm.mutated` 事件）：

1. **先查后写**：涉及本机基础设施、既有项目或历史排障前，先 `fstack bm search "<关键词>" --mode title`（或 `bmSearch({ query, mode: 'title' })`；精确查重优先用 `title` / `permalink` 模式以避开向量语义噪声），命中再 `fstack bm read <ref>`。
2. **folder 约定**：`ops`（基础设施与排障，含 `ops/friction`）、`decisions`（架构决策）、`notes`（项目与主题知识）。
3. **写前查重、追加用 edit/observe**：已有条目不覆盖，用 `fstack bm edit <ref> --op append --content "..."` 或 `fstack bm observe <ref> "<观察>"`。
4. **friction 收集**：遇到工具、技能或流程明显缺陷时，记入 `ops/friction`：
   ```bash
   fstack bm observe ops/friction "YYYY-MM-DD [对象] 现象→期望（关键命令/报错）"
   ```
5. **写入纪律**：一条 = 一个干净可复用的结论（现象→原因→修法/理由）；能从代码直接查到的不写；不写时序流水账。
6. **函数下钻**：需要跳过事件发射或直跑 CLI 时，可从 `fstack/capabilities/bm/bm.mjs` 导入 `bmWrite({ ... }, { emitEvent: false })`、`runBmCli`、`appendSectionLine`、`sectionBody`。

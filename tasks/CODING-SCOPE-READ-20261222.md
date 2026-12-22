# 从报错行读到它所在的函数

当错误报告指向 `shipping.cjs` 第 55 行时，修复可能同时依赖函数签名和返回语句。以往可以先按名称调用 `symbol_search`，拿到 `declarationRange` 再读。如果已经知道行号，可以在一次授权读取中完成定位。

```json
{"path":"shipping.cjs","scopeLine":55,"versioned":true}
```

`scope` 给出包含目标行的最内层受支持声明，`parents` 从近到远列出最多四个外层声明。每项含语法节点类型、起止行，以及可提取的简短标识符。行号从 1 开始，两端都包含在内。返回值最外层的 `startLine`、`endLine` 对应实际返回的 `content`。源码保留这些行之间的原始换行符。

- 一次只读一个文件。该模式只与 `versioned`、`maxBytes` 搭配。省略 `scopeLine` 时仍可按原方式整读、分页、读多个范围或查找文本锚点。
- 识别 JS、TS、JSX、TSX、Python、Rust、Go 中的常见函数、方法和类型。Python 装饰器和 JS 导出行计入相应声明。赋给变量或属性的箭头函数可以单独定位，传给 `map` 的匿名回调仍留在外层函数中。这里使用语法树，不做跨文件类型推断。
- 文件须为允许搜索的工作区普通文件，至多 256 KiB、8192 行，编码为有效 UTF-8 且不含 NUL。沿用文本锚点的路径限制和读取前后的复核。遇到语法错误、同行并列声明无法区分、行号越界或没有匹配声明时，工具明确失败。可以按需改用 `offset` 和 `limit` 查阅原文。
- 默认正文上限为 50 KiB、2000 行。先保留指定行，再轮流向前、向后加入相邻完整行。若 `truncated` 为真，按 `omittedRanges` 指出的缺失范围拆分续读。单行超过字节预算时需要提高预算或改用分页预览。
- 编辑前请求 `versioned=true`。摘要来自同一文件描述符读取的全部原始字节。先核对相关上下文，再把 `sha256` 交给 `edit_file.expectedSha256`。读取、编辑和验收各自走原有权限与验证流程。

## 源码对照

| 查阅的实现 | 采用的做法 |
| --- | --- |
| [Aider 的诊断处理](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/linter.py#L234-L254) 与 [grep-ast 的父作用域](https://github.com/Aider-AI/grep-ast/blob/9a2c49b00852d012dc97850a3c0b3248f15bd043/grep_ast/grep_ast.py#L244-L289) | 从目标行寻找包含它的声明，并给出外层结构，避免凭邻近几行猜函数名。 |
| [Gemini CLI 的截断处理](https://github.com/google-gemini/gemini-cli/blob/153967b395520a79fb9c1839eaa47c0fb73764c0/packages/core/src/tools/read-file.ts#L178-L191) | 明示已返回范围与续读位置。在以目标行为中心的窗口中，缺失部分可能位于两端。 |
| [VS Code Copilot Chat 的范围校验](https://github.com/microsoft/vscode-copilot-chat/blob/5863f5a7088958050792b5dccbe8b46c6e13eccc/src/extension/tools/node/readFileTool.tsx#L89-L112) 和 [Continue 的行号约定](https://github.com/continuedev/continue/blob/5522c6f44ca0ac3528b37244818fbfa39b5af470/core/tools/implementations/readFileRange.ts#L16-L60) | 检查越界并统一外部行号，从语法树转换为可直接续读的范围。 |

## 离线对照

基线为 `f31763a3e0967dbb86be1fa595ca26d593a3b45f`。在两个检出目录分别运行 `pnpm typecheck` 后，在新版目录执行以下命令。

```sh
pnpm exec vitest run packages/tools/src/read-window-early-stop.test.ts packages/harness/src/scope-read-coding.integration.test.ts
node scripts/research/syntax-declaration-ranges.mjs /path/to/compiled-baseline --scope-line
```

真实 CLI 连接本机脚本化模型服务。两边都知道函数名，有诊断的位置还提供同一行号。脚本只在明确获得行号且工具声明支持时才用新参数。其他情况先按名称检索，再按版本读取。两边都执行带版本的严格编辑、同一条价格检查和最终验收。项目检查覆盖 50 个州和一个未知地区、三个订单金额及两种配送方式。

| 场景 | 模型请求次数，基线 → 新版 | 读到的源码字节，基线 → 新版 |
| --- | --- | --- |
| 第 55 行，跨多行的函数 | 5 → 4 | 888 → 888 |
| 第 54 行，单行函数 | 5 → 4 | 253 → 100 |
| 未给行号，对照组 | 5 → 5 | 888 → 888 |

每组两边的最终文件摘要、审批次数和验收等级一致。结果只衡量这套指定策略，无法据此推断真实模型的选用率、费用或任务通过率。

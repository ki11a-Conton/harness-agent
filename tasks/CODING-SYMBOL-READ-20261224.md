# 知道名称时一次读到声明

已知文件和函数名时，`read_file` 可以直接读出声明、行号和同一份文件的版本。例如要检查 Web 工作区读取工具的实现，可以请求

```json
{"path":"apps/web/src/deepseek/files.ts","scopeSymbol":"workspaceReadTool.execute","versioned":true}
```

基线 `51ff7294` 的这个文件有两个名为 `execute` 的方法。只传 `execute` 会提示第 114、225 行。加上对象名可以选中第一个方法。核对正文后，可以把 `sha256` 交给 `edit_file.expectedSha256`。如果只知道行号，仍用 `scopeLine`。不知道文件位置时，先用 `symbol_search` 或 `grep_search` 缩小范围。

## 借鉴的实现

| 开源项目 | 用在 Harness Agent 的做法 |
| --- | --- |
| [Serena 的 FindSymbolTool](https://github.com/oraios/serena/blob/3e3504ad4398976d1a3ba84a73edce36cb31ab0f/src/serena/tools/symbol_tools.py#L73-L143) | 按名称或连续的父级名称后缀选择符号，一次取得正文。这里用点号分段，范围限于单一文件。 |
| [Aider 的语法标签](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/repomap.py#L303-L328) | 用语法树区分定义和引用，排除注释、同名字符串和调用。 |
| [Continue 的范围读取](https://github.com/continuedev/continue/blob/5522c6f44ca0ac3528b37244818fbfa39b5af470/core/tools/implementations/readFileRange.ts#L32-L69) | 先校验路径，在工具边界统一使用从 1 开始的行号，包含首尾行。 |
| [VS Code Copilot Chat 的读取上限](https://github.com/microsoft/vscode-copilot-chat/blob/5863f5a7088958050792b5dccbe8b46c6e13eccc/src/extension/tools/node/readFileTool.tsx#L86-L112) | 保留单次输出预算和明确的续读提示。 |

## 边界

- 区分大小写，接受 1 到 4 段标识符，每段最多 80 个 UTF-16 码元。支持单名、`Rates.quote`、`tools.nested.run` 等连续后缀。不能传通配符或跳过中间一级。JS 和 TS 的对象字面量绑定、简单成员赋值可用于限定方法。匿名对象阻止跨层猜测。
- 沿用 `scopeLine` 支持的 JS、TS、JSX、TSX、Python、Rust 和 Go 语法声明。只分析文件内的语法嵌套。没有跨文件类型推断或运行时绑定解析。Go 方法的接收者不属于语法父级，可用方法名或行号。
- 必须唯一匹配。多处定义会拒绝返回正文和散列，最多提示 8 个起始行。限定名仍有歧义时用 `scopeLine` 或 `ranges` 核对候选。缺失、语法错误、超过解析预算时也明确失败。
- 只与 `path`、`versioned`、`maxBytes` 搭配。限可搜索的工作区普通文件，最多 256 KiB、8192 行。权限、沙箱、取消、忽略规则和返回前的文件版本检查沿用现有读取流程。
- 结果中 `scopeSymbol` 是查询名，`scopeLine` 是声明的起始行，`scope` 是完整声明范围，`parents` 只列外层声明。实际返回的 `content` 从声明首行开始，默认最多 50 KiB、2000 行。同一行的其他内容也会保留。截断后按 `omittedRanges` 续读，编辑前应确认版本一致。

## 对照实验

分别编译基线 `51ff7294` 和当前代码，在当前仓库运行

```sh
node scripts/research/syntax-declaration-ranges.mjs /path/to/compiled-baseline --scope-symbol
```

脚本用相同的离线模型策略调用两份真实 CLI，根据工具实际公布的参数选择读取方法。两组已知名称的价格修复都应少一次搜索和一次模型请求。已知诊断行的对照组仍应使用 `scopeLine`。所有用例须有相同的原始版本、审批次数和最终文件，保留原验证脚本并取得 `verified_complete`。该实验衡量工具往返次数和传输字节，无法据此推断线上模型的成功率或费用。

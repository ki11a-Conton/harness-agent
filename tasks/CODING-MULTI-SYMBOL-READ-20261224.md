# 在同一文件版本中读取多个声明

检查两个相关函数时，分开读取可能得到两个版本。知道文件名和声明名后，可以用一次 `read_file` 同时读取它们。比如要核对工作区目录的读取与创建，可以请求

```json
{
  "path": "apps/web/src/deepseek/files.ts",
  "scopeSymbols": ["workspaceMkdirTool.execute", "workspaceReadTool.execute"],
  "versioned": true
}
```

返回值里的 `scopes` 按请求顺序列出 `symbol`、`kind`、`startLine` 和 `endLine`。正文放在按源码顺序排列的 `ranges` 中。上例中，读取工具在源码里排在创建工具之前，因此第一个请求对应第二段正文。用行号判断包含关系，避免按数组下标配对。行号从 1 开始，包含首尾行。

- 使用 2 到 8 个不同的名称。语法和语言支持沿用 [单个声明读取](CODING-SYMBOL-READ-20261224.md)。只允许配合 `path`、`versioned`、`maxBytes`。不知道文件位置时先用 `symbol_search`。
- 正文按整行返回，重叠行只保留一份。若同时请求一个类和其中的方法，两个声明都有位置，正文只有一段。同一行中的其他内容也会保留。
- 单次请求只打开一个可搜索的工作区文件，只解析一次语法树。源码最多 256 KiB、8192 行。合并后的正文最多 2000 行，默认 50 KiB。超过预算时拆分请求，或改用 `scopeSymbol` 查看单个声明及其省略范围。
- 任一名称缺失、重名或超出预算，整批不返回正文和摘要。定位失败会指出从 0 开始的请求下标，每个重名项最多给出 8 个候选起始行。用限定名重试，或按 `scopeLine` 核对。
- 编辑前使用 `versioned=true`。返回的 `sha256` 覆盖同一文件的所有原始字节，包括未显示的行。将它用于 `edit_file.expectedSha256`，再通过 `edits` 一次提交多处精确替换。版本冲突时重新读取并核对所有目标。读取本身不执行写入，也不会自动重试。

## 来源与取舍

| 查阅的项目 | 在这里的用法 |
| --- | --- |
| [Gemini CLI 的批量读取](https://github.com/google-gemini/gemini-cli/blob/65067659da4db7a7f354379b7aa118b3cf2b749a/packages/core/src/tools/read-many-files.ts#L235-L338) | 借鉴集中收集目标、去重和稳定排序。限定在同一文件，沿用原有的授权与版本校验。 |
| [Serena 的符号定位](https://github.com/oraios/serena/blob/4ae5e870e05804d7c05f296f199848061670bbcf/src/serena/tools/symbol_tools.py#L95-L129) | 用连续的名称后缀限定每一个目标。 |
| [pi 的行区间分组](https://github.com/badlogic/pi-mono/blob/a6f957f279b5ae6285b0e72070719d962ba17c20/packages/coding-agent/src/core/tools/edit-diff.ts#L176-L202) | 按原文位置合并重叠的行，继续使用本仓库的范围合并函数。 |
| [Roo Code 的读取结果](https://github.com/RooCodeInc/Roo-Code/blob/b867ec9145750d0ae1ff7f02d35406e9bf2a0b16/src/core/tools/ReadFileTool.ts#L286-L301) | 标出实际覆盖的范围。批量模式要求所有目标完整返回，预算不足时明确失败。 |

## 配对验证

先编译基线 `2cfe27ca` 和当前代码，在当前仓库运行

```sh
node scripts/research/syntax-declaration-ranges.mjs /path/to/compiled-baseline --scope-symbols
```

同一离线策略通过本地模型接口驱动真实 CLI。分别修改单行和多行的两种运费函数，另用只改一个函数的任务作对照。核对返回的源码区间、字节数、文件版本、最终文件、审批次数、验收脚本和 `verified_complete`。该实验比较工具调用和请求体大小，未测线上模型费用或成功率。

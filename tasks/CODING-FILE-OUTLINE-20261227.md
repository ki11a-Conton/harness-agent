# 在单个文件内按源码顺序查看定义

基线为 `590d1707ee44f05d93b6314651e8abfe831994ab`。原有 `symbol_search` 需要先知道符号名。只知道文件路径、又需要语法确认时，调用方往往要先用文本搜索推测候选名。注释中的示例也会占用这次检索的结果空间。

## 来源与取舍

- [Serena 的 GetSymbolsOverviewTool](https://github.com/oraios/serena/blob/4ae5e870e05804d7c05f296f199848061670bbcf/src/serena/tools/symbol_tools.py#L45-L70) 支持从文件路径获得紧凑的符号概览。这里提供扁平的定义清单，保留局部绑定和同名条目，没有按深度构造符号树。
- [OpenCode 的 documentSymbol](https://github.com/anomalyco/opencode/blob/c618499abc63a8f3006ab640c698e45b1e77ccf8/packages/opencode/src/tool/lsp.ts#L49-L77) 把单文档操作与工作区搜索区分开。Harness 的大纲只接受一个文件作为检索范围，沿用已有的只读工具权限检查。
- [Cline 的 Tree-sitter 定义提取](https://github.com/cline/cline/blob/82be7c4ed5f79e0a29e541061940079eb4818a5a/src/services/tree-sitter/index.ts#L132-L170) 按源码位置组织定义。这里复用已有解析器的源码顺序，省略源码片段、导入与引用。文件路径和版本每次只返回一份。

## 调用及边界

`symbol_search` 的新模式可以这样调用。

```json
{"mode":"outline","path":"packages/tools/src/read-ranges.ts","maxResults":80}
```

在基线对应文件中，`readRangesFromHandle` 的 `declarationRange` 为第 23 至 75 行。把这个范围交给 `read_file`。

```json
{"path":"packages/tools/src/read-ranges.ts","versioned":true,"ranges":[{"startLine":23,"endLine":75}]}
```

- `line` 和 UTF-16 `column` 从 1 开始。仅在能确定多行声明的范围时才提供 `declarationRange`，包含首尾行。若回读的 `sha256` 与大纲不同，应重新定位。编辑仍要基于版本化读取，随后独立验证。
- 单文件上限 512 KiB。沿用原有的语法标签、文件快照、忽略规则、链接限制与取消信号。目录不会触发枚举。默认最多 200 条，`maxResults` 范围为 1 至 5000，响应仍受 64 KiB 上限约束。超限仅截去完整条目。
- `definitionsObserved` 统计本次索引识别的定义数。`complete` 仅覆盖语法标签和返回条目，不能据此推断语言级绑定。解析错误或预算耗尽可能得到部分结果。文件不可用时 `filesIndexed=0` 且 `complete=false`，成功解析且无定义的文件可以返回 `filesIndexed=1` 和空清单。
- 工具仍使用单个对象的 JSON Schema。为支持不带名字的请求，提供给模型的 `symbol` 属性变成可选项。工具校验仍要求其他模式提供非空 `symbol`。大纲模式要求 `path` 并拒绝 `symbol`、`role` 和 `nameMatch`。可选的本地 JS/TS 定义跳转保持原开关。
- 真实仓库回读还覆盖了 `syntax-index.ts`、`navigation-tools.ts` 和 `create-harness.ts`。对最后一个文件，Tree-sitter 报告解析错误，保留 `createHarness` 在第 232 行的定位并标记不完整。按起始行读取 5 行后，名称和版本均匹配。此时不会猜测结束行。

## 对照验收

分别用 `pnpm typecheck` 编译基线和候选，然后从候选工作区运行以下命令。

```sh
pnpm exec vitest run packages/tools/src/syntax-outline.regressions.test.ts
node scripts/research/syntax-outline.mjs /path/to/compiled-baseline
```

新增用例在基线为 10 项失败、2 项通过，候选 12 项全部通过。对照使用编译后的真实 CLI 和本地脚本化 SSE 服务，要求先拿到语法声明证据，再按范围读取、严格编辑并执行独立检查。未知名场景中，旧策略用 grep 提取候选名，再查语法定义。新策略直接请求单文件定义。已知名时，两边都按名字查找。

| 场景 | 服务请求数 | 工具调用数 | 定位回执字节 | 允许次数 |
| --- | --- | --- | --- | --- |
| 未知名，注释包含重复示例 | 5 → 4 | 4 → 3 | 1988 → 381 | 2 → 2 |
| 已知名 | 4 → 4 | 3 → 3 | 527 → 527 | 2 → 2 |
| 未知名，拒绝修改与验证 | 7 → 6 | 4 → 3 | 1988 → 381 | 0 → 0 |

允许时两侧的原始和最终文件哈希一致，验证脚本只记录一次成功。拒绝时两侧都以非零状态退出，文件不变且无验证标记。定位回执仅统计发现阶段传给服务的工具结果。序列化的 `symbol_search` 工具定义从 1605 增至 1767 字节。没有测量付费模型效果、总 token 消耗或通用任务成功率。

# 按声明范围读取代码

`symbol_search` 的 `mode:"syntax"` 原本只给出标识符的位置。比如基线里的 `readRangesFromHandle`，标识符从第 23 行开始，也在第 23 行结束；函数要到第 75 行才结束。只读一页可能漏掉返回逻辑，多读又会带进相邻函数。

## 做什么

借鉴 OpenCode 的 [DocumentSymbol 同时保存 range 和 selectionRange](https://github.com/anomalyco/opencode/blob/c618499abc63a8f3006ab640c698e45b1e77ccf8/packages/opencode/src/lsp/lsp.ts#L41-L48)，以及 [documentSymbol 工具入口](https://github.com/anomalyco/opencode/blob/c618499abc63a8f3006ab640c698e45b1e77ccf8/packages/opencode/src/tool/lsp.ts#L87-L93)。Harness 不启动语言服务器。原来的 `line`、`endLine` 和 `column` 仍定位标识符，另用可选的 `declarationRange` 表示声明节点所跨的行。

## 怎么用

在已选文件或目录中按名字做语法检索。如果范围合适，把命中里的 `declarationRange` 放入同一文件的 `read_file.ranges`，从 1 开始，含首尾两行：

```json
{"path":"packages/tools/src/read-ranges.ts","ranges":[{"startLine":23,"endLine":75}],"versioned":true}
```

先核对读取的 `sha256` 与检索结果一致，再检查上下文并用读取版本做条件编辑。版本不同就重新定位。范围很大时可先分页。以上是两次独立授权的工具调用，不会自动读取、执行或编辑。

- 范围来自原有 Tree-sitter 遍历，仅对没有解析错误、名字直接绑定在多行声明节点上的命中提供。它不是语义解析，也不保证包含装饰器、外层导出语句或前置注释。整行读取可能带上同一行的其他内容。
- 不给调用点、单行定义或间接解构绑定猜范围。若附加范围会触发 64 KiB 输出上限，先去掉范围再按原规则裁剪，不挤掉本可显示的命中。不改变搜索范围、命中排名、标识符位置、忽略规则和校验机制。

## 怎么验收

基线 `ae41af229358086a8658a839be0e08af61c7bab1`。在两份工作树分别运行 `pnpm typecheck`。在候选树运行 `node scripts/research/syntax-declaration-ranges.mjs <基线工作树>`。

1. 实际源码抽查：在基线的 `packages/tools/src` 下对相应文件做语法检索，按候选范围带版本读取。核对首尾行及散列：`read-ranges.ts` 的 `readRangesFromHandle` 为 23–75，`read-window.ts` 的 `readWindowFromHandle` 为 133–221，`relevant-code-map.ts` 的 `buildRelevantCodeMap` 为 40–144。基线的 `endLine` 分别为 23、133、40，候选保留这些值。
2. 离线配对：真实 CLI 接本地脚本化 SSE。普通配送订单满 100 美元时免基础费，保留地区附加费和快递价格。两边执行同一策略：有声明范围就按范围读，否则从函数名开始分页直到读到结束行。依据实际读到的参数和返回式做一次严格的带版本编辑，执行同一 Node 检查及最终验证。覆盖 50 个州和未知地区、阈值前后及恰好达标，共 306 个断言。六次运行均为 `verified_complete`，每次三次审批，各组两边文件逐字节一致。

| 场景 | 工具调用 | 模拟模型请求 | 检索和读取结果合计字节 |
| --- | --- | --- | --- |
| 55 行函数，未知长度时每页 40 行 | 5 → 4 | 6 → 5 | 2839 → 2052 |
| 同一函数，未知长度时每页 128 行 | 4 → 4 | 5 → 5 | 3180 → 2052 |
| 单行函数对照 | 4 → 4 | 5 → 5 | 1241 → 1241 |

字节数为本次 Linux 环境中送达本地服务的检索及读取工具消息正文的 UTF-8 大小，含路径，非总请求大小或 token 数。此对照只说明已知范围能减少特定补读或无关代码，不能证明真实模型完成率提高。回归见 [syntax-navigation.regressions.test.ts](../packages/tools/src/syntax-navigation.regressions.test.ts)。

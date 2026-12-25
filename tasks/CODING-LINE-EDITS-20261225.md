# 用一次版本化读取修改同一文件的多个行段

当两个函数都要移除长代码块时，把旧代码完整抄进 `edits` 容易遗漏缩进，且会在接下来的模型请求中重复传输。已从同一个文件版本看过完整目标行时，`edit_file` 可以用 `lineEdits` 一次提交多段整行修改。局部表达式仍适合用 `edits` 精确匹配。

## 用法

先用 `read_file` 读取文件，传 `versioned: true`。可以用 [scopeSymbols](CODING-MULTI-SYMBOL-READ-20261224.md) 定位多个声明，检查每个声明是否独占完整代码行。下面的例子假设已核对第 3 至 5 行和第 12 行。即使第一处替换减少了行数，第二处仍然指向原文件第 12 行。

```js
const { sha256, ranges } = await read_file({
  path: "shipping.cjs",
  versioned: true,
  ranges: [{ startLine: 3, endLine: 5 }, { startLine: 12, endLine: 12 }]
})
// 检查 ranges 中的现有代码，确认两处都是要替换的完整行。
await edit_file({
  path: "shipping.cjs",
  expectedSha256: sha256,
  lineEdits: [
    { startLine: 3, endLine: 5, replacement: "  return 500 + feeFor(state)" },
    { startLine: 12, endLine: 12, replacement: "  return 1200 + feeFor(state)" }
  ]
})
```

- 以上为工具调用示意。行号从 1 开始，包含首尾行。一次支持 1 到 64 段，顺序不限，允许相邻，禁止重叠。整行替换要保留所需缩进。空字符串删除整段，替换正文不需要附带与下一行之间的换行符。
- 所有行必须已存在，末尾换行之后没有额外可写行。保留原文件 BOM 和未触及区域的字节。内部换行沿用原有的局部换行规则。在行段末尾增加新行时，优先沿用最后一行的终止符。例如原文为 `a\r\nb\n`，替换两行为 `a\nb\nc` 后是 `a\r\nb\nc\n`。这使得删除新增行后可以还原最后一个 LF。
- 必须使用同一版本的 SHA-256。禁止混用其他编辑模式。版本冲突、范围错误或重叠都会在写入前失败，重新读取并计算整批行号。文件锁、权限、沙箱和写入前的再次校验沿用现有流程。
- 整批没有变化时不写文件。成功回执提供新版本 `sha256`、有界差异预览和 `replacedLines`。该数字统计有变化的行段所覆盖的原始行数。仍需检查改动并运行相关验证。

## 参考实现

| 源码 | 借鉴的做法 |
| --- | --- |
| [Serena 的 ReplaceLinesTool](https://github.com/oraios/serena/blob/4ae5e870e05804d7c05f296f199848061670bbcf/src/serena/tools/file_tools.py#L264-L287) | 直接给出要替换的起止行和新内容。这里和现有读取工具统一使用从 1 开始的行号。 |
| [pi 的批量编辑](https://github.com/badlogic/pi-mono/blob/cd9c7cd4bcb93a318d99a7d6e2ccc9cea3aac6c7/packages/coding-agent/src/core/tools/edit-diff.ts#L337-L394) | 在原文定位全部改动，按位置排序，报告相交的两个输入序号。这里按原始偏移顺序拼接一次。 |
| [OpenCode 的局部换行处理](https://github.com/anomalyco/opencode/blob/16cf4bee32b7d609fbd7e6116464d10e2fff60dc/packages/core/src/tool/plugin/edit.ts#L117-L140) | 将换行选择限定在每个改动区域。复用本仓库已有的混合换行处理。 |
| [Codex 的多处变更测试](https://github.com/openai/codex/blob/f8cc658d4616a071489aa0d2d67a04b57cb20412/codex-rs/apply-patch/src/lib.rs#L1173-L1206) | 对照相隔多行的修改和删除场景，检验一次文件变更的完整结果。 |

## 复验

先分别编译基线 `3e0e6c8c` 和候选版本。在候选版本目录执行

```sh
pnpm typecheck
pnpm exec vitest run packages/tools/src/batch-edit.regressions.test.ts packages/tools/src/edit-memory-budget.regressions.test.ts packages/harness/src/scope-read-coding.integration.test.ts
node scripts/research/syntax-declaration-ranges.mjs /path/to/compiled-baseline --line-edits
```

对照使用真实 CLI、临时文件和本机脚本化模型。两版都先读取计费函数和共用函数，再完成同一处重构并执行检查。脚本核对初始与最终字节、读取行段、审批次数、工具调用顺序和验证结果。另测单个表达式与两个短表达式，保留原有锚点编辑方式。统计的字节数反映这三个固定任务的传输量，无法推断真实模型选择工具的概率或费用。

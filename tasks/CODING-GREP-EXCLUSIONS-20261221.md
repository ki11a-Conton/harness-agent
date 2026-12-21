# 搜索业务代码时排除测试文件和生成目录

按商品行数为东区门店排名时，前两名可能都是测试数据。即使指定了 `fileGlob` 和 `fileContains`，也可能看不到业务文件。现在可以在 `grep_search` 中显式排除这些路径。

```json
{
  "path": "stores",
  "fileGlob": "*.cjs",
  "excludeGlobs": ["**/generated/**", "*.test.cjs"],
  "fileContains": "exports.region = 'east';",
  "pattern": "exports.items.push(",
  "literal": true,
  "caseSensitive": true,
  "outputMode": "count",
  "maxResults": 2
}
```

## 参考实现

- [Gemini CLI](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/tools/ripGrep.ts#L472-L489) 把包含规则和配置里的排除规则一起交给 ripgrep，避免先收集全部命中再过滤。
- [OpenCode 文件发现](https://github.com/anomalyco/opencode/blob/840253899beb268b5af9021021c4dfebf5c09327/packages/core/src/ripgrep.ts#L240-L254) 支持多个排除条件，并保留对 Git 目录的保护。
- [VS Code Copilot Chat](https://github.com/microsoft/vscode-copilot-chat/blob/5863f5a7088958050792b5dccbe8b46c6e13eccc/src/extension/tools/node/findTextInFilesTool.tsx#L102-L116) 在没有命中时提醒模型留意排除规则。Harness 把排除数量放在工具返回的摘要中，空结果也能看到。

## 范围和完整性

- 选填 1–8 个规则，每个 1–256 个 UTF-16 码元。沿用 `fileGlob` 的 `*`、`**` 和 `?`，任一匹配即排除。无分隔符时匹配任意深度的文件名，有分隔符时相对所选目录或单文件的父目录。路径区分大小写。`caseSensitive` 只作用于文本。没有隐式新增忽略列表或反向包含语法。
- 先限定授权路径，保留原有跳过目录、文件版本和读取上限。对于末尾为 `/**` 且匹配目录前缀的规则，跳过整个子树。其他情况只排除匹配的文件。正文、路径和计数共用筛选逻辑，筛选先于读取、`fileContains`、上下文和排名。
- 指定排除规则后，正文模式返回 `{summary,hits}`，请求上下文时另带 `context`。`excludedFiles` 仅统计已经遇到、符合包含规则且被排除的文件。`excludedDirectories` 统计跳过的子树根，没有遍历其中的文件。提前停止时两个数都只涵盖已走过的部分。`complete` 和计数模式的 `scanComplete` 只针对筛选后的范围。要确认全局不存在某段文字，必须考虑被排除的路径和其他扫描限制。
- 不提供该参数时保留之前的行为。筛选只影响本次搜索，编辑仍需带版本读取并检查哈希。

## 对照复验

基线为 `a88f42c8d90ed237822d8793080e29ac870ddfb2`。分别在两份检出中执行 `pnpm typecheck`。从候选目录运行 `node scripts/research/grep-same-file.mjs <基线目录> --exclusions`。不加该开关仍适用[原来的同文件条件实验](CODING-GREP-SAME-FILE-20261215.md)及其旧基线。

用本地 SSE 模拟模型，驱动真实 CLI。两版先取前两名。旧版返回的是生成样例和测试文件，脚本扩大到四名再按路径筛选。新版第一次就拿到合格的两家门店。两版都带版本读取第一名，严格编辑一次，再由 `--verify` 执行独立检查。脚本核对所有文件字节、修改前后哈希及验证执行次数。

| 场景 | 累计扫描文件次 | 搜索结果 UTF-8 字节 | 工具调用 | 模拟模型请求 |
| --- | ---: | ---: | ---: | ---: |
| 限定东区，排除测试和生成数据 | 12 → 4 | 913 → 428 | 4 → 3 | 5 → 4 |
| 不限制区域，无额外样例 | 4 → 4 | 452 → 452 | 3 → 3 | 4 → 4 |

四次运行均有两次审批，均达到 `verified_complete`。首个请求的搜索工具定义从 2,248 字节降至 2,221 字节。若旧版一开始就取完整排名，也有机会只查一次。实验只说明上述查询策略的差异，不能推算真实模型的成功率、耗时或费用。

[回归用例](../packages/tools/src/navigation-work.regressions.test.ts) 还核对目录枚举、文件实际读取、与包含规则的互补性、单文件锚点、截断、非法参数、拒绝访问、越界和取消。

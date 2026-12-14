# 在一次授权读取中核实替换文本

[Aider 的 EditBlockCoder](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/editblock_coder.py#L100-L103) 在搜索失败后检查替换文本是否已经存在。Harness 的编辑与读取权限彼此独立，因此只在缺失锚点时建议核实，不在编辑错误中透露替换文本的位置或是否存在。不跨文件查找，不近似写入，不自动重试。

例如，两项编辑中一项已由用户完成，原批次会整体失败。没有更准确的位置提示时，可在同一文件中单独调用：

```json
{"path":"values.cjs","versioned":true,"anchor":"exports.first = 10;"}
```

- 仅搜索已获准、非忽略目录下的单个普通工作区文件，不跟随用户选择的符号链接。要求合法 UTF-8、无 NUL，文件最多 256 KiB、8192 行。
- 锚点必须是 1 至 32 个完整行、非纯空白、最多 4096 个 UTF-16 码元。只折合 CRLF/LF 和文件头 BOM；缩进、行尾空格、大小写不变，显式末尾换行必须存在。未找到或不唯一（包括重叠命中）都不返回片段或版本。可另用 grep_search 排查。
- anchorStartLine / anchorEndLine 表示命中位置。startLine / endLine 与 content 包括预算内两侧各至多一行上下文。可设 maxBytes，不与 offset / limit / ranges / scan 混用。sha256 是同次读取的原文件字节摘要。
- 匹配不代表编辑成功。先核实位置和上下文，排除示例、其他函数等同文本，再按新快照重新计算剩余编辑。每次编辑仍独立审批和检查版本。发生版本冲突时，原有拒绝逻辑优先。

## 复验

运行 `pnpm typecheck` 和 `pnpm exec vitest run packages/tools/src/read-window-early-stop.test.ts packages/tools/src/batch-edit.regressions.test.ts packages/harness/src/edit-receipts.integration.test.ts`。

离线 CLI 与 Web 对照：用一个约 100 KiB 文件，两个设置在中间相邻行，第一项已经符合要求。先读取文件头和版本，再尝试两个旧锚点的批量编辑，确认失败时零写入。基线用同路径的字面量 grep_search 再做带版本的三行读取；候选按提示用 anchor 一次取得相同内容和版本。只改第二项并执行真实检查。另在读取后追加一行外部改动，确认旧版本被拒绝，刷新版本后保留该行。两种情况分别从 6 到 5、8 到 7 次工具调用；相同审批次数，相同最终字节。使用脚本化本地模型服务，此结果不代表真实模型的自主完成率。

# 在授权读取中定位重复代码

基线 `ae41af229358086a8658a839be0e08af61c7bab1`。[按完整行查找](CODING-ANCHORED-READ-20261214.md)遇到重复代码时，`read_file` 拒绝返回正文和版本，但也丢掉了已经找到的位置。按原有建议，模型通常还得先用 `grep_search` 找行号，再读文件核实目标。

[Goose 的重复匹配处理](https://github.com/block/goose/blob/b87aff279222ebf269f228651120043023c749bf/crates/goose/src/agents/platform_extensions/developer/edit.rs#L152-L173)展示前两个位置及上下文。[Pi 的编辑校验](https://github.com/badlogic/pi-mono/blob/8d3d0b452c1f4fabe4bdd277df1a5dc616523fc2/packages/coding-agent/src/core/tools/edit-diff.ts#L371-L392)拒绝重复和重叠的编辑。这里仅借鉴候选定位与拒绝猜测的做法：在已授权的读取中提示所有候选行段或不提示，不向编辑错误添加源码，不移植模糊匹配。

## 使用方法与限制

例如同一个文件的会员和访客逻辑都含有 `  return amount + 3;`。带 `versioned=true` 的 `anchor` 读取仍然失败，但错误中可带有 `ranges=[{"startLine":1,"endLine":3},{"startLine":8,"endLine":10}]`。需要分别取得授权，才能在同一路径用新的请求查看当前代码：

```json
{"path":"shipping.cjs","versioned":true,"ranges":[{"startLine":1,"endLine":3},{"startLine":8,"endLine":10}]}
```

- 只处理原有的可搜索普通文件，不扩大目录范围或输入上限。位置提示沿用本次读取的数据，不打开第二个文件。输出前复核搜索范围、文件身份和取消状态。
- 仅提示 2 至 8 个互不重叠的完整匹配。每处至多带前后各一行，合并重叠的上下文。行段内容合计不能超过 8192 字节或更小的调用方 `maxBytes`。候选过多、正文超预算或锚点互相重叠时只返回原有歧义错误。
- 提示是不可信的数字位置，没有源码、文件名或哈希。行号可能过时，不能用于直接写入。核对重新读取的上下文，选出唯一目标后按新版本编辑；发生冲突时重新定位。工具不发起后续读取、编辑或命令，审批和正式验收不变。

## 复验

在新旧工作区各执行 `pnpm typecheck`。基线目录运行 `node <候选目录>/scripts/research/ambiguous-anchor.mjs --expect-baseline`，候选目录运行 `node scripts/research/ambiguous-anchor.mjs`。参数只影响断言。两边都用编译后的 CLI、本地 SSE 脚本模型和 `--verify "node check.cjs"`。模型的任务是取消自提和配送的会员附加费，保留访客费用。两个文件中的会员、访客代码顺序相反，中间各隔 3400 行。模型根据真实工具回执取得行号，再用重新读取的代码和哈希申请修改。

| 每轮迭代上限 | 基线 | 候选 |
| --- | --- | --- |
| 10 | 9 次请求，2 次 grep，3 次批准，验收通过 | 7 次请求，0 次 grep，3 次批准，验收通过 |
| 7 | 只完成自提，达到上限，独立检查退出 1 | 两处都完成，正式验收通过，独立检查退出 0 |
| 12，拒绝验收 | 两次编辑获准，未获通过评级 | 两次编辑获准，未获通过评级 |

正常预算下两版最终源码逐字节一致。拒绝验收的对照中，测试脚本在 CLI 结束后独立判定代码正确，CLI 仍以 1 退出。所有场景的检查文件保持不变。7 次是专门验证预算边界的受控条件，不是默认配置，也不能由此推断真实模型成功率。

`pnpm exec vitest run packages/tools/src/read-window-early-stop.test.ts packages/harness/src/edit-receipts.integration.test.ts` 覆盖首次读取和后续读取各自被拒、混合换行、合并行段、候选及字节上限、读取期间被覆盖、目标移动后旧哈希被拒和按新版本修复。

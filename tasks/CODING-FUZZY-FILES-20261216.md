# 用任务里的路径片段定位实现文件

任务只说“postal label”，文件却是 `modules/shipping/Postal/Label.cjs`。小写 glob 只能找到旧版和示例。原有 `mode: "similar"` 能处理文件名拼错，但需要知道父目录。现在可以按顺序匹配一串字符：

```json
{"path":"modules","mode":"fuzzy","pattern":"postal label","maxResults":5}
```

[Codex 的文件搜索](https://github.com/openai/codex/blob/c656014177079dae2dcc5e1e70c03e3158383a27/codex-rs/file-search/src/lib.rs#L164-L205) 对路径做模糊排名，区分[搜索进度和匹配结果](https://github.com/openai/codex/blob/c656014177079dae2dcc5e1e70c03e3158383a27/codex-rs/file-search/src/lib.rs#L95-L122)，[同分时按路径排序](https://github.com/openai/codex/blob/c656014177079dae2dcc5e1e70c03e3158383a27/codex-rs/file-search/src/lib.rs#L314-L337)。参考版本采用 [Apache-2.0](https://github.com/openai/codex/blob/c656014177079dae2dcc5e1e70c03e3158383a27/LICENSE)。这里只借鉴这些设计原则，独立实现一次性搜索，不引入索引、依赖、后台扫描或新权限。

## 行为与限制

- 仅显式选择 `fuzzy` 才启用。查询不当作路径解析，不接受 `*`、`?`、控制字符或没有字母数字的查询，最长 128 个 UTF-16 码元。只比较所选目录以内的相对路径，按 NFC 和小写归一，忽略空白、点、斜杠、横线和下划线。先看文件名或去掉扩展名后的精确匹配，再看路径后缀、文件名包含、路径包含，最后看有间隔的顺序子序列。使用贪心匹配而非最优对齐，同分优先短路径，再按路径字典序排列。
- 返回 `{summary,hits}`，保留磁盘拼写，路径相对会话工作目录。只枚举普通文件名，不读正文，不跟随后代链接；跳过 `.git`、`node_modules` 和 `.DS_Store`。目录变动时不提供快照保证。只在授权目录执行，搜到的文件需要单独通过读取和编辑的权限检查。没有自动重试或验证提示，路径相关性不等于文件适合修改。
- 默认前 5 项，最多 50 项，`hits` 的 JSON 上限 16 KiB，按整条路径截断。最多检查 8192 个条目。结果被省略时标记 `limitReached`；扫描因条目上限停止时标记 `entryLimitReached`，此时只在已看到的部分中排名，目录枚举顺序可能影响候选。两种情况以及遇到无法读取的子目录、无法表示的文件名均返回 `complete:false`。即使完整，也只能说明该范围内按上述规则匹配的结果，不能证明某种功能不存在。

## 配对复验

在 12 月 25 日从未发布的 12 月 16 日分支恢复此功能。将最新基线 `cf4012977b87527f108f247f5af78b6a65376cb7` 和候选分别执行 `pnpm typecheck`，再从候选运行 `node scripts/research/fuzzy-files.mjs <基线目录>`。本地 HTTP/SSE 脚本给两份真实 CLI 发送同一策略：知道文件名就直接用它，否则有模糊模式就查任务片段，没有则先用小写跨目录 glob。若结果不完整或按同一规则找不到唯一目标，再枚举目录里的 CommonJS 文件。两边都带版本读取、严格编辑，使用 `--verify "node check.cjs"` 检查 27 个模块，另核对每个文件的字节、前后版本回执和验证执行次数。

| 目标 | 搜索返回正文（UTF-8 字节） | 工具调用 | HTTP 请求 |
| --- | ---: | ---: | ---: |
| 跨目录且大小写不同 `Postal/Label.cjs` | 996 → 193 | 4 → 3 | 5 → 4 |
| 单个小写文件 `postal-label.cjs` | 173 → 193 | 3 → 3 | 4 → 4 |
| 已告诉脚本准确文件名 `Label.cjs` | 95 → 95 | 3 → 3 | 4 → 4 |

Linux、Node 24.24.0；六次都通过一次验证，均有两次审批，结果为 `verified_complete`。第一轮请求中 `search_files` 的 function 定义为 1393 → 1513 字节（保留旧模式说明并明确广告新模式，因此新增 120 字节）。第二组多了扫描计数，已知文件名时直接用 glob 更合适。第一组节省的是一次补查；若基线一开始就列出所有文件也可能不必补查。这里没有测真实模型完成率、Windows 表现或普遍耗时收益。

[边界用例](../packages/tools/src/scoped-search-paths.regressions.test.ts) 覆盖 Unicode、预算、遗漏标记、取消、授权和沙箱；[验证目标对照](../packages/harness/src/verification-focus.test.ts) 确认原有精确验证路径提示不会附加到模糊结果上。

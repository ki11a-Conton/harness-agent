# 已知检索区域时只请求任务代码图

旧 `repo_map` 即使给定 `query` 与 `queryPath`，也会建立或验证全局目录清单、清单文件、语言分布及包关系，再附上有单独预算的代码图。当前任务已经知道相关目录、只想定位声明或候选引用时，前面的全局回执可能远大于需要的证据。

```json
{"query":"Find `calculateTotal` declaration","queryPath":"src","maxCodeTokens":512,"includeOverview":false}
```

## 参考与取舍

实际阅读 [Aider 固定版本 RepoMap.get_repo_map](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/repomap.py#L103-L162)：以已知文件、提及标识符与 token 预算选择并直接返回任务相关标签图。这里借鉴按任务请求有界代码图的原则，不改变现有 Harness 图的索引/排名，不把全局文件表附加到该可选模式，也不改动 Runtime、默认检索策略或缓存架构。

- `includeOverview=false` 必须提供非空 query，不允许 `maxFiles` 或 `refresh` 混用（包括 refresh:false）；缺参数或混用拒绝，不静默回落到全局扫描。省略 includeOverview 或设 true 则保留以前的输出和缓存行为，包括不带 query 的概览调用。
- 仅返回 `{overviewOmitted:true,relevantCode}`，没有根概览、全局文件数或全库完整性声明。直接复用原查询代码图及其 `complete`、`truncated`、指纹、已索引文件数和已选 scope。既有字节/时间/节点/文件上限原样生效；maxCodeTokens 限定图本身，而这一固定外层对象不承载额外目录列表。
- 明确的 queryPath 限定原有语法索引；不请求或验证全局 overview resolver，缓存不会建立、刷新或因该调用被重新验证。即便全局缓存因无关内容变化而陈旧，也不会访问其范围。不指定 queryPath 时，仍可在现有根语法索引预算内请求仅图；不是不读整个根目录的保证。
- 继续通过 ToolOrchestrator 的既有权限、沙盒和取消边界，原有语法索引的忽略规则、非链接路径、不可用范围、不完整和候选语义标志均不变。不能用图推断全局缺失；不能据候选边认定真实调用关系。后续仍需另行带版本读取、确认 SHA-256 和实际内容、严格编辑，并独立验收。

## 验收

基线 `a55d9e93ff991a37158a27e4805b0396937b5c5f`，两份检出分别执行 `pnpm typecheck` 后，在候选工作树运行：

```sh
node scripts/research/repo-map-query-only.mjs /path/to/compiled-baseline /path/to/compiled-candidate
```

真实 CLI 的本地 SSE 脚本模型使用相同 scoped query、512 图预算，定位 `calculateTotal`，将乘数由 10 改成 20。模型依据公开 schema 决定是否使用新选项。两边保留完全相同的 scoped code graph（含指纹、符号和边），带版本读取一次、严格编辑一次，验证命中 SHA-256 与读取一致，修改后的 SHA-256 相同且其他文件逐字节不变；独立 Node 验收恰好运行一次，均为 `verified_complete`。密集样本有 80 个不相关归档文件及一个归档清单，小样本没有它们。

| 场景 | repo_map 输出 UTF-8 字节 | 工具调用 | 脚本模型请求 | 审批次数 | 验收 |
| --- | ---: | ---: | ---: | ---: | --- |
| 80 个归档文件及清单 | 6212 → 532 | 3 → 3 | 4 → 4 | 2 → 2 | 两者 verified_complete |
| 小项目对照 | 880 → 532 | 3 → 3 | 4 → 4 | 2 → 2 | 两者 verified_complete |

Linux 实测。此优化减少的是无关回执和概览 I/O，而不是本例模型调用数；旧模式使用很小 maxFiles 也可减小回执，但仍建立或验证概览且可能报告局部全局清单。字节数不等于实际 token/费用；未测量真实模型自主选择或成功率、执行延迟、原生 Windows。

[定向回归](../packages/tools/src/repo-map-query-only.regressions.test.ts) 8 项在旧实现上失败，候选全通过。藉 resolver/文件枚举探针核实已知 scope 时不枚举无关目录、不读取全局概览，核对 warm cache 与未建缓存、默认和无 query 行为、root query、有界输出、无效组合、链接/忽略/不可用范围、权限和取消。

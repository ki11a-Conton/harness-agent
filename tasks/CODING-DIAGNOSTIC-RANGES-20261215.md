# 同一次验收中的多处 TypeScript 错误

基线 `ae41af229358086a8658a839be0e08af61c7bab1`。当主 Agent 每次只修第一条错误，三处独立错误会耗尽三次验收机会。即使所有行号都在同一条完整回执里，也可能只修好两处。这里测试的是这种策略的局限，不是 Runtime 漏报诊断。

[Aider 解析同一文件的诊断行号](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/linter.py#L65-L75)，再[围绕这些行组织源码上下文](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/linter.py#L100-L108)。Harness 只借鉴定位思路，不自动读取文件。主 Agent 可按现有权限请求一次 `read_file`，用 `versioned=true` 和 `ranges` 同时核对几处内容，再决定是否用同一版本的 `edit_file.edits` 批量修复。

## 用法与边界

新会话显式设置 `HARNESS_AGENT_PROMPT=coding-v2-ranges`（SDK：`createCodingPromptPolicy("coding-v2-ranges")`）。使用项目已有的验收命令，例如 `--verify "tsc --noEmit --pretty false"`。恢复时保留原策略和验收设置。默认和 worker 策略均不变。

- 只在收到宿主验收失败后的下一次正常请求中生效。要求同一会话和轮次的单一 `exec`、匹配的失败标记和重试通知。命令输出是已受保护的可见回执，不取原始进程流或外部产物。手动调用、审批拒绝、拦截、截断、缺失标记或用户插话均不触发。
- 回执不超过 16,384 个 UTF-16 码元。仅支持单一输出流中 2 至 8 条形如 `src/rates.ts(62,14): error TS2322: ...` 的单行诊断，且都指向同一简单相对路径。不同文件、混杂日志或无法解析的行均不取子集。每个位置最多向前取一行，不推断文件末行。按行号排序并合并重复、相邻或重叠范围；只剩一个范围就不提示。
- `diagnosticRanges` 只含数字范围，作为不可信的临时工具数据进入原预算管线。原回执和顺序保持不变。没有路径、命令或代码被复制进可信提示。不保证输出真来自编译器，也不能证明文件可读或错误彼此独立。被拒的读取、过期版本与未通过的验收仍受原门禁约束。

## 离线复验

```sh
pnpm typecheck
pnpm exec vitest run packages/harness/src/diagnostic-ranges.test.ts packages/harness/src/diagnostic-ranges.integration.test.ts
node scripts/research/diagnostic-ranges.mjs
```

[脚本](../scripts/research/diagnostic-ranges.mjs)在 Linux 启动编译后的 CLI 和回环 SSE。相同脚本模型在缺少分组数据时检查第一条错误，有分组时请求一次版本化多段读取。每次都从回执取源码和哈希，申请编辑，不改验收脚本。两组都执行真实 TypeScript 检查，结束后再独立运行编译器，逐字核对源码。单独加 `--baseline-only` 可在基线构建上运行对照组。

| 同一文件错误数 | 模型请求（v2 → ranges） | 读取 / 编辑次数 | 审批次数 | 最终结果 |
| --- | --- | --- | --- | --- |
| 1 | 4 → 4 | 1 / 1 → 1 / 1 | 3 → 3 | 均通过，未触发 |
| 2 | 7 → 4 | 2 / 2 → 1 / 1 | 5 → 3 | 均通过 |
| 3 | 7 → 4 | 2 / 2 → 1 / 1 | 5 → 3 | 基线第 123 行仍报错，候选通过 |

结果只证明这种脚本行为下的工具与验收路径。原始诊断始终可见，能自行分组的模型未必获益。未使用付费模型，不据此推断真实模型成功率或成本变化。

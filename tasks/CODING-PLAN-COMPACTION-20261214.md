# 压缩后保留本轮未完成的计划

基线 `f5d78edd0d9cb4819db91aad715dc649d6f8fecf` 上，`update_plan` 成功后，`WorkingState` 仍记着下一步，但当历史压缩覆盖工具调用且摘要漏掉参数名时，下一次编码请求已看不到这一步。这违反了 [working-state 的压缩恢复约定](../packages/contracts/src/context.ts)。

[OpenHands 的 TaskTrackerExecutor](https://github.com/OpenHands/software-agent-sdk/blob/main/openhands-tools/openhands/tools/task_tracker/definition.py) 将计划更新和读取分开；[上下文压缩设计](https://github.com/OpenHands/software-agent-sdk/blob/main/openhands-sdk/openhands/sdk/context/condenser/README.md) 区分原始事件与模型视图。[官方示例](https://github.com/OpenHands/software-agent-sdk/blob/main/examples/01_standalone_sdk/14_context_condenser.py) 同时使用两者。Harness 复用已有的工作状态，在检查点后、用户输入前加入一条临时助手消息。它只提供数据，不授予权限，也不替代验收。

- 优先放入明确的待办，再补尚未标为完成的计划步骤。只有保留下来的成功更新能去重；失败的重复请求不能遮掉已记录的步骤。
- 保持原检查点、用户输入和成组工具消息不变。额外内容经过脱敏和注入检查，仅占用空余预算，含消息开销最多 256 个估算 token。放不下的步骤整条略过，不截断参数或否定条件。
- 每次从当前任务重新生成。普通新一轮没有旧任务的临时消息。不写额外文件，不重放工具，不更改权限、验收或重试条件。

## 离线对照

运行 `pnpm exec vitest run packages/harness/src/compacted-plan.regressions.test.ts packages/core/src/runtime/history-carryover.test.ts`。集成测试通过真实 Harness 工具读取四份各 360 行的命令示例，触发 32k 窗口自动压缩，再改写 `USAGE.md`。脚本模型始终增加命令前缀，只有仍能看到具体步骤时才改名。基线在 JSONL 模型摘要、SQLite 模型摘要、JSONL 提取式回退三种情况下都写成了 `app export --verbose`。修复后均写成 `app export --show-details`。不压缩的短文档对照两边都通过。

另用本地 HTTP/SSE 脚本模型对编译后的 CLI 做同场景检查，加上 `--verify "node check.cjs"` 核对实际文件。两边模型都调用 6 次工具：更新计划一次、读四次、编辑一次。基线验收三次均失败，CLI 退出码为 1；候选首次验收即通过，退出码为 0。含一次摘要在内，HTTP 请求从 10 次变为 8 次。结果只证明此离线场景中任务信息传递有效，不代表线上模型成功率或普遍的成本降幅。

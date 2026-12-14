# 交付前识别重复测试

基线 `f5d78ed`。有些 CLI 任务把同一套测试既用于改动前复现，又设为 `--verify`。若模型在交付前手动再跑一次，宿主接手后还要按配置重跑。在此流程中，用户会为同一版代码的同一检查批准两次。

[Aider 的提示构造](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/base_coder.py#L1163-L1170)区分用户偏好的测试与会自动运行的测试；[其编辑后的处理](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/base_coder.py#L1616-L1622)也会把测试失败带回修复环节。这里仅借鉴区分两种检查的思路，不复制上游提示词，不自动执行或缓存结果。

## 开关与触发条件

CLI/Web 新会话设置 `HARNESS_AGENT_PROMPT=coding-v2-handoff`，SDK 通过 `resolveAgentPromptPolicy("coding-v2-handoff")`。恢复会话时保留相同策略及原有检查参数。默认策略不变。

- 只有一个显式检查，命令完整匹配 `node --test`、`npm test`、`pnpm test`、`pytest`、`python -m pytest`、`go test ./...` 或 `cargo test`。不解析其他参数、环境变量、目录或复合命令。自定义验证器、计划器、沙箱、路径指令实验和托管命令均不启用该提示。
- 最近三次独立工具调用必须是上面同一命令的失败复现和版本化读取（前两步可互换），随后对同一路径按该版本成功执行 `edit_file`。每个回执限 16,384 字符。无有效退出码、拒绝、截断、批量调用、用户插话或哈希不符均不触发。
- 只在主角色下一次请求且预算允许时附上固定提示。不复制命令、参数、路径或工具内容。仅在其余任务已完成且没有明确手动复测要求时，建议省去仅为交付而做的同命令重复测试。验收仍待批准和执行，旧结果不能当作新版本的通过证据。工具调用、验证门和失败重试次数均不变。

## 离线对照

`pnpm exec vitest run apps/cli/src/final-check-followthrough.integration.test.ts packages/harness/src/final-check-followthrough.test.ts`

[真实 CLI 组合入口测试](../apps/cli/src/final-check-followthrough.integration.test.ts)让同一脚本模型先复现发票计算错误，按版本读取和编辑，再决定是否手动重复测试。另用本地 SSE 脚本服务分别启动编译后的四个 CLI 进程。Node 测试每次都把实际计算值写入临时记录，再判断是否等于 36。初始输入为单价 12、数量 3，错误加法得到 15。

| 宿主检查与复现命令 | 策略 | 模型请求 | 测试记录 | 命令审批 |
| --- | --- | ---: | --- | ---: |
| 相同 | coding-v2 | 5 | 15、36、36 | 3 |
| 相同 | coding-v2-handoff | 4 | 15、36 | 2 |
| 不同 | 两组各自 | 5 | 15、36、36 | 3 |

四次执行均另有一次编辑审批，最终源文件和测试文件分别逐字节一致，均为 `verified_complete`。要求手动复测时保留额外执行；未配置宿主检查时不提示。拒绝验收或保留错误实现均不会取得通过评级。结果只代表脚本模型下的工程行为，不证明真实模型的服从度或普遍提速。

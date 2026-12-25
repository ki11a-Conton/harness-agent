# 长验收日志中保留多个有界且独立的失败诊断

基线 `cf4012977b87527f108f247f5af78b6a65376cb7` 已有 [单条失败诊断](CODING-VERIFICATION-FEEDBACK-20261214.md)，但对两处相互独立、都藏在 64 KiB 以上日志中部的断言或编译错误，一次预览只能看到一条。即使模型能够一起修复，也要再运行一次失败验收才看到余下诊断。

[Aider 的错误定位](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/linter.py#L70-L80)保留错误文本与相关行号，[Python lint](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/linter.py#L118-L134)汇集多种检查的错误与行集合。这里借鉴把多处错误共同交回修复流程的做法，而不调用 Aider 检查器、不复制其代码或指导模型执行命令。

## 实现边界

- 沿用原先 `withVerificationFeedback` 的启动条件：有数据目录和显式宿主检查，原生 exec 的命令和参数完全匹配、无额外 cwd/env，失败且非零退出。仅处理已捕获的 64 KiB 至 2 MiB 范围内日志前缀，不新增日志捕获。
- 保留原有首条可用 `diagnosticExcerpt` 字段和原有首条在预览边缘/超限时不提示的规则。之后最多增加两条独立、完整换行终止的中部诊断，按 stdout/stderr 和流内原始顺序；重复的诊断不占位。
- 新的可选 `additionalDiagnosticExcerpts` 与首条摘录一起序列化，**合计仍不超过 512 字节**，不拆断长行、不挤占已有尾部诊断预算。若后续一条不适合则保留已有摘录。不改变原始 stdout、stderr、退出码、审批、验证次数或评级。
- 原始 payload 仍通过原有完整脱敏和注入检查；敏感或疑似注入的日志不能通过摘录绕过原保护。摘录是工具数据，不是系统指令、权威路径、授权或测试通过证明。短日志、普通命令、只含一处失败、未终止行和重复失败保持原有行为。

## 对照验收

```sh
pnpm typecheck
node scripts/research/verification-feedback-batch.mjs
pnpm exec vitest run packages/harness/src/verification-feedback.test.ts packages/harness/src/diagnostic-ranges.integration.test.ts packages/core/src/runtime/tool-output-boundary.regressions.test.ts packages/core/src/runtime/encoded-tool-output-security.regressions.test.ts
```

在已编译的基线上运行 `node <候选目录>/scripts/research/verification-feedback-batch.mjs --expect-baseline`。相同的真实 CLI 和本地 SSE 模型脚本只根据可见的断言诊断选择要修的计算表达式，先版本化读取再通过哈希保护的批量编辑完成。检查脚本捕捉两个独立 Node 断言的真实异常，并记录每次的实际运算值。脚本核对最终文件、未更改的检查脚本、独立复验、提示可见性、审批数与评级。此离线对照只证明工程路径，不是付费模型成功率、token 或时间节约的证据。

| 相同检查与脚本模型 | 模型请求（原版 → 候选） | 逐项审批 | 真实验收记录 |
| --- | ---: | ---: | --- |
| 长日志，两处失败 | 7 → 4 | 5 → 3 | -4,4 → 42,4 → 42,36；候选省去中间失败检查 |
| 长日志，单处失败 | 4 → 4 | 3 → 3 | -4,36 → 42,36（相同） |
| 短日志，两处失败 | 4 → 4 | 3 → 3 | -4,4 → 42,36（相同） |

Linux 本地六次执行均得到 `verified_complete`，独立检查退出 0，最终源码和检查脚本逐字一致。长日志的两处失败是实际 Node 断言异常，不是模拟器伪造的验收状态。单条摘录的既有兼容性、完整日志安全检查（包括截断前缀、末尾保留及注入阻断）与多条总字节上限均由回归测试覆盖。

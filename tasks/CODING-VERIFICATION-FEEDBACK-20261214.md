# 从验收长日志中保留一条失败诊断

基线 `f5d78edd0d9cb4819db91aad715dc649d6f8fecf` 已支持验收失败后重试、命令输出尾部保留和压缩时保留失败消息。问题在更早一步：持久化会话把超过 64 KiB 的工具结果缩成首尾各 2000 字节的预览。在约 76 KB 的检查日志中，模型看到开头、结尾和退出码，但看不到中间的断言或编译器报错。原始诊断仍在产物里。

[Aider 的测试命令](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/commands.py#L909-L960)在非零退出时保留输出，[修复流程](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/base_coder.py#L1487-L1494)把报错交给下一轮处理，[检查器](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/linter.py#L65-L75)提取关联行。这里借鉴的是把具体诊断交回模型，而非再建重试机制或把命令输出当作用户指令。

## 实现边界

- 有数据目录且配置了显式验收命令时，`withVerificationFeedback` 只处理与该命令和参数完全相同、未另设工作目录或环境的原生 `exec`。相同的手动检查也能得到提示。成功、拒绝、超时、取消和没有实际非零退出码的结果不变。
- 仅扫描已捕获的 stdout、stderr 前缀，合计须大于 64 KiB 且不超过 2 MiB。按 stdout、stderr 顺序识别断言、语法错误和带位置的编译器报错。只复制完整的换行终止行。首个匹配靠近预览边缘、超过预算，或整份输出触发脱敏或注入拦截时，不附加摘录。
- `diagnosticExcerpt` 记录流、流内行号和原文，序列化后最多 512 字节，占用已有头部预览空间。原始流、尾部、退出码、审批、验收和重试上限不变。完整结果仍通过原有安全检查。摘录属于工具数据，不是可信指令，也不能代替验收。

## 离线复验

分别在基线和候选工作区运行 `pnpm typecheck`。在基线根目录运行 `node <候选目录>/scripts/research/verification-feedback.mjs --expect-baseline`，在候选根目录运行 `node scripts/research/verification-feedback.mjs`。同一脚本启动真实 CLI `run --verify` 和本地 SSE 模拟模型。模型仅凭工具消息中是否出现特定报错决定是否读取、按内容哈希编辑源码。模拟模型不读取分支、候选标记或验收产物。

| Linux 场景 | 基线 | 候选 |
|---|---|---|
| Node 断言，stderr | 诊断不可见，三次失败，独立复验退出 1 | 诊断可见，修改加法，独立复验退出 0 |
| TypeScript TS2322，stdout | 诊断不可见，三次失败，独立复验退出 1 | 诊断可见，修正端口类型，独立复验退出 0 |

每例均有三次逐项审批：基线检查三次，候选检查、编辑、再检查。模型请求每例从三次增加到四次。验收脚本内容不变。候选两例均为 `verified_complete`。此对照只证明反馈和修复路径可用，不代表真实模型成功率。未使用付费模型，未在本地验证 Windows。

负例与输出安全检查：`pnpm exec vitest run packages/harness/src/verification-feedback.test.ts`。即使程序给出看似正确的诊断，只要检查持续失败，结果仍为 `verification_failed`。

后续扩展：见[12 月 25 日多条有界诊断](CODING-VERIFICATION-EXCERPTS-20261225.md)，保留旧首条字段与总字节预算。

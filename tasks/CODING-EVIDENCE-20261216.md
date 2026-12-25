# 同一轮处理测试全跳过和多处编译错误

原始分支 `fe7c1bbab2e56fa4bae9459026de46c445c16cc6`（基线 `e293fe42d0d1109d2dfa1fa7be4e4fa1bc3d0109`）于 12 月 25 日基于最新 main `cf4012977b87527f108f247f5af78b6a65376cb7` 恢复。最新基线仍只有两个各自有效、但一次只能选一个的候选策略。一个运费项目同时有两类问题：默认测试没有检查运费，验收还会报告同一文件两处类型错误。需要测的是同一轮能否少用一次失败验收，又能把两处类型错误一起修好。

[Aider 的 Coder.send_message](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/base_coder.py) 分别处理 `auto_lint` 和 `auto_test`，让各自的结果都能回到修复流程。这里借鉴的是分开识别、共同服务于同一个任务。没有移植自动执行、提交或重试逻辑。

## 启用与限制

新会话显式设置 `HARNESS_AGENT_PROMPT=coding-v2-evidence`；SDK 用 `createCodingPromptPolicy("coding-v2-evidence")`。恢复时继续使用原策略及验收配置。原有策略不变。

- [Node 测试观察](CODING-EMPTY-SUITE-20261215.md)仍由原生 `exec` 对完整、成功且符合格式的 `node --test` 输出附加计数。没有观察值不表明测试有效。
- [TypeScript 行号提示](CODING-DIAGNOSTIC-RANGES-20261215.md)仍只从宿主验收失败后的受保护回执推导。必须匹配当前主角色策略且预算足够。它只在下一次请求里提供不可信的数字范围，不包含路径或诊断文本。
- 两种提示不互相依赖。都不能证明代码正确，不触发命令、读取或编辑，也不改变工具审批、验收上限和评级。主角色沿用最新 v2 的批量读取、编辑回执与版本化编辑说明；静态正文在当前主线为 1,438 / 1,500 个估算 token，不含动态上下文；本地对照 #61 与 #62 合并后的 v2 正文内容不变，因此这两项独立改进也不增加组合正文的估算开销。工作角色提示词不变。

## 同一脚本模型下的四组对照

```sh
pnpm typecheck
node scripts/research/diagnostic-ranges.mjs --mixed
pnpm exec vitest run packages/harness/src/coding-prompt-policy.test.ts packages/harness/src/diagnostic-ranges.test.ts packages/harness/src/diagnostic-ranges.integration.test.ts apps/cli/src/empty-suite.integration.test.ts
```

[脚本](../scripts/research/diagnostic-ranges.mjs)在 Linux、Node 24.24.0 上启动编译后的 CLI 和回环 SSE 服务。复核旧版本时，在已编译的基线目录执行 `node <候选目录>/scripts/research/diagnostic-ranges.mjs --mixed --baseline-only`。候选目录也可用 `--mixed --candidate-only` 单独运行组合策略的四组，在已复验基线后避免重复执行。各组使用相同的模型脚本、初始文件、目标与 `--verify "node check.cjs"`。策略名不参与脚本模型决策。

脚本模型先运行 `node --test`，发现结构化零通过计数或具体断言失败才检查运费实现。项目验收先检查 10 × 3 是否等于 30，再用真实 TypeScript 编译器检查 `rates.ts`。模型有分组提示时申请一次版本化读取，否则只处理第一处报错。所有修改都使用读取到的哈希。脚本结束后另起进程检查运费和类型，逐字比较目标文件，并确认测试、验收脚本未变。

每格表示 **模型请求 / 逐次批准**。失败指三次宿主验收均未通过，独立编译也仍报错；其他格均为 `verified_complete` 且独立检查通过。

| 默认 Node 测试 / TypeScript 错误 | coding-v2 | -coverage | -ranges | -evidence |
| --- | --- | --- | --- | --- |
| 全跳过 / 两处 | 8 / 6 失败 | 10 / 7 | 8 / 6 | **7 / 5** |
| 全跳过 / 一处 | 8 / 6 | 7 / 5 | 8 / 6 | 7 / 5 |
| 一项通过 / 两处 | 8 / 6 失败 | 8 / 6 失败 | 8 / 6 | 8 / 6 |
| 一项通过 / 一处 | 8 / 6 | 8 / 6 | 8 / 6 | 8 / 6 |

全跳过且报错两处时，相比仅有行号提示，组合策略提前修复运费，少一次失败验收；相比仅有测试观察，组合策略合并了两次类型修复。正常测试只覆盖 2 × 2，错误的加法也得到 4，不足以证明运费正确。若模型会自己识别跳过记录、归并报错，可能没有增益。未用付费模型，不能据此推断真实模型成功率、成本或运行时间。上述 12 次基线和 4 次候选执行于 2026-12-25 当前主线，结果与 12 月 16 日原始数据一致。

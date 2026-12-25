# 多文件修复结束后避免重复运行同一宿主检查

基线 `cf4012977b87527f108f247f5af78b6a65376cb7`。已有 [coding-v2-handoff](CODING-FINAL-CHECK-20261214.md) 依赖最近一次失败复现、一次版本化读取及一次成功编辑。两个文件依次修复时，第二次编辑后那条提示消失，模型即使已完成所有任务仍可能重复执行配置的检查命令，再由宿主运行一次。

[Aider 的编辑完成流程](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/base_coder.py#L1585-L1623) 对一批已编辑文件先处理变更，再进行其自动测试并将失败带回修复会话。这里借鉴批量修复之后进行一次宿主检查的思路，不复制自动提交、执行或确认逻辑，也不把历史失败当作新代码的通过证据。

## 开关与边界

- 新会话中选择 `HARNESS_AGENT_PROMPT=coding-v2-handoff-chain`，SDK 通过 `resolveAgentPromptPolicy("coding-v2-handoff-chain")`。使用新的数据目录并在恢复时保持原策略和原检查配置；既有策略、worker 提示和默认版本不变。
- 复用原策略的完整命令匹配和宿主配置约束。支持原来的单文件情况；另接受一次匹配的失败检查之后最多四组连续、独立串行的 `read_file(versioned=true)` 与 `edit_file(expectedSha256=…)`。
- 每组要求路径参数相同、有效的旧版本哈希、不同的成功回执哈希和差异数组。多组分支要求不同路径字符串和独立调用 ID。每个回执有既有 16,384 字符上限。中间若插入用户新指令、检查、批调用、失败编辑、版本不符或第五组，则不会跨过它来凑齐序列。
- 只给下一次主角色请求追加原有固定提示，不复制文件名、命令、路径或任何工具输出；仅当任务其余部分完成且无明确手动复测要求时可省略为交付而做的重复检查。审批、退出码、验收重试和评级保持不变，旧失败不代表新版本已经通过。

## 离线对照

在候选工作区执行：

```sh
pnpm typecheck
pnpm exec vitest run packages/harness/src/final-check-followthrough.test.ts packages/harness/src/coding-prompt-policy.test.ts apps/cli/src/handoff-chain.integration.test.ts apps/cli/src/final-check-followthrough.integration.test.ts
node scripts/research/handoff-chain.mjs
```

在已编译的基线工作区运行 `node <候选目录>/scripts/research/handoff-chain.mjs --baseline-only` 可重复原策略对照。脚本启动真实 CLI 与本地 SSE 脚本模型，两组使用相同的行为：先执行 `node --test`，再分别读取并修复发票和运费文件，最后仅在没有宿主重叠提示或用户明确要求时手动复测。检查实际两个输出分别为 36、6；验证两个测试文件不变、独立复验退出 0 及最终评级。提示不增加工具权限、不运行额外命令。记录为脚本模型工程路径测试，不是付费模型成功率、速度或 token/费用测量。


| 同一模型脚本的任务 | 原 handoff → chain 请求 | 逐项审批 | Node suite 实际记录 |
| --- | ---: | ---: | --- |
| 两个文件、同一宿主检查 | 7 → 6 | 5 → 4 | 15,5 / 36,6 / 36,6 → 15,5 / 36,6 |
| 单个文件 | 4 → 4 | 3 → 3 | 15,6 / 36,6（两组相同） |
| 两个文件、显式要求手动复测 | 7 → 7 | 5 → 5 | 15,5 / 36,6 / 36,6（两组相同） |
| 两个文件、不同宿主检查 | 7 → 7 | 5 → 5 | 15,5 / 36,6（两组相同，宿主独立命令另行执行） |

Linux 本地八次 CLI 运行均获 `verified_complete`，独立检查退出 0。新策略单测覆盖上限、无效回执、重复路径、用户插话和紧预算；CLI 集成测试覆盖验收拒绝及错误修复：不得取得 `verified_complete`。

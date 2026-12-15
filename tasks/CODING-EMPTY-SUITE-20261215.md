# 在交付前识别没有执行用例的 Node 测试

基线 `ae41af229358086a8658a839be0e08af61c7bab1`。Linux 上的 Node 24.24.0 在两种情况下都能让 `node --test` 以 0 退出：没有找到测试，或找到的用例全部跳过。原始日志有计数，但只看退出码的模型可能直接交付，等配置的检查失败才去排查。

[OpenHands QA 的验证方法](https://github.com/OpenHands/extensions/blob/dbc9ea7d5809949c93b4d8eae2fb07fe1bcb981a/skills/qa-changes/SKILL.md#L110-L127)要求用具体输入核实改动前后的行为。这里借鉴的是区分命令成功与目标行为已验证。没有移植上游脚本或提示词。

## 启用和边界

- 新会话用 `HARNESS_AGENT_PROMPT=coding-v2-coverage`，SDK 用 `createCodingPromptPolicy("coding-v2-coverage")`。恢复时继续用原策略和验证参数。只在该策略下扩展原生 `exec` 的工具数据，主角色增加固定说明。默认策略和工作角色提示词不变。
- 只认完整的 `node --test` 或末尾带 `--test-reporter=tap`、`--test-reporter=spec` 的形式，支持等价的独立 argv。指定工作目录、环境、过滤器、其他参数或复合指令则不提示。
- 要求工具成功、退出码 0、stderr 为空、stdout 完整且不超过 16,384 个 UTF-16 码元。只解析无颜色的 TAP 13 或 spec 摘要及对应的逐项跳过记录。套件、待办、混合结果和不支持的格式不提示。
- 例如 `testObservation: {source: "node-test-stdout", tests: 1, passed: 0, skipped: 1}`。只增加来源标签与计数，不复制名称、文件路径、命令或测试内容。它来自不可信的 stdout，可能伪造。缺少该字段也不能推断通过。工具审批、原始流、拒绝、验收次数上限和评级逻辑不变，不自动执行任何操作。
- 这是给模型的提示，不能替代有效的项目验收。如果配置的唯一验收命令本身没有运行用例，宿主仍按原规则判断命令状态。应选择真正覆盖目标行为的检查。

## 离线对照

运行 `pnpm typecheck`，再运行 `node scripts/research/empty-suite.mjs`。要复核旧工作区，在已编译的基线目录运行 `node <候选目录>/scripts/research/empty-suite.mjs --baseline-only`。单元与集成复验：`pnpm exec vitest run packages/harness/src/empty-suite.test.ts apps/cli/src/empty-suite.integration.test.ts`。

真实 CLI 连到本地 SSE 脚本模型。两组都先申请运行 `node --test`，配置同一个 `--verify "node check.cjs"`。模型按工具数据中的结构化零通过计数或具体失败断言决定是否读取源码并按哈希编辑，不读取策略名。目标是把 2×3×4 的体积从 10 改为 24。项目验收先记录实际值，再断言它等于 24。

| 默认测试 | 模型请求（原版 → 候选） | 逐项批准 | 项目验收记录 |
| --- | ---: | ---: | --- |
| 没找到用例 | 5 → 4 | 4 → 3 | 10、24 → 24 |
| 唯一用例跳过 | 5 → 4 | 4 → 3 | 10、24 → 24 |
| 一项正常通过（1×2×2） | 5 → 5 | 4 → 4 | 10、24 → 10、24 |

六次运行最终文件一致，测试未改，均获 `verified_complete`，单独再跑检查均退出 0。候选少掉的是改动前那次失败验收，不是改动后的正式检查。拒绝首个命令、拒绝验收、错误修复以及模型忽略提示时，均不能凭该观察取得通过评级。对照只说明该脚本模型下的工程路径，不证明真实模型成功率或普遍提速。

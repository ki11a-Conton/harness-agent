# 让主 Agent 在重复扫描时重新判断下一步

基线 `f5d78edd0d9cb4819db91aad715dc649d6f8fecf` 能发现连续相同调用和 A→B→A→B。若模型循环执行文件搜索、内容搜索和读取源码，三种结果各不相同，但每轮与上轮完全一样，现有检测没有提示。离线 CLI 用完 9 次迭代，没有编辑，也没运行检查。

参考 Gemini CLI [短周期检测](https://github.com/google-gemini/gemini-cli/blob/2ecf9dce45c43d3277b417a482ec70965cc66203/packages/core/src/services/loopDetectionService.ts#L285-L319)和[回馈模型](https://github.com/google-gemini/gemini-cli/blob/2ecf9dce45c43d3277b417a482ec70965cc66203/packages/core/src/core/client.ts#L1330-L1358)的思路。这里不复制其检测阈值、主动重试或终止方式。宿主只在**下一次原本就要发出的请求**中提醒一次：利用已有证据，判断可以执行的下一步或明确还缺哪个事实。

## 启用和恢复

```bash
HARNESS_AGENT_PROMPT=coding-v2-progress node apps/cli/dist/main.js chat . --data-dir /tmp/harness-progress
HARNESS_AGENT_PROMPT=coding-v2-progress node apps/cli/dist/main.js chat . --data-dir /tmp/harness-progress --resume "<sessionId>"
```

上例的 `<sessionId>` 换成实际会话 ID。PowerShell 先设置 `$env:HARNESS_AGENT_PROMPT = 'coding-v2-progress'`。SDK 使用 `createCodingPromptPolicy("coding-v2-progress")`。既有策略、默认设置和 worker 不变。

每次启动都要选择相同策略，恢复时还要保留原模型、验证参数及其他冻结配置。已运行过任务的会话切换策略会被既有配置检查拒绝。空白 CLI 会话若在首次加载前退出，旧机制可能允许用不同策略重新打开；新提示同时要求本次启动显式启用、原会话冻结的主提示词有对应标记，不能靠切换环境变量给旧会话补开。建议新开会话试验，不改原会话的配置或历史。

## 检测边界

- 只回看相邻的单工具决策和匹配的结果，最多 11 对。连续两遍完全相同、每遍有 3 至 5 种不同调用才提示。工具名、参数哈希和模型可见结果逐一对照，连续平移的同一循环不重复提醒。
- 只考虑 `read_file`、`search_files`、`grep_search`、`repo_tree`、`symbol_search`。批量调用、用户或系统消息、写入、轮询、失败、拒绝、拦截、产物预览、空结果及超过 32,768 个 UTF-16 码元的结果都打断检测。以方括号和字母开头的普通文本也保守跳过。结果相同不代表文件必然没变，编辑仍需核对版本。
- 提示正文固定，不包含工具参数、结果或模型文本。已知提示、历史、上下文块和预留量没有足够空间时跳过；最终仍由原管线计费、压缩。不新增模型调用、工具、权限、持久状态或额外恢复次数。

## 离线对照

```bash
pnpm typecheck
pnpm exec vitest run packages/harness/src/read-cycle-feedback.test.ts apps/cli/src/read-cycle-feedback.integration.test.ts
```

在 Linux 另用编译后的真实 CLI `run --verify "node check.js"`，比较基线 `coding-v2` 和新策略。回环 SSE 模拟模型循环检查 `config.cjs`；只有看到提示才使用上一条读取回执的 sha256 申请修改端口。每组两臂使用相同项目和迭代上限。四步组在三步组前加一次目录查询，五步组再加一次分页读取。

| 周期 | 基线请求 / 工具调用 | 候选请求 / 工具调用 | 候选提示所在请求 |
| --- | --- | --- | --- |
| 3 | 9 / 9 | 8 / 7 | 7 |
| 4 | 11 / 11 | 10 / 9 | 9 |
| 5 | 13 / 13 | 12 / 11 | 11 |

基线三组均耗尽迭代，端口仍为 3000。候选三组各经编辑和验证两次审批，端口变为 8080，检查脚本未改，结果为 `verified_complete`。回归还覆盖外部改写、模型忽略提示、审批被拒与跨策略恢复。模拟模型按条件行动，这些数字只证明路径有效，不代表真实模型成功率或成本改善。没有使用付费模型，也没有改变冠军策略。

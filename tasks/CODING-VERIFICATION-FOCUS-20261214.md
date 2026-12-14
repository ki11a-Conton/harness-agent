# 在搜索命中里标出本次验收指定的测试

基线 `f5d78ed`。CLI 把 `--verify` 交给验收器，模型收到的用户消息不含该参数。两个目录都有同名测试时，若模型按文件名排序选第一项，可能读错断言，直到首次验收失败才发现。

[Aider](https://github.com/Aider-AI/aider/blob/main/aider/coders/base_coder.py#L1072-L1079) 在提示词中告诉模型用户配置了哪些测试命令。[Pi](https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/src/core/extensions/types.ts#L1417-L1428) 允许扩展调整工具返回的结构化内容。这里借鉴二者，不复制提示词、不把命令放进系统提示词，也不自动执行测试。

## 选择和边界

- CLI/Web 选用 `HARNESS_AGENT_PROMPT=coding-v2-focus`，SDK 用 `resolveAgentPromptPolicy("coding-v2-focus")`。主角色增加静态说明，两个 worker 的提示词不变。默认策略不变。
- 只识别一个显式检查：`node --test x.test.cjs`（也接受 spec 和 JS/TS 系列扩展名）、`pytest tests/test_x.py`、`python -m pytest x_test.py` 或 `python3`。支持同样的独立 argv。使用简单 ASCII 相对路径和正斜杠，可有一个前导 `./`。多个检查、额外选项、通配符、环境变量、引号、隐藏目录、路径回退和复合命令均不提供提示。
- 只在同工作区、成功且完整的 `search_files` glob 摘要里追加 `verificationTargetIndex`，表示原始 `hits` 中从零开始的下标。最多 128 项，原始 JSON 不超过 16 KiB；数组、相似搜索和未命中的查询保持原样。没有新增读取或枚举，不改排序。下标仅表示字面路径一致，不证明文件内容、覆盖率或执行成功。读取和命令仍要分别经过既有权限、沙箱和验收流程。

## 对照

`pnpm exec vitest run apps/cli/src/verification-focus.integration.test.ts packages/harness/src/verification-focus.test.ts`

[CLI 测试](../apps/cli/src/verification-focus.integration.test.ts)使用同一个离线脚本模型：优先读标出的测试，否则按字典序取第一项；从断言提取分隔符，按实际文件版本编辑。若验收失败再查看另一项。两个目录分别要求逗号和竖线；两组都不改测试文件。另用本地 SSE 端点分别启动编译后的 CLI 进程，四次都得到 `verified_complete`。

| 显式检查目标 | 策略 | 模型请求 | 编辑 | 真实 Node 验收 |
| --- | --- | ---: | ---: | --- |
| current/format.test.cjs | coding-v2 | 9 | 2 | 失败，再通过 |
| current/format.test.cjs | coding-v2-focus | 5 | 1 | 通过 |
| compat/format.test.cjs | coding-v2 | 5 | 1 | 通过 |
| compat/format.test.cjs | coding-v2-focus | 5 | 1 | 通过 |

忽略提示仍需失败后修正。拒绝执行检查不会得到通过评级。上述结果只证明离线机制，不代表真实模型会服从提示，不能据此估算通用速度或节省比例。

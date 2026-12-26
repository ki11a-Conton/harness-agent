# 从原生 Node TAP 验收日志中提取失败测试的位置

基线 `a55d9e93ff991a37158a27e4805b0396937b5c5f`。已有的 [长日志诊断摘录](CODING-VERIFICATION-EXCERPTS-20261225.md)保留少量异常或编译错误原文。但 Node TAP 的断言类型和测试位置位于缩进的结构化诊断块中，并不等同于一行 `AssertionError:` 或编译错误。在体积超过 64 KiB 的完整日志里，测试声明所在文件及行列可能被首尾预览省略。

[Aider 的定位实现](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/linter.py)在 `find_filenames_and_linenums` 中将诊断定位到文件和行号，并通过 `tree_context` 让模型看相关代码。本实现借鉴从诊断定位相关源码的思路，不复制 Aider 实现、不额外执行检查器，也不自动读取测试文件。这里的证据是 Node TAP 报告的**失败测试声明位置**，不是通用异常摘录或对故障根因的判断。

## 使用和边界

新增原生 `exec` 可选参数 `includeNodeTestFailures: true`，仅支持以下精确 argv 请求：

```json
{"command":"node","args":["--test","--test-reporter=tap"],"includeNodeTestFailures":true}
```

若捕获的是完整且可识别的失败报告，原有 stderr/stdout 与退出码保持原样，在输出前部增加这一类数据：

```json
{"nodeTestFailures":{"source":"node-test-tap-stdout","locations":[{"path":"billing.test.cjs","line":3,"column":1}]}}
```

- 默认或未选择此参数时不新增字段。仅解析已经得到的本次原生命令 stdout，不更改调用的命令、argv、执行次数、权限、沙箱、正式验收和评级。不接受 shell 命令字符串、其他 argv、cwd 或 env 覆盖、未确认结束的进程、退出 0、非正整数退出码、取消、拒绝或超时。
- 只识别 Node TAP version 13、至多 2048 个独立顶层测试、无套件/取消/跳过/todo/附加输出且计数吻合的单层报告。必须实际保留整份 stdout（<=512 KiB、单行<=4096 字符），stderr 空，每项编号、标签、诊断块和尾部计数均对应。只取 1–4 条 `testCodeFailure` 的位置，总 JSON <=768 字节；不识别套件及嵌套子测试、执行文件自身失败、无法解析或歧义的输出。未知/缺字段代表不能判断，绝不是全通过。
- 路径必须是 Node 报告的本平台绝对路径，词法换算为工作区内的普通相对 `*.test.*` / `*.spec.*` JS/TS 路径，行列为有界正整数。拒绝回退、异盘/工作区外路径、隐藏路径、node_modules 和不支持的字符。路径只是一条候选证据；不检查它是否存在，不读取文件、不解析符号链接、不授权后续读取。若需读取仍经原批准/沙箱边界。
- 原始 stdout 有已知秘密或提示注入时不产生位置摘要。只返回路径和数字，不复制测试名、断言、堆栈或命令文本。所有数据仍经原有输出保护；程序也可能伪造合法形状的 TAP，故位置不可信、不是执行/授权/验收成功证明。模型仍须检查相关源码、保留测试，完成正式验收。

## 复验

分别编译基线与候选，在候选目录执行：

```sh
pnpm typecheck
pnpm exec vitest run packages/tools/src/process/node-test-failures.test.ts packages/harness/src/node-test-failure-feedback.integration.test.ts
node scripts/research/node-test-failures.mjs /path/to/baseline/apps/cli/dist/main.js
```

八次真实 CLI 回环模型运行都使用同一脚本决策：先执行真实 Node TAP 测试，根据可见原始诊断或结构化位置查阅失败测试。若不可见，则按顺序检查候选测试文件。根据测试源文件中的实际断言确定乘法系数，按读取版本修改实现。CLI 再使用同一 `node --test` 正式验收，退出后独立复验；原有两个测试文件逐字节不变。

| 相同任务 | 基线 → 候选 模型请求 | 模型工具调用 | 读取 | 实际批准 |
| --- | ---: | ---: | ---: | ---: |
| 约 94 kB TAP，中部失败 | 6 → 5 | 5 → 4 | 3 → 2 | 3 → 3 |
| 短 TAP（约 1.26 kB，原始位置可见） | 5 → 5 | 4 → 4 | 2 → 2 | 3 → 3 |
| 用户明确要求依次查看两份测试 | 6 → 6 | 5 → 5 | 3 → 3 | 3 → 3 |

六次正例均获得 `verified_complete`、独立检查退出 0，产物相同。额外候选错误实现和拒绝正式验收均退出 1、不能获得通过评级；前者独立检查失败，后者虽实现正确、独立检查成功，正式验收仍失败。Linux 本地工程路径对照不证明真实模型完成率、延迟、token 或费用；未执行原生 Windows 验收。日志大小受测试时间数字影响，示例仅为实测范围。

# 第一代个人 coding agent

这轮以可持续完成个人编程任务为目标：读取/搜索源码、精确修改、运行命令、审批、实际验证、恢复会话、CLI/Web 持续使用和独立下载运行。正式版本为 [v1.9.0 正式发布](https://github.com/ki11a-Conton/harness-agent/releases/tag/v1.9.0)（已有历史 tag 不覆盖）；必要工程验收、main推送及公开无认证下载校验均已完成。工程验收和真实模型质量分别记录；后者仍为 `NOT_PROVEN`。

## 与参考源码的关系

| 来源 | 有价值的能力 | Harness 的处理 |
| --- | --- | --- |
| pi，MIT | 小而完整的 coding 工具、分页/截断、模型错误分类、持续会话 | 借鉴并移植纯工具算法/错误规则；新增多轮 CLI；保持 Harness 已有安全执行边界 |
| Codex，Apache-2.0 | 工程任务持续完成、用户改动保护、审批、协议化会话 | 既有 coding-v1 已采用行为设计；本轮修正公开会话创建/fork/resume 及 SDK 协议接线 |
| Hermes，MIT | 记忆、技能、持续工作和压缩后恢复证据 | 保留现有有界 memory/skills/context 管线，不重复建缓存或绕过权限；本轮加固持久化恢复 |
| DeepSeek Harness，MIT | Web 会话索引、交互生命周期、独立包验收 | UI 既已移植，本轮补后端会话找回和 SSE；采用仓库外真实运行发布包的验收方式 |
| OpenCode，MIT | 工具权限感知、会话交互、模型能力适配 | 保留既有提示词设计；本轮修复实际模型身份和明确错误处理 |

具体源文件、许可、已实现能力和差距见 [模型](gen1-model-comparison.md)、[工具](gen1-tools-comparison.md)、[交互](gen1-interaction-comparison.md)、[发布](gen1-release-comparison.md)、[会话](gen1-session-comparison.md)和[持久化/预算](gen1-independent-audit.md)。复制/改写保留已有 `third_party/` 和 Web vendor 许可，不把其他项目整体 Runtime 拼接进 Core。

工作区 Claude Code 目录自行标注为泄漏源码且无许可证，本轮未移植。通用持续编码行为由有许可项目及本项目的现有接口实现。

## 能力边界

- 模型效果取决于选定模型、项目复杂度、预算与上下文。本轮离线 HTTP 脚本只证明工程闭环，不证明与参考 agent 成功率相同。
- 正式 champion 晋升与 N7 冻结实验维持原门槛。新 chat 入口明确使用 coding-v1，不生成未经测量组合的旧 champion 应用证明。
- 所有读写、执行及校验遵守既有权限和沙箱。个人本机模式不会凭下载包获得强 OS 隔离保证。
- 模型、后台命令管理、桌面/IDE、远程协作等参考项目的全部扩展不是第一代发布承诺，差距清单明确保留。

## 使用入口

独立包解压后只需要 Node >=22.19.0；无需在消费者机器安装 pnpm 或重新构建。配置 `OPENAI_API_KEY`、`OPENAI_BASE_URL`、`OPENAI_MODEL` 后，从自己的项目目录启动：

```sh
node /path/to/harness-agent-1.9.0/agent.mjs chat . --verify "npm test"
```

当前源码版中，在 `agent chat` 的 `you>` 提示符下输入 `/turns`，可查看当前会话最近 10 轮的开始时间（UTC）、状态、已记录的完成等级、终止原因和回合 ID。按记录的开始时间倒序排列，同一毫秒按 ID 升序。等级来自回合最终记录，不是最近一次检查结果；`completed` 不代表验证通过，缺少记录时显示 `not recorded`。

这个只读索引参考了 [Pi 的会话树](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/sessions.md#tree-fork-and-clone)。它不显示消息正文，不把分叉时复制的历史算成新回合，也不会切换分支、调用模型或重跑工具。

`chat` 默认使用 coding-v1 和 `~/.harness-agent` 持久目录；`--data-dir` 或 `HARNESS_DATA_DIR` 可覆盖。`/help`、`/status`、`/new`、`/quit` 管理会话；每次写入、执行及校验仍逐次审批，输入 `allow` 仅批准该操作，`deny` 或 EOF 拒绝。Ctrl-C 取消当前任务并保留会话。退出提示给出会话 ID，可重启后继续：

```sh
node /path/to/harness-agent-1.9.0/agent.mjs chat /path/to/project --resume session_ID --verify "npm test"
```

当前源码版还可以像 [Pi 的 `--continue`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/sessions.md#continue-or-switch-sessions) 一样，直接继续指定项目最近的会话，不必先查 ID。省略项目目录时使用当前目录：

```sh
node /path/to/harness-agent/apps/cli/dist/main.js chat . --continue --verify "npm test"
```

- 只在本次 `chat` 的数据目录中查找。保存的绝对项目路径须与本次目录经 `path.resolve` 后完全一致。只选顶级会话，分叉和委派的子会话需手动指定 `--resume <sessionId>`。
- 按会话记录的 `updatedAt` 取最新一条，不按创建顺序或最后一次打开的时间。新建后未发消息的空会话（包括 `/new`）也参与选择。回合失败不等于会话已失效。
- 找不到会话、最新时间并列、最新会话不再活跃或配置不兼容时，命令报错退出，不回退到旧会话，也不另开会话。`--continue` 与 `--resume` 不能同时使用；两者都省略才会新建。
- 和 `--resume` 一样，恢复时展示历史，有未答问题则继续等你回答。打开会话本身不发送新任务。

`/changes` 回看当前会话最近一个已结算回合的本地回执，重启后也可用。它只列出日志中成功的 `write_file` / `edit_file` 以及已记录的验证结论，不扫描文件、不运行工具、不请求模型。这不是 Git diff，不包含 shell、其他进程或个人另外做的改动。交互上参考 [Aider 的 /diff](https://aider.chat/docs/usage/commands.html) 和 [OpenCode 的本轮审阅范围](https://opencode.ai/docs/cli/config)。

`/usage` 查看当前会话最近一个已结算回合的实际模型用量，重启后也可用。参考 [OpenCode 的用量统计](https://opencode.ai/docs/cli/commands/#stats)，但这里仅汇总本地日志中同一回合的实测输入、输出与缓存计数，不是 [Aider 的当前上下文统计](https://aider.chat/docs/usage/commands.html)，也不查账单或账号额度。缓存读写是输入的子集，不再加一次；每个数字带有实际记录的次数，缺失不等于零。命令本身不请求模型、不重跑任务。

查看 chat 默认目录中的已保存会话时，为通用 `sessions` 命令指定相同目录：

```sh
node /path/to/harness-agent-1.9.0/agent.mjs --data-dir ~/.harness-agent sessions
```

Windows PowerShell 可以用 `$env:OPENAI_API_KEY`、`$env:OPENAI_BASE_URL`、`$env:OPENAI_MODEL` 设置模型配置，再运行同一个 `agent.mjs`。路径有空格时加引号；验证命令使用项目在 Windows 上实际支持的命令。包也提供 `agent.cmd` 和 `agent.ps1`。

恢复时保持同一项目、模型和提示词策略。验收命令按本次启动配置，不自动沿用上次的 `--verify`；后续任务仍需同一检查时，请再次传入该参数。恢复旧 legacy `run` / Web 会话时，显式设置 `HARNESS_AGENT_PROMPT=legacy`。

在 `agent chat` 的 `you>` 提示符下输入 `/reply`，可在终端重新显示当前会话最后一轮的最终回复，恢复会话后也能用。若最后一轮未完成、被截断、回复为空或记录不完整，命令不会改用更早的答案。它保留换行和缩进，转义终端控制字符，不调用模型或工具，也不写剪贴板。交互参考 [Aider 的 /copy](https://aider.chat/docs/usage/commands.html) 和 [OpenCode 的消息复制](https://opencode.ai/docs/cli/keybinds)。

Web 从项目目录启动，显式选择持久目录与验收：

```sh
HARNESS_DATA_DIR=/path/to/web-sessions HARNESS_AGENT_PROMPT=coding-v1 HARNESS_VERIFY_COMMAND="npm test" node /path/to/harness-agent-1.9.0/agent.mjs web
```

旧版 Web（`/legacy/`）为每次发送保留独立请求 ID。断线或刷新后只查询发送回执，不会自动重发。已接收仅代表任务已启动或排队，不代表已经完成；查不到回执时会保留「未确认」提示，可手动再查。配置 `HARNESS_DATA_DIR` 时，服务重启后仍可查询近期回执。

打开 `http://127.0.0.1:8787`。清空浏览器存储后，后端持久会话仍可在侧栏找回；同一会话可在多个标签页订阅。模型 key 缺失时启动仅为 stub，发送任务会明确失败，不声称完成编码。没有配置 verification 时只得到 unverified 完成，不能当测试通过。

CLI/Web 产品入口会在加载存储前取得数据目录所有权。同一台机器、同一网络命名空间内，一个目录只能由一个宿主进程使用；并行启动可用不同数据目录。占用冲突会在加载审批记录前拒绝，进程崩溃后 OS 自动释放。该本机机制不是跨机器/NFS锁，直接 SDK 宿主须自行保证其 store 的单写者约束。

已有技能发现器可通过 `AR_SKILL_ROOTS` 配置（多个目录以分号隔开），`agent skills` 现在返回真实目录；技能正文继续经过原注入/秘密检查。已有 memory/learning 可通过 CLI 的 `HARNESS_MEMORY=1` 显式启用，要求持久目录；不据此声称模型效果提升或正式 champion 晋升。

大型文件使用 `read_file` 的 1-based `offset` / `limit` / `maxBytes`；分页返回的 SHA256 仍覆盖整个原文件。grep 要用 `includeSummary=true` 检查 `complete` 后才把“没找到”当负证据；字面搜索优先 `literal=true`。正则计算超时/取消明确失败，不伪装成空结果。

同一文件的多个片段可以一次读取。例如 `{"path":"src/config.ts","ranges":[{"startLine":3,"endLine":5},{"startLine":81,"endLine":89}],"versioned":true}` 返回这两个片段和一个全文 SHA-256，可用于后续编辑。`ranges` 使用从 1 开始的闭区间，结果按行号排序，重叠区间合并。所有片段的正文共用 `maxBytes`，默认 50 KiB。行号越界或超出预算时，工具会提示调整请求。

只知道文件路径时，可以调用 `symbol_search` 并传入 `{"mode":"outline","path":"src/config.ts"}`。大纲按源码顺序列出 Tree-sitter 识别的定义（含局部变量），省略正文。支持 JS/TS、Python、Rust、Go，单文件上限 512 KiB。`complete=false` 表示结果可能不完整。有 `declarationRange` 时，把它传给 `read_file.ranges` 并设置 `versioned=true`。若读取的 `sha256` 与大纲不同，先重新定位。编辑仍须使用实际读取的版本。

大纲里局部变量太多时，给 `symbol_search` 加上 `"outlineScope":"structure"`，即可跳过函数体，保留外部函数名和类成员。只记得部分名字时，可用 `"outlineQuery":"quote"` 在结果上限之前筛选名称。两项都只用于 `mode:"outline"`，可以单独使用。需要查找嵌套函数或局部变量时，省略 `outlineScope`。[示例、限制及对照结果](../tasks/CODING-OUTLINE-STRUCTURE-20261227.md)

Go 或 Rust 文件里有多个同名方法时，可在结构大纲里查找 `owner`。例如 `owner` 是 `Retail`、`name` 是 `Quote` 时，可用 `read_file` 读取 `{"path":"price.go","scopeSymbol":"Retail.Quote","versioned":true}`。若同一类型上仍有多个匹配，可按大纲行号用 `scopeLine` 查看。[泛型示例和限制](../tasks/CODING-RECEIVER-READ-20261228.md)

多个 JS/TS 文件有同名函数时，可在启动 CLI 或 Web 前设置 `HARNESS_LOCAL_JS_DEFINITION=1`，新建会话后让 `symbol_search` 从调用位置沿相对导入查找定义。这个只读实验默认关闭。[调用示例、限制与离线对照](research/local-js-definition.md)

只需要匹配文件的路径时，可以调用 `grep_search`，例如 `{"pattern":"createSession","literal":true,"outputMode":"files","maxResults":20}`。`files` 中的路径相对于当前工作目录，可直接传给 `read_file`。此模式下，`summary.complete` 表示匹配文件清单是否完整。文件数或输出字节数超限都会保留已找到的完整路径，并将清单标为不完整。

要找引用集中在哪些文件，可以调用 `grep_search`，例如 `{"path":"src","fileGlob":"*.ts","pattern":"createSession","literal":true,"outputMode":"count","maxResults":5}`。工具扫描所选范围内符合条件的文本文件，按匹配行数从多到少返回 `counts`。同一行多次命中只计一行。同分时按相对路径排序。每项包含 `file` 和 `matchingLines`，不包含源码。可以用返回的路径进一步搜索或调用带版本的 `read_file`。

- `summary.matchingFiles` 和 `summary.matchingLines` 覆盖已扫描的文本文件。只有 `summary.scanComplete=true` 才能把它们当作所选范围内的总数。源文件在读取期间变化、不可读、超过 512 KiB 等情况会使统计不完整。二进制文件单独计入 `skippedBinaryFiles`。
- `maxResults` 只限制展示的文件数，默认 200。清单受 32 KiB 输出上限约束。即使 `scanComplete=true`，展示不下全部匹配文件时 `summary.complete` 也会为 `false`。要降低扫描成本，可缩小 `path` 或 `fileGlob`。`contextLines` 和 `maxResultsPerFile` 仅适用于正文模式。

只在同时包含另一段文字的文件里搜索，可以指定 `fileContains`。例如 `{"path":"src","pattern":"createSession","literal":true,"fileContains":"@ar/harness","outputMode":"count"}` 只对包含 `@ar/harness` 的文件统计 `createSession` 命中行。两处文字不必在同一行。条件是 1–256 个 UTF-16 码元的固定字符串，和主查询共用 `caseSensitive`。正文模式自动返回 `{summary,hits}`。`summary.filesMissingLiteral` 只统计缺少这段文字的已扫描文本文件，并不表示它们都命中了主查询。筛选结果不能证明语义关联，编辑前仍应带版本读取并核实。[源码对照和验证](../tasks/CODING-GREP-SAME-FILE-20261215.md)

要按文件取样并查看首个匹配行，可以调用 `grep_search`，例如 `{"pattern":"createSession","literal":true,"maxResults":6,"maxResultsPerFile":1}`。这会返回最多 6 个文件的首个匹配行，同时给出 `summary`。随后把 `path` 缩到目标文件并去掉单文件上限，即可查看那里的其他匹配。每文件取样可能需要读取更多文件。

搜索超长行时，`truncated: true` 表示返回的是摘录。`column` 是匹配起点，`matchEndColumn` 是匹配终点（不含），`textStartColumn` 是摘录起点。三者都按原行从 1 开始的 UTF-16 列计算。若 `matchEndColumn <= textStartColumn + text.length`，可用 `text.slice(column - textStartColumn, matchEndColumn - textStartColumn)` 取出完整命中。更长的匹配可按返回的文件和行号重读。[设计与源码对照](research/grep-match-excerpts.md)

只有实际看到额外匹配时，工具才将该文件计入 `summary.filesLimitedByPerFileCap` 并将 `complete` 置为 `false`。刚好达到单文件上限且扫描完毕时，结果仍可完整。达到全局上限会立即停止，沿用原有的 `limitReached` 语义。每文件上限参考 Gemini CLI，截断判定参考 Pi。[Gemini CLI](https://github.com/google-gemini/gemini-cli/blob/2fd679bbfb4d2005031d9bef810afa6c1740bef6/packages/core/src/tools/grep.ts#L452) · [Pi](https://github.com/earendil-works/pi/blob/47a73ff97d9c35c4a3268c4545755ae16bee3bd8/packages/coding-agent/src/core/tools/grep.ts#L212)

已知源码目录时，可用 `{"pattern":"createSession","path":"apps/cli","fileGlob":"src/**/*.ts"}` 搜索该包的 `src` 目录及其子目录。返回的文件路径相对于工作区，可以直接传给 `read_file`。单独使用 `*.ts` 会匹配选定目录内任意深度的 TypeScript 文件。路径过滤参考了 [OpenCode](https://github.com/anomalyco/opencode/blob/f3b5e9fa0ae7fac2c5516ccb3481ecc3b3d15831/packages/core/src/ripgrep.ts#L253) 和 [Cline](https://github.com/cline/cline/blob/0e7e0099cdcf5349bebc2cf86b9b5fd64650b736/src/services/ripgrep/index.ts#L109) 的搜索实现。

用 `discover_commands` 的 `includeInvocations: true` 查找包级测试、构建或类型检查。对能从 `packageManager`、锁文件或已声明的工作区确定包管理器的脚本，结果包含可传给 `exec` 的 `invocation`，其中带有包目录 `cwd` 及拆开的命令和参数。通过包管理器运行脚本可以保留适用的生命周期钩子和工具路径。独立扫描子目录时，会使用扫描范围内的包管理器信息。目录不可读或枚举达到文件上限时，结果会保留已找到的命令，并用 `traversal.complete: false` 说明目录枚举未完成。指定的搜索根目录不可用时，工具会报告失败。

在大型工作区定位子包脚本时，可以调用 `discover_commands`，例如 `{"packageFile":"modules/prices/package.json","includeInvocations":true}`。与直接把 `path` 设成子包目录不同，这会保留当前扫描根的工作区声明和包管理器信息，只返回指定清单的脚本。`packageFile` 必须是相对于 `path` 的精确路径，用正斜杠分隔。`packageSelection.resolved=false` 表示未能在当前范围内解析该清单，不能据此断定包里没有测试。`omittedCommands` 表示超出 60 条上限的脚本数。定向查找时，如果目录枚举不完整，工具会省略 `invocation`。[源码对照和 CLI 验证](../tasks/CODING-PACKAGE-DISCOVERY-20261215.md)

配置了任务验收且未给出检查命令时，Harness 会在能确定包管理器时通过它运行工作区根包脚本，保留生命周期钩子。Makefile 验收会执行完整目标及其依赖。自动验收会跳过依赖子包目录的脚本。用 `discover_commands` 可以获取这类脚本的对应工作目录。CI 工作流片段和仓库说明里的命令仍会出现在发现结果中。它们可能依赖额外的环境准备或目录。自动验收从项目脚本和构建文件选取入口。需要把完整的 CI 命令纳入本地验收时，可以将它配置为显式验收命令。

分页读取日志或压缩后的源码时，如果请求的第一行超过字节预算，`read_file` 会把行首放在 `firstLinePreview.text`，正文 `content` 只包含完整行。预览最多 1,024 个 UTF-8 字节，同时受 `maxBytes` 限制。读到行末时，`firstLinePreview.rawLineBytes` 会给出该行不含换行符的原始字节数。

同一份文件里有多处相同的代码时，可以给 `edit_file` 的各项批量编辑传入 `startLine`。行号从 1 开始，和 `expectedSha256` 一起取自同一次版本化读取。每段原文必须从指定行唯一匹配。行号超出范围、该行找不到精确匹配、同一行有多个匹配或编辑互相重叠时，整批编辑会在写入前失败。

## 验收与发布

执行合同：[GEN1-20261008](../tasks/GEN1-20261008.md)。计划：[第一代实施规格](../plan(20261008-024527).md)。第一代必须通过固定源码全量、安全、协议、原生 Windows、CLI/Web 编码闭环和独立产物安装验收；未满足时不宣称 release 可用。

产品源码固定为 `c5bbe61fef101a8c9eb10edab673be8b2e0935e3`。本地全量525文件、9284 PASS / 0 FAIL / 14 pending，安全2143、协议52、真实CLI/Web24断言、Chromium29cases/82断言以及原生Windows安装均已通过。正式发布选择Ubuntu构建、已在Windows实际消费的同一个archive：SHA256 `f7006e6c22655d35576bbb800870bda792cfb0df4834fc9405dd55f30e9a278b`；Ubuntu50断言/19HTTP、Windows49/18，消费者无需pnpm或重新构建。

完整CI10jobs、安装CI4jobs、原生WindowsCI1job均completed SUCCESS，且绑定同一c5源码。资产已正式公开，main已推送，公开下载产品与证据包hash均核验一致；见[公开交付记录](evidence/gen1-release-20261008/README.md)。命令、退出码、源码身份、浏览器及跨平台原件见[最终验收](gen1-final-acceptance.md)与[独立复验档案](evidence/gen1-final-20261008/README.md)。缺陷、来源及验收新增问题见[审查索引](gen1-audit-index.md)。main的证据文档子提交不替代已测试产品源码，真实模型质量维持 `NOT_PROVEN`。

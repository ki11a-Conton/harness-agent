# 从大量搜索结果中定位匹配最集中的文件

基线 `0f9d6e9e`。当任务是找出匹配行最多的文件时，`grep_search` 的正文模式最多展示 5,000 行。后面的文件可能更重要。`files` 模式只给路径，逐个文件取样也无法给出准确总数。

## 源码对照与取舍

以下 15 个开源项目按与本次检索任务的相关性选取。链接固定到实际查阅的源码版本。

| 参考实现 | 采用的做法 |
| --- | --- |
| [Deep Agents](https://github.com/langchain-ai/deepagents/blob/f0e4fa3d06200b9457746f55880017194a13af07/libs/deepagents/deepagents/backends/utils.py#L1092) 按路径汇总匹配行，[Codex](https://github.com/openai/codex/blob/dcfcefa444c1da386e6ee367998d8abe710750b3/codex-rs/file-search/src/lib.rs#L299) 的文件搜索区分匹配总量与展示量 | 新增可选 `outputMode=count`。同一行的多次命中只计一次，统计覆盖所有已扫描文本文件。 |
| [Crush](https://github.com/charmbracelet/crush/blob/46995314c5553e96f72e73a48e8d2ab1cc8feb34/internal/agent/tools/grep_rg.go#L22) 限制候选数量，[OpenHands](https://github.com/OpenHands/software-agent-sdk/blob/fc1719954702f65c97f9eb8d36fc93f5d3b88e57/openhands-tools/openhands/tools/grep/impl.py#L200) 先按修改时间排序再截取，[Cline](https://github.com/cline/cline/blob/e75f316da78292d15add2865b89eec8503f24b55/apps/vscode/src/services/search/file-search.ts#L332) 的文件搜索保留较宽候选集后重排 | 按匹配行数降序排列，同分按工作区相对路径升序。每收集到 2K 项就保留前 K 项，继续处理后面的文件。K 为 `maxResults`。 |
| [Gemini CLI](https://github.com/google-gemini/gemini-cli/blob/2ecf9dce45c43d3277b417a482ec70965cc66203/packages/core/src/tools/ripGrep.ts#L157) 将每文件和总量限制分开，[Qwen Code](https://github.com/QwenLM/qwen-code/blob/e851b1a341d3a6c01e7ed49253845c1d5087bf73/packages/core/src/tools/ripGrep.ts#L358) 区分行数与字符限制 | 计数模式限制展示的文件数，拒绝会影响计数含义的 `maxResultsPerFile` 和 `contextLines`。 |
| [OpenCode](https://github.com/anomalyco/opencode/blob/59871436505a5f1a29c1e32b53ba6da7077d9463/packages/core/src/tool/plugin/grep.ts#L55) 按字节保留完整条目，[pi](https://github.com/earendil-works/pi/blob/552ada1ad5e1571f438580a820c6fdee56ee5bf3/packages/coding-agent/src/core/tools/grep.ts#L293) 分别报告数量和字节限制 | 按序列化后的 UTF-8 字节截取排名前缀，给摘要留出空间。计数结果上限为 32 KiB。 |
| [Mistral Vibe](https://github.com/mistralai/mistral-vibe/blob/35af0100f57d59ec8b259de2d448527680176943/vibe/core/tools/builtins/grep.py#L121) 和 [Kilo Code](https://github.com/Kilo-Org/kilocode/blob/a360e0ee2a86c9bfab2aa46565dfe7e2571c75a1/packages/opencode/src/tool/grep.ts#L100) 在结果中记录数量和截断状态 | `summary.scanComplete` 判断命中总数能否用于整个所选文本范围，`summary.complete` 还要求返回清单包含所有匹配文件。 |
| [Zed](https://github.com/zed-industries/zed/blob/07bdb60c87f89c437caf2064da241397e8ed1c3a/crates/agent/src/tools/grep_tool.rs#L398) 和 [Continue](https://github.com/continuedev/continue/blob/5522c6f44ca0ac3528b37244818fbfa39b5af470/core/tools/definitions/grepSearch.ts#L16) 建议缩小检索范围 | 用选中的路径继续搜索或版本化读取。降低 K 只减少展示量，缩小 `path` 或 `fileGlob` 可减少扫描工作。 |
| [Roo Code](https://github.com/RooCodeInc/Roo-Code/blob/b867ec9145750d0ae1ff7f02d35406e9bf2a0b16/src/services/ripgrep/index.ts#L105) 保留 CRLF 行边界，[Cherry Studio](https://github.com/CherryHQ/cherry-studio/blob/17311fd30c165acdfb4aac585046849e0f77e1e8/src/main/ai/mcp/servers/filesystem/tools/grep.ts#L235) 区分执行异常与空结果 | 用已有的物理行语义和正则工作线程，保留取消、超时和错误处理。没有匹配与没有成功扫描分开处理。 |

## 执行和验证

1. 通过 `ToolOrchestrator` 对照正文模式与计数模式。构造 12 个命中文件，另加 1 个无匹配文件。编号 i 从 0 到 11，文件名为两位数加 `.ts`。每个匹配行包含两次 `routeKey`，后接一行无关内容。中等样本每文件 15 + 3i 行匹配，最后一个文件再加 10 行。密集样本每文件 401 + 3i 行匹配，最后一个文件再加 1,100 行。字面量与正则分别跑一遍。
2. 在真实 Harness 回合中从排名选择文件，只读取目标首行及版本，按 SHA-256 编辑后运行独立命令。检查另一个文件未变，确认工具调用与结果正确配对。测试位于 [grep-count-coding.integration.test.ts](../packages/harness/src/grep-count-coding.integration.test.ts)。
3. 用 CLI 和 Web 接入本地脚本化 HTTP 提供方，分别在独立工作区运行。输入中五个文件含 2、4、8、16、32 个匹配行。脚本读取工具实际公布的参数，旧版按正文汇总，新版取排名首项，再执行同一组读取、编辑和校验。

| 工程对照 | 基线 | 计数模式 |
| --- | ---: | ---: |
| 中等样本，返回体字节 | 36,245 | 403 |
| 密集样本，已获得的匹配行数 | 5,000，扫描未完成 | 6,110，扫描完整 |
| 密集样本，返回体字节 | 464,553 | 405 |
| CLI 和 Web 中单次搜索结果的字节数 | 5,025 | 328 |
| 首次 HTTP 请求中序列化的搜索工具定义字节数 | 2,747 | 2,305 |

前两个样本的基线请求最多 5,000 个正文命中并包含摘要。计数请求返回前三名及所有已扫描文件的总量。密集样本的首名是 `11.ts`，有 1,534 个匹配行。正文模式仍适合查看实际代码。字节量只衡量上述任务的 JSON 或工具消息体，不能推断模型自主选择工具的成功率、实际 token 费用或速度。

## 复验与边界

运行 `pnpm typecheck`，再运行 `pnpm exec vitest run packages/tools/src/navigation-work.regressions.test.ts packages/tools/src/gen1-regex-scanner.test.ts packages/harness/src/grep-count-coding.integration.test.ts`。参数示例见[使用说明](../docs/first-generation.md)。

扫描沿用已有的目录排除、权限、稳定文件读取、512 KiB 文件上限和正则总时限。只保证单个文件读取期间的版本稳定。文件间没有事务快照，匹配行数也不能证明语义相关性。修改前必须用实际读取的版本核实目标。

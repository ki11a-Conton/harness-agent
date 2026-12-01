# 超长首行的只读预览

在基线 `9faaa549`，分页读取一条超过 1 MiB 的生成记录只能得到空正文。即使所需字段就在开头，agent 也需要再用其他工具读取该字段。

| 本轮采用或保留的做法 | 源码对照 |
| --- | --- |
| 超长行也能提供有上限的行首摘录。Harness 用独立字段表示部分内容，并同时执行页面字节预算和 1 KiB 预览上限。 | [OpenCode](https://github.com/anomalyco/opencode/blob/0531bd49eb7d4ab017ad7f456303becfcc42740a/packages/core/src/tool/read-filesystem.ts#L235)、[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness/blob/ca33fd6843b205e279c7ccb6cb73a472c78f5760/packages/fs/tool-fs/src/read-render.ts#L69) |
| 已知首行大小时提供具体信息。Harness 只在看到行末后报告不含分隔符的原始字节数，快速扫描允许该值缺省。 | [pi](https://github.com/badlogic/pi-mono/blob/1f6f319bb28992a40b99c147fffb23b65a23129d/packages/coding-agent/src/core/tools/read.ts#L318) |
| 把截断状态和后续动作放在正文前面。可用的读取预算取决于实际行长和工具上限。 | [Gemini CLI](https://github.com/google-gemini/gemini-cli/blob/2fd679bbfb4d2005031d9bef810afa6c1740bef6/packages/core/src/tools/read-file.ts#L183)、[Roo Code](https://github.com/RooCodeInc/Roo-Code/blob/b867ec9145750d0ae1ff7f02d35406e9bf2a0b16/src/core/tools/ReadFileTool.ts#L319) |
| 文件读取沿用工作区访问控制。预览随同一次获准的读取生成。 | [Cline](https://github.com/cline/cline/blob/0e7e0099cdcf5349bebc2cf86b9b5fd64650b736/src/core/task/tools/handlers/ReadFileToolHandler.ts#L70) |

在 CLI 和 Web 的本地脚本模型对照中，任务要求读取一个 2 MiB 生成文件开头的状态字段，按读取版本修改它，再运行项目测试。两个入口的工具调用都由 4 次减为 3 次，省去了一次用于查看行首的进程执行。两版的最终文件逐字节相同。这个样本衡量工具链的调用次数。

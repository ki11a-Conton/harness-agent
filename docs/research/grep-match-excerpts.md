# 长行搜索摘录

基线 `8e12a0a9` 的 `grep_search` 按命中起点选择前后文。一条生成代码中有一个 1,490 个 UTF-16 码元的匹配，给它的摘录有 2,000 个码元，固定字符串和正则搜索却都截掉了匹配末尾。

| 源码中可复用的做法 | Harness 的取舍 |
| --- | --- |
| Zed 先取得匹配范围，再根据语法节点和上下文选择展示范围。OpenCode 在限制行文本长度时仍传递子匹配的起止位置。[Zed](https://github.com/zed-industries/zed/blob/c7f714d9e4f417b0d8481d830a3c8fccfe8e4e25/crates/agent/src/tools/grep_tool.rs#L266) · [OpenCode](https://github.com/anomalyco/opencode/blob/f3b5e9fa0ae7fac2c5516ccb3481ecc3b3d15831/packages/core/src/ripgrep.ts#L298) | 先为第一次命中的内容分配摘录空间，再用余量展示前后文。正则工作线程返回匹配长度，主线程可直接生成摘录。 |
| Cline 从 ripgrep 的首个子匹配提取位置。Gemini CLI 用相对路径、行号及上下文标志标识搜索结果。[Cline](https://github.com/cline/cline/blob/0e7e0099cdcf5349bebc2cf86b9b5fd64650b736/src/services/ripgrep/index.ts#L125) · [Gemini CLI](https://github.com/google-gemini/gemini-cli/blob/2fd679bbfb4d2005031d9bef810afa6c1740bef6/packages/core/src/tools/ripGrep.ts#L570) | 截断行同时返回源文件中的匹配范围和摘录起点。沿用已有的 UTF-16 列，便于直接用 JavaScript 取出待编辑文本。 |
| Pi 对单行和总输出分别限长，并提示可重读文件。Qwen Code 在组织结果时同时考虑行数和字符预算。[Pi](https://github.com/earendil-works/pi/blob/47a73ff97d9c35c4a3268c4545755ae16bee3bd8/packages/coding-agent/src/core/tools/grep.ts#L226) · [Qwen Code](https://github.com/QwenLM/qwen-code/blob/c902004899c35ce12a4fbea223290e470bf6e54f/packages/core/src/tools/ripGrep.ts#L358) | 单行摘录仍限 2,000 个 UTF-16 码元。匹配自身超限时显示其开头和原始终点。带上下文的返回值将新增坐标计入原有字节预算。 |

按相同的输入对照 2,408 个命中，两版的文件、行、匹配起点及行截断标志逐项相同。1,869 个长行命中的完整范围可放入摘录，旧版其中 368 个缺少完整匹配文本，修改后全部可见。零宽匹配和超过预算的匹配也分别核对了原始位置。

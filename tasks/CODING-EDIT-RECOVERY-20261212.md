# 编辑失配后的定向重读

基线为 `a347e28e`。过去 `edit_file` 仅在忽略行首缩进后能找到完整代码块时建议重读。批量编辑遇到第一个失配就返回，模型无法从一次失败中定位多段需要核对的代码。

## 源码对照

以下链接固定到本轮查阅的版本。表中记录了各工具的做法以及本项目采用或保留的行为。

| 项目 | 观察 | 在 Harness Agent 中的选择 |
| --- | --- | --- |
| [Aider](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/editblock_coder.py#L84) | 汇总失败的搜索块，并逐块给出相似内容。 | 在一条诊断中关联多个失败的编辑序号。 |
| [OpenCode](https://github.com/anomalyco/opencode/blob/07a1a43eb8454276548cb488ce31b852154319b6/packages/core/src/tool/plugin/edit.ts#L207) | 用相符的行推测原块位置，限制提示范围。 | 要求首尾行匹配，并且只允许一处内部行差异。 |
| [Codex](https://github.com/openai/codex/blob/cc02805fc5bdf6690c3aae14678d5785c55909f8/codex-rs/apply-patch/src/seek_sequence.rs#L35) | 先精确定位，再放宽首尾空白。 | 只有精确匹配失败后，才忽略行首、行尾的空格和制表符来寻找重读位置。 |
| [pi](https://github.com/badlogic/pi-mono/blob/8d3d0b452c1f4fabe4bdd277df1a5dc616523fc2/packages/coding-agent/src/core/tools/edit-diff.ts#L365) | 在原始快照上检查多处编辑和范围重叠。 | 保留现有批量编辑语义，诊断也使用原始行号。 |
| [Roo Code](https://github.com/RooCodeInc/Roo-Code/blob/b867ec9145750d0ae1ff7f02d35406e9bf2a0b16/src/core/diff/strategies/multi-search-replace.ts#L448) | 匹配失败时建议重新读取，并提供行号。 | 让诊断直接给出可调用的版本化读取参数。 |
| [Goose](https://github.com/block/goose/blob/b87aff279222ebf269f228651120043023c749bf/crates/goose/src/agents/platform_extensions/developer/edit.rs#L134) | 未匹配时提供相似上下文，歧义时提示多个位置。 | 只提供位置。正文仍由独立授权的读取工具提供。 |
| [Gemini CLI](https://github.com/google-gemini/gemini-cli/blob/2ecf9dce45c43d3277b417a482ec70965cc66203/packages/core/src/tools/edit.ts#L1498) | 筛选相似候选并排除重叠位置。 | 无法唯一定位时省略建议。重读行段相互重叠时只保留第一条提示。 |
| [Qwen Code](https://github.com/QwenLM/qwen-code/blob/c0dcde158b8961108c09b897973bf76c58a34881/packages/harness/core/src/tools/edit.ts#L811) | 检查读取后的文件变动，提示重读。 | 保留写入前的版本检查，版本冲突优先于位置诊断。 |
| [Cline](https://github.com/cline/cline/blob/e75f316da78292d15add2865b89eec8503f24b55/sdk/packages/core/src/extensions/tools/executors/editor.ts#L173) | 对缺失和重复匹配分别报错。 | 区分精确匹配缺失和歧义，后者沿用已有错误位置。 |
| [Continue](https://github.com/continuedev/continue/blob/5522c6f44ca0ac3528b37244818fbfa39b5af470/extensions/cli/src/tools/multiEdit.ts#L108) | 在写入前计算多处替换的结果。 | 任一编辑失配，整个批次都不写入。 |

## 行为与边界

1. 精确替换失败后，先查找忽略行首和行尾空格、制表符后完整匹配的行块。找不到完整匹配时，检查中间是否仅增、删、改一行非空内容。首尾行须相符，且上下文至少包含两条不同的、含字母或数字的相同行。检查尊重 `startLine`、BOM 和末尾换行要求。
2. 同一批最多 8 个编辑时，可将多处失配合并成一个 `read_file` 建议。编辑序号按源码顺序排列，行段不重叠，共用默认读取预算。若其他失配无法定位、行段冲突或总量超限，保留首个失配自身的提示。批量写入上限仍为 64 项。
3. 诊断只在最多 256 Ki 个 UTF-16 码元的行尾规范化文本、最多 8192 个分行片段内查找。单个搜索块最多 4096 个码元、32 行。诊断不传回文件内容。调用方须通过读取工具核对内容，重新构造完整批次，带回该次读取的 `sha256`。
4. 未引入近似写入、自动重试或额外权限。长文件和无法唯一定位的情况仍可使用精确编辑、搜索和分页读取。

## 复验

运行 `pnpm typecheck`，然后运行 `pnpm exec vitest run packages/tools/src/edit.test.ts packages/tools/src/batch-edit.regressions.test.ts packages/harness/src/edit-receipts.integration.test.ts` 和 `node scripts/research/edit-anchor-recovery.mjs`。重点检查失配不写入、重复代码不猜测、读取拒绝仍然有效，以及重读后文件再次变动时旧版本不能提交。

离线对照使用真实文件的临时副本，人工制造搜索块失配。脚本主动解析提示，不能据此推断真实模型的自主修复率。

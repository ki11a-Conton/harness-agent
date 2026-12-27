# 先看文件结构，再按名字定位

基线为 `ec88da9fadb96ef94e9e39667a451a974ee39062`。在这一版的 `packages/tools/src/command-discovery.ts` 中，完整大纲有 140 条定义。若先看 12 条，只能看到一个函数。另一个可复现的场景是前面的函数含有 5100 次调用，默认语法索引会在到达后面的声明之前耗尽 5000 个标签的预算。

## 参考的实现

- [Serena 文件概览](https://github.com/oraios/serena/blob/4ae5e870e05804d7c05f296f199848061670bbcf/src/serena/repl/api/lsp_api.py#L398-L416) 让调用方按所需层级了解文件。Harness 用语法节点区分函数内部和外部，给类和模块保留展示成员的空间。
- [Goose 的类与函数清单](https://github.com/block/goose/blob/250d77def390b48065d22aa8841e1404361b69d8/crates/goose/src/agents/platform_extensions/analyze/format.rs#L86-L120) 和 [Aider 的 TypeScript 标签查询](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/queries/tree-sitter-languages/typescript-tags.scm#L1-L36) 按声明种类提供线索。这里沿用原来的定义识别和源码顺序，无需额外解析器。
- [Zed 的大纲筛选](https://github.com/zed-industries/zed/blob/653d9b9fb1201edc55902db5996e190e260f720c/crates/agent/src/outline.rs#L96-L113) 先筛选再限制页长。这里仅匹配名字中的字面片段，不解释正则。

## 使用方法

只记得函数名中有 `discover` 时，可以向 `symbol_search` 传入以下参数。

```json
{"mode":"outline","path":"packages/tools/src/command-discovery.ts","outlineScope":"structure","outlineQuery":"discover","maxResults":10}
```

- `outlineScope` 与 `outlineQuery` 可独立使用，仅限大纲模式。省略两者保留原有结果、顺序和上限。
- `structure` 在现有 Tree-sitter 遍历中保留可调用声明的名字，跳过参数和函数体。外部的类、方法、字段、变量等仍按已有语法标签规则展示。工厂函数里创建的对象方法、内部类、嵌套函数和局部绑定也会省略。查找它们时应去掉此选项。该视图并非对外导出清单。
- 结构视图只收集定义标签，完整索引和结构索引使用不同缓存键，共享原来的缓存上限。文件解析、哈希和语法错误检测仍覆盖整个文件。单文件、忽略规则、权限、取消信号和字节限制保持原样。
- `outlineQuery` 为 1 至 128 个 UTF-16 代码单元的非空白名称片段。对名称和片段做 NFKC 规范化及小写转换，按子串匹配。它在索引之后、条数和 64 KiB 输出截断之前生效。返回的拼写、位置和可用的声明范围保持原样。
- `definitionsObserved` 为选中范围内已观察到的定义数。提供名称筛选时，`definitionsMatched` 为展示截断前的匹配数。`complete` 仅涵盖所选范围和片段。解析错误、索引预算耗尽或输出截断时，不能用空结果断言符号不存在。编辑前仍须按范围或行号进行版本化读取，并检查版本是否一致。

## 复验

在基线与候选分别运行 `pnpm typecheck` 后，在候选工作区执行下面的命令。

```sh
pnpm exec vitest run packages/tools/src/syntax-outline.regressions.test.ts
node scripts/research/syntax-outline.mjs /path/to/compiled-ec88da9f --structure
```

包含新用例的同一测试文件在基线 14 项失败、13 项通过，候选 27 项全部通过。使用真实编译后的 CLI 和本地脚本化 SSE 服务，任务是找到源文件中唯一以 quote 开头的函数，按声明范围取得版本化内容，严格编辑并独立验证。前一个函数中有 64 个同前缀的局部变量。未知名时两侧初次都最多请求 8 条，触及展示上限后可再请求 128 条。已知名时直接按名称查找。

| 场景 | 服务请求 | 工具调用 | 定位回执字节 | 批准次数 |
| --- | --- | --- | --- | --- |
| 未知名 | 5 → 4 | 4 → 3 | 6178 → 431 | 2 → 2 |
| 已知名 | 4 → 4 | 3 → 3 | 527 → 527 | 2 → 2 |
| 拒绝编辑与验证 | 7 → 6 | 4 → 3 | 6178 → 431 | 0 → 0 |

允许时两侧初始和最终文件的哈希分别相同，检查脚本只记录一次成功。拒绝时均未修改文件，也未产生成功标记。定位回执只计发现阶段的工具结果。提供给模型的工具定义从 1767 增至 2065 字节。本实验没有测量总 token、真实模型选用率或端到端任务成功率。

## 仓库源码抽查

对基线中 15 个文件按默认上限请求大纲，候选默认结果与原版逐项相同。其中 13 个文件在两种视图中都完整，完整大纲合计 118421 字节，结构视图 33889 字节。这里比较的是序列化输出，结构视图主动省略局部定义。上述 `command-discovery.ts` 从 140 条变为 37 条。再按 `discoverCommands` 筛选，命中一条，实际回读第 568 至 575 行且文件版本一致。

样本为 `packages/tools/src` 下的 `syntax-index.ts`、`read-ranges.ts`、`navigate.ts`、`orchestrator.ts`、`command-discovery.ts`、`edit.ts`、`read-scope.ts`、`syntax-parser.ts`、`tools/navigation-tools.ts`，`packages/core/src/runtime` 下的 `recovery-controller.ts`、`model-call-controller.ts`，`apps/web/src/deepseek` 下的 `activity.ts`、`session.ts`、`files.ts` 和 `packages/harness/src/create-harness.ts`。字节汇总排除了完整大纲超出默认展示上限的 `edit.ts` 和两种视图均有语法解析错误的 `create-harness.ts`。

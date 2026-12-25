# 符号语法检索先筛选候选角色，再施加结果上限

`symbol_search(mode="syntax")` 原先将同名声明排在引用之前。在有大量同名示例、导入或者声明的代码库中，任务若需要定位实际使用位置，默认排名可能使前几条结果全是声明，挤掉所需引用。可以选择角色，不必为了获取引用而先扩大整个查询。

```json
{"symbol":"calculate","path":"src","mode":"syntax","role":"reference","maxResults":3}
```

## 参考与实现边界

实际阅读了两份上游源码：[Aider RepoMap 将语法标签按定义与引用分类](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/repomap.py#L317-L336)，[再以独立的定义/引用集合建立关系](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/repomap.py#L447-L468)；[OpenCode LSP 工具分别提供 goToDefinition 与 findReferences](https://github.com/anomalyco/opencode/blob/c618499abc63a8f3006ab640c698e45b1e77ccf8/packages/opencode/src/tool/lsp.ts#L80-L84)。Harness 只采用分开请求不同角色证据的原则，复用已有的 Tree-sitter 标签与索引，不启动 LSP，不尝试推断语义绑定关系。

- 只允许显式 `mode="syntax"` 时提供 `role`，合法值为 `definition`、`import`、`reference`。默认 lexical、显式 lexical、可选的本地 JS/TS definition 定位模式，都拒绝混用。普通语法查询未提供 role 时完全保留输出、默认排序和结果边界。
- 在排序与 maxResults 限制之前筛选同名标签的指定角色。结果含 `roleFilter`，因此 `complete=true` 只代表当前索引边界内这个角色的结果未被截断，不代表其他角色没有命中，也不代表全项目语义关系完整。文件/字节/节点/时间索引边界、解析错误、不完整结果及 64 KiB 输出上限全部保留。
- 仍以相同的工作区/路径范围和 .gitignore 规则索引，跳过已有禁止范围和链接，不引入新的文件访问或副作用。该选择器减少的是输出和模型交互，不降低完整索引本身的扫描成本。名称匹配继承原有 NFKC/大小写归一规则。
- AST 标签可能漏掉角色或存在同名的不相关候选；`semantic=false` 保持不变。不能据此进行自动跨文件重命名或推断调用图。后续必须另行带版本读取，核对 SHA-256、实际上下文后，才可严格编辑并独立验收。ToolOrchestrator、权限、沙盒与 verification 不变。

## 验收

基线 `a55d9e93ff991a37158a27e4805b0396937b5c5f`。各自执行 `pnpm typecheck`，从候选检出执行：

```sh
node scripts/research/syntax-role-filter.mjs /path/to/compiled-baseline
node scripts/research/syntax-role-filter.mjs /path/to/compiled-candidate
```

离线脚本模型通过真实 CLI 和本地 SSE 服务执行同一任务：修改真正的 `calculate(1)` 引用为 `calculate(2)`，且不修改导入、声明或任何其他文件。初始查询限额相同（3），密集场景的额外定义全部同名。旧模式第一次因定义排前而看不到引用，需扩大到 10 条；候选通过公开 schema 的 role 选择一次取得所需引用且完整。两边检查命中和版本读取的 SHA-256 相同，严格编辑一次，逐字节核对非目标文件，并由 `--verify` 执行一次独立 Node 检查。无额外同名定义的任务为对照。

| 场景 | 检索工具输出累计 UTF-8 字节 | 工具调用 | 脚本模型请求 | 审批次数 | 验收 |
| --- | ---: | ---: | ---: | ---: | --- |
| 同名声明干扰 | 3074 → 453 | 4 → 3 | 5 → 4 | 2 → 2 | 两者 verified_complete |
| 无额外同名声明 | 928 → 453 | 3 → 3 | 4 → 4 | 2 → 2 | 两者 verified_complete |

本地 Linux 实测。旧版一开始扩大查询或已知具体文件时也可能一次找到。字节数仅是特定工具返回正文，不是总请求字节或 token 用量；未测试真实模型自主选型、实际成功率、延迟、费用或原生 Windows。

[定向回归](../packages/tools/src/syntax-role.regressions.test.ts)：基线 9 项失败、1 项对照通过；候选 10 项通过。覆盖普通/可选本地 definition 工具的 schema、三个角色分别筛选、精确 cap、空结果/不完整扫描、跨语言、64 KiB 截断、混合模式拒绝、默认行为、忽略规则和权限/取消。

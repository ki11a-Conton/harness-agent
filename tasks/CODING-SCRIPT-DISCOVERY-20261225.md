# 在已知包内定位指定的验证脚本

当任务已经指定 `test:zz-display`，而目标包有 65 个其他测试脚本时，即使知道 `packageFile`，普通命令发现的 60 项限额也可能把精确目标排除。重新读取全部清单能拿到脚本文本，但需要结合此前的包管理器、工作目录证据。现在可在一次命令发现中核对二者。

```json
{
  "packageFile": "modules/prices/package.json",
  "scriptName": "test:zz-display",
  "includeInvocations": true
}
```

## 源码对照

[VS Code Copilot Chat 固定版本的 TasksService](https://github.com/microsoft/vscode-copilot-chat/blob/5863f5a7088958050792b5dccbe8b46c6e13eccc/src/platform/tasks/vscode/tasksService.ts#L58-L69) 先在指定工作区中识别任务，使用精确的类型和标签确认身份。[任务表示函数](https://github.com/microsoft/vscode-copilot-chat/blob/5863f5a7088958050792b5dccbe8b46c6e13eccc/src/extension/tools/node/toolUtils.task.ts#L7-L15) 对脚本任务保留其 script 标识。借鉴精确身份与工作区范围的原则，不移植 VS Code 任务执行、模糊匹配或任务创建逻辑。在 Harness 中使用现有的包清单及包管理器证据，仅新增一次查询的脚本过滤。

## 边界

- `scriptName` 需要显式指定 `packageFile`，只匹配该清单中、现有工具能够分类的非空字符串脚本。大小写敏感，不匹配脚本命令内容或同名包。参数为 1–128 个字符，首字符必须是 ASCII 字母或数字，其余允许字母、数字、点、下划线、冒号和连字符。无通配符和命令字符串。
- `scriptSelection.resolved` 表示该次发现找到了符合上述条件的精确脚本，而不是执行或通过验收。未找到时不返回根包或相似脚本作为替代。不能据此断言不存在未分类脚本、测试或其他入口。继续查看 `packageSelection.resolved` 以及 `traversal`。
- 精确筛选在排序与原有 60 项结果限额之前完成，返回清单及 summary 仅含匹配项。`packageSelection.omittedCommands` 仍表示识别到却没有返回的命令数，因此在此模式下也包括有意筛除的其他脚本。
- 保留 [精确包选择](CODING-PACKAGE-DISCOVERY-20261215.md) 的成员、路径、继承包管理器、20,000 文件上限、权限和取消约束。部分遍历时不生成推断的 invocation；未知或冲突的包管理器也不会生成 invocation。不新增文件读取路径，也不执行发现的命令。运行命令始终要经过独立授权和执行门控，验证结果另行检查。
- 只改变显式提供该参数时的发现结果。原有广义发现、包级发现以及宿主自动发现和缓存没有变动。

## 配对复验

基线为 `cf4012977b87527f108f247f5af78b6a65376cb7`。两份检出分别执行 `pnpm typecheck`，再从候选检出运行：

```sh
node scripts/research/exact-script-discovery.mjs /path/to/compiled-baseline
```

本地 SSE 脚本驱动真实 CLI。两边都从同一个目标包查找指定脚本；旧版若未在有界清单中看到精确入口，就保留已有的工作目录和 npm 管理器证据，再带版本读取清单并查找脚本。候选版一次发现即可返回脚本文本及 invocation。两者只从脚本文本确定测试文件名，再读取实际断言、版本化读取源码、严格编辑一次。均不执行发现的命令，由独立的 `--verify` 执行实际断言并记一次回执。脚本核对每个文件的最终字节、编辑版本及审批次数。

| 场景 | 发现结果 + 补读清单 UTF-8 字节 | 工具调用 | 模拟模型请求 | 审批 |
| --- | ---: | ---: | ---: | ---: |
| 同包其他 65 个测试脚本 | 18,412 → 625 | 5 → 4 | 6 → 5 | 2 → 2 |
| 该包仅有目标脚本 | 563 → 624 | 4 → 4 | 5 → 5 | 2 → 2 |

四次均为 `verified_complete`，同一最终 SHA-256、一次独立验收。首次请求的该工具定义为 855 → 1,107 字节，新字段必须明确说明使用边界。旧版本若一开始就单独读取清单并具备包管理器证据，也可能免于补读。该离线实验只验证指定策略的操作次数及消息大小，不证明真实模型选择率、成功率、费用或延迟改善。

[回归用例](../packages/tools/src/search-completeness.regressions.test.ts) 覆盖超限定位、继承 runner、同名干扰、大小写、未分类脚本、缺失目标、部分枚举、错误参数、权限和取消。新增六项中基线五项失败、一项门禁控制通过；候选全部通过。

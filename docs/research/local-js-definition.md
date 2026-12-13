# 从一次调用定位 JS/TS 定义

两个模块都声明了 `resolveConfig`，搜索排名能帮你发现它们，但哪一个被调用取决于导入语句。这个实验借鉴 [OpenCode V1 按文件、行、列查询定义的入口](https://github.com/anomalyco/opencode/blob/c618499abc63a8f3006ab640c698e45b1e77ccf8/packages/opencode/src/tool/lsp.ts#L11-L32)，用本地 Tree-sitter 语法树沿显式导入查找声明，不启动语言服务器、不运行项目代码。它不提供完整的 LSP 或 TypeScript 模块解析。

## 用法

默认关闭。在启动 CLI 或 Web 前设置环境变量，切换后重启并新建会话。程序中可用 `createHarness({ ...config, localJsDefinition: true })`。

| 环境 | 打开 | 恢复默认 |
| --- | --- | --- |
| POSIX shell | `export HARNESS_LOCAL_JS_DEFINITION=1` | `unset HARNESS_LOCAL_JS_DEFINITION` |
| PowerShell | `$env:HARNESS_LOCAL_JS_DEFINITION = '1'` | `Remove-Item Env:HARNESS_LOCAL_JS_DEFINITION` |

假设 `src/service.ts` 有如下两行：

```ts
import { resolveConfig as load } from "./config";
load();
```

给 `symbol_search` 的参数是：

```json
{"mode":"definition","path":"src/service.ts","symbol":"load","line":2,"column":1}
```

使用工作区相对路径和调用处的本地名称。行列从 1 起算，列按 UTF-16 码元计算。

- `unique`：在支持的范围内找到唯一声明。`definition` 包含文件、行列、声明名及该文件的 SHA-256。先用 `read_file` 加 `versioned:true` 核实源码和版本，版本不符则重新定位。修改仍须经过原有审批和验证。哈希不保证整条导入链同时不变。
- `ambiguous` 或 `unresolved`：不提供编辑目标。可用 `symbol_search` 的 `syntax` 模式或 `repo_map` 查看候选，再读源码核实。不能把排名第一当成绑定关系，也不能把无法解析当成文件不存在。

只跟踪相对路径的具名 ES 导入、重命名和显式具名再导出，不解释包名、`tsconfig.paths`、`require` 或 `export *`。导入链最多 6 个文件（含调用者），单个源文件最多 128 KiB。有潜在遮蔽、访问受限或超过预算时，不猜测目标。结果始终标记 `semantic:false`。

显式导入 `./live.jsx` 时也会核对同名的 `.tsx`、`.ts` 和 `.js` 文件，存在多份候选时返回 `ambiguous`。导入 `./live` 且无扩展名的文件本身存在时，返回 `unresolved`。两种情况下都不提供编辑目标。

## 离线复验

构建后运行 [配对脚本](../../scripts/research/local-js-definition.mjs)：

```sh
pnpm build
node scripts/research/local-js-definition.mjs
```

每个样本用两份独立的临时工作区，走实际 Harness 回合和工具调度。关闭选项时，脚本用 `repo_map` 查询原始导出名（即使经过重命名），只观察第一个精确同名声明，不做修改。开启时，脚本只给出调用点和本地名称；仅在定位唯一时另行读取并用 `expectedSha256` 编辑。除了运行时的差异验证，还从磁盘独立核对文件清单及每个文件的字节。

本次实测（Linux，Node 24.24.0）：5 个正例中，同名声明首次命中 2/5，调用点定位正确并仅修改目标文件 5/5。

| 样本 | 同名声明排在首位且正确 | 调用点定位并仅修改正确文件 |
| --- | ---: | ---: |
| 单一定义 | 1/1 | 1/1 |
| 两份同名实现不变，只切换导入路径 | 1/2 | 2/2 |
| 导入重命名、经中间模块改名再导出 | 0/2 | 2/2 |

另外 3 例不应修改文件：模块缺失、目标未导出该名称时返回 `unresolved`；省略扩展名且同时有 `.ts` 和 `.js` 候选时返回 `ambiguous`。三例均未请求编辑，文件内容不变。

这是固定脚本对两种定位方式的比较。两边获取的信息不同，不能据此推断模型自主选工具的效果、真实修复率、费用或速度。

# Monorepo 包级验证上下文

修复跨包公共函数时，即使已知道目标包名，旧 `repo_map` 仍向模型发送完整文件树和所有包、依赖、语言列表。新增可选查询：

```json
{"packageName":"@app/math"}
```

参考 [Aider 固定提交 5dc9490 的 RepoMap 源码](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/repomap.py) 的 `get_ranked_tags` 与 `get_ranked_tags_map_uncached`：依据当前提及节点构造引用到定义的图、个性化排名，并按上下文预算选择图内容。这里借鉴已知目标时保留相关图证据的原则，不复制 PageRank 或把符号图等同于包依赖图；依赖候选使用 Harness 已有 manifest 包图。

- `packageName` 大小写精确匹配已观测的包名称（非 glob）。仅唯一匹配时提供目标包以及直接反向依赖候选，含目录、入口路径和 test/build 等脚本提示。既不读取额外源文件，也不执行脚本或自动更换验收。依赖命名候选不是运行时真实调用或 semver 解析，可能含开发/peer 依赖。
- 使用原全局 overview resolver、缓存、workspace 声明范围、VCS/依赖目录忽略规则和 maxFiles 扫描限制。该模式不节省全局扫描 I/O；`overviewOmitted:true` 指省略模型回执中的全局清单，不同于 `includeOverview:false` 的 scoped code graph。允许 refresh、maxFiles；拒绝与 query、queryPath、maxCodeTokens、includeOverview（包括 true）混用。原来不带 packageName 的行为保持不变。
- `overviewComplete` 仅复述原文件遍历标志。依赖图基于已有启发式、可能无法解析的 manifest、每种依赖数组最多 64 个、workspace 筛选等因素；`exhaustive:false` 总是存在。名称缺省时可能来自目录而非有效 manifest；重名不选、未观测到不等于不存在。即便遍历完整或候选数为零也不能据此证明无依赖。
- 仅直接候选，不递归传递；按目录稳定排序，至多 16 行、总 JSON UTF-8 不超过 8192 B，完整保留可容纳的行。过长目标返回 targetOmitted:true，不截断路径或命令；matchedDirectDependents 与 omittedDirectDependents 只计原已观测图，未覆盖范围未知。普通命令、路径、名称作为不可信工具数据处理，不等于授权；原有 read 权限、取消、工具回执安全和后续编辑/验收审批不变。
- 仍需读取实际目标文件、检查接收包 test 的断言、严格 SHA-256 编辑、独立执行事先约定的验收。不得把候选图作为完成证据。

## 验收

基线 `9818214e`，两份检出 force build 后：

```sh
node scripts/research/package-focus.mjs /path/to/compiled-baseline /path/to/compiled-candidate
```

实际编译 CLI + 真实工具 + 本地 SSE 脚本 provider，密集样本 24 个无关包、60 个归档文件。目标 math 乘数从 10 改为 20，依据观测包图定位 cart 和 shipping 两个直接依赖方，分别读取其验证文件，再带版本读、严格编辑同一 math 文件。两端选中同一候选、同一脚本提示、同一最终 SHA-256，非目标文件逐字节不变；独立进程 `node verify.cjs` 真实执行两方断言。脚本 provider 根据 schema 选择可用新参数，非真实模型自主决策。

| 场景 | repo_map 回执 UTF-8 B | 模型请求 | 工具调用 | 审批次数 |
| --- | ---: | ---: | ---: | ---: |
| 密集 monorepo | 14127 → 649 | 6 → 6 | 5 → 5 | 2 → 2 |
| 小项目 | 2219 → 648 | 6 → 6 | 5 → 5 | 2 → 2 |
| 明确要求全局清单 | 14127 → 14127 | 6 → 6 | 5 → 5 | 2 → 2 |

成功场景均 verified_complete 并通过独立验证。错误写入、拒绝验收均在两侧退出 1、无 verified_complete（请求 8、工具 5，错误写入审批 4、拒绝验收审批 1）。错误写入的独立验证退出 1；拒绝验收虽有正确产物且独立验证退出 0，CLI 仍不虚报验证通过。密集回执减少约 95.4%，没有减少本例模型请求或工具调用数。字节数不是实际 token / API 费用，未测真实模型能力、延迟或原生 Windows。

[定向回归](../packages/tools/src/package-focus.regressions.test.ts) 6 项在旧实现均红，候选均通过；含精确匹配、重名/缺失、原始扫描不完整标志、上限/完整候选行、原 selector、实测路径边界、拒绝/取消。

相关工具及 security 套件 31 文件、2293/2293 通过；force build、typecheck、docs:verify 和 diff check 通过。

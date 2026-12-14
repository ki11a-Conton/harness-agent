# 多文件采样时保留各处命中的相邻证据

检索四份配置时，四个开关的匹配行可能完全相同，只有相邻行能告诉模型哪个是需要改的。原先即使设置了每个文件只取一个命中，首个文件的长注释也可能耗尽所有上下文预算。

## 源码对照

- [pi 的 grep](https://github.com/earendil-works/pi/blob/eb3cdcda99ff8ff9dccc8aebb8a6c3ce00b93fe4/packages/coding-agent/src/core/tools/grep.ts#L188-L197) 直接取搜索结果中的上下文，不额外重读命中文件。
- [OpenCode 的 grep](https://github.com/anomalyco/opencode/blob/e454d47935d3c641d99f97e70e3c74d54a9a204c/packages/core/src/tool/plugin/grep.ts#L48-L67) 按字节预算保留完整条目，并明确是否截断。
- [Aider 的仓库地图](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/repomap.py#L491-L528) 在有限输出中优先放入排名靠前的定义。这里只借鉴先排序再取舍，不建图，也不分析未命中的其他文件。

## 行为边界

只有同时指定 `maxResultsPerFile` 和 `contextLines` 时才按文件分配邻行。每份文件先枚举距命中最近的行，跳过命中及重复行。文件之间先留第一条邻行，再留第二条，依此类推；同级按原遍历顺序取舍。仅当新行能完整放入时才替换低优先级的旧行。最终仍按文件遍历顺序、行号展示。不保证每个文件都能分到额度。

邻行保留原 8 KiB 预算、每行 768 UTF-8 字节预览和 32 KiB 总输出限制。省略或裁剪时仍报告 `summary.contextTruncated`。不增加扫描，不更改命中、权限或编辑前的版本检查。未指定每文件上限时，仍返回原有的源顺序前缀。

## 复验

两份检出分别构建后，在候选目录运行 `node scripts/research/sampled-grep-context.mjs <基线目录>`，本轮基线为 `f5d78edd0d9cb4819db91aad715dc649d6f8fecf`。脚本启动真实 CLI 和本地模拟提供方；只按实际收到的相邻字段选择修改目标。若首搜无法比较四份配置，补做一次更窄的搜索。两组均执行同一版本化读取、一次受保护的编辑和 Node 检查，核对全部最终文件字节及审批数。

| 场景 | 首搜有完整相邻字段的文件 | 工具调用 | 模拟模型请求 |
| --- | --- | --- | --- |
| 长注释 | 1 → 4 | 5 → 4 | 6 → 5 |
| 短注释 | 4 → 4 | 4 → 4 | 5 → 5 |

四次运行都经过三次审批并得到 verified_complete。结果仅表明已有证据能省掉特定补查，不代表真实模型的普遍完成率或速度。字面量、正则、重叠窗口、拒绝读取及预算边界用例在 [navigation-work.regressions.test.ts](../packages/tools/src/navigation-work.regressions.test.ts)。

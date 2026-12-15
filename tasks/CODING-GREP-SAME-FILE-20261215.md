# 在同一个文件里核对两条线索

有四份门店配置。要给东区商品最多的门店打开缓存，直接按商品行数排序会选中西区。旧版要再搜一遍区域字段，然后取交集。现在可以在一次 `grep_search` 中用 `fileContains` 限定区域，按 `pattern` 统计商品行。

## 源码对照

- [Gemini CLI 的 ripGrep 工具](https://github.com/google-gemini/gemini-cli/blob/2ecf9dce45c43d3277b417a482ec70965cc66203/packages/core/src/tools/ripGrep.ts#L276-L289) 把主查询和附加筛选分别传入搜索器。其 [排除项](https://github.com/google-gemini/gemini-cli/blob/2ecf9dce45c43d3277b417a482ec70965cc66203/packages/core/src/tools/ripGrep.ts#L514-L522) 是正则；这里不引入第二个自由正则。
- [agrep 的文件级匹配器](https://github.com/DanielLaubacher/agrep/blob/d20381b40fe63c8be07acf38dabedfe5c4a55597/internal/matcher/filefilter.go#L35-L79) 在同一份数据上先检查文件条件，再匹配或计数。Harness 只借鉴其中一条正向条件。没有否定条件、二次打开文件或为缺少指定文字的文件统计主查询命中数。

## 边界

只有显式提供该参数才启用。它是 1–256 个 UTF-16 码元的固定字符串，按主查询的大小写规则匹配整份原文，不处理换行差异，不要求两条线索位于同一行、函数或语法作用域。正文、路径、排名都先筛选再占用返回额度。`filesMissingLiteral` 只统计已扫描但缺少指定文字的文本文件。

沿用授权范围、文件路径过滤、512 KiB 读取上限、文件稳定性检查、正则工作线程和原有结果限额。限定条件下，二进制文件被跳过也会报告覆盖不完整。命中数超限和预览截短是两件事：前者影响清单完整性，后者仍看 `truncatedLines` 和 `contextTruncated`。筛选未扩大文件权限，也没有生成可用于编辑的版本。多个文件并非事务快照。编辑前依然要带版本读取并核对条件，尤其要防止注释中的同名文字造成误判。

## 复验

基线 `ae41af229358086a8658a839be0e08af61c7bab1`。两份检出分别执行 `pnpm typecheck`，再从候选目录执行 `node scripts/research/grep-same-file.mjs <基线目录>`。测试通过本地 SSE 响应真实 CLI；按实际发布的工具参数决定能否直接筛选。基线在需要区域时取完整排名与区域路径交集。两边都读取前两行与文件版本，执行一次严格编辑，由 `--verify` 单独运行 Node 检查。脚本核对检查实际执行一次、修改前后 SHA-256 与回执一致、全部文件字节符合预期。

| 任务 | 累计扫描文件次 | 搜索返回正文（UTF-8 字节） | 工具调用 | 模拟模型请求 |
| --- | ---: | ---: | ---: | ---: |
| 东区内排名 | 8 → 4 | 695 → 386 | 4 → 3 | 5 → 4 |
| 不限制区域 | 4 → 4 | 452 → 452 | 3 → 3 | 4 → 4 |

四次运行均有两次审批，均达到 `verified_complete`。首个请求中 `grep_search` 的 function 定义从 2,363 字节缩至 2,248 字节。结果只证明这套脚本策略能省一次补查，不代表真实模型的完成率、耗时或 token 收益。使用条件可能让受命中数限制的查询走到更后面的文件，并不保证所有查询都减少扫描。

[定向回归](../packages/tools/src/navigation-work.regressions.test.ts) 覆盖字面量、正则、版本变化、截断、二进制文件、拒绝读取、越界、无效入参与取消。保留无筛选时原有输出形状与扫描行为。

# 多文件验收目标定位

现有 opt-in `coding-v2-focus` 在单一 Node/pytest 验收文件的完整搜索结果中提供零基索引。但现实任务经常需要同一 runner 验收多个文件，旧单文件识别对它不提供提示。同名历史/归档测试较多时，模型不得不逐个检查候选。

参考 [OpenHands software-agent-sdk 固定提交 fc171995 的 on_stop.sh](https://github.com/OpenHands/software-agent-sdk/blob/fc1719954702f65c97f9eb8d36fc93f5d3b88e57/.openhands/hooks/on_stop.sh) 的 `PROJECTS_TO_TEST` 路径列表：依据变更文件定位多个测试区域并分别处理，在明确范围内避免无关检查。Harness 借鉴明确多目标范围的原则，不复制自动推导/运行测试机制，不用其脚本替换用户指定的验收。

## 合约

- 仅已选 `coding-v2-focus`，且恰好一个配置的 command 验收、2–4 个不同的字面文件操作数。支持 `node --test a.test.cjs b.test.cjs`、`pytest test_a.py test_b.py`、`python[3] -m pytest test_a.py test_b.py`，以及等价结构化 argv。单一文件仍使用原索引。
- 复用原严格路径文法，去除前导 `./`，大小写精确、相对工作区、有效测试文件后缀。拒绝重复、任意 flag、shell 元字符、命令拼接、引号/空白路径、绝对或父目录路径、glob、pytest 测试 ID、过长/过多操作数和多个验收 spec。无法识别时保持原工具结果，不解析部分命令。
- 仅当原 glob `search_files` 请求 includeSummary=true、workspaceRoot 与当前 cwd 相同、扫描完整、最多 128 个命中、编码后回执不超过 16 KiB 且全部目标实际在 hits 中时返回 `summary.verificationTargetIndices`，索引按配置参数次序。原始顺序及集合不改动，不扩大搜索、不添加漏掉的路径、不复制验收命令。索引只代表原搜索中的路径候选（包括原搜索本身允许的链接路径项），不是存在/可读的保证，更不是权限或测试结果；未出现提示也不代表不存在。后续读取仍受原沙盒政策和权限约束。
- 保持原单目标路径、无 summary 数组、局部/capped/排除/缺失、similar/fuzzy、未选策略的行为。冻结的原 `coding-v2-focus` 系统提示字节不变，防止已有会话因同版本提示文字变更而无法恢复；只在 host 已配置且识别出多目标时，动态 search_files 工具描述中解释新字段。
- 未改变命令执行、计划、验收等级、默认策略、权限或审批；必须检查真实断言，不弱化测试，最终按原命令独立验收。

## 实际 CLI 验收

在 baseline `9818214e` 与候选分别 force build 后运行：

```sh
node scripts/research/verification-multi-focus.mjs /path/to/compiled-baseline /path/to/compiled-candidate
```

真实编译 CLI、生产工具和本地 scripted SSE 模型；两个当前 `flow.test.cjs` 各有真实 Node 断言，密集样本另有 6 个同名历史测试。脚本依据真实工具回执索引定位当前目标，缺少提示时依序检查现有候选内容。两边均读取两份当前断言、带版本读取并严格编辑同一源码，另行用 Node 执行原双文件验证，所有非目标文件逐字节不变，同一场景最终文件 SHA-256 相同。

| 场景 | 搜索与测试读取回执 UTF-8 B | 模型请求 | 工具调用 | 审批 |
| --- | ---: | ---: | ---: | ---: |
| 6 个同名归档测试 | 3382 → 1160 | 12 → 6 | 11 → 5 | 2 → 2 |
| 小样本（无归档） | 922 → 956 | 6 → 6 | 5 → 5 | 2 → 2 |
| 明确要求逐一检查 | 3382 → 3416 | 12 → 12 | 11 → 11 | 2 → 2 |
| 不支持的额外 reporter flag | 3382 → 3382 | 12 → 12 | 11 → 11 | 2 → 2 |
| 普通 coding-v2 策略 | 3382 → 3382 | 12 → 12 | 11 → 11 | 2 → 2 |
| 错误编辑 | 3382 → 1160 | 14 → 8 | 11 → 5 | 4 → 4 |
| 拒绝验收 | 3382 → 1160 | 14 → 8 | 11 → 5 | 1 → 1 |

前五组均 verified_complete、实际独立测试通过；错误编辑两边独立测试失败、CLI 退出 1、无 verified_complete；拒绝验收两边虽产物正确、独立测试通过，但 host 未获批准而不报告 verified_complete，CLI 退出 1。小样本和明确检查多 34 B 是新索引的实际开销。本例密集减少 6 次模型请求与 2222 B 回执数据（65.7%）；回执字节不等于模型实际 token 或 API 费用。脚本选择不是对真实模型自主表现的证据，未运行付费模型、原生 Windows 或完整 CI。

定向回归覆盖语法拒绝、顺序、重复/缺失、scope/filter/cap、权限拒绝、取消及 frozen prompt/动态说明。

初版 6 项定向回归在旧代码 4 项红、2 项既有保护绿；候选通过全部，追加 frozen prompt / host-specific tool 描述回归和编码回执边界后 7/7 通过。最终相关及 security 套件 34 文件 2319/2319 通过；force build、typecheck、docs:verify、diff check 通过。

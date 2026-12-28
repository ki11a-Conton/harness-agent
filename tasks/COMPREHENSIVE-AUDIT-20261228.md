# 2026-12-28 功能审查与回归记录

基线 `34447f8a27627476e6103c02f0081928997bfd94`。本轮检查从文件定位、编辑到自动验证的执行链，以及 Web 会话刷新和发送状态恢复。未更改 Core 调度、授权、沙箱或默认验证重试次数。

## 优先修复的误判

在只有 Makefile 的项目中，空规则之后的 `test` 会被旧版匹配目标头的跨行空白吞掉。以下示例只靠构建就能被旧版判为通过，其中两行命令使用制表符缩进。

```makefile
all:
test:
	node required.cjs
build:
	node build.cjs
```

使用编译后的 Harness 和只返回完成信号的本地脚本化模型，令测试和构建脚本各自记录运行次数。构建总是以 0 退出，测试分别以 7 和 0 退出。另做一组删掉首行的对照。每次使用独立目录和新会话，实际执行经过自动验证计划和工具调度。

| Makefile | test 退出码 | 测试执行次数 | 原判定 | 修复后 |
| --- | --- | --- | --- | --- |
| 首行为空规则 | 7 | 0 → 3 | verified_complete | verification_failed |
| 首行为空规则 | 0 | 0 → 1 | verified_complete | verified_complete |
| 首行为 test | 7 | 3 → 3 | verification_failed | verification_failed |
| 首行为 test | 0 | 1 → 1 | verified_complete | verified_complete |

发现逻辑逐行识别普通单目标，区分目标、变量赋值、续行、注释和配方。规则之间不借用命令。计划继续使用完整的 `make -f Makefile <目标>`，保留依赖和多步执行。持久化提示版本更新为 `workspace-entrypoints-v3`，旧提示在下一次发现时重建。发现逻辑仍有 12 条 Makefile 候选上限，不对 Make 宏、条件、动态目标及自定义命令前缀做完整求值。

## 其他可复现问题

| 位置 | 旧行为 | 回归要求 |
| --- | --- | --- |
| TaskVerifier | 取消后仍可发布通过结果，提前取消可能留下孤立的开始事件 | 启动前、启动回调、步骤结算、最后一次回调、宿主命令返回时均检查取消。已发生的失败保留失败结果 |
| edit_file | 在混合 LF 和 CRLF 的段尾增行，单段与批量编辑生成不同的字节 | 单段沿用所选末行的终止符。追加再撤销后恢复原始字节和 SHA-256，包括 BOM 和未修改尾段 |
| read_file | JS、TS、TSX 的类表达式没有隔开内外层方法，可能误读外层方法或误报重名 | 按变量或字段限定内部方法，匿名类阻断跨层匹配。按行读取和短名歧义处理保持原样 |
| Web 发送回执 | 一次短读被误判为文件变化，重启后无法确认已接收的消息 | 复用有大小上限的元数据读取器，逐段读完并检查 EOF。提前结束或多出字节时拒绝更新 |
| 旧版 Web 界面 | 刷新历史后用“就绪”覆盖执行或等待审批状态 | 按会话保留最后一次事件状态，停止按钮与执行状态一致，切换另一个会话时重新初始化 |

## 复验

以下三个命令包含本轮新增的 19 项回归用例。旧版分别失败 8、6、5 项。真实 Make 执行用例沿用项目的非 Windows 环境约束。Web 界面测试加载实际发布脚本，以模拟浏览器和 HTTP 事件复现刷新。独立验证器的取消测试覆盖调用方直接使用该接口的情况，主循环原本还有一次额外的取消检查。

```sh
pnpm typecheck
pnpm exec vitest run packages/tools/src/{batch-edit.regressions,read-window-early-stop}.test.ts apps/web/src/{gen1-pending-draft,legacy-send-receipts}.test.ts
pnpm exec vitest run packages/tools/src/command-discovery.test.ts packages/harness/src/{command-discovery-cache,verification-trust}.regressions.test.ts
pnpm exec vitest run packages/tools/src/verification/task-verifier.test.ts
```

另外以固定种子 320167 生成 6000 组 UTF-8 文本和短读参数，包含中文、表情、BOM、空行、独立 CR 和混合换行。5733 组有物理行可编辑，单段与单项批量编辑的内容不一致次数从 305 降到 0。分页、尾读、范围读取和进程输出游标的对照未发现差异。样本计数反映这组输入的行为，不能推断真实项目的缺陷率。

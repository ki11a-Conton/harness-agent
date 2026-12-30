# 流式工具调用、用量、CLI 进度和 Web 存储复查

基线为 `d30d9795`。在两个版本中运行相同的 33 个新增用例，基线失败 31 个，修复后 33 个通过。其余 108 个用例由本次名称筛选排除。下表的数字按用例计数，同一缺陷可能覆盖多个输入。

| 场景 | 基线失败数 | 回归要求 |
| --- | ---: | --- |
| 流式工具参数中的非法 UTF-8 | 2 | 整块和逐字节接收都返回不可重试的协议错误，不发布工具增量。合法的 U+FFFD 以及正常结束后才到达的坏字节是两个通过的对照 |
| 取消或结束时底层清理迟迟不返回 | 4 | 正常结束、取消和 HTTP 错误读取都释放读取器锁。响应体没有跟随请求取消时，主动停止诊断读取 |
| 空用量、占位值和仅包含缓存诊断的帧 | 7 | 继续等待有效计数、传输结束或取消。不能用先前帧的数字把当前诊断当成最终用量 |
| 缓存命中和未命中分帧上报 | 5 | 按累计快照核对输入总数，忽略冲突的命中量，允许明确更正为零，保留先前事件原值 |
| CLI 轮询之间完成的回合 | 3 | 等待最后一次轮询完成，按事件序号补发本回合尚未显示的进度。内存和持久化会话都不重复 |
| Web 读取途中遇到文件消失、提前结束或非法编码 | 10 | 区分首次缺失和已确认文件存在后的错误。会话、发送回执、计划任务和工作区均保留原状态，读取失败时不会以空状态继续更新 |

## CLI 复现

真实 CLI 进程访问回环地址上的模拟 OpenAI 服务，使用独立的临时项目和数据目录。测试通过 CLI 正常审批流程向临时项目写入一个文件。把工具参数中的一个字节改为非法值后，旧版发出两次模型请求，出现一次审批，批准后写入被改变的内容，并报告正常结束。修复后只发出一次请求，以 `model_error` 退出，无审批，文件未创建。对照组中的合法中文、表情和 U+FFFD 按原文写入。

另一次验证在结束后启动新进程，用 `chat --continue` 的 `/usage` 查询用量。结束帧含空对象或仅有无效缓存字段时，修复后都恢复了输入 137、输出 23。输入 137、命中 37、未命中 80 时不展示有冲突的命中值，未命中改为 100 时仍展示 37。每组只请求一次模型，恢复会话没有重发。

## 仓库内复验

在已安装依赖的仓库根目录用 Bash 执行。做旧版对照时，在独立的基线副本里仅覆盖下面五个测试文件。

```bash
pnpm typecheck
pattern='completion across partial usage|coherent cache counts|UTF-8 boundaries on the model stream|pending diagnostic read|CLI progress|ENOENT during|previously accepted message again|does not overwrite a schedule|malformed UTF-8 in a saved title|workspace read failure'
pnpm exec vitest run --no-cache packages/model/src/openai-{cache-usage,stream-footer,response-boundaries}.regressions.test.ts apps/cli/src/gen1-chat.test.ts apps/web/src/deepseek/metadata-io.regressions.test.ts -t "$pattern"
pnpm test:security
pnpm docs:verify
pnpm test --hookTimeout=90000
N2_RUN_RELEASE_E2E=1 pnpm exec vitest run apps/cli/src/n2-release-cli-forward.test.ts
pnpm benchmark:smoke
```

补充检查使用两个固定种子。167025 生成 10000 组流分片、UTF-8 输出和混合换行编辑样本。320167 生成 6000 组文件分页、尾读、范围、编辑和进程输出样本。样本只覆盖给定输入范围。冒烟基准使用桩模型，用来检查启动与用量统计，真实模型的任务质量需要另行评估。

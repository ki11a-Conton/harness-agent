# 持久化、会话恢复、模型重试和 Web 关闭复查

在基线 `132b69df` 和修复版上运行相同的 41 个新用例。基线失败 36 个，另有 5 个对照通过。修复后 41 个全部通过。下表按失败用例计数，多组输入可能对应同一个缺陷。

| 范围 | 基线失败数 | 如何复现及修复后的行为 |
| --- | ---: | --- |
| 事件日志 | 6 | 修改追加、列表或流返回的对象，原先能让下一次序号从 1 跳到 99。现在缓存与调用方隔离，提交时捕获 JSON，重启前后保持一致。另测了尾行和编码 |
| 会话 | 4 | 创建会话、回合、消息和状态后立刻修改参数。现在保存调用时的 JSON 表示，兼容 Buffer 的原生序列化。消息与状态读取会报告无效 UTF-8 |
| 恢复记录 | 2 | 排队时修改尝试次数和租约，或在错误文本中写入非法字节。现在保存原请求，损坏记录沿用隔离机制，重启后也不能自动重置重试预算 |
| JSONL 记忆 | 8 | 写入、更新、删除或反馈时，保留无关行的原始字节，包括格式不同的旧版行和损坏行。读取和迁移只跳过坏行。等价目录拼写共享写入锁 |
| 共用日志工具 | 5 | 真实文件每次只允许追加 1 或 5 字节。按实际写入字节继续，零进展报错。追加前检查文件尾，避免把两个对象拼成一行。严格校验拒绝非法编码和数组记录 |
| 模型重试 | 7 | 429 响应中的 `Retry-After: -45` 会被 JavaScript 当成 2045 年的日期。无效值现在使用原有退避策略。保留整数秒数和三种 HTTP 日期，按 UTC 处理旧格式的年份 |
| Web 关闭 | 4 | 用回环 TCP 连接验证，宿主在等待服务清理之前就停止监听。即便某个服务抛错，也等待其他服务关闭完毕，再向调用方报告错误 |

Web 关闭顺序的初版调整会让双订阅连接等到 HTTP 保活超时。结束事件流后再清理一次空闲连接，沿用原有的 1 秒时限。双订阅和关闭失败场景一起连续跑了三次，均正常结束。

## CLI 重启对照

使用编译后的真实 CLI、独立临时项目和本地模拟模型。第一次启动发送第一轮消息，第二次用 `chat --continue` 继续对话，第三次用 `/usage` 查询最近一轮。每次只从一个文件末尾移除一个 LF，保留完整 JSON。

| 输入 | 基线三个进程退出码 | 修复后三个进程退出码 |
| --- | --- | --- |
| 完整日志 | 0、0、0 | 0、0、0 |
| 事件日志末行无 LF | 0、0、1 | 0、0、0 |
| 消息日志末行无 LF | 0、1、1 | 0、0、0 |

修复版每组均发出两次请求，第二轮带上第一轮回复，第三次读取显示末轮输入 137、输出 23。对已经拼接或截断的损坏 JSON 不做猜测性修复。

## 复验方式

在独立的干净工作区安装依赖。以下 Bash 命令只筛选新增用例，排除的 122 项在完整测试时照常按仓库配置执行。对照时把八个测试文件复制到独立编译的基线副本中，保留原实现。

```bash
pnpm typecheck
suites=(packages/{memory/src/memory-store,session/src/session-store,events/src/event-cache-concurrency,harness/src/recovery-record-integrity.regressions,store-integrity/src/journal-integrity.regressions,model/src/openai-retry-wait.regressions}.test.ts)
pattern='JSONL memory preservation|recovery record snapshots|event journal ownership|durable session snapshots|durable journal boundaries|Retry-After HTTP syntax'
suites+=(apps/web/src/{server,deepseek/transport}.test.ts)
pattern+='|Web shutdown completion'
pnpm exec vitest run --no-cache "${suites[@]}" -t "$pattern"
```

完整测试需要已提交的干净工作区，否则晋级实验会在源代码检查处提前退出。安全与性能测试有独立入口。

```bash
pnpm test --hookTimeout=90000
pnpm test:security
pnpm docs:verify
N2_RUN_RELEASE_E2E=1 pnpm exec vitest run apps/cli/src/n2-release-cli-forward.test.ts
pnpm benchmark:smoke
pnpm test:perf
pnpm test:soak
```

另外以两批各 50000 个独立键检查进程内写入锁的回收。等待同一键的后续写入仍按顺序执行，最后一个写入完成后移除空闲队列。Node 24 在显式垃圾回收后测得的堆增量由约 13.3 MiB 降至约 1 KiB。堆占用值随环境变化。这里的并发验证限于单进程 JSONL 存储，不推断多进程并发或真实付费模型的表现。

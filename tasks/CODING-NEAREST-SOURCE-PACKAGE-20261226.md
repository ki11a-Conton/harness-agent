# 从已知源文件定位最近的包级验证命令

在嵌套 monorepo 中，即使模型已知道要修改的源文件，也经常必须先搜索所有 package.json，再选择最近的 manifest，最后调用 discover_commands.packageFile。直接猜根部 npm test 可能运行错误的包。本次新增显式只读 selector：

    {"forSourceFile":"packages/web/src/deep/module/rate.cjs","includeInvocations":true}

参考 [OpenCode 固定提交 74effa8 的 LSPServer.NearestRoot 源码](https://github.com/anomalyco/opencode/blob/74effa8eec01b3cb816178a37921333420fe2d82/packages/opencode/src/lsp/server.ts)：从源文件 dirname 沿父级查找配置 marker，限制在 Instance.directory，使用最先发现的 marker。Harness 借鉴明确源文件的最近边界，而非自动运行 LSP 或其 fallback 机制，并保留已有 command discovery 访问和 runner 证据。

## 合约

- forSourceFile 是相对于 discovery 的 path（默认 workspace cwd）的精确文件名，限 1024 UTF-16 单元/32 路径段；禁止绝对、点段、父目录、glob、Windows 不合法标点、控制字符、空路径段。必须是原有完整枚举实际观察到的非链接普通文件，且在同一 workspace 范围内，源内容不读取。
- 仍使用原 discover_commands 20,000-file 全局扫描、忽略目录和 workspace member 候选；未减少扫描 I/O、未添加未知路径探查。沿源路径祖先在**已观察**的 marker 中取最近 package.json；遍历不完整、未观察到源文件或 marker、不允许的来源均不作猜测。遇到观察到的更近非普通 marker（目录/特殊 inode、链接），或者不可读、非法、过大、未获现有 workspace member 规则准入的 manifest，不改选父级。
- 扫描只额外记录本次精确祖先 marker 集（最多32个 package.json 和一个 root pnpm-workspace.yaml），不会收集全局未知非普通路径。先用原 workspace admission 检查最近候选，再读该 manifest；排除包不会为 source selector 打开其内容。root package.json、pnpm-workspace.yaml 与已准入的选定 manifest 使用既有安全 reader，256 KiB 实际字节上限、strict UTF-8、路径/描述符身份校验、取消；同次已读元数据复用。观察不是跨文件原子快照，不代表实时验收。
- 返回现有 packageSelection、sourceFilesChecked、discovered、summary 以及 sourceSelection（file、已观察的候选 packageFile、resolved、失败 reason）。resolved=false 绝不代表包不存在或没有测试；包含较近不准入包等情况的安全空结果，未经扫描的范围保持未知。只返回选定 manifest 的已有受支持脚本，保留原 60-command 上限与 omittedCommands；runner/cwd 仅来自原已有 packageManager/lockfile/workspace 证据。
- forSourceFile 与 packageFile、scriptName 互斥。已明确 manifest 时继续原 packageFile；需要精确 scriptName 时可在成功 sourceSelection 的后续调用中使用 packageFile+scriptName，原精确路径与原全局 discovery 无改变。并行开发的 kind selector 若合并，语义应在本次 package scope 已观测到的 discovered candidates 上筛选，未知 scope 不得从零计数推断不存在；本基线尚无 kind，不在本 PR 新增或重新实现其行为。
- 不执行脚本、不修改文件、不改权限/默认策略、工具注册或最终验收等级。脚本提示与路径不是执行授权；应检查原实际断言、严格版本编辑，再执行预先独立配置的验证。

## 实际 CLI 验收

基线 9818214e 与候选分别 force build 后运行：

    node scripts/research/source-package-focus.mjs /path/to/compiled-baseline /path/to/compiled-candidate

本地 scripted SSE provider 通过实际编译 CLI 调用生产工具。密集样本含40个归档包；模型已知深层源码路径。旧版用 search_files 对真实已返回 manifest 路径选最近，再用 packageFile 发现脚本；候选根据实际公开 schema 使用 forSourceFile。两边均核对同一 test script、npm invocation 和 cwd，读取实际断言、带版本读、严格编辑同一源文件。独立进程真实运行 npm --prefix <package> run test（两个 Node 断言）；同场景最终文件 SHA-256 一致，所有其他输入文件逐字节相同。

| 场景 | 搜索+命令发现回执 UTF-8 B | 模型请求 | 工具调用 | 审批 |
| --- | ---: | ---: | ---: | ---: |
| 40 个归档包 | 2051 → 644 | 6 → 5 | 5 → 4 | 2 → 2 |
| 小单包 | 526 → 551 | 6 → 5 | 5 → 4 | 2 → 2 |
| 明确 packageFile + scriptName | 569 → 569 | 5 → 5 | 4 → 4 | 2 → 2 |
| 错误编辑 | 2051 → 644 | 8 → 7 | 5 → 4 | 4 → 4 |
| 拒绝验收 | 2051 → 644 | 8 → 7 | 5 → 4 | 1 → 1 |

前三场景两边 verified_complete、独立测试通过；错误编辑和拒绝验收两边 exit 1、无 verified_complete。错误产物独立测试失败；拒绝验收时独立进程通过，但 host 无批准，不虚报成功。本例密集节省约68.6%相关回执、一轮模型请求，单包因增加来源回执实际多25 B。回执字节不等于 token、费用；脚本策略不是实际模型自主能力，未测试付费模型、原生 Windows或完整 CI。

初版 7 项回归旧实现6红1保护绿；追加近端非普通 marker、未准入 manifest 未打开等控制，最终定向检查包括 scope/语法、workspace admission、覆盖限制、链接/超大/非法 manifest、原 selector、权限及取消。

最终 8/8 定向回归，相关与 security 套件 31 文件 2300/2300 通过；force build、typecheck、docs:verify、diff check 通过。

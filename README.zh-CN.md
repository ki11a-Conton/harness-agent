# Harness Agent（智能体运行时）

从 [GitHub 最新正式版](https://github.com/ki11a-Conton/harness-agent/releases/latest) 下载 CLI 和 Web 共用的便携包。发布页提供启动命令、SHA-256 校验值，以及该归档在 Ubuntu 和 Windows 上的验收记录。开源参考和能力范围见[第一代交付说明](docs/first-generation.md)。

Web 在 `/` 使用 Harness Agent 品牌界面并接入真实 Harness，Preview Notice 和首页 Preview 标记已移除；旧 UI 保留在 `/legacy/index.html`。普通编码流程已通过相同独立包在 Ubuntu/Windows 的实际浏览器验收，详见[当前交付与缺口](docs/web-deepseek-delivery.md)和[执行计划](plan.md)。完整默认 UI parity 与付费模型质量仍未证明。

一个 TypeScript **智能体运行时**：**会话单一所有者**（SessionActor）、**实时流式 SDK**、**纵深安全门禁**，以及**基准驱动的机制演化**。

基于 pnpm workspace 单体仓库：`packages/` 下 **24 个 `@ar/*` 包**，外加 `apps/cli` 与 `apps/web`。

> [English](./README.md) · 中文

---

## 目录

- [这个仓库是什么](#这个仓库是什么)
- [核心亮点](#核心亮点)
- [仓库结构](#仓库结构)
- [快速开始](#快速开始)
- [CLI 快速上手](#cli-快速上手)
- [使用真实模型](#使用真实模型)
- [Benchmark 挑战者](#benchmark-挑战者)
- [发布门禁](#发布门禁)
- [CI 流水线](#ci-流水线)
- [设计要点](#设计要点)
- [架构文档](#架构文档)
- [状态：已完成 / 进行中 / 未完成](#状态已完成--进行中--未完成)
- [验证真值与诚实政策](#验证真值与诚实政策)

---

## 这个仓库是什么

本仓库既是**运行时**（会话 actor + 编排 + 工具 + 安全），也是**评估平台**
（benchmark、配对评估、晋升信封、发布证明）。运行时架构已 **FROZEN**：P38.4 冻结之后的
改动必须属于以下某一类才被允许——可复现的正确性缺陷、安全漏洞、发布完整性缺陷、
被证明源自 Harness 基础设施而非模型/策略的 benchmark 失败、或可归因于运行时的测得性能
回归。

一切会影响实验实际行为的内容都被折叠进一份**规范的、内容寻址的执行计划**
（executionPlan：套件、用例集合 + 每用例输入指纹、限额、隔离姿态、晋升资格、
provider/model 身份、judge 版本、源码快照、预登记决策策略）。晋升级证据必须携带完整
计划、完整样本网格与完成标记。注意：**字段内部一致仍可能是语义上不可能的组合**
（例如 `insecure-local` 隔离却声明 `promotionEligible=true`），因此资格由
evaluator / writer / promotion loader 三处共享的**语义校验器**强制执行，字段一致本身
不等于合法。

## 核心亮点

- **SessionActor —— 每个会话只有一个所有者。** 通过统一的状态机
  （`idle → starting → running → closing`）保证 `activeTurn ∈ {0,1}`。跟进队列、
  steer、中断、取消与卸载共享同一条可线性化的准入路径；持久化跟进只有在 turn 创建
  成功后才标记消费。
- **LoadedSessionManager —— 代数（generation）围栏。** 旧的在途加载在
  unload/close 之后永远无法"复活"，也无法删除新代次的单飞（single-flight）条目。
- **流式优先 SDK。** `runStreamed()` 先订阅再调用 `turn/run`，并在终端完成之前返回。
  所有终态路径（事件、abort、transport EOF、缓冲溢出、invoke 错误）**恰好结算一次**
  并释放全部运行期监听器；事件通道有界（4096 条），流失败是错误，绝不会伪装成正常 EOF。
- **纵深安全。** 规范路径包含性检查（EACCES/EPERM/ELOOP/EIO/深度一律 fail-closed）、
  带 shell 组合检测的沙箱执行、工具输出的 prompt 注入检测、敏感信息脱敏、审批/权限引擎，
  以及 `no-silent-catch` 静态扫描。
- **证据真值发布流水线。** `agent audit --strict` 要求文档真实性 **且** profile 需求
  **且** 当前 HEAD 的执行证据（测试 + 基准，kind 严格匹配）。`agent release verify`
  只从绑定发布 SHA 的真实门禁证据推导 READY；CI 证明 job 归约证据文件——绝无硬编码
  PASS 表。
- **基准驱动演化。** `agent benchmark --candidate <id>` 让挑战者机制跑真实 harness；
  配对评估（逐 case 胜负/平）决定 promote 或 reject。第一轮演化循环拒绝了全部 4 个
  挑战者——champion 接线保持不变（见
  [`docs/evolution-decisions.md`](./docs/evolution-decisions.md)）。

## 仓库结构

```
apps/cli        CLI：run、benchmark、audit、release verify/gate、docs:verify、doctor、……
apps/web        Web 外壳（DSH harness web UI）
packages/       24 个 @ar/* 包
  agents        智能体层机制（自适应策略、委派）
  checkpoint    可恢复运行的确定性检查点
  context       上下文窗口 / 预算感知的上下文管理
  contracts     共享类型、错误分类、恢复规划器合约
  core          AgentRuntime、SessionActor、上下文、验证、恢复
  evaluation    benchmark 运行器、配对评估、执行计划协议、晋升信封、
                演化循环、champion 清单、门禁证据（V2）
  events        类型化运行时事件定义
  gateway       内存 RPC + 协议传输一致性
  harness       组合根（createHarness）、内省、作用域解析
  learning      机制学习/反馈循环
  mcp           Model Context Protocol 服务端/客户端 + 混沌测试
  memory        工作记忆工具
  model         OpenAI 兼容 provider（支持 deepseek 思考模式）
  observability 日志 / 追踪工具
  orchestration ToolOrchestrator：所有副作用都流经这里
  plugins       插件系统边界
  protocol      线协议定义
  sdk           流式优先客户端（RunEventHub、有界 PushChannel）
  security      规范路径、沙箱、进程门禁、注入/脱敏门禁、no-silent-catch 静态扫描
  session       会话准入 / 生命周期辅助
  skills        技能注册表 / 机制技能
  store         存储抽象（durable store、recovery store）
  store-integrity  存储完整性验证
  tools         生产工具集（沙箱执行器、进程约束）
```

架构契约：**Core 不得依赖 UI、provider、业务插件或外部集成；所有副作用必须经过
ToolOrchestrator，并受 PermissionEngine 与 SandboxManager 约束。**

## 快速开始

环境要求：**Node ≥ 22**、**pnpm ≥ 9**（工作区固定 pnpm 11.21.0）。

```bash
pnpm install --frozen-lockfile   # 安装（CI 使用 frozen lockfile）
pnpm typecheck                   # 全仓 tsc -b
pnpm test                        # 先 tsc -b，再跑完整 vitest 套件（单元 + 集成）
pnpm build                       # 构建所有包
```

Web 控制台：构建后在项目根目录运行 `node apps/web/dist/main.js`，打开
<http://127.0.0.1:8787>。DeepSeek Harness UI 移植、许可与使用说明见
[Web 控制台](docs/web-ui.md)。

完整套件即默认的 `pnpm test`。专项门禁：

```bash
pnpm test:coverage               # 先 tsc -b，再查各包覆盖率阈值（CI 门禁）
pnpm test:protocol               # 传输一致性
pnpm test:security               # 沙箱 / 规范路径 / 进程门禁
pnpm test:race                   # 同会话竞态套件（无 sleep）
pnpm test:chaos                  # MCP 混沌
pnpm docs:verify                 # 机器可推导的文档真实性
pnpm capability:audit            # 严格能力审计
pnpm release:verify              # 从证据推导发布结论
pnpm release:gate <gate>         # 运行单个门禁并写 V2 证据（CLI：agent release gate）
pnpm release:artifacts           # 生成发布所需的产物
```

预注册 / 证据门禁（E4-R0/R7 轮次新增中间三项）：

```bash
pnpm test:r0-gaps                # 就绪分类（31）+ 定价反例（6）= 37
pnpm test:formal-gate            # 严格 R5 正式门禁（21）+ 双平台（18）+ 离线配置（33）= 72
pnpm e4:formal-r5                # 运行 R5 正式链；未满足的不变量会以 NONZERO 退出并逐条具名
pnpm e4:formal-r5:verify <root>  # 只读复验已保留的证据包，仅凭该包本身即可复算
pnpm e4:ci-readiness             # 将 E2E 产物归约为五个「互相分离」的就绪等级
pnpm e4:dual-platform            # 把两个平台的就绪分支合并为同一 SHA 的唯一结论
```

**全程离线，不产生任何费用。** 以上命令都不会发起付费请求、不会联系真实模型服务，
`RUN_PAID_BENCHMARKS` 保持未设置。唯一的网络面是一个本地计数桩，它断言外部请求数为 **0**。
真实的付费实验与晋升是**另外一个、尚未执行**的阶段。

**部分门禁要求工作区干净（tracked tree clean）。** `prereg` 观察器、
`prereg-production-e2e.mjs` 的正向阶段以及 R5 正式链在脏工作区上都会以
`CLEAN_TREE_REQUIRED` 拒绝执行——该拒绝是正确的，但这也意味着：在脏工作区上跑，
**并不能证明这些阶段通过**。要真正执行它们，请使用隔离的 worktree：

```powershell
git worktree add --detach "$env:TEMP\clean-run" HEAD
cd "$env:TEMP\clean-run"; pnpm install --prefer-offline; pnpm build
node scripts/e4/prereg-production-e2e.mjs --out .ci\e2e.json
git -C "<repo>" worktree remove --force "$env:TEMP\clean-run"
```

清理时**不要**使用 `git checkout -- .` / `git reset --hard` / `git clean -fd`：
在共享工作区里它们会一并丢弃其他人的未提交改动。只按明确路径恢复你自己负责的文件
（`git restore --source=HEAD -- <path>`），或者干脆用 worktree 工作。

**先构建后测试的合同（E4-R57）。** `pnpm test` 与 `pnpm test:coverage` 都会先跑
`tsc -b`，因此在没有 `dist/`、没有 tsbuildinfo 缓存的干净检出上也能直接执行。这是**前置
条件**而非便利：门禁隔离套件把 `apps/cli/dist` 与 `node_modules/.cache/tsbuildinfo` 视为
**必需**的受保护资源，所以任何并发测试启动前必须先有构建产物。构建失败则门禁停止，
绝不会仍出具 coverage 成功。CI 的 `verify` job 同样在测试前先 typecheck。

## CLI 快速上手

```bash
node apps/cli/dist/main.js doctor                      # 环境与存储接线报告
node apps/cli/dist/main.js run . "说明项目结构"          # 在当前目录执行一个任务
node apps/cli/dist/main.js benchmark --suite adversarial --limit 1 --allow-stub  # 冒烟（无需 API key）
node apps/cli/dist/main.js benchmark --suite adversarial --dry-run    # 计划摘要（0 次 provider 调用）
node apps/cli/dist/main.js audit --strict              # 能力审计（发布真值轴）
node apps/cli/dist/main.js usage-audit --run <id> --strict   # E4-R24 具名运行观察审计
node apps/cli/dist/main.js release verify              # 从真实证据推导发布结论
node apps/cli/dist/main.js release gate <gate>         # 单个门禁 + 持久化 V2 证据
node apps/cli/dist/main.js docs:verify                 # 文档真实性检查
```

`run <cwd> <text>` 使用指定项目目录，运行时显示 session/turn，写文件或执行命令会逐项提示审批；输入 `allow` 允许本次操作，其余输入和 EOF 均拒绝，Ctrl-C 取消当前回合。
编程任务可用 `run /项目目录 "修复失败测试" --verify "npm test"` 要求真实验收。验收命令同样经过权限和沙箱；失败诊断以受保护工具输出传回模型，进行有界修复。配置验收后，只有回合完成且获得 `grade: verified_complete` 时，`run` 才会返回退出码 0。若验收通过前模型输出达到上限，回合仍显示 `status: completed` 以便继续对话，但退出码为 1。`chat` 以最后一轮的结果为准。没有配置验收时明确为 unverified。
连续聊天和追加消息请使用 [Web 控制台](docs/web-ui.md)。

## 使用真实模型

付费运行必须先 **dry-run** 拿到规范计划摘要，然后确认**完全一致**的计划（摘要 + 明确
支出上限）——`benchmark` 对计费 provider 两者缺一即拒绝（E4-01）。设置
`RUN_PAID_BENCHMARKS=1` 授权付费运行；仅有 API key **不是**授权。

```bash
export OPENAI_API_KEY=sk-...
export OPENAI_BASE_URL=https://api.openai.com/v1   # 任意 OpenAI 兼容端点
export OPENAI_MODEL=gpt-4o-mini                     # 或 deepseek-v4-flash 等

# 1) dry-run —— 打印规范 e4-01 计划 + planDigest（0 次 provider 调用，离线）
node apps/cli/dist/main.js benchmark --suite adversarial --dry-run

# 2) 确认 EXACT 计划并在运行前设支出上限
node apps/cli/dist/main.js benchmark --suite adversarial \
  --max-model-calls 800 \
  --plan-digest <planDigest from the dry-run output> \
  --out .ci/bench
```

支持 `deepseek` 风格思考模型：`reasoning_content` 会从流中解析、持久化到助手消息，
并在下一次请求中回传（API 要求）。

晋升级运行还额外要求**强隔离后端**（OS 级约束；例如 Linux 的 bwrap）、**可证明干净
的源码树**以及具名挑战者。不安全本地执行可通过显式 `--allow-insecure-local-benchmark`
启用，且**永不晋升**。

## Benchmark 挑战者

```bash
# champion 基线（全部候选关闭）
node apps/cli/dist/main.js benchmark --suite adversarial

# 每次只测一个挑战者机制
node apps/cli/dist/main.js benchmark --suite adversarial --candidate adaptive_recovery
node apps/cli/dist/main.js benchmark --suite adversarial --candidate memory_retrieval
node apps/cli/dist/main.js benchmark --suite adversarial --candidate tool_selector_deferred_schema
```

支持的候选：`adaptive_recovery`、`memory_retrieval`、
`tool_selector_deferred_schema`、`adaptive_context_policy`、`context_pipeline_v5`、
`memory_write_learning`、`independent_reviewer`、`delegation`、`adaptive_scheduler`。
第一轮结果见 [`docs/evolution-decisions.md`](./docs/evolution-decisions.md)
（全部挑战者被拒；champion 保留）。

## 发布门禁

| 门禁 | 命令 | 校验内容 |
| --- | --- | --- |
| 类型检查 / 构建 | `pnpm typecheck` / `pnpm build` | `tsc -b` 零错误 |
| 测试 | `pnpm test` | 完整套件（文件/测试数随代码树变化——以 CI `verify` job 输出为准） |
| 覆盖率 | `pnpm test:coverage` | 各包阈值（阈值不达标 = job 红） |
| 文档 | `pnpm docs:verify` | 文档真实性（benchmark 计数、包数量、计划入口、演化台账、能力矩阵） |
| 协议 | `pnpm test:protocol` | 传输一致性 |
| 安全 | `pnpm test:security` | 沙箱 / 规范路径 / 进程门禁 / 回归矩阵 |
| 竞态 | `pnpm test:race` | 同会话竞态套件（无 sleep） |
| 混沌 | `pnpm test:chaos` | MCP 混沌 |
| 能力审计 | `pnpm capability:audit` | 严格审计（文档 + profile + 证据） |
| 使用审计 | `node apps/cli/dist/main.js usage-audit --run <id> --strict` | 独立具名运行观察审计（E4-R24） |
| 发布验证 | `pnpm release:verify` | 仅当发布 SHA 上所有必需门禁通过时才 READY |

每个门禁还产出**持久化 V2 证据**（`release gate <gate> --evidence-dir ...`）——真实
命令、真实退出码、前后 git 状态、摘要与有界失败摘要，全部内容寻址（R12）。

## CI 流水线

GitHub Actions（`.github/workflows/ci.yml`）：

- **verify** 矩阵，**ubuntu-latest 与 windows-latest**：install → typecheck →
  test（日志 tee 保存）→ build → 具名观察运行的严格 usage 审计 → benchmark 冒烟
  （stub provider，无付费模型）→ 每 OS 9 个门禁的证据生成（P38.2-4/10，统一 V2）。
- **coverage**（ubuntu）：`pnpm test:coverage`（阈值不达标即红）+ coverage 门禁证据。
- **release-attestation**（依赖 verify + coverage）：按平台下载门禁证据、校验 SHA/argv、
  用 `pnpm release:verify` 推导结论并写 `release-attestation.json`
  （`runtimeReleaseReady` + `championPromotion.status`）。结论不是 READY 时 job 失败——
  无硬编码 PASS 表（P38-12，INV-P38.3-007）。

## 设计要点

- **单一规范化语义。** 所有文件系统包含性判断（沙箱、能力守卫、工作区管理器）都走
  `canonicalizePath`——最深已存在祖先的 realpath + 词法尾部解析；非 ENOENT 错误以
  类型化的 `CanonicalizationFailed` fail-closed。
- **绝不静默失败。** `no-silent-catch` 扫描空/仅注释 catch 块；降级路径必须输出可观测信息。
- **确定性并发测试。** 竞态测试使用门控假件与 entered 信号，绝不用 `setTimeout` 去"赌"
  某条路径已开始；最大并发直接测量。
- **单一交接真值。** 交接状态由代码 + CI 承载；`docs/evolution-decisions.md` 记录
  基准驱动演化的裁决。
- **单一计划入口。** `plan.md` 是唯一当前计划入口；`docs:verify` 强制它引用真实存在的
  计划文件（E4-00）。
- **诚实的 NOT_RUN。** 未运行的门禁记录为 NOT_RUN——`runtimeReleaseReady` 绝不用旧 run
  伪造；付费真实模型 champion 质量（`championPromotion`）在真正付费测量前保持 NOT_RUN。

架构细节见 [`docs/architecture/`](./docs/architecture/)（session-actor、
runtime-scopes、tool-snapshot、orchestration、durability、mcp-runtime、
app-server、release-integrity）。

## 状态：已完成 / 进行中 / 未完成

### 已完成 —— 已推送 `origin/main`，其 SHA 的 CI 全绿

从 **P35 → P38** 到 **E4-R12 → E4-R44** 的全部计划工作均已实现、推送
`origin/main`，并在各自 SHA 上 CI 全绿（四 job：Ubuntu 主门禁、Windows 主门禁、
Ubuntu coverage、release attestation）。逐项报告见 `docs/E4-*-report.md`；
机器可查的收口见 `docs/E4-STATUS.md`，未完成交接见
[`HANDOVER.md`](./HANDOVER.md)。

**冻结干净版本上的最终门禁（E4-R44 / K05）：**

| 门禁 | 结果 |
| --- | --- |
| `pnpm typecheck` | PASS（0） |
| `pnpm test` | **320 文件 / 5751 passed / 1 skipped / 0 failed** |
| `pnpm docs:verify` | ALL CHECKS PASS |
| `test:security` / `protocol` / `race` / `chaos` | 2133 / 52 / 23 / 12 |
| Release attestation（CI） | `runtimeReleaseReady=true`，verdict READY |

上表为历史 E4-R44 / K05 验收。**最新发布：[v1.10.0](https://github.com/ki11a-Conton/harness-agent/releases/tag/v1.10.0)**，独立包、当前固定源码验收及安装步骤见 [发布说明](docs/release-v1.10.0.md)。

最后一轮（**E4-R40…E4-R44**，K01…K05）闭环了：失败归因诊断包（并**顺带把 R39
的「全仓未绿」归因为运行期干净源树前置条件**，而非代码缺陷）、探测失败显式语义 +
promotion fail-closed、构建边界隔离（旧夹具不再进入 `tsc` 编译输入）、公开的
1,000,000 样本执行计划合同锁定，以及证据矩阵 + 最终门禁。

### 未完成 / NOT_RUN

- **真实模型 champion 质量**：`championPromotion.status=NOT_RUN` —— 未请求付费真实
  模型 benchmark；不伪称就绪。
- **`01c4ec74` 的 Windows CI 波动**（唯一仍未归因项）：该 SHA 的 Windows 主门禁两次
  尝试失败点不同，而字节完全相同的仅文档提交四 job 全绿 —— 判定为波动而非版本确定性
  结论；其事实结论仍是 `failure`。

权威的机器可查未完成清单见 [`HANDOVER.md`](./HANDOVER.md)；`plan.md` 指向当前计划文件。

## 验证真值与诚实政策

- **PASS 需要逐条验收证据**；未运行写 NOT_RUN；部分完成写 PARTIAL；已有修复只有在
  验证后才写 NOT_NEEDED。
- **绝不伪造就绪。** `runtimeReleaseReady` 来自真实 exact-SHA CI attestation；
  `championPromotion` 在真正运行付费真实模型 benchmark 前保持 NOT_RUN。
- **不降低阈值、不删除失败用例、不手改 ACCEPT** 以强行凑证据。
- 每份报告记录被测 SHA、复现前后、实现符号、测试命令/退出码与残余限制。

当前计划见 `plan.md`，公开迁移说明见 `docs/migration.md`，演化循环见
`docs/evolution-decisions.md`。

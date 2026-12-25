# 有界目录检索先看到浅层兄弟目录

当旧版 `repo_tree` 深度优先遍历一个体量大的子树时，较后出现的浅层兄弟目录可能在结果限额之外。对陌生 monorepo 的初次探索来说，浅层跨模块的路径分布常比一个模块的全部深层细节更重要。现在可以选择遍历顺序：

```json
{
  "path": "services",
  "depthBase": "scope",
  "depth": 3,
  "maxEntries": 4,
  "traversal": "breadth-first"
}
```

## 参考与实现取舍

实际阅读 [Codex CLI rust-v0.63.0 源码（固定提交 e37088e，collect_entries）](https://github.com/openai/codex/blob/e37088e1b3e5d56acac2ec97b56d926130257dd7/codex-rs/core/src/tools/handlers/list_dir.rs#L153-L208)：使用 FIFO 队列展开目录、稳定选择兄弟条目，再将结果切片排序。这里采用广度优先选择的思路，而不是复刻先收集整棵树再切片的做法。现有 Harness 目录枚举在填满额度时立即停止；候选保持这一边界，不为统计而继续深入，也不扩张权限、不改动 Runtime 架构或默认策略。

- `traversal` 仅接受 `depth-first`（默认）或 `breadth-first`；未启用新选项的调用保持原遍历、排序、数组及完整性诊断行为。
- 新模式按目录层次和同层兄弟名称的 UTF-8 字节顺序选择可见的条目。只排队已经占用结果额度的目录（另有一个初始目录），因此队列受限；最终输出仍按工作区相对路径排序，便于现有的树消费者使用。
- 新模式总是返回 `{summary,entries}`，即使未显式请求摘要。触及 entry cap 仍保守报告 `limitReached=true`、`complete=false`，包括恰好等于限额；目录深度边界及不可读、不可表示的文件名、不可用范围仍报告遗漏。不能根据截断树断言某个路径不存在。
- 保持相对路径、祖先目录、深度定义、默认过滤 VCS/依赖目录、取消检查，以及 ToolOrchestrator 的 permission/sandbox 边界。延后读取之前重新检查排队的目录与其祖先；发现已经被链接替代或消失时不进入并标记不完整。普通路径探测并非针对恶意并发文件系统更名的原子安全证明。不会读取正文，也不以目录条目授予后续读取、写入或执行权限。
- 单目录列举的内存随实际目录条目数量（和现有 readdir 一样）；广度优先要求同级排序与额外路径检查，不承诺所有树形下的时间加速。若目标已经明确处于一个深层子树，旧模式或显式缩小路径可能更好。

## 验收

基线 `a55d9e93ff991a37158a27e4805b0396937b5c5f`。各自执行 `pnpm typecheck` 后，从候选源码工作区运行：

```sh
node scripts/research/repo-tree-breadth.mjs /path/to/compiled-baseline
node scripts/research/repo-tree-breadth.mjs /path/to/compiled-candidate
```

本地 SSE 脚本模型依据真实公开工具 schema 对相同任务使用同一初始深度 3、限额 4。在早序深层归档目录密集的样本中，旧版未看到 live 模块而需要再次用深度 2、相同限额检索；新版先看到对应浅层文件。再进行一次版本化读取、严格编辑，验证编辑前后 SHA-256 与工作区所有非目标文件内容未变。真正的 CLI `--verify` 执行一次独立的 Node 检查，要求 `verified_complete`。无归档目录的样本为对照。

| 场景 | 目录工具输出累计 UTF-8 字节 | 工具调用 | 脚本模型请求 | 审批次数 | 验收 |
| --- | ---: | ---: | ---: | ---: | --- |
| 深层归档干扰 | 756 → 367 | 4 → 3 | 5 → 4 | 2 → 2 | 两者 verified_complete |
| 无归档目录 | 252 → 252 | 3 → 3 | 4 → 4 | 2 → 2 | 两者 verified_complete |

在本地 Linux 环境实测。旧模型如果一开始选择较浅深度、已知目录或更大限额，也可能只需要一次。该实验只说明相同有界初始探索的交互差异，不证明模型自主选型能力、真实任务成功率、延迟或 token 成本提升。不同文件系统的旧模式原生枚举顺序可能改变结果，候选同级排序确定。未运行付费模型或原生 Windows。

[回归用例](../packages/tools/src/repo-tree-breadth.regressions.test.ts) 覆盖提前停止、不同深度基准、完整树/不可用选区、非法参数、忽略目录、链接替换、不可读兄弟目录、权限与取消。基线 8 项失败、2 项兼容性对照通过；候选 10 项通过。

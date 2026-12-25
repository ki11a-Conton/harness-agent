# 从完整读取和精确编辑回执核对改动

基线 `a55d9e93ff991a37158a27e4805b0396937b5c5f`。小文件只修改一处唯一锚点时，模型可能已经看过完整正文、提交了带版本校验的编辑并取得新版本，仍为了检查同一次改动重复读取整文件。这个挑战者尝试用现有证据明确何时可以继续验收，而不是再发一次相同的读取。

[Aider 的文件上下文](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/base_coder.py)在 `get_abs_fnames_content` 和 `get_files_content` 中读取加入会话的文件并提供正文。[Pi 的编辑实现](https://github.com/earendil-works/pi/blob/cd9c7cd4bcb93a318d99a7d6e2ccc9cea3aac6c7/packages/coding-agent/src/core/tools/edit.ts)要求唯一精确锚点、写入前生成差异、完成后返回编辑细节。这里借鉴完整文件视图和写入回执的思路，不复制代码、不自动读取文件，也不引入 Pi 的编辑接口。Harness 已有原始文件和写入版本的 SHA-256；挑战者只利用这一点，在有限情形重建并核对写入的字节。

## 开关与边界

- 新会话设置 `HARNESS_AGENT_PROMPT=coding-v2-receipt-review`，SDK 可用 `resolveAgentPromptPolicy("coding-v2-receipt-review")`。使用新的数据目录，恢复时保持原策略及验收配置。默认、其他策略和两个 worker 的提示词保持不变。
- 仅检查最近两次连续、独立、完成的单工具调用：完整 `read_file(versioned=true)` 和带同一版本的单次精确 `edit_file(oldText,newText,expectedSha256)`。工具调用 ID、路径、读回执的字节数和 SHA-256、唯一锚点以及由所请求的字节替换得到的 SHA-256 必须与写入成功回执逐项相符。两个 JSON 回执各最多 16,384 字符，原文和预期结果各最多 8192 UTF-8 字节，仅接受无 CR、BOM、NUL 或非法 Unicode 的文本；不尝试重现换行变换。版本冲突、重复锚点、分页/范围读取、不完整差异、其他编辑模式、未授权、失败、干预、批调用及预算不足不加提示。
- 只向下一次主角色请求追加固定、冻结的建议，不把路径、文件内容、编辑参数、差异或哈希插入可信提示。SHA-256 匹配说明历史写入回执和所请求的替换一致，不是对当前磁盘的读取，不能断言用户意图一定正确、其他文件没有变化或行为正确。原始工具数据仍不可信，不得跳过明确要求的重新读取、需要当前版本的读取或正式验证。提示不执行工具、不指定新的工具权限、不修改工具输出、验证器、评级和退出码。证据不再可见时，不能仅凭提示省略读取。

## 离线对照

分别编译基线和候选后，在候选工作区运行：

```sh
pnpm typecheck
pnpm exec vitest run packages/harness/src/receipt-review.test.ts packages/harness/src/coding-prompt-policy.test.ts apps/cli/src/receipt-review.integration.test.ts
node scripts/research/receipt-review.mjs /path/to/baseline/apps/cli/dist/main.js
```

同一个本地 SSE 脚本模型读取实际发票源码、根据版本回执提交同一修改。只有当获得有限的回执提示且无需显式读取时，才去掉为了查看同一次改动的重复读取。使用同一 `node check.cjs` 验证器，比较最终文件字节、检查文件不变、独立检查退出状态、模型请求次数和实际批准数。两组正常情况下都获得 `verified_complete`。

| 固定任务 | coding-v2 → receipt-review 模型请求 | 模型工具调用 | 实际批准 |
| --- | ---: | ---: | ---: |
| 完整读取后唯一精确修复 | 4 → 3 | 3 → 2 | 2 → 2 |
| 用户明确要求重新读取 | 4 → 4 | 3 → 3 | 2 → 2 |
| 只读取第一行再修复 | 4 → 4 | 3 → 3 | 2 → 2 |

候选另外两次使用错误替换及拒绝正式验证；两者都退出 1、未获得通过评级。前者独立检查失败，后者独立检查通过但正式验收仍不通过。这证明回执提示不能替代验收。上述八次是 Linux 编译后真实 CLI 进程加固定脚本模型的工程测试，不是付费模型、真实模型完成率、延迟、token 或费用的测量；原生 Windows 尚未在本地复验。

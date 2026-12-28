# 在同名方法中按类型读取 Go 和 Rust 代码

基线为 `a49f25917c45749f0c1ed9ff3575e62ec2a8c386`。在同一文件中，若两个 Go 类型都实现 `Quote`，结构大纲只给出两个名字和行号。读 `Quote` 会遇到歧义，读 `Retail.Quote` 又无法匹配。Rust 的 `impl<T> Pricing for Retail<T>` 也存在这个问题。

## 借鉴与取舍

- [Goose 解析所属类型](https://github.com/block/goose/blob/250d77def390b48065d22aa8841e1404361b69d8/crates/goose/src/agents/platform_extensions/analyze/parser.rs#L376-L413) 后[显示限定名](https://github.com/block/goose/blob/250d77def390b48065d22aa8841e1404361b69d8/crates/goose/src/agents/platform_extensions/analyze/format.rs#L108-L120)。这里通过 Tree-sitter 的接收者和目标类型字段定位，避免把参数、类型实参或 trait 名用作所属类型。
- [Crush 的文档符号树](https://github.com/charmbracelet/crush/blob/74b701cd1a82abae76d361de890deca6f49e12af/internal/agent/tools/lsp_symbols.go#L49-L77) 保留父子关系和行号。[Serena 的符号查询](https://github.com/oraios/serena/blob/4ae5e870e05804d7c05f296f199848061670bbcf/src/serena/repl/api/lsp_api.py#L447-L491) 接受相对名称路径。Harness 在现有的结构大纲上增加可选的 `owner`，继续用点分名称匹配路径后缀，无须启动语言服务器。

## 使用和边界

1. 先用 `symbol_search` 查询 `{"path":"price.go","mode":"outline","outlineScope":"structure","outlineQuery":"Quote"}`。筛选只作用于方法名。若命中含 `"owner":"Retail","name":"Quote"`，可将两项按原始拼写组合。
2. 用 `read_file` 查询 `{"path":"price.go","scopeSymbol":"Retail.Quote","versioned":true}`。批量读可用 `"scopeSymbols":["Retail.Quote","Basic.Quote"]`。编辑前确认内容完整，且读取和大纲的 `sha256` 一致。在两个版本之间发生了更改时，重新定位。
3. Rust 可用 `Retail.quote` 或加上语法外层模块名，如 `shop.Retail.quote`。不同 trait 在同一目标类型上定义了同名方法时仍会报歧义。此时可按行号用 `scopeLine` 查看。

只有结构大纲提供类型提示。普通大纲、通用语法索引和按行读取沿用原有输出。Go 支持直接类型、单层指针、括号与泛型，接收者不会成为词法父级。Rust 支持简单命名类型及其泛型实现，添加泛型限定名不会给同名结构体增加候选。这里没有跨文件推断、类型别名展开或 trait 派发分析。复杂目标类型、过长的名字、语法错误和超出解析预算的情况不能依赖类型提示。符号读取仍要求文件不超过 256 KiB、8192 行且能完整解析。每个名称片段最多 80 个 UTF-16 代码单元。提示计入 64 KiB 的输出上限，结果不完整时需缩小查询范围。

## 复验

在基线与候选分别运行 `pnpm typecheck`，在候选目录运行以下命令。

```sh
pnpm exec vitest run packages/tools/src/syntax-receiver.regressions.test.ts
node scripts/research/syntax-receiver.mjs /path/to/compiled-a49f2591
```

同一组 15 项测试在基线有 10 项失败，候选全部通过。对照使用编译后的 CLI 和本地脚本化 SSE 服务。两个版本先取结构大纲。在六个同名方法中，缺少类型提示的一侧用一次批量读取取得所有签名或 impl 头，再按范围读目标方法。具备提示的一侧直接按限定名读。唯一匹配时两侧都按短名读。允许编辑时均用版本哈希做严格替换，独立检查脚本逐字节核对目标文件并只记录一次成功。拒绝时两侧都保持文件原样，且没有成功标记。

| 场景 | 服务请求 | 工具调用 | 定位和读取回执字节 | 批准次数 |
| --- | --- | --- | --- | --- |
| Go 同名 | 5 → 4 | 4 → 3 | 1919 → 1521 | 2 → 2 |
| Rust 同名 | 5 → 4 | 4 → 3 | 1875 → 1530 | 2 → 2 |
| Go 唯一 | 4 → 4 | 3 → 3 | 823 → 840 | 2 → 2 |
| Rust 同名且拒绝 | 7 → 6 | 4 → 3 | 1875 → 1530 | 0 → 0 |

`symbol_search` 工具定义从 2065 增至 2067 字节。回执字节只计编辑前的工具结果。实验没有测量真实模型成功率或总 token，也没有编译样例里的 Go 和 Rust 程序。

## 独立源码抽查

固定 [Crush 版本](https://github.com/charmbracelet/crush/tree/74b701cd1a82abae76d361de890deca6f49e12af) 和 [Codex 版本](https://github.com/openai/codex/tree/8eb11e410dab255ba2cb9ab4545b73e4805a3e1a)，各选 7 个文件。候选的结构大纲在 14 个文件上均完整。对每个带 `owner` 的结果，用同一个限定名在两个版本中调用只读工具。Go 从 0/106 提升到 106/106，Rust 从 9/39 提升到 39/39。候选成功返回的声明均覆盖大纲行号，正文与源文件对应行一致，整文件哈希也一致。145 条里有 17 条在同一文件有重名。该抽查衡量给定限定名的可读性，未统计所有潜在方法的召回率。文件清单如下。

- Crush 的 `internal/` 下选取 `agent/tools/lsp_symbols.go`、`csync/{maps,slices,value,versionedmap}.go`、`message/content.go` 和 `pubsub/broker.go`。
- Codex 的 `codex-rs/` 下选取 `app-server-remote-client/src/event_queue.rs`、`async-utils/src/lib.rs`、`code-mode-runtime/src/runtime/event_channel.rs`、`tui/src/app/thread_event_buffer.rs`、`utils/{cache,head-tail-buffer}/src/lib.rs` 和 `utils/stream-parser/src/tagged_line_parser.rs`。

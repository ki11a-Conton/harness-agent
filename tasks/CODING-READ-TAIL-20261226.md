# Bounded whole-line file suffix evidence

## Motivation and prior art

Codex treats explicit file operands of `tail -n 30 file` differently from
mere shell formatting. See the pinned [parser
rules](https://github.com/openai/codex/blob/f8cc658d4616a071489aa0d2d67a04b57cb20412/codex-rs/shell-command/src/parse_command.rs#L2179-L2207)
and [tests](https://github.com/openai/codex/blob/f8cc658d4616a071489aa0d2d67a04b57cb20412/codex-rs/shell-command/src/parse_command.rs#L805-L829).
The useful capability is bounded final-line evidence. Harness can collect it
through its existing authorized file-read tool rather than requesting a shell
execution, or reading the beginning of a log merely to discover total lines
and request the end. No shell code or security policy is copied. OpenCode's pinned
[read implementation](https://github.com/anomalyco/opencode/blob/d31628b0d7cfbd9cb68dad2ad7cdec9c70736371/packages/core/src/tool/read-filesystem.ts#L317-L328)
also selects a bounded tail when an offset is beyond EOF; Harness instead
requires an explicit suffix selector and byte-bounded seek.

Example:

```json
{"path":"build.log","tailLines":20,"maxBytes":8192}
```

- Explicit opt-in, 1–2000 final whole LF-delimited UTF-8 lines; CRLF and final
  newline are preserved. One final LF closes a line, not an extra phantom line.
- `maxBytes` defaults to the existing 50 KiB page budget, up to the existing
  1 MiB cap. Reads at most that many suffix bytes plus one preceding boundary
  byte through the already opened regular file. No full-file scan or hash.
- `tailComplete` means the requested final lines were returned or the file
  was shorter than requested. `wholeFile` separately indicates no prefix was
  omitted. If the byte cap clips a line, the clipped prefix is discarded; a
  giant last line may produce zero whole lines with `tailComplete:false`.
- `startByte` is the inclusive zero-based raw byte start, `endByte` the
  exclusive EOF, `bytes` snapshot file size, `scannedBytes` actual suffix
  bytes fetched. No inferred total line counts, absolute line numbers, or
  SHA-256. Invalid UTF-8 in emitted bytes fails, rather than silently labeling
  replacement-character output as exact source. The unscanned prefix is
  neither validated nor claimed absent.
- Cannot combine with `versioned=true`, pagination, ranges, anchors, scope,
  or window scan. Preserve ordinary read permission, regular-file checking,
  path/snapshot checks, lock/handle lifetime and cancellation. No write or
  command authority; strict edits still require a separate versioned read.

## Reproduce

Run `pnpm exec vitest run packages/tools/src/read-file-tail.regressions.test.ts`.
On exact main ten new behavior/validation cases fail, four existing-behavior
and safety controls pass; candidate all fourteen pass; two additional BOM/oversized-final-line cases also pass. Includes exact
boundary/UTF-8/CRLF, native short reads bounded to a sparse 20 MiB fixture,
growth/cancellation/no leaked descriptor, schema conflicts, missing authority,
escaping paths and regular-file controls.

Compile baseline and candidate via `pnpm exec tsc -b --force`, then run:

```sh
node scripts/research/read-file-tail.mjs /path/to/compiled-baseline
```

Real CLI + localhost scripted provider, no paid model. Dense log has 2,000
prior debug lines and two final diagnosis lines. Baseline reads a bounded head
to learn total line count, then final two; candidate directly requests suffix.
Sparse control already has only the two lines. Each successful run must
select the same source based on the same diagnostic, version-read and
strict-edit it, preserve all other files including the log, and pass an
independent verifier that records exactly one successful run. The denial
pair must exit without verification, any changed file, or an allowed
approval. Script counts provider requests, tool calls, actual diagnostic
receipt bytes, approvals and output hashes. It also checks the actual
provider-visible object schema after removing the new property, and exact
compiled policy equality for all 11 frozen coding prompt versions; the new
tool schema legitimately changes subsequent step router fingerprints, without
changing the frozen system prompt or any compaction/receipt-replay code. Synthetic fixtures do not
establish real LLM decision quality, total token usage, or native Windows
behavior.


## Observed measurements

Compiled exact main `9818214e` vs candidate, same task and verifier:

| Case | Model requests | Tool calls | Diagnostic receipt bytes | Allowed approvals |
| --- | ---: | ---: | ---: | ---: |
| Dense | 5 → 4 | 4 → 3 | 4471 → 268 | 2 → 2 |
| Sparse | 4 → 4 | 3 → 3 | 188 → 252 | 2 → 2 |
| Denied (exit 1 both) | 7 → 6 | 4 → 3 | 4471 → 268 | 0 → 0 |

Each successful case produced SHA-256
`163b19d3cf2b0ec3c9596e78879ffb50c416722a07fc2213feb17785924332e9`
and ran the independent verifier once; denied cases preserved every file
and no verifier marker. The provider tool schema/description grew by 348
bytes (2225 → 2573) and the sparse receipt by 64 bytes. These are receipt
measurements, not the full prompt or total token usage.

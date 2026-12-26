# Scoped positive filename glob union

## Upstream inspiration

Codex classifies filtered ripgrep file inventory as a single list-files
operation (https://github.com/openai/codex/blob/f8cc658d4616a071489aa0d2d67a04b57cb20412/codex-rs/shell-command/src/parse_command.rs#L2370-L2401).
Ripgrep 15.1.0 supports multiple glob flags
(https://github.com/BurntSushi/ripgrep/blob/15.1.0/crates/core/flags/defs.rs#L2523-L2538).
Harness adapts the positive union concept into its already-approved read-only
search rather than invoking a shell: it does not copy ripgrep's ordered
include/exclude precedence or brace syntax.

## Scope and contract

Optional `additionalPatterns` accepts 1–7 positive globs, each pattern
including the primary at most 256 UTF-16 units; only glob mode accepts it.
All match the same selected directory and union into a deduplicated flat list
under one existing maxResults cap, with directory-prefix pruning, existing
exclusion rules, cancellation and scope checks. No extra permission, no source
file reads or symbolic-link descent. The returned summary describes this union,
not individual-pattern completeness, so incomplete unions cannot establish
absence. Default glob/similar/fuzzy behavior is unchanged. An unreadable selected
child scope cannot be claimed complete.

## Validation

Run `pnpm exec vitest run packages/tools/src/search-union.regressions.test.ts`
and compile both baseline and candidate with `pnpm typecheck`, then execute
`node scripts/research/search-files-union.mjs /path/to/baseline`.

- Exact baseline fixture: 12 red, one security control already green; candidate
  13/13 green; includes deduplication, shared cap, selected scope/exclusions,
  bounded schema, prefix-pruned scan counts, denial, cancelled/outside scope,
  linked child and unreadable scope, no-match completeness and legacy shape.
- Actual compiled CLI paired scripted SSE loopback, dense fixture with sixty
  unrelated files: requests 6→5; tools 5→4; sum of search responses 160→101
  bytes; two approvals, same original and final artifact SHA256, all other files
  unchanged and verification runs exactly once in each arm.
- Sparse explicit known test path: requests 5→5, tools 4→4, 77→77 search bytes;
  approvals and verification unchanged. The additional tool schema increases its
  serialized size 1957→2408 bytes (451 bytes); no claim of total token/bytes gain.
- Denied edit and verification: both exit 1, zero allowed approvals, no file
  modification/verification marker, no verified_complete; requests 8→7.
- No paid models, no native Windows execution, no actual token or latency claim.

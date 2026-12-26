# Directional grep context

## Upstream inspiration

Codex treats ripgrep's -A, -B and -C as distinct flags in its search command
parser at pinned commit
https://github.com/openai/codex/blob/f8cc658d4616a071489aa0d2d67a04b57cb20412/codex-rs/shell-command/src/parse_command.rs#L2370-L2391.
Ripgrep has distinct preceding/following context flags (e.g.
https://github.com/BurntSushi/ripgrep/blob/15.1.0/crates/core/flags/defs.rs#L154-L175).
Harness adapts directional retrieval without adding command execution.

## Contract

Explicit `contextBefore` / `contextAfter` select 0–10 lines on each side
(omitted side contributes zero; at least one nonzero). They are mutually
exclusive with `contextLines` and available only in content mode. Legacy
symmetric and no-context output is unchanged. The selected lines use the same
source snapshot, exclude matching lines, deduplicate overlapping windows, retain
source ordering, and use the existing nearest-context round-robin sampling when
maxResultsPerFile is set. The existing 8 KiB context/768-byte per-line caps,
overall response limit, scan completeness semantics and contextTruncated remain.
No path, permission, filesystem enumeration or cancellation authority expands.

## Acceptance

Compile baseline and candidate, run
`node scripts/research/grep-directional-context.mjs /path/to/baseline`.

- Exact baseline 15 red, one existing permission/legacy control green; new
  candidate 16/16 green. Covers missing/invalid/conflicting arguments, overlap,
  directional deduplication, coordinate preservation, scope and explicit
  denial/cancellation, equal symmetric control, long-line UTF-8 and round-robin
  sampling.
- Actual compiled CLI via scripted SSE loopback: in dense fixture, ten long
  irrelevant preceding comments consume symmetric 10-line context budget,
  hiding relevant assertion ten lines downstream. The baseline must use one
  additional paged read. Candidate sees the assertion without that call.
  Requests 5→4; tools 4→3; grep plus fallback evidence bytes 8318→1113.
  Same two approvals, same before/final SHA256 and independent verifier once;
  all other files intact.
- Sparse fixture: sufficient symmetric budget, requests 4→4, tools 3→3;
  grep evidence 1694→1113 bytes, same approvals, artifact, verifier.
- Denied edit/verification: both exit 1, no modifications, no successful
  verification/marker, zero approvals, requests 7→6.
- Tool schema grows 2221→2658 serialized bytes; no claim of total context
  bytes or actual token savings. No paid models or native Windows test.

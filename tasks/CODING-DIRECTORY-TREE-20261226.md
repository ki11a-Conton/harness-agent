# Directory-only repository orientation

## Inspiration

Codex's parser recognizes tree/directory inventories and fd searches
(https://github.com/openai/codex/blob/f8cc658d4616a071489aa0d2d67a04b57cb20412/codex-rs/shell-command/src/parse_command.rs#L2341-L2350
and #L2429-L2442). fd supports an explicit directory-type selector
(https://github.com/sharkdp/fd/blob/v10.3.0/src/cli.rs#L315-L360).
Harness adopts a directory projection without invoking a shell or expanding access.

## Contract

Optional `repo_tree.entryType="directories"` returns only directory entries.
Regular files, links and ignored dirs are not returned. The default full tree,
existing traversal choices, depth semantics, ancestor behavior and maxEntries
remain unchanged. Selected directory projection is explicitly documented in
the mandatory summary and has a fixed 8192 examined-entry limit across
directories: skipped and ignored entries also count as work. A scan that
cannot finish within this bound produces `entryScanLimitReached:true` and
`complete:false`; unreadable directories and unrepresentable directory names
also preserve incompleteness. The bound concerns examined entries after
native directory reads (not a new bound on native readdir allocation).
Permission, scope, cancellation and no-link checks remain; explicit directory
mode also revalidates discovered descendants before enumeration even for
depth-first. Completeness never describes file inventory or contents.

## Acceptance

Compile both baseline and candidate, then run
`node scripts/research/repo-tree-directories.mjs /path/to/baseline`.

- Exact baseline 9 failing new fixtures; candidate 9/9. Covers both DFS/BFS,
  scoped/ancestor depth, separate examined entry ceiling across all directories,
  ignore/symlink replacement/unreadable behavior, empty/legacy shape, invalid
  input, out-of-workspace, permission denial and cancellation.
- Actual compiled CLI via scripted SSE loopback: dense sibling-level file
  clutter occupies all four initial tree entries with ordinary breadth-first,
  so baseline must repeat with a bounded 64-entry tree. Candidate selects
  directory-only using original 4-entry cap and finds live service directory
  with complete scoped directory evidence, then strictly reads/edits its known
  quote.cjs filename. Requests 5→4, tools 4→3, tree responses 1740→235 bytes,
  same two approvals, same original/final artifact SHA, other files unchanged
  and independent verifier once in both arms.
- Sparse control already fits the tree cap: requests 4→4, tools 3→3, tree
  responses 305→234 bytes, same approval counts/artifact/verifier.
- Denied edit and verification: both exit 1, 0 approved, no writes, no
  verification marker/verified_complete, requests 7→6.
- Related/security 2340/2340 across 30 files. Typecheck/docs checks passed.
- Serialized tool schema increased 1434→1796 bytes; no total context/token
  or actual model quality/latency claim. No paid models or native Windows
  local acceptance.

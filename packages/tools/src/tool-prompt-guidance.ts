/** Native operating advice, attached to the same definitions that own schemas.
 * Advice does not grant permissions or change execution semantics. */
const nativeGuidance: Record<string, string[]> = {
  read_file: ["For distant sections of one file, use ranges to read them together. Request versioned=true before editing and retain the returned sha256. Retrieve truncated ranges before relying on them."],
  write_file: ["Create or replace deliberately; preserve unrelated content and use expectedSha256 when changing an existing file."],
  edit_file: ["Anchor focused changes in current content and pass expectedSha256. Use edits:[{oldText,newText},...] for multiple disjoint edits in one file from the SAME versioned read; all anchors match the original snapshot. Merge overlapping edits. For a repeated exact anchor, give the edit startLine from the same versioned read; the text must start once on that line. A successful edit returns sha256 for its written version: use it for the next guarded edit when the relevant content is known. On stale or ambiguous anchors, reread and recalculate. Identical final content is a no-op failure, not progress. The diff is a bounded preview; inspect omitted content before relying on it."],
  search_files: ["Find candidate paths with a narrow pattern before reading contents."],
  grep_search: ["Search specific symbols, usages and diagnostics. To find distinct files, set outputMode=files, then narrow a follow-up search to a returned path. Use maxResultsPerFile to sample matching lines across files. Set contextLines for nearby code when the search is narrow. Check the summary for limits and use a versioned read before editing."],
  repo_tree: ["Use a bounded directory view to orient in an unfamiliar repository."],
  symbol_search: ["Use mode:syntax for TS/JS, Python, Rust and Go definitions and candidate references; narrow path and verify matches in source. Other languages retain lexical search."],
  repo_map: ["Use query for task-related files, symbols and candidate reference relationships; maxCodeTokens bounds that section. When the target area is known, set queryPath to its workspace file/subdirectory so the scan budget reaches relevant code. Set maxFiles separately to bound the global overview. This scopes only the code section; a scoped fingerprint is not a whole-repository fingerprint. Verify candidates before editing."],
  discover_commands: ["Before choosing verification, request includeInvocations=true to find package scripts and their working directories. When a suitable script has invocation, pass it to exec as command, args and cwd."],
  env_snapshot: ["Confirm the actual platform and workspace; do not guess available capabilities."],
  exec: ["Prefer command plus args for portable execution. Inspect real exit status and diagnostics; a successful dispatch is not a successful check."],
  update_plan: ["Track substantial work with short steps and a concrete completion check; skip unnecessary plans for simple tasks."],
};
export const NATIVE_TOOL_GUIDANCE: Readonly<Record<string, readonly string[]>> = Object.freeze(
  Object.fromEntries(Object.entries(nativeGuidance).map(([name, advice]) => [name, Object.freeze(advice)])),
);

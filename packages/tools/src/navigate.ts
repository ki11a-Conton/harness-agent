/**
 * P2-29 Search / Code Navigation Tools.
 *
 * Unified navigation primitives so the agent does not have to guess at paths
 * by repeatedly issuing read_file attempts:
 *   - file search   → existing search_files (glob) tool
 *   - text search   → grepFiles()  (regex over file contents)
 *   - symbol search → symbolSearch() (regex fallback when no symbol index)
 *   - repo tree     → repoTree()   (nested tree of files/dirs)
 *   - dependency    → deferred (needs a real graph; read only when an index exists)
 *
 * No symbol index is maintained (out of scope), so symbol search degrades to a
 * clear, documented fallback: a small set of language-agnostic symbol regexes
 * over matched lines. The fallback is honest — it returns `fallback: true` and a
 * `indexer` note so consumers know this is heuristic, not a semantic index.
 *
 * All functions are pure-ish over a root dir, skip VCS/dependency dirs
 * (.git / node_modules / .svg? no), cap output, and guard against binary and
 * oversized files. They are read-only.
 */
import { byteDirectoryOptions, directoryEntryName } from "./directory-entry-name.js";
import { promises as fs, type Dirent } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { searchGlob } from "./search-glob.js";
import { IndexedSourceError, readIndexedSource } from "./indexed-source-reader.js";
import { GrepCounts, type GrepCountOutput } from "./grep-counts.js";
import { RegexCountScanner, RegexScanner, SymbolRegexScanner, type GrepMatchPosition } from "./regex-scanner.js";
import { GREP_CONTEXT_HIT_BYTES, type GrepContext } from "./grep-context.js";

export type { GrepCount, GrepCountOutput } from "./grep-counts.js";

const SKIP_DIRS = new Set([".git", "node_modules", ".DS_Store", "dist", "build", "coverage"]);
const MAX_READ_BYTES = 512 * 1024; // skip files larger than this for text search
const MAX_LINE = 2000;
// Leave room for scan diagnostics in the 32 KiB path and count responses.
const MAX_GREP_PATH_BYTES = 31 * 1024;

/** Resolve an approved search selection without following user-selected links.
 * Ancestor lstat calls only validate the path; source enumeration and reads
 * must start at the returned file or directory, never at its workspace root.
 * The workspace root itself is trusted and may be an alias/junction. */
export async function resolveSearchScope(
  root: string,
  relPath = ".",
  ignoredDirectories: ReadonlySet<string> = SKIP_DIRS,
): Promise<{ root: string; path: string; relPath: string; type: "file" | "directory" } | null> {
  const base = resolve(root);
  const path = resolve(base, relPath);
  const selected = normalizeSlashes(relative(base, path)) || ".";
  if (isAbsolute(selected) || selected === ".." || selected.startsWith("../")) return null;
  if (selected === ".") return { root: base, path, relPath: selected, type: "directory" };
  const parts = selected.split("/");
  for (let i = 1; i <= parts.length; i += 1) {
    const current = await fs.lstat(join(base, ...parts.slice(0, i))).catch(() => null);
    if (!current || current.isSymbolicLink()) return null;
    if (current.isDirectory()) {
      if (ignoredDirectories.has(parts[i - 1]!)) return null;
      if (i === parts.length) return { root: base, path, relPath: selected, type: "directory" };
    } else if (i === parts.length && current.isFile()) {
      return { root: base, path, relPath: selected, type: "file" };
    } else {
      return null;
    }
  }
  return null;
}

export interface GrepHit {
  file: string;
  line: number;
  column: number;
  text: string;
  /** Present only when the matching source line exceeds the rendered budget. */
  truncated?: boolean;
  /** Clipped lines only. Both are 1-based UTF-16 columns in the original line. */
  textStartColumn?: number;
  matchEndColumn?: number; // exclusive; may extend beyond the excerpt
}

function splitsSurrogatePair(line: string, offset: number): boolean {
  // Decoded UTF-8 contains complete code points, so a low surrogate marks
  // the only offset where a slice could split a pair.
  const unit = line.charCodeAt(offset);
  return unit >= 0xdc00 && unit <= 0xdfff;
}

function renderGrepHit(file: string, line: string, position: GrepMatchPosition): GrepHit {
  const { column, matchLength } = position;
  const hit = { file, line: position.line, column };
  // Even a whole short line can be a slice of a much larger source file.
  if (line.length <= MAX_LINE) return { ...hit, text: Buffer.from(line, "utf8").toString("utf8") };

  const start = column - 1;
  const end = start + matchLength;
  const alignedStart = splitsSurrogatePair(line, start) ? start - 1 : start;
  const alignedEnd = splitsSurrogatePair(line, end) ? end + 1 : end;
  const leadingContext = Math.floor(Math.max(0, MAX_LINE - (alignedEnd - alignedStart)) / 2);
  let begin = Math.max(0, alignedStart - leadingContext);
  if (splitsSurrogatePair(line, begin)) begin++;
  let stop = Math.min(line.length, begin + MAX_LINE);
  if (splitsSurrogatePair(line, stop)) stop--;
  return { ...hit, text: Buffer.from(line.slice(begin, stop), "utf8").toString("utf8"),
    truncated: true, textStartColumn: begin + 1, matchEndColumn: end + 1 };
}

export interface GrepScanSummary {
  complete: boolean;
  scannedFiles: number;
  skippedOversizedFiles: number;
  skippedBinaryFiles: number;
  unreadableFiles: number;
  changedFiles?: number;
  unreadableDirectories: number;
  unrepresentableEntries?: number;
  truncatedLines: number;
  /** Scanned text files excluded before matching the main pattern. */
  filesMissingLiteral?: number;
  /** Encountered files after fileGlob, and pruned subtree roots, counted separately. */
  excludedFiles?: number;
  excludedDirectories?: number;
  /** Files with a proven extra matching line beyond their individual budget. */
  filesLimitedByPerFileCap?: number;
  limitReached: boolean;
  maxFileBytes: number;
  unavailableScope?: boolean;
  outputLimitReached?: true;
  contextTruncated?: true;
}

function markUnrepresentableEntry(summary: GrepScanSummary | RepoTreeSummary): void {
  summary.unrepresentableEntries = (summary.unrepresentableEntries ?? 0) + 1;
  summary.complete = false;
}

export function createGrepScanSummary(): GrepScanSummary {
  return { complete: true, scannedFiles: 0, skippedOversizedFiles: 0, skippedBinaryFiles: 0,
    unreadableFiles: 0, unreadableDirectories: 0, truncatedLines: 0, limitReached: false, maxFileBytes: MAX_READ_BYTES };
}

/** Grep and lexical fallback use the same byte limit and stable file snapshot. */
function createSearchReader(root: string, signal: AbortSignal, summary: GrepScanSummary) {
  let realRoot: string | undefined;
  return async (path: string): Promise<string | undefined> => {
    signal.throwIfAborted();
    let text: string;
    try {
      realRoot ??= await fs.realpath(root);
      text = await readIndexedSource(path, { root, realRoot, maxBytes: MAX_READ_BYTES, signal, encoding: "utf8" });
    } catch (err) {
      signal.throwIfAborted();
      summary.complete = false;
      if (err instanceof IndexedSourceError) {
        if (err.code === "SOURCE_TOO_LARGE") summary.skippedOversizedFiles++;
        else summary.changedFiles = (summary.changedFiles ?? 0) + 1;
      } else {
        summary.unreadableFiles++;
      }
      return;
    }
    signal.throwIfAborted();
    summary.scannedFiles++;
    if (text.includes("\u0000")) { summary.skippedBinaryFiles++; return; }
    return text;
  };
}

export interface GrepFilesInput {
  pattern: string;
  root: string;
  relPath?: string;
  caseSensitive?: boolean;
  literal?: boolean;
  /** Match basenames (e.g. "*.ts") or paths relative to the selection (e.g. "src/*.ts"). */
  fileGlob?: string | null;
  /** Require this fixed string anywhere in the same text snapshot. */
  fileContains?: string;
  /** Same anchoring as fileGlob. Any match removes the file before reading. */
  excludeGlobs?: readonly string[];
  maxHits?: number;
  maxHitsPerFile?: number;
  signal?: AbortSignal;
  /** Caller-owned diagnostics. Count mode also returns coverage and totals. */
  summary?: GrepScanSummary;
  context?: GrepContext;
}

/** Recursive walk yielding files (with rel path), skipping VCS/dep dirs. */
export async function walkFiles(
  root: string,
  rel = ".",
  onFile: (abs: string, rel: string) => Promise<boolean | void>,
  onDir?: (dirs: string[], abs: string, rel: string) => void,
  signal?: AbortSignal,
  onUnreadableDirectory?: (path: string) => void,
  ignoredDirectories: ReadonlySet<string> = SKIP_DIRS,
  includeDirectory?: (relativeDirectory: string) => boolean,
  onUnrepresentableEntry?: () => void,
): Promise<void> {
  // Keep the public void result; the private recursive result propagates a
  // callback's stop through every ancestor, including later sibling subtrees.
  async function visit(relDir: string): Promise<boolean> {
    signal?.throwIfAborted();
    let entries: Dirent<Buffer>[];
    try {
      entries = await fs.readdir(join(root, relDir), byteDirectoryOptions);
    } catch {
      signal?.throwIfAborted();
      onUnreadableDirectory?.(join(root, relDir));
      return true; // an unreadable subtree does not stop its readable siblings
    }
    signal?.throwIfAborted();
    if (onDir) {
      const names = entries.map(entry => directoryEntryName(entry.name)).filter(name => name !== undefined);
      onDir(names, join(root, relDir), relDir);
    }
    for (const e of entries) {
      signal?.throwIfAborted();
      const name = directoryEntryName(e.name);
      if (name === undefined) { onUnrepresentableEntry?.(); continue; }
      const child = relDir === "." ? name : `${relDir}/${name}`;
      if (e.isDirectory()) {
        if (ignoredDirectories.has(name) || includeDirectory?.(child) === false) continue;
        if (!(await visit(child))) return false;
      } else if (e.isFile()) {
        if ((await onFile(join(root, child), child)) === false) return false;
      }
    }
    return true;
  }
  await visit(rel === "" ? "." : rel);
}

export function grepFiles(input: GrepFilesInput & { outputMode: "count" }): Promise<GrepCountOutput>;
export function grepFiles(input: GrepFilesInput & { outputMode: "files" }): Promise<string[]>;
export function grepFiles(input: GrepFilesInput & { outputMode?: "content" }): Promise<GrepHit[]>;
export function grepFiles(input: GrepFilesInput & { outputMode?: "content" | "files" | "count" }): Promise<GrepHit[] | string[] | GrepCountOutput> {
  return (async () => {
    const { root, relPath, signal = new AbortController().signal, context } = input;
    signal?.throwIfAborted();
    let re: RegExp;
    try {
      re = new RegExp(input.literal ? escapeRegExp(input.pattern) : input.pattern, input.caseSensitive ? "" : "i");
    } catch (err) {
      throw err; // exposed by caller as a schema/argument error
    }
    const hits: GrepHit[] = [];
    const files: string[] = [];
    const filesOnly = input.outputMode === "files";
    const result = filesOnly ? files : hits;
    const maxHits = input.maxHits ?? 200;
    const counts = input.outputMode === "count" ? new GrepCounts(maxHits) : undefined;
    let hitBytes = 0;
    let pathBytes = 2; // JSON array brackets
    const summary = input.summary ?? createGrepScanSummary();
    const required = input.fileContains === undefined ? undefined
      : new RegExp(escapeRegExp(input.fileContains), input.caseSensitive ? "" : "i");
    if (required) summary.filesMissingLiteral = 0;
    const exclusions = input.excludeGlobs?.map(searchGlob);
    if (exclusions) {
      summary.excludedFiles = 0;
      summary.excludedDirectories = 0;
    }
    const scope = await resolveSearchScope(root, relPath ?? ".");
    signal?.throwIfAborted();
    if (!scope) {
      summary.complete = false;
      summary.unavailableScope = true;
      return counts?.finish(summary, MAX_GREP_PATH_BYTES) ?? result;
    }
    const read = createSearchReader(scope.root, signal, summary);
    const include = searchGlob(input.fileGlob ?? "");
    const scopeOffset = scope.relPath === "." ? 0 : scope.relPath.length + 1;
    // Only complete literal directory segments can rule out a subtree.
    const literalStart = include.pattern.slice(include.prefix.length).split(/[*?]/u, 1)[0]!;
    const directoryPrefix = literalStart.slice(0, literalStart.lastIndexOf("/") + 1);
    const includeDirectory = directoryPrefix || exclusions ? (relDir: string) => {
      const dir = relDir.slice(scopeOffset) + "/";
      if (directoryPrefix && !directoryPrefix.startsWith(dir) && !dir.startsWith(directoryPrefix)) return false;
      if (!exclusions?.some(glob => glob.excludesTree(dir))) return true;
      summary.excludedDirectories = (summary.excludedDirectories ?? 0) + 1;
      return false;
    } : undefined;
    let scanner: RegexScanner | undefined;
    let counter: RegexCountScanner | undefined;
    const searchFile = async (abs: string, relFile: string): Promise<boolean | void> => {
      signal?.throwIfAborted();
      if (!filesOnly && !counts && hits.length >= maxHits) return false;
      if (include.pattern || exclusions) {
        const name = basename(abs);
        const path = scope.type === "directory" ? relFile.slice(scopeOffset) : name;
        if (include.pattern && !include.matches(path, name)) return;
        if (exclusions?.some(glob => glob.matches(path, name))) {
          summary.excludedFiles = (summary.excludedFiles ?? 0) + 1;
          return;
        }
      }
      const text = await read(abs);
      if (text === undefined) return;
      // Filter the authorized snapshot before any hit, context or ranking budget.
      // Excluded files need no second read and no primary regex worker scan.
      if (required && !required.test(text)) {
        summary.filesMissingLiteral = (summary.filesMissingLiteral ?? 0) + 1;
        return;
      }
      // Count every eligible file even after the ranking fills. A later
      // file can still outrank the current leaders.
      if (counts && !input.literal) {
        counter ??= new RegexCountScanner(input.pattern, input.caseSensitive ?? false, signal);
        counts.add(relFile, await counter.count(text));
        signal.throwIfAborted();
        return;
      }
      // The regex worker already splits physical lines; paths need no snippets.
      const lines = filesOnly && !input.literal ? [] : text.split(/\r?\n/);
      // Keep the same physical source lines as the regex worker and read_file.
      if (lines.at(-1) === "") lines.pop();
      if (counts) {
        let matchingLines = 0;
        for (const line of lines) {
          signal.throwIfAborted();
          if (re.test(line)) matchingLines++;
        }
        counts.add(relFile, matchingLines);
        return;
      }
      const remaining = maxHits - hits.length;
      const fileLimit = Math.min(remaining, input.maxHitsPerFile ?? remaining);
      // One extra match proves this file was clipped. Never scan past the global stop.
      const scanLimit = filesOnly ? 1 : Math.min(remaining, fileLimit + 1);
      let positions: GrepMatchPosition[];
      if (input.literal) {
        // Escaped fixed strings cannot introduce regex backtracking. Keep the
        // existing JS case-insensitive matching semantics without a worker.
        positions = [];
        for (let i = 0; i < lines.length && positions.length < scanLimit; i++) {
          signal?.throwIfAborted(); const column = lines[i]!.search(re);
          if (column >= 0) positions.push({ line: i + 1, column: column + 1, matchLength: input.pattern.length });
        }
      } else {
        scanner ??= new RegexScanner(input.pattern, input.caseSensitive ?? false, signal);
        positions = await scanner.scan(text, scanLimit);
        signal?.throwIfAborted();
      }
      if (filesOnly) {
        if (positions.length === 0) return;
        // Another matching file proves that the returned path list is partial.
        const bytes = Buffer.byteLength(JSON.stringify(relFile)) + (files.length ? 1 : 0);
        if (files.length >= maxHits || pathBytes + bytes > MAX_GREP_PATH_BYTES) {
          summary.complete = false;
          summary.limitReached = true;
          if (pathBytes + bytes > MAX_GREP_PATH_BYTES) summary.outputLimitReached = true;
          return false;
        }
        files.push(relFile);
        pathBytes += bytes;
        return;
      }
      if (positions.length > fileLimit) {
        positions.pop();
        summary.complete = false;
        summary.filesLimitedByPerFileCap = (summary.filesLimitedByPerFileCap ?? 0) + 1;
      }
      const earlierHits = hits.length;
      for (const position of positions) {
        const line = lines[position.line - 1]!;
        const hit = renderGrepHit(relFile, line, position);
        if (context !== undefined) {
          hitBytes += Buffer.byteLength(JSON.stringify(hit), "utf8") + 1;
          if (hitBytes > GREP_CONTEXT_HIT_BYTES) {
            summary.outputLimitReached = true;
            break;
          }
        }
        if (hit.truncated) summary.truncatedLines++;
        hits.push(hit);
      }
      if (context !== undefined) {
        context.collect(relFile, lines, positions.slice(0, hits.length - earlierHits));
        if (context.truncated) summary.contextTruncated = true;
      }
      // Stop at the matching file itself, before reading another directory.
      if (summary.outputLimitReached || hits.length >= maxHits) {
        summary.complete = false;
        summary.limitReached = true;
        return false;
      }
      return true;
    };
    try {
      if (scope.type === "file") await searchFile(scope.path, scope.relPath);
      else await walkFiles(scope.root, scope.relPath, searchFile, undefined, signal, () => {
        summary.unreadableDirectories++; summary.complete = false;
      }, SKIP_DIRS, includeDirectory, () => markUnrepresentableEntry(summary));
      signal?.throwIfAborted();
      // A skipped binary cannot establish that the required literal was absent.
      if (required && summary.skippedBinaryFiles > 0) summary.complete = false;
      return counts?.finish(summary, MAX_GREP_PATH_BYTES) ?? result;
    } finally {
      await counter?.close();
      await scanner?.close();
    }
  })();
}

/** Language-agnostic symbol patterns (fallback when no symbol index exists). */
const SYMBOL_PATTERNS: Array<{ label: string; re: RegExp }> = [
  { label: "function", re: /\bfunction\s+([A-Za-z_$][\w$]*)/g },
  { label: "class", re: /\bclass\s+([A-Za-z_$][\w$]*)/g },
  { label: "type", re: /\b(?:type|interface)\s+([A-Za-z_$][\w$]*)/g },
  { label: "const", re: /\bconst\s+([A-Za-z_$][\w$]*)\s*=/g },
  { label: "function", re: /\bfn\s+([A-Za-z_$][\w$]*)\s*\(/g }, // Rust
  { label: "function", re: /\bfunc\s+(?:\([^)]*\)\s*)?([A-Za-z_$][\w$]*)\s*\(/g }, // Go, including methods
  { label: "method", re: /(?<![\w$])([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/g },
  { label: "export", re: /\bexport\s+(?:default\s+)?(?:function|class|const|type|interface)\s+([A-Za-z_$][\w$]*)/g },
  { label: "def", re: /\bdef\s+([A-Za-z_$][\w$]*)\s*\(/g }, // python
  { label: "import", re: /\b(?:import|require)\s*\(?['"]([^'"]+)['"]\)?/g },
];

export interface SymbolHit {
  file: string;
  line: number;
  kind: string;
  name: string;
  text: string;
  /** Present when a long indexed line was shortened around the match. */
  truncated?: boolean;
}

export interface SymbolSearchInput extends Omit<GrepFilesInput, "pattern" | "maxHits" | "maxHitsPerFile" | "fileContains" | "excludeGlobs" | "context"> {
  symbol: string;
  maxHits?: number;
  /** Internal filters for supplementing an already indexed file set. */
  excludeFile?: (relativePath: string) => boolean;
  ignoredDirectories?: ReadonlySet<string>;
}

/** Regex fallback symbol search. Returns `fallback: true` + an indexer note. */
export async function symbolSearch(input: SymbolSearchInput): Promise<{
  fallback: true;
  indexer: string;
  hits: SymbolHit[];
}> {
  const { root, relPath, symbol, signal = new AbortController().signal, summary = createGrepScanSummary() } = input;
  signal.throwIfAborted();
  // Match identifiers in the captured name or a component of a module specifier.
  const want = symbol === "" ? null : `(?<![\\w$])${escapeRegExp(symbol)}(?![\\w$])`;
  // This escaped literal is a necessary (not sufficient) condition for a
  // fallback match. Avoid starting a worker for files that cannot contain one.
  const candidate = symbol === "" ? null : new RegExp(escapeRegExp(symbol), "i");
  const hits: SymbolHit[] = [];
  const cap = input.maxHits ?? 200;
  const scope = await resolveSearchScope(root, relPath ?? ".", input.ignoredDirectories);
  signal.throwIfAborted();
  if (!scope) { summary.complete = false; summary.unavailableScope = true; }
  const read = createSearchReader(root, signal, summary);
  let scanner: SymbolRegexScanner | undefined;

  const searchFile = async (abs: string, relFile: string): Promise<boolean | void> => {
    signal.throwIfAborted();
    if (hits.length >= cap) return false;
    if (input.excludeFile?.(relFile)) return;
    const text = await read(abs);
    if (text === undefined) return;
    if (candidate && !candidate.test(text)) return;
    scanner ??= new SymbolRegexScanner(SYMBOL_PATTERNS, want, signal);
    const matched = await scanner.scan(text, cap - hits.length);
    signal.throwIfAborted();
    hits.push(...matched.map(hit => ({ file: relFile, ...hit })));
    if (hits.length >= cap) { summary.limitReached = true; summary.complete = false; }
    return hits.length < cap;
  };
  try {
    if (scope?.type === "file") {
      await searchFile(scope.path, scope.relPath);
    } else if (scope) {
      await walkFiles(scope.root, scope.relPath, searchFile, undefined, signal, () => {
        summary.unreadableDirectories++; summary.complete = false;
      }, input.ignoredDirectories, undefined, () => markUnrepresentableEntry(summary));
    }
  } finally {
    await scanner?.close();
  }

  return {
    fallback: true,
    indexer: "regex-symbol-fallback (no semantic symbol index; connect a language server/LSP index to upgrade)",
    hits,
  };
}

export function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export interface RepoTreeEntry {
  path: string;
  type: "file" | "dir";
  depth: number;
}

export interface RepoTreeInput {
  root: string;
  relPath?: string;
  depth?: number;
  depthBase?: "workspace" | "scope";
  traversal?: "depth-first" | "breadth-first";
  /** Directory orientation only; regular files do not consume the result cap. */
  entryType?: "directories";
  maxEntries?: number;
  signal?: AbortSignal;
  /** Caller-owned diagnostics; the utility's legacy array shape is unchanged. */
  summary?: RepoTreeSummary;
}

export interface RepoTreeSummary {
  complete: boolean;
  limitReached: boolean;
  depthLimitReached: boolean;
  unreadableDirectories: number;
  unrepresentableEntries?: number;
  unavailableScope: boolean;
  /** Completeness of explicit directory-only projection, never a file inventory. */
  entryType?: "directories";
  entriesScanned?: number;
  entryScanLimitReached?: true;
}

export function createRepoTreeSummary(): RepoTreeSummary {
  return { complete: true, limitReached: false, depthLimitReached: false, unreadableDirectories: 0, unavailableScope: false };
}

// File-only entries are not returned in directory-only mode, but still cost
// scan work. Bound all examined entries across traversed directories.
const DIRECTORY_TREE_SCAN_LIMIT = 8192;

/** Nested directory/file tree of the repo (for orientation / repo map). */
export async function repoTree(input: RepoTreeInput): Promise<RepoTreeEntry[]> {
  input.signal?.throwIfAborted();
  const { root, relPath } = input;
  const start = resolve(root, relPath ?? ".");
  const base = resolve(root);
  const startRel = normalizeSlashes(relative(base, start)) || ".";
  const scopeRelative = input.depthBase === "scope";
  const maxDepth = (input.depth ?? 6) + (scopeRelative ? depthOf(startRel) : 0);
  const cap = input.maxEntries ?? 500;
  const summary = input.summary ?? createRepoTreeSummary();
  const out: RepoTreeEntry[] = [];
  const breadthFirst = input.traversal === "breadth-first";
  const directoriesOnly = input.entryType === "directories";
  if (directoriesOnly) {
    summary.entryType = "directories";
    summary.entriesScanned = 0;
  }
  function reachedScanLimit(): boolean {
    if (!directoriesOnly || summary.entriesScanned! < DIRECTORY_TREE_SCAN_LIMIT) return false;
    summary.complete = false;
    summary.entryScanLimitReached = true;
    return true;
  }
  const queuedDirectories: string[] = [];

  // Preserve the old subpath output's ancestors, but verify real directories
  // instead of synthesizing them from a filename. The trusted root itself may
  // be a symlink; only user-selected descendants must not follow symlinks.
  const ancestors: RepoTreeEntry[] = [];
  if (isAbsolute(startRel) || startRel === ".." || startRel.startsWith("../")) {
    summary.complete = false;
    summary.unavailableScope = true;
    return out;
  }
  if (startRel !== ".") {
    const parts = startRel.split("/");
    for (let i = 1; i <= parts.length; i += 1) {
      const path = parts.slice(0, i).join("/");
      const stat = await fs.lstat(join(base, path)).catch(() => null);
      input.signal?.throwIfAborted();
      if (!stat?.isDirectory()) {
        summary.complete = false; summary.unavailableScope = true;
        return out;
      }
      if (!scopeRelative) ancestors.push({ path, type: "dir", depth: depthOf(path) });
    }
  }

  if (cap <= 0 || depthOf(startRel) >= maxDepth) {
    summary.complete = false;
    if (cap <= 0) summary.limitReached = true;
    else summary.depthLimitReached = true;
    return out;
  }

  function reachedLimit(): false {
    summary.complete = false; summary.limitReached = true;
    return false;
  }

  function append(entry: RepoTreeEntry): boolean {
    // An empty subtree still returns [] as before. Ancestors count toward the
    // same cap as files and directories and are emitted only for real entries.
    if (out.length === 0) {
      for (const ancestor of ancestors) {
        if (out.length >= cap) return reachedLimit();
        out.push(ancestor);
      }
    }
    if (out.length >= cap) return reachedLimit();
    out.push(entry);
    // Preserve the work bound: do not enumerate one more entry merely to prove
    // there are no omitted entries. An exact-cap result is conservatively partial.
    if (out.length >= cap) return reachedLimit();
    return true;
  }

  async function visit(relDir: string): Promise<boolean> {
    input.signal?.throwIfAborted();
    if (reachedScanLimit()) return false;
    // An explicitly selected ignored directory remains selectable, as before.
    // Queued children were normal directories when their parent was listed,
    // but may have changed in the meantime. Revalidate all descendants before
    // the deferred read so a discovered symlink replacement is not followed.
    if ((breadthFirst || directoriesOnly) && relDir !== ".") {
      const scope = await resolveSearchScope(base, relDir, new Set<string>());
      input.signal?.throwIfAborted();
      if (scope?.type !== "directory") {
        summary.complete = false; summary.unreadableDirectories += 1;
        return true;
      }
    }
    let entries: Dirent<Buffer>[];
    try {
      entries = await fs.readdir(join(base, relDir), byteDirectoryOptions);
    } catch {
      input.signal?.throwIfAborted();
      summary.complete = false; summary.unreadableDirectories += 1;
      return true;
    }
    input.signal?.throwIfAborted();
    // The new order has deterministic tie-breaking among siblings without
    // changing the encounter order of legacy depth-first selection.
    if (breadthFirst) entries.sort((a, b) => Buffer.compare(a.name, b.name));
    for (const entry of entries) {
      input.signal?.throwIfAborted();
      if (reachedScanLimit()) return false;
      if (directoriesOnly) {
        summary.entriesScanned! += 1;
        // Ignore filenames entirely; excluded file names cannot make a
        // directory-only projection incomplete, but count against scan work.
        if (!entry.isDirectory()) continue;
      }
      if (!entry.isDirectory() && !entry.isFile()) continue;
      const name = directoryEntryName(entry.name);
      if (name === undefined) { markUnrepresentableEntry(summary); continue; }
      if (entry.isDirectory() && SKIP_DIRS.has(name)) continue;
      const path = relDir === "." ? name : `${relDir}/${name}`;
      const depth = depthOf(path);
      if (depth > maxDepth) continue;
      if (!append({ path, type: entry.isDirectory() ? "dir" : "file", depth })) return false;
      // At the boundary the directory itself is visible, but its children
      // cannot qualify, so never list them. A filled cap also stops globally.
      if (entry.isDirectory()) {
        if (depth >= maxDepth) { summary.complete = false; summary.depthLimitReached = true; }
        else if (breadthFirst) queuedDirectories.push(path);
        else if (!(await visit(path))) return false;
      }
    }
    return true;
  }
  if (breadthFirst) {
    // Only queued directories that already occupy an output entry are kept: the
    // queue is bounded by maxEntries and stops on the same conservative cap.
    queuedDirectories.push(startRel);
    for (let next = 0; next < queuedDirectories.length; next++) {
      if (!(await visit(queuedDirectories[next]!))) break;
    }
  } else await visit(startRel);
  out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return out;
}

function depthOf(rel: string): number {
  return rel === "." ? 0 : rel.split("/").length;
}

/** Serialize a native path using slash separators, preserving literal POSIX backslashes. */
export function normalizeSlashes(p: string): string {
  return p.split(sep).join("/");
}

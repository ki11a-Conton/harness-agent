import fs from "node:fs/promises";
import { extname, join, relative, sep } from "node:path";
import { isNodeErrorCode } from "@ar/contracts";
import { byteOpenDirOptions, directoryEntryName } from "./directory-entry-name.js";
import type { FileSearchSummary } from "./tools/search-files.js";

const MAX_ENTRIES = 8192;
const MAX_HIT_BYTES = 16_384;
const fold = (text: string) => text.normalize("NFC").toLowerCase().replace(/[\s./_-]/gu, "");

export function fuzzyQuery(pattern: string): string | undefined {
  if (pattern.length > 128 || /[*?\p{Cc}\p{Cs}]/u.test(pattern) || !/[\p{L}\p{N}]/u.test(pattern)) return;
  return fold(pattern.replaceAll("\\", "/"));
}

// Rank literal basename/stem and compact path matches ahead of scattered
// letters. Only compare folded text; always return the original spelling.
function rank(path: string, name: string, query: string, letters: readonly string[]): number | undefined {
  const extension = extname(name);
  const stem = path.slice(0, path.length - extension.length);
  const basename = fold(name);
  if (basename === query || fold(name.slice(0, name.length - extension.length)) === query) return 0;
  const normalized = fold(path);
  if (fold(stem).endsWith(query) || normalized.endsWith(query)) return 1;
  if (basename.includes(query)) return 2;
  if (normalized.includes(query)) return 3;
  let matched = 0, gaps = 0;
  for (const character of normalized) {
    if (character === letters[matched]) {
      if (++matched === letters.length) return 4 + gaps;
    } else if (matched) gaps++;
  }
}

type Candidate = { path: string; rank: number };
function compare(a: Candidate, b: Candidate) {
  return a.rank - b.rank || a.path.length - b.path.length || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

/** One open directory at a time. Search only names in the authorized scope;
 * the pattern is never a filesystem path. Rank before applying maxResults. */
export async function fuzzyFiles(cwd: string, root: string, query: string, limit: number, signal: AbortSignal) {
  const letters = Array.from(query);
  const candidates: Candidate[] = [];
  let matches = 0;
  const pending = [root];
  const canonical = await fs.realpath(root);
  let entriesScanned = 0, unreadableDirectories = 0, unrepresentableEntries = 0, entryLimitReached = false;
  scan: while (pending.length) {
    signal.throwIfAborted();
    const dir = pending.pop()!;
    try {
      // A queued directory may have become a link since its parent was listed.
      if (dir !== root && relative(canonical, await fs.realpath(dir)) !== relative(root, dir)) {
        unreadableDirectories++;
        continue;
      }
      signal.throwIfAborted();
      const entries = await fs.opendir(dir, byteOpenDirOptions);
      for await (const entry of entries) {
        signal.throwIfAborted();
        if (entriesScanned === MAX_ENTRIES) { entryLimitReached = true; break scan; }
        entriesScanned++;
        const name = directoryEntryName(entry.name);
        if (name === undefined) { unrepresentableEntries++; continue; }
        if (name === ".git" || name === "node_modules" || name === ".DS_Store") continue;
        const abs = join(dir, name);
        if (entry.isDirectory()) pending.push(abs);
        else if (entry.isFile()) {
          const score = rank(relative(root, abs).split(sep).join("/"), name, query, letters);
          if (score === undefined) continue;
          matches++;
          const candidate = { path: relative(cwd, abs).split(sep).join("/"), rank: score };
          // Keep only the top N, even when every path is a match.
          if (candidates.length === limit && compare(candidate, candidates[limit - 1]!) >= 0) continue;
          candidates.push(candidate);
          candidates.sort(compare);
          if (candidates.length > limit) candidates.pop();
        }
      }
    } catch (error) {
      signal.throwIfAborted();
      if (dir === root || !["EACCES", "EPERM", "ENOENT", "ENOTDIR", "ESTALE"].some(code => isNodeErrorCode(error, code))) throw error;
      unreadableDirectories++;
    }
  }
  signal.throwIfAborted();
  const hits: string[] = [];
  let bytes = 2;
  for (const candidate of candidates) {
    bytes += Buffer.byteLength(JSON.stringify(candidate.path)) + (hits.length ? 1 : 0);
    if (bytes > MAX_HIT_BYTES) break;
    hits.push(candidate.path);
  }
  const limitReached = hits.length < matches;
  const summary: FileSearchSummary = {
    complete: !limitReached && !entryLimitReached && !unreadableDirectories && !unrepresentableEntries,
    entriesScanned, limitReached, ...(entryLimitReached ? { entryLimitReached } : {}),
    ...(unreadableDirectories ? { unreadableDirectories } : {}),
    ...(unrepresentableEntries ? { unrepresentableEntries } : {}),
  };
  return { summary, hits };
}

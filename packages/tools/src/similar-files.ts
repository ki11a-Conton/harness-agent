import { byteOpenDirOptions, directoryEntryName } from "./directory-entry-name.js";
import fs from "node:fs/promises";
import { extname, join, relative, sep } from "node:path";
import type { FileSearchSummary } from "./tools/search-files.js";

const MAX_SIBLING_ENTRIES = 4096;

export function isSimilarBasename(name: string): boolean {
  return name.length > 0 && name.length <= 512 && name !== "." && name !== ".."
    && !name.includes("/") && !name.includes("\\") && !/[\u0000-\u001f]/u.test(name);
}

function oneEditApart(left: string, right: string): boolean {
  const a = Array.from(left), b = Array.from(right);
  if (Math.min(a.length, b.length) < 3 || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  if (a.length !== b.length) {
    const [shorter, longer] = a.length < b.length ? [a, b] : [b, a];
    return shorter.slice(i).join("") === longer.slice(i + 1).join("");
  }
  if (a.slice(i + 1).join("") === b.slice(i + 1).join("")) return true;
  return a[i] === b[i + 1] && a[i + 1] === b[i]
    && a.slice(i + 2).join("") === b.slice(i + 2).join("");
}

function rank(name: string, requested: string, canonical: string, folded: string, stem: string): number | undefined {
  if (name === requested) return 0;
  const normalized = name.normalize("NFC");
  if (normalized === canonical) return 1;
  const candidate = normalized.toLowerCase();
  if (candidate === folded) return 2;
  if (oneEditApart(candidate, folded)) return 3;
  if (stem && candidate.slice(0, candidate.length - extname(candidate).length) === stem) return 4;
  if (Math.min(candidate.length, folded.length) >= 4
      && (candidate.includes(folded) || folded.includes(candidate))) return 5;
  return undefined;
}

/** Compare literal basenames in the directory authorized for this search.
 * The scan never descends into children or reads a candidate's contents. */
export async function similarFiles(cwd: string, directory: string, requested: string, limit: number, signal: AbortSignal) {
  const canonical = requested.normalize("NFC");
  const folded = canonical.toLowerCase();
  const stem = folded.slice(0, folded.length - extname(folded).length);
  const candidates: Array<{ name: string; rank: number }> = [];
  let entriesScanned = 0, entryLimitReached = false;
  let unrepresentableEntries = 0;
  const dir = await fs.opendir(directory, byteOpenDirOptions);
  for await (const entry of dir) {
    signal.throwIfAborted();
    if (entriesScanned === MAX_SIBLING_ENTRIES) { entryLimitReached = true; break; }
    entriesScanned++;
    if (!entry.isFile()) continue;
    const name = directoryEntryName(entry.name);
    if (name === undefined) { unrepresentableEntries++; continue; }
    if (!isSimilarBasename(name) || name === ".DS_Store" || name === ".git" || name === "node_modules") continue;
    const score = rank(name, requested, canonical, folded, stem);
    if (score !== undefined) candidates.push({ name, rank: score });
  }
  signal.throwIfAborted();
  candidates.sort((a, b) => a.rank - b.rank
    || Math.abs(a.name.length - requested.length) - Math.abs(b.name.length - requested.length)
    || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const limitReached = candidates.length > limit;
  const summary: FileSearchSummary = { complete: !entryLimitReached && !limitReached && unrepresentableEntries === 0, limitReached, entriesScanned,
    ...(unrepresentableEntries ? { unrepresentableEntries } : {}),
    ...(entryLimitReached ? { entryLimitReached: true } : {}) };
  const hits = candidates.slice(0, limit).map(({ name }) => relative(cwd, join(directory, name)).split(sep).join("/"));
  return { summary, hits };
}

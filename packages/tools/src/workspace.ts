/**
 * P2-30+ Monorepo workspace resolution.
 *
 * Makes package-boundary detection aware of declared workspaces instead of
 * treating every nested manifest as a package root. Reads the two canonical
 * sources:
 *   - `pnpm-workspace.yaml` → top-level `packages:` list
 *   - root `package.json` → `workspaces` (array or `{ packages: [...] }`)
 *
 * Patterns use a small glob dialect supporting `*` (one segment), `**` (any
 * number of segments), `?` (one char in a segment) and `!` negation. A
 * directory is a workspace member iff it matches at least one positive pattern
 * and no matching negation. A hidden segment requires a leading literal dot. When no workspaces are declared (`explicit:false`)
 * callers must keep their existing fallback (scan all manifests) so behavior
 * is unchanged for non-monorepo repos.
 */
import { byteDirectoryOptions, directoryEntryName } from "./directory-entry-name.js";
import { promises as fs } from "node:fs";
import { join, resolve } from "node:path";
import { parseManifestJson } from "./manifest-json.js";

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".DS_Store",
  "dist",
  "build",
  "coverage",
  "__pycache__",
  ".venv",
  "venv",
  "target",
  ".next",
]);

/** An enumerated manifest is a workspace candidate only if its directory
 * would be visited by listDirs, including its ancestors. */
export function isWorkspaceCandidateDirectory(path: string): boolean {
  return path.split("/").every(part => !SKIP_DIRS.has(part));
}

export const LOCKFILE_TO_MANAGER = [
  ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"],
  ["bun.lock", "bun"],
  ["bun.lockb", "bun"],
  ["package-lock.json", "npm"],
] as const;

export interface WorkspaceSettings {
  /** Glob patterns exactly as declared (positive + `!` negations). */
  patterns: string[];
  /** Concrete repo-relative member directories that match the patterns. */
  members: string[];
  /** True when a workspaces source was found (patterns are authoritative). */
  explicit: boolean;
  /** Repo-relative dirs that were tried as glob candidate roots. */
  candidateDirs: string[];
}

interface RawPattern {
  original: string;
  negate: boolean;
  pattern: string;
}

/** Load the workspaces patterns from pnpm-workspace.yaml + package.json. */
export async function loadWorkspacePatterns(root: string, signal?: AbortSignal): Promise<string[]> {
  return (await readWorkspaceDeclaration(root, signal)) ?? [];
}

// An empty declared list is authoritative. Null preserves legacy discovery
// in repositories with no declaration (including settings-only pnpm YAML).
async function readWorkspaceDeclaration(root: string, signal?: AbortSignal,
  observedReader?: (file: "package.json" | "pnpm-workspace.yaml") => Promise<string>): Promise<string[] | null> {
  const patterns: string[] = [];
  let declared = false;
  function collect(list: unknown) {
    if (!Array.isArray(list)) return;
    declared = true;
    for (const item of list) {
      if (typeof item === "string" && item.trim()) patterns.push(item.trim());
    }
  }
  const read = async (name: "package.json" | "pnpm-workspace.yaml") => {
    signal?.throwIfAborted();
    if (observedReader) return observedReader(name);
    const contents = await fs.readFile(join(root, name), { encoding: "utf8", signal }).catch(() => {
      signal?.throwIfAborted();
      return "";
    });
    signal?.throwIfAborted();
    return contents;
  };

  const pnpmYaml = await read("pnpm-workspace.yaml");
  if (pnpmYaml) {
    try {
      const { parse } = await import("yaml");
      const parsed = parse(pnpmYaml, { logLevel: "silent" }) as { packages?: unknown } | null;
      collect(parsed?.packages);
    } catch (err) {
      if (observedReader) throw err;
      process.stderr.write("[degraded] workspace.parse-pnpm-manifest: invalid workspace YAML\n");
    }
  }

  const pkg = await read("package.json");
  if (pkg) {
    try {
      const parsed = parseManifestJson(pkg) as {
        workspaces?: string[] | { packages?: string[] };
      };
      const ws = parsed?.workspaces;
      collect(Array.isArray(ws) ? ws : ws?.packages);
    } catch (err) {
      if (observedReader) throw err;
      process.stderr.write(`[degraded] workspace.parse-root-manifest: ${err instanceof Error ? err.message : String(err)}\n`);
    }
  }

  return declared ? [...new Set(patterns)] : null;
}

/** Convert a single glob pattern into a matching function over dir strings. */
function globMatcher(pattern: string): (dir: string) => boolean {
  const normalized = pattern.replace(/^(?:\.\/)+/u, "").replace(/\/+$/u, "");
  const parts = normalized.split("/").filter((part, i, all) => part !== "**" || all[i - 1] !== "**");
  // Match whole non-hidden segments, including names with line breaks.
  const globstarSegment = "(?!\\.)[^/]+";
  if (parts.length === 1 && parts[0] === "**") {
    const all = new RegExp(`^${globstarSegment}(?:/${globstarSegment})*$`);
    return dir => all.test(dir);
  }
  let out = "^";
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (part === "**") {
      // `**` matches zero or more whole path segments; its slash handling
      // differs by position so boundary cases (apps, apps/web, a/x/b) all work.
      if (i === 0) out += `(?:${globstarSegment}/)*`;
      else out += `(?:/${globstarSegment})*`;
      continue;
    }
    // A leading `**` consumes the following slash, so the next normal segment
    // must not re-add it.
    if (i > 0 && !(i === 1 && parts[0] === "**")) out += "/";
    let seg = part.startsWith("*") || part.startsWith("?") ? "(?!\\.)" : "";
    for (const ch of part) {
      if (ch === "*") seg += "[^/]*";
      else if (ch === "?") seg += "[^/]";
      else seg += ch.replace(/[.\-+^$\[\](){}|\\]/g, "\\$&");
    }
    out += seg;
  }
  out += "$";
  const re = new RegExp(out);
  return (dir: string): boolean => re.test(dir);
}

/** Match candidate dirs against a list of positive/negated glob patterns. */
export function matchGlobDirs(patterns: string[], candidateDirs: string[]): string[] {
  const raw: RawPattern[] = patterns.map((pattern) => ({
    original: pattern,
    negate: pattern.startsWith("!"),
    pattern: pattern.startsWith("!") ? pattern.slice(1) : pattern,
  }));
  const positives = raw.filter((r) => !r.negate);
  const negatives = raw.filter((r) => r.negate);
  const positiveRe = positives.map((p) => globMatcher(p.pattern));
  const negativeRe = negatives.map((p) => globMatcher(p.pattern));

  const matched = new Set<string>();
  for (const dir of candidateDirs) {
    let hit = false;
    if (positiveRe.length === 0) {
      hit = true; // only negations → everything is a member unless excluded
    } else {
      for (const m of positiveRe) {
        if (m(dir)) {
          hit = true;
          break;
        }
      }
    }
    if (!hit) continue;
    if (negativeRe.some((m) => m(dir))) continue;
    matched.add(dir);
  }
  return [...matched].sort();
}

/** Collect repo-relative directory paths (excluding VCS / dependency dirs). */
export async function listDirs(root: string, signal?: AbortSignal): Promise<string[]> {
  const out: string[] = [];
  async function walk(dir: string, rel: string): Promise<void> {
    signal?.throwIfAborted();
    let entries;
    try {
      entries = await fs.readdir(join(root, dir), byteDirectoryOptions);
    } catch {
      signal?.throwIfAborted();
      return;
    }
    signal?.throwIfAborted();
    if (rel !== "") out.push(rel);
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const name = directoryEntryName(e.name);
      if (name === undefined || SKIP_DIRS.has(name)) continue;
      const subRel = rel ? `${rel}/${name}` : name;
      await walk(subRel, subRel);
    }
  }
  await walk("", "");
  return out;
}

/** Full workspace resolution: patterns + matched members + candidates. */
export async function resolveWorkspace(
  root: string,
  candidateDirs?: string[],
  signal?: AbortSignal,
  /** Explicit bounded observation; never use it to widen the candidate dirs. */
  observedReader?: (file: "package.json" | "pnpm-workspace.yaml") => Promise<string>,
): Promise<WorkspaceSettings> {
  const abs = resolve(root);
  const patterns = await readWorkspaceDeclaration(abs, signal, observedReader);
  if (!patterns?.length) {
    return { patterns: [], members: [], explicit: patterns !== null, candidateDirs: candidateDirs ?? [] };
  }
  const dirs = candidateDirs ?? (await listDirs(abs, signal));
  return { patterns, members: matchGlobDirs(patterns, dirs), explicit: true, candidateDirs: dirs };
}

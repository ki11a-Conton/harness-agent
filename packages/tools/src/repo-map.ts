/**
 * P2-30 Repository Map Cache.
 *
 * Builds an ephemeral "map" of a (possibly large) repository and caches it in
 * memory as workspace knowledge, so the agent does not re-scan / re-read the
 * whole tree on every turn. The map covers:
 *   - file tree (path + size, capped)
 *   - package map (package.json / pyproject.toml / Cargo.toml / go.mod / …)
 *   - entrypoints (main/module/bin + common source entry files)
 *   - test command hints (scripts "test"/"test:*", build, lint)
 *   - detected languages (by extension)
 *
 * Invalidation model
 * ------------------
 * The stat fingerprint covers visited directories and retained file metadata.
 * A complete, unchanged scan reuses the map without rereading manifests.
 * When the fingerprint diverges, the map is rebuilt: invalidation is driven by
 * an actual repo change, not a time TTL.
 *
 * `noteChange("/rel/path")` supports path-level dirtying from the write/edit
 * surfaces so one mutation forces exactly one rebuild even when a quick rewrite
 * preserves size and (rounded) mtime — i.e. it closes the mtime-granularity gap.
 *
 * Ephemeral, bounded workspace knowledge: never persisted; `maxFiles` caps the
 * file tree (`complete:false` when truncated). Concurrent `get()` share both
 * validation and construction for the same invalidation generation.
 */
import { byteDirectoryOptions, directoryEntryName } from "./directory-entry-name.js";
import { promises as fs, type Dirent } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { parseManifestJson } from "./manifest-json.js";
import { resolveWorkspace, type WorkspaceSettings } from "./workspace.js";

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
const MAX_MANIFEST_BYTES = 256 * 1024;
export const DEFAULT_MAX_FILES = 50_000;
const MAX_DEPS = 64;

const LANGUAGE_BY_EXT: Record<string, string> = {
  ".ts": "typescript", ".tsx": "typescript", ".mts": "typescript", ".cts": "typescript",
  ".js": "javascript", ".jsx": "javascript", ".mjs": "javascript", ".cjs": "javascript",
  ".py": "python", ".go": "go", ".rs": "rust", ".rb": "ruby", ".php": "php",
  ".java": "java", ".kt": "kotlin", ".c": "c", ".h": "c", ".cpp": "cpp",
  ".cc": "cpp", ".cs": "csharp", ".swift": "swift", ".sh": "shell", ".bash": "shell",
  ".zsh": "shell", ".ps1": "powershell", ".sql": "sql", ".html": "html",
  ".css": "css", ".scss": "scss", ".json": "json", ".md": "markdown",
  ".yml": "yaml", ".yaml": "yaml", ".toml": "toml",
};

/** Manifest file basenames treated as a package boundary. */
const MANIFEST_NAMES = new Set([
  "package.json",
  "pyproject.toml",
  "Cargo.toml",
  "go.mod",
]);

const LOCKFILES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lockb",
  "bun.lock",
  "poetry.lock",
  "Pipfile.lock",
  "Cargo.lock",
  "go.sum",
]);

export interface RepoFile {
  /** Repo-relative "/"-separated path. */
  path: string;
  size: number;
}

export interface LanguageStat {
  lang: string;
  count: number;
}

export interface RepoPackage {
  /** Repo-relative directory containing the manifest. */
  dir: string;
  name: string;
  version?: string;
  /** Resolved entrypoint candidates (main/module/bin + src/main index files). */
  entrypoints: string[];
  /** Detected test/build/lint command hints (P2-31 may deepen this). */
  testCommands: string[];
  hasLockfile: boolean;
  prodDeps: string[];
  devDeps: string[];
  /**
   * P2-30+: names of OTHER local packages this package depends on (the
   * intra-repo dependency graph). Populated from the `workspace:` protocol plus,
   * when the repo declares workspaces, from sibling-name matches.
   */
  internalDeps: string[];
  /** P2-30+: deps declared with the `workspace:` protocol (strong intra-repo refs). */
  workspaceDeps: string[];
}

/** P2-30+: intra-repo package dependency graph link. */
export interface PackageDependency {
  name: string;
  internalDeps: string[];
}

export interface RepositoryMap {
  relevantCode?: import("./relevant-code-map.js").RelevantCodeMap;
  root: string;
  fileCount: number;
  files: RepoFile[];
  packages: RepoPackage[];
  languages: LanguageStat[];
  /** Repo-relative entrypoint candidates aggregated from all packages. */
  entrypoints: string[];
  /** Aggregated command hints such as `test: npm test`. */
  testCommands: string[];
  fingerprint: string;
  builtAt: number;
  /** False if the file cap or a filesystem error left part of the tree unobserved. */
  complete: boolean;
  /** P2-30+: declared monorepo workspace globs and their concrete members. */
  workspaces: { patterns: string[]; members: string[] } | null;
  /** P2-30+: full intra-repo package dependency graph. */
  dependencyGraph: PackageDependency[];
}

export interface StatEntry {
  path: string;
  size: number;
  mtimeMs: number;
  ctimeMs?: number;
  ino?: number;
}

async function scanRepository(root: string, maxFiles: number) {
  const files: StatEntry[] = [];
  const directories: string[] = [];
  let readError = false;

  async function walk(rel: string): Promise<void> {
    let entries: Dirent<Buffer>[];
    try {
      entries = await fs.readdir(join(root, rel), byteDirectoryOptions);
    } catch {
      readError = true;
      return;
    }
    if (rel) directories.push(rel);
    for (const entry of entries) {
      if (files.length >= maxFiles) return;
      const name = directoryEntryName(entry.name);
      if (name === undefined) { readError = true; continue; }
      const path = rel ? rel + "/" + name : name;
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(name)) await walk(path);
      } else if (entry.isFile()) {
        const stat = await fs.stat(join(root, path)).catch(() => null);
        if (stat?.isFile()) {
          files.push({ path, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, ino: stat.ino });
        } else {
          readError = true;
        }
      }
    }
  }
  await walk("");
  return { files, directories, readError };
}

/** Cheap stat walk returning repo-relative entries, skipping VCS/dep dirs. */
export async function scanRepoStats(root: string, maxFiles = DEFAULT_MAX_FILES): Promise<StatEntry[]> {
  return (await scanRepository(root, maxFiles)).files;
}

export function repoFingerprint(entries: StatEntry[], directories: string[] = []): string {
  const h = createHash("sha1");
  const sorted = [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (const e of sorted) h.update(JSON.stringify([e.path, e.size, e.mtimeMs, e.ctimeMs, e.ino]));
  for (const dir of [...directories].sort()) h.update(JSON.stringify([dir]));
  return h.digest("hex");
}

export interface RepoMapOptions {
  root: string;
  maxFiles?: number;
}

export class RepositoryMapCache {
  private readonly rootResolved: string;
  private readonly maxFiles: number;
  private map: RepositoryMap | null = null;
  private flight: { generation: number; promise: Promise<RepositoryMap> } | null = null;
  private generation = 0;
  private mapGeneration = -1;
  private readonly counters = { hits: 0, builds: 0, lastBuildMs: 0 };

  constructor(opts: RepoMapOptions) {
    this.rootResolved = resolve(opts.root);
    this.maxFiles = opts.maxFiles ?? DEFAULT_MAX_FILES;
  }

  /** Cache statistics — useful for evaluating the value of the cache. */
  get stats(): { hits: number; builds: number; lastBuildMs: number } {
    return this.counters;
  }

  /** True when a map is held with no pending explicit invalidation.
   *  get() still checks the filesystem for external changes. */
  isFresh(): boolean {
    return this.map !== null && this.mapGeneration === this.generation;
  }

  /** Return the current cached map or null if never built / invalidated. */
  peek(): RepositoryMap | null {
    return this.map;
  }

  /**
   * Get the repository map. Reuses the cache when the stat fingerprint is
   * unchanged; rebuilds (deduplicating concurrent calls) when the repo changed
   * or the cache was invalidated / dirty-marked.
   */
  async get(): Promise<RepositoryMap> {
    const generation = this.generation;
    if (this.flight?.generation === generation) return this.flight.promise;
    const flight = { generation, promise: this.load(generation) };
    this.flight = flight;
    try {
      return await flight.promise;
    } finally {
      // An invalidation may have installed a newer flight while we awaited.
      if (this.flight === flight) this.flight = null;
    }
  }

  private async load(generation: number): Promise<RepositoryMap> {
    // One extra entry distinguishes an exact cap from a truncated tree, even
    // when the retained entries (and their fingerprint) are unchanged.
    const scan = await scanRepository(this.rootResolved, this.maxFiles + 1);
    if (generation !== this.generation) return this.get();
    const entries = scan.files.slice(0, this.maxFiles);
    const complete = !scan.readError && scan.files.length <= this.maxFiles;
    const fingerprint = repoFingerprint(entries, scan.directories);
    // A partial scan can omit the root configuration from the fingerprint.
    // Recheck its declaration before reusing a partially observed map.
    const ws = complete ? undefined : await resolveWorkspace(this.rootResolved, scan.directories);
    if (generation !== this.generation) return this.get();
    if (this.map && this.mapGeneration === generation &&
        this.map.fingerprint === fingerprint && this.map.complete === complete &&
        (!ws || JSON.stringify(this.map.workspaces?.patterns ?? null) === JSON.stringify(ws.explicit ? ws.patterns : null))) {
      this.counters.hits++;
      return this.map;
    }
    this.counters.builds++;
    const startedAt = Date.now();
    const workspace = ws ?? await resolveWorkspace(this.rootResolved, scan.directories);
    const map = await this.doBuild(entries, complete, fingerprint, workspace);
    // Never publish or return a result built before an explicit mutation.
    if (generation !== this.generation) return this.get();
    this.map = map;
    this.mapGeneration = generation;
    this.counters.lastBuildMs = Date.now() - startedAt;
    return map;
  }

  /**
   * Incremental invalidation from the mutation surface: record that a path
   * changed so the next get() rebuilds even if size + rounded mtime match
   * (covers quick rewrites in the same mtime tick).
   */
  noteChange(_relPath?: string): void {
    this.generation++;
  }

  /** Drop the cached map entirely; the next get() rebuilds from scratch. */
  invalidate(): void {
    this.map = null;
    this.generation++;
  }

  private async doBuild(
    statEntries: StatEntry[], complete: boolean, fingerprint: string, ws: WorkspaceSettings,
  ): Promise<RepositoryMap> {
    const files: RepoFile[] = [];
    const statByPath = new Map<string, number>();
    const manifestPaths: string[] = [];
    const langCount = new Map<string, number>();
    const lockDirs = new Set<string>();

    // P2-30+: workspace glob awareness. When the repo declares workspaces we
    // treat manifests OUTSIDE the member set as non-boundaries (monorepo glob
    // 精细化); when none are declared we keep the prior scan-everything
    // behavior so non-monorepo repos are unchanged.
    const memberDirs = ws.explicit ? new Set(ws.members) : null;

    for (const entry of statEntries) {
      const relFile = entry.path;
      files.push({ path: relFile, size: entry.size });
      statByPath.set(relFile, entry.size);
      const base = relFile.split("/").pop() ?? relFile;
      const dir = dirOf(relFile, base);
      if (MANIFEST_NAMES.has(base)) {
        // Restrict package boundaries to declared workspace member dirs when the
        // repo explicitly scopes packages (monorepo glob 精细化); a manifest OUTSIDE
        // the member set is still tracked as a file but is not a boundary.
        if (!memberDirs || dir === "." || memberDirs.has(dir)) manifestPaths.push(relFile);
      }
      if (LOCKFILES.has(base)) lockDirs.add(dir);
      const ext = extOf(base);
      const lang = LANGUAGE_BY_EXT[ext];
      if (lang) langCount.set(lang, (langCount.get(lang) ?? 0) + 1);
    }

    const packages: RepoPackage[] = [];
    const allEntrypoints: string[] = [];
    const allTestCommands: string[] = [];
    for (const rel of manifestPaths) {
      const base = rel.split("/").pop() ?? rel;
      const pkg = await readPackage(this.rootResolved, rel, base, statByPath, lockDirs);
      if (!pkg) continue;
      packages.push(pkg);
      const prefix = pkg.dir === "." ? "" : `${pkg.dir}/`;
      for (const ep of pkg.entrypoints) allEntrypoints.push(`${prefix}${ep}`);
      for (const tc of pkg.testCommands) allTestCommands.push(tc);
    }

    // P2-30+: link the intra-repo dependency graph (workspace: protocol +
    // sibling-name matches, resolved against the real local package index).
    const dependencyGraph = resolvePackageGraph(packages, ws.explicit);

    const languages: LanguageStat[] = [...langCount.entries()]
      .map(([lang, count]) => ({ lang, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 40);

    const map: RepositoryMap = {
      root: this.rootResolved,
      fileCount: files.length,
      files,
      packages,
      languages,
      entrypoints: dedupe(allEntrypoints).slice(0, 200),
      testCommands: dedupe(allTestCommands).slice(0, 200),
      fingerprint,
      builtAt: Date.now(),
      complete,
      workspaces: ws.explicit ? { patterns: [...ws.patterns], members: [...ws.members] } : null,
      dependencyGraph,
    };
    return map;
  }
}

async function readPackage(
  root: string,
  rel: string,
  base: string,
  statByPath: Map<string, number>,
  lockDirs: Set<string>,
): Promise<RepoPackage | null> {
  const dir = dirOf(rel, base);
  const size = statByPath.get(rel) ?? 0;
  const entrypoints: string[] = [];
  const testCommands: string[] = [];
  let name = dir;
  let version: string | undefined;
  const prodDeps: string[] = [];
  const devDeps: string[] = [];
  // P2-30+: deps declared with the `workspace:` protocol (strong intra-repo refs).
  const workspaceDeps: string[] = [];

  if (MANIFEST_NAMES.has(base) && size > 0 && size <= MAX_MANIFEST_BYTES) {
    const text = await fs.readFile(join(root, rel), "utf8").catch(() => "");
    if (text) parseManifest(base, text, name, (o) => {
      if (o.name) name = o.name;
      if (o.version) version = o.version;
      if (o.entrypoints) entrypoints.push(...o.entrypoints);
      if (o.testCommands) testCommands.push(...o.testCommands);
      prodDeps.push(...o.prodDeps);
      devDeps.push(...o.devDeps);
      workspaceDeps.push(...o.workspaceDeps);
    });
  } else if (base === "pyproject.toml") {
    testCommands.push("test: pytest");
  } else if (base === "Cargo.toml") {
    testCommands.push("test: cargo test");
  } else if (base === "go.mod") {
    testCommands.push("test: go test ./...");
  }

  if (entrypoints.length === 0) {
    const prefix = dir === "." ? "" : `${dir}/`;
    const candidates = [
      "src/index.ts", "src/main.ts", "index.ts", "main.ts", "src/index.tsx",
      "src/index.js", "index.js", "main.js", "app.py", "src/__main__.py",
      "main.go", "src/main.rs",
    ];
    for (const c of candidates) {
      if (statByPath.has(`${prefix}${c}`)) {
        entrypoints.push(c);
        break;
      }
    }
  }

  // P2-30+: internal deps are resolved against the real local package index in
  // doBuild. `workspaceDeps` carries the strong signals captured from the
  // manifest (`workspace:` protocol refs); the resolver adds sibling-name
  // matches when the repo declares workspaces.
  return {
    dir,
    name,
    version,
    entrypoints: dedupe(entrypoints).slice(0, 6),
    testCommands: dedupe(testCommands).slice(0, 6),
    hasLockfile: lockDirs.has(dir),
    prodDeps: dedupe(prodDeps).slice(0, MAX_DEPS),
    devDeps: dedupe(devDeps).slice(0, MAX_DEPS),
    internalDeps: [],
    workspaceDeps: dedupe(workspaceDeps).slice(0, MAX_DEPS),
  };
}

/**
 * P2-30+: resolve the intra-repo dependency graph. A package's internal deps are
 * the local packages it references via the `workspace:` protocol; plus, when the
 * repo explicitly declares workspaces, sibling packages referenced by bare name
 * in its dependencies. Name matches are only trusted as internal when the repo
 * is known to be a monorepo, so a published dep that merely shares a local name
 * is not spuriously linked.
 */
export function resolvePackageGraph(
  packages: RepoPackage[],
  workspacesExplicit = false,
): PackageDependency[] {
  const byName = new Set(packages.map((p) => p.name));
  return packages.map((p) => {
    const strong = p.workspaceDeps.filter((n) => n !== p.name);
    const sibling = workspacesExplicit
      ? p.prodDeps.concat(p.devDeps).filter((n) => n !== p.name)
      : [];
    const matches = new Set<string>(strong);
    // Sibling bare-name matches are only a signal when the repo is a declared
    // monorepo AND the name is actually a local package.
    for (const n of sibling) {
      if (byName.has(n)) matches.add(n);
    }
    return { name: p.name, internalDeps: [...matches].sort() };
  });
}

function parseManifest(
  base: string,
  text: string,
  fallbackName: string,
  emit: (o: {
    name: string;
    version?: string;
    entrypoints: string[];
    testCommands: string[];
    prodDeps: string[];
    devDeps: string[];
    workspaceDeps: string[];
  }) => void,
): void {
  const out = {
    name: fallbackName,
    version: undefined as string | undefined,
    entrypoints: [] as string[],
    testCommands: [] as string[],
    prodDeps: [] as string[],
    devDeps: [] as string[],
    workspaceDeps: [] as string[],
  };
  if (base === "package.json") {
    try {
      const m = parseManifestJson(text) as {
        name?: string; version?: string; main?: string; module?: string;
        bin?: string | Record<string, string>; scripts?: Record<string, string>;
        dependencies?: Record<string, string>; devDependencies?: Record<string, string>;
        peerDependencies?: Record<string, string>;
      };
      if (typeof m.name === "string") out.name = m.name;
      if (typeof m.version === "string") out.version = m.version;
      if (typeof m.main === "string") out.entrypoints.push(m.main);
      if (typeof m.module === "string") out.entrypoints.push(m.module);
      if (typeof m.bin === "string") out.entrypoints.push(m.bin);
      else if (m.bin && typeof m.bin === "object") out.entrypoints.push(...Object.values(m.bin));
      const scripts = m.scripts ?? {};
      for (const key of ["test", "test:unit", "test:integration", "build", "lint", "typecheck", "check"]) {
        if (typeof scripts[key] === "string") out.testCommands.push(`${key}: ${scripts[key]}`);
      }
      collectDepNames(m.dependencies, out.prodDeps, out.workspaceDeps);
      collectDepNames(m.peerDependencies, out.prodDeps, out.workspaceDeps);
      collectDepNames(m.devDependencies, out.devDeps, out.workspaceDeps);
    } catch (err) {
      // P14-6: an unparsable manifest keeps the minimal name from the dir —
      // the parse failure is reported (manifest integrity evidence).
      process.stderr.write(`[degraded] repo-map.parse-manifest: ${err instanceof Error ? err.message : String(err)}\n`);
    }
  } else if (base === "pyproject.toml") {
    const m = /(?:^|\n)\s*name\s*=\s*["']([^"']+)["']/.exec(text);
    if (m) out.name = m[1]!;
  } else if (base === "Cargo.toml") {
    const m = /\[package\]\s*[\s\S]*?^\s*name\s*=\s*"([^"]+)"/m.exec(text);
    if (m) out.name = m[1]!;
  } else if (base === "go.mod") {
    const m = /(?:^|\n)module\s+(\S+)/.exec(text);
    if (m) out.name = m[1]!;
  }
  emit(out);
}

function collectDepNames(
  deps: Record<string, string> | undefined,
  out: string[],
  workspaceDeps: string[],
): void {
  if (!deps) return;
  for (const [k, v] of Object.entries(deps)) {
    out.push(k);
    // `workspace:*` / `workspace:^` / `workspace:~` are explicit intra-repo refs.
    if (typeof v === "string" && v.startsWith("workspace:")) workspaceDeps.push(k);
  }
}

/** Repo-relative dir of a manifest/entry file; "." at the repo root. */
function dirOf(rel: string, base: string): string {
  const idx = rel.length - base.length - 1; // index of the "/" before the basename
  return idx > 0 ? rel.slice(0, idx) : ".";
}

function dedupe<T>(arr: T[]): T[] {
  return [...new Set(arr)];
}

function extOf(file: string): string {
  const base = file.split("/").pop() ?? file;
  const i = base.lastIndexOf(".");
  return i > 0 ? base.slice(i).toLowerCase() : "";
}

import { byteDirectoryOptions, directoryEntryName } from "./directory-entry-name.js";
import { locateObservedSourcePackage, observedManifestReader, sourcePackageMarkers, SOURCE_PACKAGE_SELECTOR_ERROR, validSourceFileSelector, type SourcePackageSelection } from "./source-package-focus.js";
import { classifyCommand } from "./command-classifier.js";
/**
 * P2-31 Test / Build / Lint Command Discovery.
 *
 * The agent should not have to guess `npm test`. Discover the real test / build /
 * lint / typecheck / check commands from the repo's own sources:
 *   - package.json (scripts.test / test:* / build / lint / typecheck) incl. workspaces
 *   - pyproject.toml (pytest / tool.poetry scripts)
 *   - Cargo.toml (cargo test)
 *   - Makefile (test / build / lint / check targets + recipes)
 *   - CI workflows (.github/workflows/*.yml `run:` steps)
 *   - AGENTS.md / CLAUDE.md guidance lines mentioning commands
 *
 * Each discovery is tagged with kind, source, source file and a confidence.
 * `mergeIntoWorkingState` records a compact summary into WorkingState.importantFacts
 * so the full loop can retain the strongest discovered commands without guessing.
 */
import { promises as fs } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import type { WorkingState } from "@ar/contracts";
import { parseManifestJson } from "./manifest-json.js";
import { isWorkspaceCandidateDirectory, LOCKFILE_TO_MANAGER, resolveWorkspace } from "./workspace.js";

export type DiscoveredKind = "test" | "build" | "lint" | "typecheck" | "check" | "verify";
export type DiscoverySource = "package.json" | "pyproject" | "Cargo.toml" | "Makefile" | "CI" | "AGENTS.md";

export interface DiscoveredCommand {
  kind: DiscoveredKind;
  command: string;
  source: DiscoverySource;
  file: string;
  confidence: "high" | "medium" | "low";
  /** Actual package.json script key, never inferred from command text. */
  scriptName?: string;
  /** Model-facing exec parameters for a known package script or Make target. */
  invocation?: { command: PackageManager | "make"; args: string[]; cwd: string };
}

export interface CommandDiscoveryResult {
  root: string;
  discovered: DiscoveredCommand[];
  sourceFilesChecked: string[];
  /** Explicit manifest filter only. Unresolved is not evidence that the package has no tests. */
  packageSelection?: { file: string; resolved: boolean; omittedCommands: number };
  /** Exact recognized script filter within packageSelection, not an execution receipt. */
  scriptSelection?: { name: string; resolved: boolean };
  /** Counts only candidates collected by the existing bounded source readers. */
  kindSelection?: { kind: DiscoveredKind; matchedCommands: number; excludedCommands: number; omittedCommands: number; scope: "discovered-candidates" };
  /** Exact source-file selector; a missing/unavailable candidate is not proof of absence. */
  sourceSelection?: SourcePackageSelection;
  /** Directory enumeration did not visit every reachable subtree/file. */
  traversal?: { complete: false; unreadableDirectories: number; unrepresentableEntries?: number; fileLimitReached: boolean };
}

const KINDS: DiscoveredKind[] = ["test", "build", "lint", "typecheck", "check", "verify"];

const SKIP_DIRS = new Set([".git", "node_modules", ".DS_Store", "dist", "build", "coverage", ".next", "target"]);
const MAX_DISCOVERED = 60;
const ROOT_COMMAND_FILES = ["pyproject.toml", "Cargo.toml", "Makefile", "AGENTS.md", "CLAUDE.md"];
const WORKFLOW_PATH = /^\.github\/workflows\/[^/]+\.ya?ml$/u;
const ROOT_DISCOVERY_FILES = new Set(["pnpm-workspace.yaml", ...ROOT_COMMAND_FILES, ...LOCKFILE_TO_MANAGER.map(([file]) => file)]);

/** Sources whose edits can change cached command discovery. Accepts a path
 * already made relative to the workspace with slash separators. */
export function isCommandDiscoverySource(file: string): boolean {
  return file === "package.json" || file.endsWith("/package.json") ||
    ROOT_DISCOVERY_FILES.has(file) || WORKFLOW_PATH.test(file);
}


const SCRIPT_KIND_ORDER: Array<[RegExp, DiscoveredKind]> = [
  [/^test(?:$|[:\-])/, "test"],
  [/^lint$|(?:^|[-_:])lint/, "lint"],
  [/^typecheck$|^tsc\b/, "typecheck"],
  [/^build$/, "build"],
  [/^check$/, "check"],
  [/^verify/, "verify"],
];

/** P8-4: classification is delegated to the SHARED classifier so discovery,
 *  the verification plan builder and working-state classification agree on
 *  what a command is. */
function classify(cmd: string): { kind: DiscoveredKind; confidence: "high" | "medium" } | null {
  const result = classifyCommand(cmd);
  if (result.category === "other") return null;
  return { kind: result.category as DiscoveredKind, confidence: result.confidence as "high" | "medium" };
}

/** Walk a repo directory returning repo-relative file paths. */
async function listFiles(root: string, signal?: AbortSignal, markerPaths?: ReadonlySet<string>) {
  const files: string[] = [];
  const maxFiles = 20_000;
  const nonregularMarkers = new Set<string>();
  let unreadableDirectories = 0;
  let unrepresentableEntries = 0;
  let fileLimitReached = false;
  async function walk(rel: string): Promise<void> {
    signal?.throwIfAborted();
    let entries;
    try {
      entries = await fs.readdir(join(root, rel), byteDirectoryOptions);
    } catch (err) {
      signal?.throwIfAborted();
      if (rel === "") throw err;
      unreadableDirectories++;
      return;
    }
    signal?.throwIfAborted();
    for (const entry of entries) {
      signal?.throwIfAborted();
      if (files.length >= maxFiles) {
        fileLimitReached = true;
        return;
      }
      const name = directoryEntryName(entry.name);
      if (name === undefined) { unrepresentableEntries++; continue; }
      const child = rel ? `${rel}/${name}` : name;
      if (markerPaths?.has(child) && !entry.isFile() && !entry.isSymbolicLink()) nonregularMarkers.add(child);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(name)) continue;
        await walk(child);
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        files.push(child);
      }
    }
  }
  await walk("");
  return { files, unreadableDirectories, unrepresentableEntries, fileLimitReached, nonregularMarkers };
}

async function readIfExists(root: string, rel: string, signal?: AbortSignal): Promise<string | null> {
  signal?.throwIfAborted();
  const text = await fs.readFile(join(root, rel), { encoding: "utf8", signal }).catch(() => {
    signal?.throwIfAborted();
    return null;
  });
  signal?.throwIfAborted();
  return text;
}

type PackageManager = (typeof LOCKFILE_TO_MANAGER)[number][1];
interface PackageManifest {
  scripts?: Record<string, unknown>;
  packageManager?: unknown;
}
interface CommandDiscoveryOptions { includeInvocations?: boolean; packageFile?: string; scriptName?: string; kind?: DiscoveredKind; forSourceFile?: string; signal?: AbortSignal }

function parsePackageJson(text: string): PackageManifest | null {
  try {
    const manifest = parseManifestJson(text);
    return manifest !== null && typeof manifest === "object" ? manifest : null;
  } catch {
    return null;
  }
}

/** undefined permits workspace inheritance. null means conflicting or
 * unsupported local evidence, so the parent cannot choose for this package. */
function packageManagerFor(
  manifest: PackageManifest, dir: string, files: ReadonlySet<string>,
): PackageManager | null | undefined {
  if (manifest.packageManager !== undefined) {
    if (typeof manifest.packageManager !== "string") return null;
    const declared = /^(npm|pnpm|yarn|bun)@\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.+-]+)?$/u.exec(manifest.packageManager)?.[1];
    return (declared ?? null) as PackageManager | null;
  }
  const local = new Set(LOCKFILE_TO_MANAGER
    .filter(([file]) => files.has(dir === "." ? file : dir + "/" + file))
    .map(([, command]) => command));
  if (local.size > 1) return null;
  return local.values().next().value;
}

function collectPackageScripts(
  rel: string, manifest: PackageManifest, out: DiscoveredCommand[],
  runner?: { command: PackageManager; cwd: string },
): void {
  for (const [name, cmd] of Object.entries(manifest.scripts ?? {})) {
    if (typeof cmd !== "string" || cmd.length === 0) continue;
    const kind = SCRIPT_KIND_ORDER.find(([pattern]) => pattern.test(name))?.[1];
    if (!kind) continue;
    const invocation = runner && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(name)
      ? { ...runner, args: ["run", name] } : undefined;
    out.push({ kind, command: cmd, source: "package.json", file: rel, confidence: "high", scriptName: name,
      ...(invocation ? { invocation } : {}) });
  }
}

function findPackageManifests(files: string[]): Array<{ file: string; dir: string }> {
  const nested = files
    .filter((file) => file.endsWith("/package.json"))
    .sort();
  return ["package.json", ...nested].map(file => ({ file, dir: dirname(file).split(sep).join("/") }));
}

// Match headers on one physical line. In particular, whitespace after an
// empty rule must never consume the next rule (which may be the test gate).
function parseMakefile(text: string, file: string, cwd?: string): DiscoveredCommand[] {
  const out: DiscoveredCommand[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length && out.length < 12; i++) {
    const line = lines[i]!;
    const rule = /^ *([a-zA-Z0-9_.][\w./-]*)[ \t]*:(?!:{0,2}=)(.*)$/.exec(line);
    // Continued prerequisites, variable values and recipes are not headers.
    const first = i;
    while (i + 1 < lines.length && makeContinues(lines[i]!)) i++;
    if (!rule) continue;
    const name = rule[1]!;
    const kind = kindOfMakeLabel(name.slice(name.lastIndexOf("/") + 1).toLowerCase());
    if (!kind) continue;
    const recipe = first === i ? recipeFor(rule[2]!, lines, i + 1) : undefined;
    out.push({
      kind, command: recipe || `make ${name}`, source: "Makefile", file, confidence: recipe ? "high" : "medium",
      ...(cwd === undefined ? {} : { invocation: { command: "make", args: ["-f", file, name], cwd } }),
    });
  }
  return out;
}

function makeContinues(line: string): boolean {
  let end = line.length;
  while (end > 0 && line[end - 1] === "\\") end--;
  return (line.length - end) % 2 === 1;
}

function kindOfMakeLabel(label: string): DiscoveredKind | null {
  if (label === "test" || label === "spec") return "test";
  if (label === "check") return "check";
  if (label === "build" || label === "compile" || label === "dist") return "build";
  if (label === "lint" || label === "style") return "lint";
  if (label === "typecheck" || label === "tsc") return "typecheck";
  if (label === "verify") return "verify";
  return null;
}

function recipeFor(header: string, lines: string[], start: number): string | undefined {
  // Only display a simple inline recipe. For a complex header or continued
  // command, use the full Make target instead of quoting a fragment.
  if (header.includes(";")) {
    const inline = /^[^;#$\\]*;(.*)$/.exec(header)?.[1]?.trim();
    return inline && !inline.startsWith("#") ? inline : undefined;
  }
  for (let i = start; i < lines.length; i++) {
    const line = lines[i]!;
    if (makeContinues(line)) return;
    const command = line.trim();
    if (!command || command.startsWith("#")) continue;
    // The first non-recipe line belongs to a different rule or directive.
    return line.startsWith("\t") ? command : undefined;
  }
}

function parseGuidance(text: string, file: string): DiscoveredCommand[] {
  const out: DiscoveredCommand[] = [];
  for (const line of text.split("\n")) {
    if (!/run|command|test|build|lint/.test(line.toLowerCase())) continue;
    const m = /(npm|yarn|pnpm|bun|cargo|make|go|python|poetry)\s+[^\n`]+/.exec(line);
    if (m) {
      const got = classify(m[0]!);
      if (got) out.push({ kind: got.kind, command: m[0]!.replace(/`/g, "").trim(), source: "AGENTS.md", file, confidence: "low" });
    }
  }
  return out.slice(0, 8);
}

/** Leading-space count of a line (0 for no indentation). */
function indentationOf(line: string): number {
  let n = 0;
  while (n < line.length && line[n] === " ") n++;
  return n;
}

/**
 * Robust CI `run:` extraction (P2-30+ multi-line YAML completeness). Unlike a
 * single regex, this line scanner understands YAML block scalars:
 *   - literal blocks `|`, `|+`, `|-` (each content line = its own command)
 *   - folded blocks `>`, `>+`, `>-` (content lines joined with a space)
 *   - block content indented deeper than the `run:` key, ending at the next
 *     top-level key / `-` sequence item / document marker (`---`) / EOF
 *   - `env:` / `working-directory:` keys that precede `run:` in a step
 *
 * Each shell segment (`&&`, `||`, `;`, `|`) is classified; results are
 * deduplicated by kind+command. An approximate parse never fabricates commands
 * that aren't present, so misses are safe for a hint-layer feature.
 */
export function parseCiRuns(text: string, file: string): DiscoveredCommand[] {
  const out: DiscoveredCommand[] = [];
  const seen = new Set<string>();
  const lines = text.split("\n");

  const addSegments = (cmd: string): void => {
    for (const seg of cmd.split(/[;&|]{1,2}/).map((s) => s.trim()).filter(Boolean)) {
      const got = classify(seg);
      if (!got) continue;
      const key = `${got.kind}:${seg}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ kind: got.kind, command: seg, source: "CI", file, confidence: got.confidence });
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const m = /^(\s*)(?:-\s+)?run\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    const runIndent = m[1]!.length;
    const tail = m[2]!.trim();

    // Inline scalar: `run: npm test`.
    if (tail !== "" && !/^[|>]/.test(tail)) {
      addSegments(tail);
      continue;
    }

    // Block scalar `|` (literal) or `>` (folded); chomping (+/-) is irrelevant
    // for command hints.
    const folded = tail.startsWith(">");
    const block: string[] = [];
    let j = i + 1;
    // First content indent is the first non-blank, data line deeper than the key.
    let contentIndent: number | null = null;
    while (j < lines.length) {
      const nl = lines[j]!;
      if (nl.trim() === "") {
        if (contentIndent !== null) block.push(""); // preserve blank join for folded
        j++;
        continue;
      }
      const nIndent = indentationOf(nl);
      // A new mapping key, sequence item, or document marker at the same or
      // lesser indentation ends the scalar.
      if (nIndent <= runIndent && /^\s*(?:-\s+)?[A-Za-z0-9_][\w.-]*\s*:/.test(nl) ) {
        break;
      }
      if (nIndent <= runIndent && /^\s*---/.test(nl)) {
        break;
      }
      if (contentIndent === null) contentIndent = Math.max(nIndent, runIndent + 1);
      // Strip the scalar's content indentation.
      const content = nl.slice(contentIndent);
      const trimmed = content.replace(/\s+$/, "");
      if (trimmed.startsWith("#")) {
        j++;
        continue; // comment line inside the block
      }
      if (trimmed !== "") block.push(trimmed);
      j++;
    }

    if (folded) {
      addSegments(block.join(" "));
    } else {
      for (const b of block) if (b.trim() !== "") addSegments(b);
    }
    i = j - 1; // skip the consumed block lines
  }
  return out;
}

async function discoverFromFiles(root: string, options: CommandDiscoveryOptions): Promise<CommandDiscoveryResult> {
  const discovered: DiscoveredCommand[] = [];
  const sourceFilesChecked: string[] = [];
  const { signal, kind, scriptName, forSourceFile } = options;
  let packageFile = options.packageFile;
  const markerPaths = forSourceFile === undefined ? undefined
    : new Set([...sourcePackageMarkers(forSourceFile), "pnpm-workspace.yaml"]);
  const { files, unreadableDirectories, unrepresentableEntries, fileLimitReached, nonregularMarkers } = await listFiles(root, signal, markerPaths);
  const partial = unreadableDirectories > 0 || unrepresentableEntries > 0 || fileLimitReached;
  const traversal = partial ? {
    complete: false as const, unreadableDirectories, fileLimitReached, ...(unrepresentableEntries ? { unrepresentableEntries } : {}),
  } : undefined;
  let sourceSelection: SourcePackageSelection | undefined;
  let sourceReader: ((file: string) => Promise<string>) | undefined;
  const unresolved = (selection: SourcePackageSelection): CommandDiscoveryResult => ({
    root: resolve(root), discovered: [], sourceFilesChecked, sourceSelection: selection,
    ...(selection.packageFile ? { packageSelection: { file: selection.packageFile, resolved: false, omittedCommands: 0 } } : {}),
    ...(traversal ? { traversal } : {}),
  });
  if (forSourceFile !== undefined) {
    const sourceSignal = signal ?? new AbortController().signal;
    const observed = new Set(files);
    sourceSelection = await locateObservedSourcePackage(root, forSourceFile, observed, nonregularMarkers, partial, SKIP_DIRS, sourceSignal);
    packageFile = sourceSelection.packageFile;
    if (!packageFile || sourceSelection.reason) return unresolved(sourceSelection);
    if (nonregularMarkers.has("package.json") || nonregularMarkers.has("pnpm-workspace.yaml"))
      return unresolved({ ...sourceSelection, reason: "manifest-unavailable" });
    try {
      sourceReader = await observedManifestReader(root, observed, SKIP_DIRS, sourceSignal);
      const rootText = await sourceReader("package.json");
      const rootManifest = rootText ? parsePackageJson(rootText) : null;
      if (observed.has("package.json") && (!rootManifest || Array.isArray(rootManifest)))
        return unresolved({ ...sourceSelection, reason: "manifest-invalid" });
    } catch {
      sourceSignal.throwIfAborted();
      return unresolved({ ...sourceSelection, reason: "manifest-unavailable" });
    }
  }
  const packageSelection = packageFile === undefined ? undefined : { file: packageFile, resolved: false };

  // The only workspace candidates command discovery can use are parents of
  // manifests already found in this scan. Reuse them instead of walking twice.
  const manifests = findPackageManifests(files);
  const dirs = manifests.slice(1).map(row => row.dir).filter(isWorkspaceCandidateDirectory);
  let ws: Awaited<ReturnType<typeof resolveWorkspace>>;
  try {
    ws = await resolveWorkspace(root, dirs, signal, sourceReader);
  } catch (err) {
    signal?.throwIfAborted();
    if (!sourceSelection) throw err;
    return unresolved({ ...sourceSelection, reason: "manifest-unavailable" });
  }
  const memberDirs = ws.explicit ? new Set(ws.members) : null;
  // A partial listing may hide local lockfile evidence. In focused mode
  // report scripts, but do not infer a runner from an incomplete selection.
  if (sourceSelection && memberDirs && packageFile !== "package.json" && !memberDirs.has(dirname(packageFile!).split(sep).join("/"))) {
    return unresolved({ ...sourceSelection, reason: "manifest-not-admitted" });
  }
  if (sourceSelection && sourceReader) {
    // Do not open the nearest manifest until the original workspace-member
    // rule admits it. A failed candidate never becomes a farther ancestor.
    try {
      const selected = parsePackageJson(await sourceReader(packageFile!));
      if (!selected || Array.isArray(selected)) return unresolved({ ...sourceSelection, reason: "manifest-invalid" });
    } catch {
      signal?.throwIfAborted();
      return unresolved({ ...sourceSelection, reason: "manifest-unavailable" });
    }
  }
  const invocationFiles = options.includeInvocations && !(packageSelection && partial) ? new Set(files) : undefined;
  let workspaceManager: PackageManager | null | undefined;
  for (const { file, dir } of manifests) {
    if (dir !== "." && memberDirs && !memberDirs.has(dir)) continue;
    // Compare only with manifests from this scan, never resolve the selector as
    // a new path. Keep the workspace root for package-manager evidence.
    if (packageSelection && dir !== "." && file !== packageFile) continue;
    if (sourceReader && !files.includes(file)) continue;
    const text = sourceReader ? await sourceReader(file) : await readIfExists(root, file, signal);
    if (text === null) continue;
    sourceFilesChecked.push(file);
    const manifest = parsePackageJson(text);
    if (!manifest) continue;
    const local = invocationFiles && packageManagerFor(manifest, dir, invocationFiles);
    if (dir === "." && ws.explicit) workspaceManager = local;
    if (packageSelection) {
      if (file !== packageFile || Array.isArray(manifest)) continue;
      packageSelection.resolved = true;
    }
    const manager = local === undefined ? workspaceManager : local;
    collectPackageScripts(file, manifest, discovered, manager ? { command: manager, cwd: resolve(root, dir) } : undefined);
  }

  for (const c of packageSelection ? [] : ROOT_COMMAND_FILES) {
    if (!files.includes(c)) continue;
    sourceFilesChecked.push(c);
    const text = await readIfExists(root, c, signal);
    if (text === null) continue;
    if (c === "pyproject.toml") {
      if (/\[tool\.poetry\]/m.test(text)) {
        const sm = /scripts\s*=\s*\{([^}]*)\}/m.exec(text);
        if (sm) {
          for (const seg of sm[1]!.split(/[,\n]/)) {
            const kv = /^\s*"(test|build|lint|check|typecheck)"\s*=\s*"([^"]+)"/.exec(seg);
            if (kv) discovered.push({ kind: kv[1] as DiscoveredKind, command: kv[2]!, source: "pyproject", file: c, confidence: "high" });
          }
        }
      }
      discovered.push({ kind: "test", command: "pytest", source: "pyproject", file: c, confidence: "medium" });
    } else if (c === "Cargo.toml") {
      discovered.push({ kind: "test", command: "cargo test", source: "Cargo.toml", file: c, confidence: "high" });
      discovered.push({ kind: "check", command: "cargo check", source: "Cargo.toml", file: c, confidence: "medium" });
    } else if (c === "Makefile") {
      for (const d of parseMakefile(text, c, options.includeInvocations ? resolve(root) : undefined)) discovered.push(d);
    } else {
      for (const d of parseGuidance(text, c)) discovered.push(d);
    }
  }

  const ciFiles = packageSelection ? [] : files
    .filter((f) => WORKFLOW_PATH.test(f))
    .sort()
    .slice(0, 5);
  for (const rel of ciFiles) {
    sourceFilesChecked.push(rel);
    const text = await readIfExists(root, rel, signal);
    if (text === null) continue;
    for (const d of parseCiRuns(text, rel)) discovered.push(d);
  }

  signal?.throwIfAborted();
  const eligible = kind !== undefined ? discovered.filter(row => row.kind === kind)
    : scriptName === undefined ? discovered : discovered.filter(row => row.scriptName === scriptName);
  eligible.sort(compareDiscovered);
  // Root (or explicitly selected package) entrypoints must survive even with
  // more than 60 workspace or variant commands. The reserved set has at most
  // one canonical script per kind; fill remaining capacity in the same order.
  const retained = new Set(eligible.filter(row => packageSelection ? row.scriptName === row.kind : isRootCanonical(row)));
  for (const command of eligible) {
    if (retained.size >= MAX_DISCOVERED) break;
    retained.add(command);
  }
  return {
    root: resolve(root),
    discovered: [...retained].sort(compareDiscovered),
    sourceFilesChecked,
    ...(packageSelection ? { packageSelection: { ...packageSelection, omittedCommands: discovered.length - retained.size } } : {}),
    ...(scriptName === undefined ? {} : { scriptSelection: { name: scriptName, resolved: eligible.length > 0 } }),
    ...(kind === undefined ? {} : { kindSelection: { kind, matchedCommands: eligible.length,
      excludedCommands: discovered.length - eligible.length, omittedCommands: eligible.length - retained.size,
      scope: "discovered-candidates" as const } }),
    ...(sourceSelection ? { sourceSelection: packageSelection?.resolved
      ? { ...sourceSelection, resolved: true }
      : { ...sourceSelection, reason: "manifest-invalid" } } : {}),
    ...(traversal ? { traversal } : {}),
  };
}

function confidenceRank(d: DiscoveredCommand): number {
  return d.confidence === "high" ? 0 : d.confidence === "medium" ? 1 : 2;
}

function isRootCanonical(d: DiscoveredCommand): boolean {
  return d.source === "package.json" && d.file === "package.json" && d.scriptName === d.kind;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** A single total ordering for discovery and its summary. Equal sources must
 *  compare equal at that rank, rather than reversing every package pair. */
function compareDiscovered(a: DiscoveredCommand, b: DiscoveredCommand): number {
  return confidenceRank(a) - confidenceRank(b)
    || Number(b.source === "package.json") - Number(a.source === "package.json")
    || Number(b.file === "package.json") - Number(a.file === "package.json")
    || Number(isRootCanonical(b)) - Number(isRootCanonical(a))
    || compareText(a.file, b.file)
    || compareText(a.kind, b.kind)
    || compareText(a.scriptName ?? "", b.scriptName ?? "")
    || compareText(a.source, b.source)
    || compareText(a.command, b.command);
}

/** Keep the source of the strongest command per kind for callers that execute it. */
export function selectDiscoveredCommands(discovered: DiscoveredCommand[]): Partial<Record<DiscoveredKind, DiscoveredCommand>> {
  const best: Partial<Record<DiscoveredKind, DiscoveredCommand>> = {};
  for (const command of [...discovered].sort(compareDiscovered)) best[command.kind] ??= command;
  return best;
}

/** Pick the single strongest command per kind. */
export function summarize(discovered: DiscoveredCommand[]): Partial<Record<DiscoveredKind, string>> {
  const selected = selectDiscoveredCommands(discovered);
  const best: Partial<Record<DiscoveredKind, string>> = {};
  for (const kind of KINDS) {
    const pick = selected[kind];
    if (pick) best[kind] = pick.command;
  }
  return best;
}

/**
 * Write a compact, deduped summary into WorkingState.importantFacts so the run
 * loop retains the strongest discovered commands without guessing.
 */
export function mergeIntoWorkingState(state: WorkingState, result: CommandDiscoveryResult): void {
  const summary = summarize(result.discovered);
  for (const kind of KINDS) {
    const cmd = summary[kind];
    if (!cmd) continue;
    const entry = `discovered ${kind} command: ${cmd} (${result.root})`;
    if (!state.importantFacts.includes(entry)) state.importantFacts.push(entry);
  }
  if (result.sourceFilesChecked.length > 0) {
    const note = `command discovery sources: ${result.sourceFilesChecked.join(", ")}`;
    if (!state.importantFacts.includes(note)) state.importantFacts.push(note);
  }
}

export async function discoverCommands(root: string, options: CommandDiscoveryOptions = {}): Promise<CommandDiscoveryResult> {
  if (options.forSourceFile !== undefined && (!validSourceFileSelector(options.forSourceFile)
      || options.packageFile !== undefined || options.scriptName !== undefined)) throw new Error(SOURCE_PACKAGE_SELECTOR_ERROR);
  if (options.scriptName !== undefined && options.packageFile === undefined) throw new Error("scriptName requires packageFile.");
  if (options.kind !== undefined && (!KINDS.includes(options.kind) || options.scriptName !== undefined))
    throw new Error("kind must be one recognized command kind and cannot be combined with scriptName.");
  return discoverFromFiles(root, options);
}

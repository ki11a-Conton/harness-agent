import { byteDirectoryOptions, directoryEntryName } from "./directory-entry-name.js";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, extname, join, relative, resolve } from "node:path";
import { createRequire } from "node:module";
import type { Parser as ParserType, Language as LanguageType, Node } from "@vscode/tree-sitter-wasm";
import ignore, { type Ignore } from "ignore";
import { normalizeSlashes, resolveSearchScope } from "./navigate.js";

const require = createRequire(import.meta.url);
// The upstream runtime is UMD; native ESM cannot infer its named exports.
const { Parser, Language } = require("@vscode/tree-sitter-wasm") as typeof import("@vscode/tree-sitter-wasm");
const wasmDir = dirname(require.resolve("@vscode/tree-sitter-wasm"));
const extensions: Record<string, string> = { ".ts": "typescript", ".mts": "typescript", ".cts": "typescript", ".tsx": "tsx", ".js": "javascript", ".jsx": "javascript", ".mjs": "javascript", ".cjs": "javascript", ".py": "python", ".rs": "rust", ".go": "go" };
const skipped = new Set([".git", "node_modules", "dist", "build", "out", "coverage", "target", ".venv", "venv", "__pycache__", ".cache", ".harness", ".harness-agent"]);
const MAX_BYTES = 512 * 1024;
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const init = () => initialization ??= Parser.init({ locateFile: file => join(wasmDir, file) }).catch(error => {
  initialization = undefined;
  throw error;
});
let initialization: Promise<void> | undefined;
const languages = new Map<string, Promise<LanguageType>>();

export interface SyntaxTag {
  name: string; kind: string; role: "definition" | "import" | "reference";
  line: number; endLine: number; column: number; text: string; truncated?: true;
}
interface ParsedTags { tags: SyntaxTag[]; complete: boolean; bytes: number }
const cache = new Map<string, ParsedTags>();
let cachedBytes = 0;
const declaration = /^(?:function_declaration|generator_function_declaration|method_definition|method_declaration|class_declaration|class_definition|interface_declaration|type_alias_declaration|enum_declaration|variable_declarator|function_definition|assignment|function_item|struct_item|enum_item|trait_item|type_item|const_item|static_item|mod_item|type_spec|var_spec|const_spec)$/;
const identifier = /^(?:identifier|type_identifier|field_identifier|property_identifier|shorthand_property_identifier(?:_pattern)?)$/;

/** Keep the location in original UTF-16 columns and the token in the displayed
 * window. Copy the excerpt so a cached tag cannot pin the whole source. */
function tagExcerpt(line: string, column: number, nameLength: number): { text: string; truncated?: true } {
  const cap = 240;
  const leadingContext = Math.floor((cap - Math.min(nameLength, cap)) / 2);
  let start = Math.max(0, Math.min(line.length - cap, column - leadingContext));
  if (start > 0 && /[\uDC00-\uDFFF]/u.test(line[start]!)) start++;
  let end = Math.min(line.length, start + cap);
  if (end < line.length && /[\uD800-\uDBFF]/u.test(line[end - 1]!)) end--;
  const text = Buffer.from(line.slice(start, end).trim(), "utf8").toString("utf8");
  return line.length > cap ? { text, truncated: true } : { text };
}

async function parseTags(content: string, language: string, signal?: AbortSignal): Promise<ParsedTags> {
  const key = language + ":" + hash(content);
  const existing = cache.get(key);
  if (existing) { cache.delete(key); cache.set(key, existing); return existing; }
  await init(); signal?.throwIfAborted();
  let pending = languages.get(language);
  if (!pending) {
    pending = Language.load(join(wasmDir, `tree-sitter-${language}.wasm`)).catch(error => {
      languages.delete(language);
      throw error;
    });
    languages.set(language, pending);
  }
  const parser = new Parser();
  let tree: ReturnType<ParserType["parse"]> = null;
  try {
    parser.setLanguage(await pending);
    signal?.throwIfAborted();
    const deadline = performance.now() + 1000;
    tree = parser.parse(content, null, { progressCallback: () => { signal?.throwIfAborted(); if (performance.now() > deadline) throw new Error("syntax parse deadline"); } });
    if (!tree) throw new Error("syntax parse incomplete");
    const lines = content.split("\n");
    const tags: SyntaxTag[] = [];
    const stack: Node[] = [tree.rootNode];
    const bindings = new Map<number, string>();
    let visited = 0;
    while (stack.length && visited++ < 100000 && tags.length < 5000) {
      if (visited % 256 === 0) { signal?.throwIfAborted(); if (performance.now() > deadline) throw new Error("syntax walk deadline"); }
      const node = stack.pop()!;
      const children = node.namedChildren;
      const binding = bindings.get(node.id);
      if (binding) bindings.delete(node.id);
      if (declaration.test(node.type)) {
        // Some grammars assign the same field to multiple names (Go var/const).
        const field = node.type === "assignment" ? "left" : "name";
        for (const name of node.childrenForFieldName(field)) if (name) bindings.set(name.id, node.type);
      } else if (binding) {
        // Follow only binding positions during the existing bounded walk.
        // Object keys, defaults and member/subscript receivers are references.
        if (/^(?:object_pattern|array_pattern|rest_pattern|pattern_list|tuple_pattern|list_pattern|list_splat_pattern)$/.test(node.type)) {
          for (const child of children) if (child) bindings.set(child.id, binding);
        } else if (node.type === "pair_pattern" || node.type === "assignment_pattern" || node.type === "object_assignment_pattern") {
          const target = node.childForFieldName(node.type === "pair_pattern" ? "value" : "left");
          if (target) bindings.set(target.id, binding);
        }
      }
      if (identifier.test(node.type)) {
        const parent = node.parent;
        let imported = false;
        for (let ancestor = parent, depth = 0; ancestor && depth++ < 4; ancestor = ancestor.parent) {
          if (/^(?:import_statement|import_from_statement|import_spec|use_declaration|use_as_clause|import_clause|import_specifier)$/.test(ancestor.type)) { imported = true; break; }
        }
        const name = Buffer.from(node.text, "utf8").toString("utf8");
        const { row, column } = node.startPosition;
        tags.push({ name, kind: binding ?? (imported ? "import" : "reference"),
          role: binding ? "definition" : imported ? "import" : "reference", line: row + 1,
          endLine: node.endPosition.row + 1, column: column + 1,
          ...tagExcerpt(lines[row] ?? "", column, name.length) });
      }
      for (let i = children.length - 1; i >= 0; i--) if (children[i]) stack.push(children[i]!);
    }
    const parsed = { tags, complete: !tree.rootNode.hasError && stack.length === 0, bytes: Buffer.byteLength(JSON.stringify(tags)) };
    const replaced = cache.get(key); if (replaced) cachedBytes -= replaced.bytes;
    cache.set(key, parsed); cachedBytes += parsed.bytes;
    while (cache.size > 256 || cachedBytes > 16 * 1024 * 1024) {
      const first = cache.keys().next().value;
      if (first === undefined) break;
      cachedBytes -= cache.get(first)!.bytes; cache.delete(first);
    }
    return parsed;
  } finally { tree?.delete(); parser.delete(); }
}

const samePath = (a: string, b: string) => process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
async function boundedRead(path: string, limit = MAX_BYTES, expected?: string, signal?: AbortSignal): Promise<Buffer | undefined> {
  signal?.throwIfAborted();
  if (expected !== undefined && !samePath(await realpath(path), expected)) throw new Error("source path changed");
  const handle = await open(path, constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NONBLOCK | constants.O_NOFOLLOW));
  try {
    signal?.throwIfAborted();
    const stats = await handle.stat(); if (!stats.isFile() || stats.size > limit) return undefined;
    const buffer = Buffer.alloc(limit + 1);
    let bytesRead = 0;
    // A regular-file read may legally return fewer bytes than requested.
    // Only EOF establishes a complete source or ignore document; retain the
    // extra byte so growth cannot turn the bound into a partial-success read.
    while (bytesRead <= limit) {
      signal?.throwIfAborted();
      const chunk = await handle.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
      signal?.throwIfAborted();
      if (chunk.bytesRead === 0) break;
      bytesRead += chunk.bytesRead;
    }
    if (bytesRead > limit) return undefined;
    const after = await handle.stat(), linked = await lstat(path);
    signal?.throwIfAborted();
    if (linked.isSymbolicLink() || stats.ino !== linked.ino || stats.dev !== linked.dev
      || stats.size !== after.size || stats.mtimeMs !== after.mtimeMs || stats.ctimeMs !== after.ctimeMs
      || (expected !== undefined && !samePath(await realpath(path), expected))) throw new Error("source changed during read");
    return buffer.subarray(0, bytesRead);
  } finally { await handle.close(); }
}

export interface SyntaxFile { file: string; sha256: string; language: string; tags: SyntaxTag[] }
export interface SyntaxIndex { files: SyntaxFile[]; complete: boolean; skippedFiles: number; fingerprint: string; indexer: "tree-sitter-wasm-v1" }

interface IgnoreLayer { base: string; matcher: Ignore }

/** Explicitly scoped traversal; symlinks and ignored directories are never
 * enumerated. Each query hashes bounded source bytes, so same-size/mtime edits
 * invalidate parsed tags immediately. AST references remain candidates, not LSP. */
export async function buildSyntaxIndex(root: string, path = ".", signal?: AbortSignal, maxFiles = 500): Promise<SyntaxIndex> {
  if (!Number.isSafeInteger(maxFiles) || maxFiles < 1 || maxFiles > 5000) throw new TypeError("invalid syntax file budget");
  signal?.throwIfAborted();
  const result: SyntaxIndex = { files: [], complete: true, skippedFiles: 0, fingerprint: "", indexer: "tree-sitter-wasm-v1" };
  const scope = await resolveSearchScope(root, path, skipped);
  signal?.throwIfAborted();
  if (!scope) return { ...result, complete: false };
  const realRoot = await realpath(scope.root);
  const expectedPath = (name: string) => resolve(realRoot, relative(scope.root, name));
  const enterDirectory = async (directory: string, inherited: IgnoreLayer[]): Promise<IgnoreLayer[] | undefined> => {
    const rules = inherited.map(rule => {
      const rel = normalizeSlashes(relative(rule.base, directory));
      if (!rel || !rule.matcher.ignores(rel + "/")) return rule;
      // A deeper rule re-included this directory. The ignore library also
      // checks parents, so carry that admission into this layer for its children.
      // This matcher lives only in this subtree. A depth pattern admits exactly
      // the current parent here, including names with literal glob characters.
      const allowParent = "!" + "/*".repeat(rel.split("/").length) + "/";
      return { base: rule.base, matcher: ignore().add(rule.matcher).add(allowParent) };
    });
    try {
      const name = join(directory, ".gitignore"); const stat = await lstat(name);
      if (!stat.isFile() || stat.isSymbolicLink()) return;
      const bytes = await boundedRead(name, 64 * 1024, expectedPath(name), signal);
      if (!bytes) return;
      rules.push({ base: directory, matcher: ignore().add(bytes.toString("utf8")) });
      return rules;
    } catch (error) {
      if (signal?.aborted) throw error;
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? rules : undefined;
    }
  };
  const ignored = (name: string, directory: boolean, rules: IgnoreLayer[]) => {
    let excluded = false;
    for (const rule of rules) {
      const rel = normalizeSlashes(relative(rule.base, name));
      if (!rel || rel === ".." || rel.startsWith("../")) continue;
      const test = rule.matcher.test(rel + (directory ? "/" : ""));
      if (test.ignored) excluded = true; else if (test.unignored) excluded = false;
    }
    return excluded;
  };
  const ancestors: string[] = [];
  for (let parent = scope.type === "file" ? dirname(scope.path) : scope.path; parent !== scope.root; parent = dirname(parent)) ancestors.unshift(parent);
  let rules = await enterDirectory(scope.root, []);
  if (!rules) return { ...result, complete: false };
  for (const parent of ancestors) {
    signal?.throwIfAborted();
    // As in a walk from the root, an excluded directory is never entered
    // and its own ignore rules cannot re-include its descendants.
    if (ignored(parent, true, rules)) return { ...result, fingerprint: hash("[]") };
    rules = await enterDirectory(parent, rules);
    if (!rules) return { ...result, complete: false };
  }
  let bytesTotal = 0, entriesVisited = 0, tagsTotal = 0;
  const deadline = performance.now() + 10000;
  const visit = async (name: string, inherited: IgnoreLayer[], depth = 0): Promise<void> => {
    signal?.throwIfAborted();
    if (result.files.length >= maxFiles || bytesTotal >= 16 * 1024 * 1024 || tagsTotal >= 100000 || entriesVisited++ >= 50000 || depth > 64 || performance.now() > deadline) { result.complete = false; return; }
    let stat;
    try { stat = await lstat(name); } catch { result.complete = false; return; }
    if (stat.isSymbolicLink() || ignored(name, stat.isDirectory(), inherited)) return;
    if (stat.isDirectory()) {
      const local = name === scope.path ? inherited : await enterDirectory(name, inherited);
      if (!local || !samePath(await realpath(name), expectedPath(name))) { result.complete = false; return; }
      try {
        const entries = await readdir(name, byteDirectoryOptions);
        if (!samePath(await realpath(name), expectedPath(name))) { result.complete = false; return; }
        const names: string[] = [];
        for (const entry of entries) {
          if (entry.isSymbolicLink()) continue;
          const child = directoryEntryName(entry.name);
          if (child === undefined) { result.complete = false; continue; }
          if (!skipped.has(child)) names.push(child);
        }
        for (const child of names.sort((a, b) => a.localeCompare(b, "en"))) {
          if (result.files.length >= maxFiles || tagsTotal >= 100000 || performance.now() > deadline) { result.complete = false; break; }
          await visit(join(name, child), local, depth + 1);
        }
      } catch (error) { if (signal?.aborted) throw error; result.complete = false; }
      return;
    }
    const language = extensions[extname(name)]; if (!stat.isFile() || !language) return;
    try {
      const bytes = await boundedRead(name, MAX_BYTES, expectedPath(name), signal);
      if (!bytes || bytes.includes(0)) { result.skippedFiles++; result.complete = false; return; }
      if (bytesTotal + bytes.length > 16 * 1024 * 1024) { result.skippedFiles++; result.complete = false; return; }
      bytesTotal += bytes.length;
      const parsed = await parseTags(bytes.toString("utf8"), language, signal);
      result.complete &&= parsed.complete;
      if (tagsTotal + parsed.tags.length > 100000) { result.skippedFiles++; result.complete = false; return; }
      tagsTotal += parsed.tags.length;
      result.files.push({ file: normalizeSlashes(relative(scope.root, name)), sha256: hash(bytes), language,
        tags: parsed.tags.map(tag => ({ ...tag })) });
    } catch (error) { if (signal?.aborted) throw error; result.skippedFiles++; result.complete = false; }
  };
  await visit(scope.path, rules);
  signal?.throwIfAborted();
  result.fingerprint = hash(JSON.stringify(result.files.map(file => [file.file, file.sha256])));
  return result;
}

export async function syntaxSymbolSearch(input: { root: string; path?: string; symbol: string; maxResults?: number; signal?: AbortSignal }) {
  const index = await buildSyntaxIndex(input.root, input.path, input.signal);
  const needle = input.symbol.normalize("NFKC").toLowerCase();
  const matches = index.files.flatMap(file => file.tags.filter(tag => tag.name.normalize("NFKC").toLowerCase() === needle)
    .map(tag => ({ ...tag, file: file.file, sha256: file.sha256 })));
  matches.sort((a, b) => Number(b.role === "definition") - Number(a.role === "definition") || a.file.localeCompare(b.file, "en") || a.line - b.line);
  return { fallback: false, indexer: index.indexer, semantic: false, hits: matches.slice(0, input.maxResults ?? 200),
    filesIndexed: index.files.length, complete: index.complete && matches.length <= (input.maxResults ?? 200), fingerprint: index.fingerprint };
}

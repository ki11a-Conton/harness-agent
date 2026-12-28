import { byteDirectoryOptions, directoryEntryName } from "./directory-entry-name.js";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join, relative, resolve } from "node:path";
import type { LineRange } from "./read-ranges.js";
import type { Node } from "@vscode/tree-sitter-wasm";
import { isScopeName } from "./read-source.js";
import { methodOwner } from "./syntax-receiver.js";
import { syntaxLanguageForFile, withSyntaxTree } from "./syntax-parser.js";
import { skipped, inheritIgnoreLayers, ignored, type IgnoreLayer } from "./syntax-scope.js";
import ignore from "ignore";
import { normalizeSlashes, resolveSearchScope } from "./navigate.js";

const MAX_BYTES = 512 * 1024;
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

export interface SyntaxTag {
  name: string; kind: string; role: "definition" | "import" | "reference";
  line: number; endLine: number; column: number; text: string; truncated?: true;
  /** Inclusive read_file lines of the enclosing multiline declaration node, not the identifier. */
  declarationRange?: LineRange;
  /** Optional Go/Rust owner in the structure projection only. */
  owner?: string;
}
interface ParsedTags { tags: SyntaxTag[]; complete: boolean; bytes: number }
const cache = new Map<string, ParsedTags>();
let cachedBytes = 0;
const declaration = /^(?:function_declaration|generator_function_declaration|method_definition|method_declaration|class_declaration|class_definition|interface_declaration|type_alias_declaration|enum_declaration|variable_declarator|function_definition|assignment|function_item|struct_item|enum_item|trait_item|type_item|const_item|static_item|mod_item|type_spec|var_spec|const_spec)$/;
const identifier = /^(?:identifier|type_identifier|field_identifier|(?:private_)?property_identifier|shorthand_property_identifier(?:_pattern)?)$/;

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

// Stop at executable scopes, not class or module bodies. For a named function
// visit the name itself so its parent still supplies the full declaration range.
const callable = /^(?:function_declaration|generator_function_declaration|function_expression|generator_function|arrow_function|method_definition|method_declaration|function_definition|lambda|function_item|closure_expression|func_literal)$/;

async function parseTags(content: string, language: string, signal: AbortSignal | undefined, structure: boolean): Promise<ParsedTags> {
  // The projections share a bounded LRU, but never satisfy each other's reads.
  const key = (structure ? "structure:" : "") + language + ":" + hash(content);
  const existing = cache.get(key);
  if (existing) { cache.delete(key); cache.set(key, existing); return existing; }
  return withSyntaxTree(content, language, signal, (root, deadline) => {
    const lines = content.split("\n");
    const tags: SyntaxTag[] = [];
    const validTree = !root.hasError;
    const stack: Node[] = [root];
    const bindings = new Map<number, string>();
    let visited = 0;
    while (stack.length && visited++ < 100000 && tags.length < 5000) {
      if (visited % 256 === 0) { signal?.throwIfAborted(); if (performance.now() > deadline) throw new Error("syntax walk deadline"); }
      const node = stack.pop()!;
      const children = structure && callable.test(node.type) ? node.childrenForFieldName("name") : node.namedChildren;
      const binding = bindings.get(node.id);
      if (binding) bindings.delete(node.id);
      if (declaration.test(node.type)) {
        // Some grammars assign the same field to multiple names (Go var/const).
        const field = node.type === "assignment" ? "left" : "name";
        for (const name of node.childrenForFieldName(field)) if (name) bindings.set(name.id, node.type);
      } else if (node.type === "field_definition" || node.type === "public_field_definition") {
        // JS and TS give class fields different AST shapes. A computed key
        // [source] is a use, not a declaration of the identifier inside it.
        const key = node.childForFieldName(node.type === "field_definition" ? "property" : "name");
        if (key?.type === "property_identifier" || key?.type === "private_property_identifier") bindings.set(key.id, node.type);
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
      if ((!structure || binding) && identifier.test(node.type)) {
        const parent = node.parent;
        let imported = false;
        for (let ancestor = parent, depth = 0; ancestor && depth++ < 4; ancestor = ancestor.parent) {
          if (/^(?:import_statement|import_from_statement|import_spec|use_declaration|use_as_clause|import_clause|import_specifier)$/.test(ancestor.type)) { imported = true; break; }
        }
        const name = Buffer.from(node.text, "utf8").toString("utf8");
        const { row, column } = node.startPosition;
        const tag: SyntaxTag = { name, kind: binding ?? (imported ? "import" : "reference"),
          role: binding ? "definition" : imported ? "import" : "reference", line: row + 1,
          endLine: node.endPosition.row + 1, column: column + 1,
          ...tagExcerpt(lines[row] ?? "", column, name.length) };
        // Only direct bindings have an unambiguous declaration parent.
        // Tree-sitter's end position is exclusive; read_file's endLine is inclusive.
        if (validTree && binding && parent?.type === binding) {
          const startLine = parent.startPosition.row + 1;
          const end = parent.endPosition;
          const endLine = end.row + (end.column === 0 ? 0 : 1);
          if (structure && (language === "go" || language === "rust") && isScopeName(name)) {
            const owner = methodOwner(parent);
            if (owner) tag.owner = owner;
          }
          if (endLine > startLine) tag.declarationRange = { startLine, endLine };
        }
        tags.push(tag);
      }
      for (let i = children.length - 1; i >= 0; i--) if (children[i]) stack.push(children[i]!);
    }
    const parsed = { tags, complete: validTree && stack.length === 0, bytes: Buffer.byteLength(JSON.stringify(tags)) };
    const replaced = cache.get(key); if (replaced) cachedBytes -= replaced.bytes;
    cache.set(key, parsed); cachedBytes += parsed.bytes;
    while (cache.size > 256 || cachedBytes > 16 * 1024 * 1024) {
      const first = cache.keys().next().value;
      if (first === undefined) break;
      cachedBytes -= cache.get(first)!.bytes; cache.delete(first);
    }
    return parsed;
  });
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

/** Explicitly scoped traversal; symlinks and ignored directories are never
 * enumerated. Each query hashes bounded source bytes, so same-size/mtime edits
 * invalidate parsed tags immediately. AST references remain candidates, not LSP. */
export async function buildSyntaxIndex(root: string, path = ".", signal?: AbortSignal, maxFiles = 500): Promise<SyntaxIndex> {
  return collectSyntaxIndex(root, path, signal, maxFiles, "search");
}

async function collectSyntaxIndex(
  root: string, path: string, signal: AbortSignal | undefined, maxFiles: number, mode: "search" | "outline" | "structure",
): Promise<SyntaxIndex> {
  const fileOnly = mode !== "search";
  if (!Number.isSafeInteger(maxFiles) || maxFiles < 1 || maxFiles > 5000) throw new TypeError("invalid syntax file budget");
  signal?.throwIfAborted();
  const result: SyntaxIndex = { files: [], complete: true, skippedFiles: 0, fingerprint: "", indexer: "tree-sitter-wasm-v1" };
  const scope = await resolveSearchScope(root, path, skipped);
  signal?.throwIfAborted();
  if (!scope || (fileOnly && scope.type !== "file")) return { ...result, complete: false };
  const realRoot = await realpath(scope.root);
  const expectedPath = (name: string) => resolve(realRoot, relative(scope.root, name));
  const enterDirectory = async (directory: string, inherited: IgnoreLayer[]): Promise<IgnoreLayer[] | undefined> => {
    const rules = inheritIgnoreLayers(directory, inherited);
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
      // A file replaced by a directory after scope resolution must not start a walk.
      if (fileOnly) { result.complete = false; return; }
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
    const language = syntaxLanguageForFile(name); if (!stat.isFile() || !language) return;
    try {
      const bytes = await boundedRead(name, MAX_BYTES, expectedPath(name), signal);
      if (!bytes || bytes.includes(0)) { result.skippedFiles++; result.complete = false; return; }
      if (bytesTotal + bytes.length > 16 * 1024 * 1024) { result.skippedFiles++; result.complete = false; return; }
      bytesTotal += bytes.length;
      const parsed = await parseTags(bytes.toString("utf8"), language, signal, mode === "structure");
      result.complete &&= parsed.complete;
      if (tagsTotal + parsed.tags.length > 100000) { result.skippedFiles++; result.complete = false; return; }
      tagsTotal += parsed.tags.length;
      result.files.push({ file: normalizeSlashes(relative(scope.root, name)), sha256: hash(bytes), language,
        tags: parsed.tags.map(tag => tag.declarationRange ? { ...tag, declarationRange: { ...tag.declarationRange } } : { ...tag }) });
    } catch (error) { if (signal?.aborted) throw error; result.skippedFiles++; result.complete = false; }
  };
  await visit(scope.path, rules);
  signal?.throwIfAborted();
  result.fingerprint = hash(JSON.stringify(result.files.map(file => [file.file, file.sha256])));
  return result;
}

export interface SyntaxOutlineOptions {
  outlineScope?: "structure";
  outlineQuery?: string;
}

const foldedName = (name: string) => name.normalize("NFKC").toLowerCase();

/** Single-file orientation, in syntax walk order. Do not copy source excerpts,
 * references or imports into the model context. Empty and unavailable differ. */
export async function syntaxFileOutline(root: string, path: string, signal?: AbortSignal, options: SyntaxOutlineOptions = {}) {
  const { outlineScope, outlineQuery } = options;
  const index = await collectSyntaxIndex(root, path, signal, 1, outlineScope === "structure" ? "structure" : "outline");
  const file = index.files[0];
  const query = outlineQuery === undefined ? undefined : foldedName(outlineQuery);
  let definitionsObserved = 0;
  const hits = [];
  for (const tag of file?.tags ?? []) {
    if (tag.role !== "definition") continue;
    definitionsObserved++;
    if (query !== undefined && !foldedName(tag.name).includes(query)) continue;
    const { name, kind, line, column, declarationRange, owner } = tag;
    hits.push({ name, kind, line, column, ...(owner ? { owner } : {}), ...(declarationRange ? { declarationRange } : {}) });
  }
  return {
    mode: "outline" as const, indexer: index.indexer, semantic: false,
    filesIndexed: index.files.length, complete: !!file && index.complete,
    ...(file ? { file: file.file, sha256: file.sha256, language: file.language } : {}),
    ...(outlineScope ? { outlineScope } : {}),
    definitionsObserved, ...(query === undefined ? {} : { definitionsMatched: hits.length }), hits,
  };
}

export async function syntaxSymbolSearch(input: { root: string; path?: string; symbol: string; role?: SyntaxTag["role"]; nameMatch?: "exact"; maxResults?: number; signal?: AbortSignal }) {
  const index = await buildSyntaxIndex(input.root, input.path, input.signal);
  // Raw parser spelling is useful in case-sensitive languages; this is
  // not semantic identifier resolution (language-specific escapes and Unicode
  // normalization may still refer to the same symbol).
  const comparableName = (name: string) => input.nameMatch === "exact" ? name : foldedName(name);
  const needle = comparableName(input.symbol);
  // Match the explicitly selected role before sorting/slicing. Completeness
  // still depends on full bounded indexing, not just the returned role.
  const matches = index.files.flatMap(file => file.tags.filter(tag =>
    (input.role === undefined || tag.role === input.role) && comparableName(tag.name) === needle)
    .map(tag => ({ ...tag, file: file.file, sha256: file.sha256 })));
  matches.sort((a, b) => Number(b.role === "definition") - Number(a.role === "definition") || a.file.localeCompare(b.file, "en") || a.line - b.line);
  return { fallback: false, indexer: index.indexer, semantic: false,
    ...(input.role !== undefined ? { roleFilter: input.role } : {}),
    ...(input.nameMatch !== undefined ? { nameMatch: input.nameMatch } : {}), hits: matches.slice(0, input.maxResults ?? 200),
    filesIndexed: index.files.length, complete: index.complete && matches.length <= (input.maxResults ?? 200), fingerprint: index.fingerprint };
}

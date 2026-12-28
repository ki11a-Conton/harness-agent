import type { FileHandle } from "node:fs/promises";
import type { Node } from "@vscode/tree-sitter-wasm";
import { fileSha256 } from "./file-coordination.js";
import { mergeOverlaps, type LineRange, type RangedRead } from "./read-ranges.js";
import { isScopeName, readSourceLines } from "./read-source.js";
import { DEFAULT_READ_BYTES, DEFAULT_READ_LINES } from "./read-window.js";
import { goReceiverOwner, rustImplOwner } from "./syntax-receiver.js";
import { syntaxLanguageForFile, withSyntaxTree } from "./syntax-parser.js";

interface Declaration extends LineRange { kind: string; name?: string }
export interface ScopeExcerpt extends LineRange {
  scopeLine: number;
  scopeSymbol?: string;
  scope: Declaration;
  parents: Declaration[];
  truncated: boolean;
  omittedRanges?: LineRange[];
  bytes: number;
  sha256?: string;
  content: string;
}

const definitions = new Set([
  "function_declaration", "generator_function_declaration", "method_definition", "class_declaration",
  "abstract_class_declaration", "interface_declaration", "type_alias_declaration", "enum_declaration",
  "class_definition", "function_definition", "function_item", "struct_item", "enum_item", "trait_item",
  "impl_item", "mod_item", "method_declaration", "type_spec",
]);
const bindings = new Set(["variable_declarator", "assignment_expression", "field_definition", "public_field_definition", "pair"]);
const callable = new Set(["arrow_function", "function_expression", "generator_function"]);

const expressionWrappers = new Set(["parenthesized_expression", "as_expression", "satisfies_expression", "non_null_expression", "type_assertion"]);

// Follow only transparent JS/TS wrappers. A call, sequence or conditional
// expression can contain callbacks without actually binding them here.
function boundCallable(value: Node | null): Node | undefined {
  for (let depth = 0; value && depth <= 160; depth++) {
    if (callable.has(value.type)) return value;
    if (!expressionWrappers.has(value.type)) return undefined;
    const typeFirst = value.type === "type_assertion";
    let inner = typeFirst ? value.lastNamedChild : value.firstNamedChild;
    while (inner?.type === "comment") inner = typeFirst ? inner.previousNamedSibling : inner.nextNamedSibling;
    value = inner;
  }
  return undefined;
}

// Keep the binding of a JS callback assigned to a variable, field or export.
// An anonymous callback passed to map(), for example, stays in the surrounding function.
function describe(node: Node, range: LineRange): Declaration | undefined {
  let kind = node.type;
  if (!definitions.has(kind) && !bindings.has(kind)) return undefined;
  let name = node.childForFieldName(kind === "impl_item" ? "type" : "name");
  if (!definitions.has(kind)) {
    const value = boundCallable(node.childForFieldName(kind === "assignment_expression" ? "right" : "value"));
    if (!value) return undefined;
    if (kind === "pair") name = node.childForFieldName("key");
    const left = node.childForFieldName("left");
    name ??= left ? memberKey(left) : node.childForFieldName("property");
    kind = value.type;
  }
  const id = identifier(name);
  return { ...range, kind, ...(id ? { name: id } : {}) };
}

// Only literal keys are statically known. In particular, obj[key] and
// { [key]() {} } do not declare a member named "key".
function literalKey(node: Node | null): Node | null {
  return node?.type === "string" || node?.type === "template_string" ? node : null;
}

function memberKey(node: Node): Node | null {
  if (node.type === "subscript_expression") return literalKey(node.childForFieldName("index"));
  return node.childForFieldName("property") ?? node;
}

function identifier(node: Node | null): string | undefined {
  if (node?.type === "computed_property_name") {
    let key = node.firstNamedChild;
    while (key?.type === "comment") key = key.nextNamedSibling;
    node = literalKey(key);
  }
  if (!node || node.endIndex - node.startIndex > 82) return undefined;
  const id = literalKey(node) ? node.text.slice(1, -1) : node.text;
  return isScopeName(id) ? id : undefined;
}

// Receiver types, object literals and class expressions qualify members
// without becoming scopeLine targets. An anonymous container still blocks
// matches across it. Track at most three owners for a four-part selector.
function pushOwner(path: Array<string | undefined>, node: Node): void {
  if (node.type === "method_declaration") {
    path.push(goReceiverOwner(node));
    return;
  }
  let owner: Node | null = null;
  if (node.type === "object" || node.type === "class") {
    let parent = node.parent;
    while (parent && expressionWrappers.has(parent.type)) parent = parent.parent;
    if (parent && bindings.has(parent.type)) {
      const field = parent.type === "pair" ? "key" : parent.type === "assignment_expression" ? "left" : "name";
      owner = parent.childForFieldName(field) ?? parent.childForFieldName("property");
    } else if (node.type === "class") {
      owner = node.childForFieldName("name");
    }
  } else if (node.type === "assignment_expression") {
    const left = node.childForFieldName("left");
    if (left?.type !== "member_expression" && left?.type !== "subscript_expression") return;
    owner = left.childForFieldName("object");
  } else return;
  const parts: Array<string | undefined> = [];
  while ((owner?.type === "member_expression" || owner?.type === "subscript_expression") && parts.length < 3) {
    parts.push(identifier(memberKey(owner)));
    owner = owner.childForFieldName("object");
  }
  if (parts.length < 3) parts.push(identifier(owner));
  path.push(...parts.reverse());
}

export interface SymbolExcerpts extends RangedRead {
  bytes: number;
  scopes: Array<LineRange & { symbol: string; kind: string }>;
}

// Defer any hints until the caller has rechecked the path and file identity.
export interface ScopeProblem { scopeError: string }
type ScopeSelector = number | string | string[];

function declarationsAt(root: Node, selector: ScopeSelector, signal: AbortSignal, deadline: number): Declaration[][] | ScopeProblem {
  const line = typeof selector === "number" ? selector : undefined;
  const symbols = typeof selector === "string" ? [selector] : Array.isArray(selector) ? selector : [];
  const queries = symbols.map(symbol => ({
    names: symbol.split(".").reverse(), candidates: [] as number[], selected: [] as Declaration[],
  }));
  const qualified = queries.some(q => q.names.length > 1);
  if (root.hasError) throw new Error("Cannot resolve " + (Array.isArray(selector) ? "scopeSymbols" : symbols.length ? "scopeSymbol" : "scopeLine")
    + " in a file with syntax errors. Use offset/limit.");
  let remaining = 50_000;
  const ancestors: Declaration[] = [];
  const path: Array<string | undefined> = [];
  let saturated = 0;
  let selected: Declaration[] = [];
  function visit(outer: Node, depth: number): void {
    signal.throwIfAborted();
    if (depth > 160 || performance.now() > deadline) throw new Error("Scope traversal limit reached. Use offset/limit.");
    // Include decorators and exports even when they start before the declaration.
    let node = outer;
    if (node.type === "decorated_definition") node = node.childForFieldName("definition") ?? node;
    if (node.type === "export_statement") node = node.childForFieldName("declaration") ?? node;
    if ((node.type === "lexical_declaration" || node.type === "variable_declaration") && node.namedChildCount === 1)
      node = node.namedChild(0) ?? node;
    if ((remaining -= node.namedChildCount) < 0) throw new Error("Scope traversal limit reached. Use offset/limit.");
    const declaration = describe(node, { startLine: outer.startPosition.row + 1, endLine: lastLine(outer) });
    const pathLength = path.length;
    if (qualified && (node.type === "object" || node.type === "class" || declaration)) pushOwner(path, node);
    if (declaration) {
      ancestors.push(declaration);
      if (queries.length) {
        path.push(declaration.name);
        for (const query of queries) {
          if (query.candidates.length > 8 || !query.names.every((name, i) => path.at(-1 - i) === name)) continue;
          query.candidates.push(declaration.startLine);
          if (query.candidates.length === 1) query.selected = ancestors.slice(-5).reverse();
          if (query.candidates.length === 9) saturated++;
        }
        // A generic impl qualifies its members but is not another declaration
        // of the struct. Do this after matching the impl itself.
        if (qualified && node.type === "impl_item" && !declaration.name)
          path[path.length - 1] = rustImplOwner(node);
      } else {
        // Every declaration on a single line must be nested in the previous
        // one. Siblings on the same line cannot be disambiguated by position.
        if (selected.length && ancestors.at(-2) !== selected[0])
          throw new Error("Multiple declarations share scopeLine. Use offset/limit or ranges.");
        selected = ancestors.slice(-5).reverse();
      }
    }
    for (const child of node.namedChildren) {
      // Even after one query has enough hints, later declarations may
      // resolve a different name or invalidate an apparent unique match.
      if (!child || (queries.length > 0 && saturated === queries.length)) break;
      if (line !== undefined) {
        if (child.startPosition.row >= line) break;
        if (lastLine(child) < line) continue;
      }
      visit(child, depth + 1);
    }
    if (declaration) ancestors.pop();
    path.length = pathLength;
  }
  visit(root, 0);
  if (!queries.length) return [selected];
  const problems: string[] = [];
  for (const [index, { candidates }] of queries.entries()) {
    const label = Array.isArray(selector) ? "scopeSymbols[" + index + "]" : "scopeSymbol";
    if (!candidates.length) problems.push("No supported declaration matches " + label + ".");
    if (candidates.length > 1) problems.push("Ambiguous " + label + ". Declaration start lines "
      + JSON.stringify(candidates.slice(0, 8)) + (candidates.length > 8 ? " and more." : "."));
  }
  if (problems.length) return { scopeError: problems.join(" ")
    + " Check names with symbol_search, qualify them (e.g. Job.run) or inspect with scopeLine or ranges." };
  return queries.map(query => query.selected);
}

// Keep request order for the mapping, source order for the text. Complete
// excerpts share one byte and line budget. Never return a partial batch.
function symbolExcerpts(symbols: string[], matches: Declaration[][],
  source: Awaited<ReturnType<typeof readSourceLines>>, versioned: boolean, maxBytes: number): SymbolExcerpts {
  const scopes = symbols.map((symbol, i) => {
    const { kind, startLine, endLine } = matches[i]![0]!;
    return { symbol, kind, startLine, endLine };
  });
  const merged = mergeOverlaps(scopes.map(({ startLine, endLine }) => ({ startLine, endLine })));
  let remainingLines = DEFAULT_READ_LINES, remainingBytes = maxBytes;
  const ranges = merged.map(({ startLine, endLine }) => {
    remainingLines -= endLine - startLine + 1;
    if (remainingLines < 0) throw new Error("Selected declarations exceed " + DEFAULT_READ_LINES + " lines. Split scopeSymbols or use scopeSymbol.");
    const content = source.excerpt(startLine - 1, endLine);
    remainingBytes -= Buffer.byteLength(content);
    if (remainingBytes < 0) throw new Error("Selected declarations exceed maxBytes. Split scopeSymbols or increase maxBytes.");
    return { startLine, endLine, content };
  });
  return { scopes, ranges, bytes: source.bytes.length, ...(versioned ? { sha256: fileSha256(source.bytes) } : {}) };
}

// Tree-sitter positions are zero-based and the end position is exclusive.
function lastLine(node: Node): number {
  const end = node.endPosition;
  return end.row + Number(end.column !== 0);
}

export async function readScopeFromHandle(handle: FileHandle, path: string, expectedBytes: number, signal: AbortSignal,
  selector: ScopeSelector, versioned = false, maxBytes = DEFAULT_READ_BYTES): Promise<ScopeExcerpt | SymbolExcerpts | ScopeProblem> {
  const language = syntaxLanguageForFile(path);
  const mode = typeof selector === "number" ? "scopeLine" : Array.isArray(selector) ? "scopeSymbols" : "scopeSymbol";
  if (!language) throw new Error(mode + " supports JS/TS, JSX/TSX, Python, Rust and Go. Use offset/limit for other files.");
  const source = await readSourceLines(handle, expectedBytes, signal, mode);
  const { raw, text, line, excerpt, bytes } = source;
  if (typeof selector === "number" && selector > raw.length) throw new Error("scopeLine is past the last file line. Recheck the location.");
  const match = await withSyntaxTree(text, language, signal,
    (root, deadline) => declarationsAt(root, selector, signal, deadline));
  signal.throwIfAborted();
  if ("scopeError" in match) return match;
  if (Array.isArray(selector)) return symbolExcerpts(selector, match, source, versioned, maxBytes);
  const [scope, ...parents] = match[0]!;
  if (!scope) throw new Error("No supported declaration encloses scopeLine. Use offset/limit or ranges.");
  const scopeLine = typeof selector === "number" ? selector : scope.startLine;

  // Grow a contiguous window around the selected line. Each side stops at
  // its first over-budget neighbor. Count the original LF or CRLF exactly.
  let startLine = scopeLine, endLine = scopeLine;
  let available = maxBytes - Buffer.byteLength(line(scopeLine - 1));
  if (available < 0) throw new Error("Selected line exceeds maxBytes. Increase maxBytes or use offset/limit for a preview.");
  let up = true, down = true;
  while ((up || down) && endLine - startLine + 1 < DEFAULT_READ_LINES) {
    if (up && startLine > scope.startLine) {
      const cost = Buffer.byteLength(raw[startLine - 2]!) + 1;
      if (cost <= available) { startLine--; available -= cost; }
      else up = false;
    } else up = false;
    if (down && endLine < scope.endLine && endLine - startLine + 1 < DEFAULT_READ_LINES) {
      const cost = (raw[endLine - 1]!.endsWith("\r") ? 2 : 1) + Buffer.byteLength(line(endLine));
      if (cost <= available) { endLine++; available -= cost; }
      else down = false;
    } else down = false;
  }
  const omittedRanges: LineRange[] = [];
  if (startLine > scope.startLine) omittedRanges.push({ startLine: scope.startLine, endLine: startLine - 1 });
  if (endLine < scope.endLine) omittedRanges.push({ startLine: endLine + 1, endLine: scope.endLine });
  return {
    ...(typeof selector === "string" ? { scopeSymbol: selector } : {}),
    scopeLine, scope, parents, startLine, endLine, truncated: omittedRanges.length > 0,
    ...(omittedRanges.length ? { omittedRanges } : {}),
    bytes: bytes.length, ...(versioned ? { sha256: fileSha256(bytes) } : {}),
    content: excerpt(startLine - 1, endLine),
  };
}

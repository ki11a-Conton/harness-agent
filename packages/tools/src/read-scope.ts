import type { FileHandle } from "node:fs/promises";
import type { Node } from "@vscode/tree-sitter-wasm";
import { fileSha256 } from "./file-coordination.js";
import type { LineRange } from "./read-ranges.js";
import { isScopeName, readSourceLines } from "./read-source.js";
import { DEFAULT_READ_BYTES, DEFAULT_READ_LINES } from "./read-window.js";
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

const expressionWrappers = new Set(["parenthesized_expression", "as_expression", "satisfies_expression", "non_null_expression"]);

// Follow only transparent JS/TS wrappers. A call, sequence or conditional
// expression can contain callbacks without actually binding them here.
function boundCallable(value: Node | null): Node | undefined {
  for (let depth = 0; value && depth <= 160; depth++) {
    if (callable.has(value.type)) return value;
    if (!expressionWrappers.has(value.type)) return undefined;
    let inner = value.firstNamedChild;
    while (inner?.type === "comment") inner = inner.nextNamedSibling;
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
    name ??= left?.childForFieldName("property") ?? left ?? node.childForFieldName("property");
    kind = value.type;
  }
  const id = identifier(name);
  return { ...range, kind, ...(id ? { name: id } : {}) };
}

function identifier(node: Node | null): string | undefined {
  const id = node && node.endIndex - node.startIndex <= 80 ? node.text : "";
  return isScopeName(id) ? id : undefined;
}

// An object binding qualifies its members without making the object itself
// a scopeLine target. An anonymous object still separates its members from
// outer names. Track at most three owner segments for a four-part selector.
function pushOwner(path: Array<string | undefined>, node: Node): void {
  let owner: Node | null = null;
  if (node.type === "object") {
    let parent = node.parent;
    while (parent && expressionWrappers.has(parent.type)) parent = parent.parent;
    if (parent && bindings.has(parent.type)) {
      const field = parent.type === "pair" ? "key" : parent.type === "assignment_expression" ? "left" : "name";
      owner = parent.childForFieldName(field) ?? parent.childForFieldName("property");
    }
  } else if (node.type === "assignment_expression") {
    const left = node.childForFieldName("left");
    if (left?.type !== "member_expression") return;
    owner = left.childForFieldName("object");
  } else return;
  const parts: Array<string | undefined> = [];
  while (owner?.type === "member_expression" && parts.length < 3) {
    parts.push(identifier(owner.childForFieldName("property")));
    owner = owner.childForFieldName("object");
  }
  if (parts.length < 3) parts.push(identifier(owner));
  path.push(...parts.reverse());
}

export interface AmbiguousScope {
  ambiguous: true;
  candidateLines: number[];
  more: boolean;
}

function declarationsAt(root: Node, selector: number | string, signal: AbortSignal, deadline: number): Declaration[] | AmbiguousScope {
  const line = typeof selector === "number" ? selector : undefined;
  const names = typeof selector === "string" ? selector.split(".").reverse() : undefined;
  if (root.hasError) throw new Error("Cannot resolve " + (names ? "scopeSymbol" : "scopeLine") + " in a file with syntax errors. Use offset/limit.");
  let remaining = 50_000;
  const ancestors: Declaration[] = [];
  const path: Array<string | undefined> = [];
  const candidates: number[] = [];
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
    if (names && names.length > 1 && (node.type === "object" || declaration)) pushOwner(path, node);
    if (declaration) {
      ancestors.push(declaration);
      if (names) {
        path.push(declaration.name);
        if (names.every((name, i) => path.at(-1 - i) === name)) {
          candidates.push(declaration.startLine);
          if (candidates.length === 1) selected = ancestors.slice(-5).reverse();
        }
      } else {
        // Every declaration on a single line must be nested in the previous
        // one. Siblings on the same line cannot be disambiguated by position.
        if (selected.length && ancestors.at(-2) !== selected[0])
          throw new Error("Multiple declarations share scopeLine. Use offset/limit or ranges.");
        selected = ancestors.slice(-5).reverse();
      }
    }
    for (const child of node.namedChildren) {
      if (!child || candidates.length > 8) break;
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
  if (candidates.length > 1)
    return { ambiguous: true, candidateLines: candidates.slice(0, 8), more: candidates.length > 8 };
  return selected;
}

// Tree-sitter positions are zero-based and the end position is exclusive.
function lastLine(node: Node): number {
  const end = node.endPosition;
  return end.row + Number(end.column !== 0);
}

export async function readScopeFromHandle(handle: FileHandle, path: string, expectedBytes: number, signal: AbortSignal,
  selector: number | string, versioned = false, maxBytes = DEFAULT_READ_BYTES): Promise<ScopeExcerpt | AmbiguousScope> {
  const language = syntaxLanguageForFile(path);
  const mode = typeof selector === "number" ? "scopeLine" : "scopeSymbol";
  if (!language) throw new Error(mode + " supports JS/TS, JSX/TSX, Python, Rust and Go. Use offset/limit for other files.");
  const { raw, text, line, excerpt, bytes } = await readSourceLines(handle, expectedBytes, signal, mode);
  if (typeof selector === "number" && selector > raw.length) throw new Error("scopeLine is past the last file line. Recheck the location.");
  const match = await withSyntaxTree(text, language, signal,
    (root, deadline) => declarationsAt(root, selector, signal, deadline));
  signal.throwIfAborted();
  if ("ambiguous" in match) return match;
  const [scope, ...parents] = match;
  if (!scope) throw new Error(typeof selector === "string"
    ? "No supported declaration matches scopeSymbol. Check the name with symbol_search or use scopeLine."
    : "No supported declaration encloses scopeLine. Use offset/limit or ranges.");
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

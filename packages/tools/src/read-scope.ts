import type { FileHandle } from "node:fs/promises";
import type { Node } from "@vscode/tree-sitter-wasm";
import { fileSha256 } from "./file-coordination.js";
import type { LineRange } from "./read-ranges.js";
import { readSourceLines } from "./read-source.js";
import { DEFAULT_READ_BYTES, DEFAULT_READ_LINES } from "./read-window.js";
import { syntaxLanguageForFile, withSyntaxTree } from "./syntax-parser.js";

interface Declaration extends LineRange { kind: string; name?: string }
export interface ScopeExcerpt extends LineRange {
  scopeLine: number;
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
  let name = node.childForFieldName(kind === "impl_item" ? "type" : "name");
  if (!definitions.has(kind)) {
    if (!["variable_declarator", "assignment_expression", "field_definition", "public_field_definition", "pair"].includes(kind))
      return undefined;
    const value = boundCallable(node.childForFieldName(kind === "assignment_expression" ? "right" : "value"));
    if (!value) return undefined;
    if (kind === "pair") name = node.childForFieldName("key");
    const left = node.childForFieldName("left");
    name ??= left?.childForFieldName("property") ?? left ?? node.childForFieldName("property");
    kind = value.type;
  }
  const id = name && name.endIndex - name.startIndex <= 80 ? name.text : "";
  return { ...range, kind, ...(/^#?[$_\p{ID_Start}][$_\p{ID_Continue}]*$/u.test(id) ? { name: id } : {}) };
}

function declarationsAt(root: Node, line: number, signal: AbortSignal, deadline: number): Declaration[] {
  if (root.hasError) throw new Error("Cannot resolve scopeLine in a file with syntax errors. Use offset/limit.");
  let remaining = 50_000;
  function visit(outer: Node, depth: number): Declaration[] {
    signal.throwIfAborted();
    if (depth > 160 || performance.now() > deadline) throw new Error("Scope traversal limit reached. Use offset/limit.");
    // Include decorators and exports even when they start before the declaration.
    let node = outer;
    if (node.type === "decorated_definition") node = node.childForFieldName("definition") ?? node;
    if (node.type === "export_statement") node = node.childForFieldName("declaration") ?? node;
    if ((node.type === "lexical_declaration" || node.type === "variable_declaration") && node.namedChildCount === 1)
      node = node.namedChild(0) ?? node;
    if ((remaining -= node.namedChildCount) < 0) throw new Error("Scope traversal limit reached. Use offset/limit.");
    let branch: Declaration[] = [];
    for (const child of node.namedChildren) {
      if (!child || child.startPosition.row >= line) break;
      if (lastLine(child) < line) continue;
      const found = visit(child, depth + 1);
      if (!found.length) continue;
      if (branch.length) throw new Error("Multiple declarations share scopeLine. Use offset/limit or ranges.");
      branch = found;
    }
    const declaration = describe(node, { startLine: outer.startPosition.row + 1, endLine: lastLine(outer) });
    if (declaration) branch.push(declaration);
    return branch;
  }
  return visit(root, 0);
}

// Tree-sitter positions are zero-based and the end position is exclusive.
function lastLine(node: Node): number {
  const end = node.endPosition;
  return end.row + Number(end.column !== 0);
}

export async function readScopeFromHandle(handle: FileHandle, path: string, expectedBytes: number, signal: AbortSignal,
  scopeLine: number, versioned = false, maxBytes = DEFAULT_READ_BYTES): Promise<ScopeExcerpt> {
  const language = syntaxLanguageForFile(path);
  if (!language) throw new Error("scopeLine supports JS/TS, JSX/TSX, Python, Rust and Go. Use offset/limit for other files.");
  const { raw, text, line, excerpt, bytes } = await readSourceLines(handle, expectedBytes, signal, "scopeLine");
  if (scopeLine > raw.length) throw new Error("scopeLine is past the last file line. Recheck the location.");
  const [scope, ...parents] = await withSyntaxTree(text, language, signal,
    (root, deadline) => declarationsAt(root, scopeLine, signal, deadline));
  signal.throwIfAborted();
  if (!scope) throw new Error("No supported declaration encloses scopeLine. Use offset/limit or ranges.");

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
    scopeLine, scope, parents: parents.slice(0, 4), startLine, endLine, truncated: omittedRanges.length > 0,
    ...(omittedRanges.length ? { omittedRanges } : {}),
    bytes: bytes.length, ...(versioned ? { sha256: fileSha256(bytes) } : {}),
    content: excerpt(startLine - 1, endLine),
  };
}

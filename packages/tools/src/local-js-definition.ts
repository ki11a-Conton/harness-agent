import { createHash } from "node:crypto";
import { posix } from "node:path";
import type { Node } from "@vscode/tree-sitter-wasm";
import { definitionCaller } from "./secondary-read.js";
import { withSyntaxTree } from "./syntax-parser.js";

export const LOCAL_JS_DEFINITION_MAX_BYTES = 128 * 1024;
const MAX_FILES = 6; // Including the caller. One exact path and at most four suffix probes per hop.

export interface LocalJsDefinitionInput {
  path: string;
  symbol: string;
  line: number;
  column: number;
  signal?: AbortSignal;
  /** Authorize every probe. Only absence may return undefined; all other failures must throw. */
  read: (path: string) => Promise<string | undefined>;
}

type Location = { name: string; line: number; column: number };
type Import = { name: string; source: string };
type Step = Import | Location | "ambiguous" | "unresolved";
export type LocalJsDefinitionResult =
  | { status: "unique"; semantic: false; definition: Location & { file: string; sha256: string } }
  | { status: "ambiguous" | "unresolved"; semantic: false };

function language(file: string) {
  if (/\.d\.[mc]?ts$/.test(file)) return;
  if (file.endsWith(".tsx")) return "tsx";
  if (/\.[mc]?ts$/.test(file)) return "typescript";
  if (/\.(?:[mc]?js|jsx)$/.test(file)) return "javascript";
}

// Keep the spelling checked by the reader. Normalizing "link/../x" or lossy
// UTF-8 before that check would silently redirect an unsupported selection.
function plainPath(path: string) {
  return path.length <= 1024 && !/[\\:#?%*"<>|\x00-\x1f\p{Surrogate}]/u.test(path) &&
    path.split("/").every(part => part && !/[. ]$/.test(part) &&
      !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(part));
}

// No package resolution, config evaluation, URL decoding or directory scans.
// Even an explicit emitted .js can have a competing TS source. Never choose by order.
function candidates(file: string, source: string): string[] {
  if (!/^\.\.?\//.test(source) || !plainPath(source.replace(/^(?:(?:\.\.\/)+|\.\/)/, ""))) return [];
  const target = posix.join(posix.dirname(file), source);
  if (target === ".." || target.startsWith("../") || target.length > 1024) return [];
  const ext = posix.extname(target);
  // ESM can resolve a file literally named "live". Check that exact
  // spelling before offering any TS/JS substitutions for "./live".
  if (!ext) return [target, ...[".ts", ".tsx", ".js", ".jsx"].map(suffix => target + suffix)];
  if (!language(target)) return [];
  const base = target.slice(0, -ext.length);
  switch (ext) {
    case ".js": return [target, base + ".ts", base + ".tsx", base + ".jsx"];
    case ".jsx": return [target, base + ".tsx", base + ".ts", base + ".js"];
    case ".mjs": return [target, base + ".mts"];
    case ".cjs": return [target, base + ".cts"];
    default: return [target];
  }
}

const hasToken = (node: Node, token: string) => node.children.some(child => child?.type === token);

function namedEdge(specifier: Node, occurrence: Node): Import | "remote" | undefined {
  const statement = specifier.type === "import_specifier" ? specifier.parent?.parent?.parent : specifier.parent?.parent;
  const name = specifier.childForFieldName("name");
  if (statement?.parent?.type !== "program" || name?.type !== "identifier" ||
      hasToken(specifier, "type") || hasToken(statement, "type") || hasToken(statement, "import_attribute")) return;
  const source = statement.childForFieldName("source");
  if (source?.type !== "string") return;
  const alias = specifier.childForFieldName("alias");
  // In { solve as alternate } from './other', only alternate is introduced
  // here. The remote spelling solve is not another binding or export.
  if (alias?.type === "identifier" && name.id === occurrence.id) return "remote";
  if ((alias ?? name).id === occurrence.id) return { source: source.text.slice(1, -1), name: name.text };
}

function directExport(node: Node, parent: Node): Location | undefined {
  if (parent.childForFieldName("name")?.id !== node.id) return;
  let declaration: Node | null = parent;
  if (parent.type === "variable_declarator" && parent.childForFieldName("value")) declaration = parent.parent;
  else if (parent.type !== "function_declaration" && parent.type !== "generator_function_declaration") return;
  const statement = declaration?.parent;
  if (statement?.type !== "export_statement" || statement.parent?.type !== "program" || hasToken(statement, "default")) return;
  return { name: node.text, line: node.startPosition.row + 1, column: node.startPosition.column + 1 };
}

// This is deliberately narrower than scope analysis. Require one explicit edge
// (or declaration) and account for every occurrence of the same identifier.
// A parameter, destructuring binding, nested declaration or unsupported use
// could shadow the import, so stop rather than rank the remaining candidates.
function inspect(root: Node, symbol: string, deadline: number, site?: LocalJsDefinitionInput): Step {
  if (root.hasError) return "unresolved";
  const nodes = root.descendantsOfType(["identifier", "type_identifier", "shorthand_property_identifier_pattern",
    "with_statement", "enum_body", "export_specifier", "namespace_export"]);
  if (nodes.length > 10000) return "unresolved";
  let step: Location | Import | "ambiguous" | undefined;
  let matched = !site;
  for (const node of nodes) {
    if (!node || performance.now() > deadline || node.type === "with_statement" || node.type === "enum_body") return "unresolved";
    if (node.type === "export_specifier" || node.type === "namespace_export") {
      if (hasToken(node, "string")) return "unresolved"; // Quoted aliases might duplicate an identifier.
      continue;
    }
    const text = node.text;
    if (text.includes("\\")) return "unresolved"; // Escaped names can spell a second binding.
    if (text !== symbol) continue;
    const parent = node.parent;
    if (!parent || node.type !== "identifier") return "unresolved";
    if (parent.type === "call_expression" && parent.childForFieldName("function")?.id === node.id) {
      const { row, column } = node.startPosition;
      if (site && site.line === row + 1 && site.column > column && site.column <= column + text.length) matched = true;
      continue;
    }
    const edge = parent.type === (site ? "import_specifier" : "export_specifier")
      ? namedEdge(parent, node)
      : site ? undefined : directExport(node, parent);
    if (edge === "remote") continue;
    if (!edge) return "unresolved";
    step = step ? "ambiguous" : edge;
  }
  return matched && step ? step : "unresolved";
}

/** Read-only evidence for named, relative ES imports. Not runtime or full TypeScript resolution. */
export async function resolveLocalJsDefinition(input: LocalJsDefinitionInput): Promise<LocalJsDefinitionResult> {
  const { read, signal } = input;
  const unresolved = { status: "unresolved", semantic: false } as const;
  signal?.throwIfAborted();
  let files = [definitionCaller(input.path)];
  if (!language(files[0]!)) return unresolved;
  let symbol = input.symbol;
  const seen = new Set<string>();
  try {
    for (let depth = 0; depth < MAX_FILES; depth++) {
      if (!symbol || symbol.length > 256 || symbol === "default") return unresolved;
      let selected: { file: string; content: string } | undefined;
      for (const file of files) {
        if (!plainPath(file) || seen.has(file)) return unresolved;
        signal?.throwIfAborted();
        const content = await read(file);
        signal?.throwIfAborted();
        if (content === undefined) continue;
        // An existing extensionless file has no proven grammar. Do not
        // substitute a sibling even if that sibling exports the same name.
        if (!language(file)) return unresolved;
        if (Buffer.byteLength(content) > LOCAL_JS_DEFINITION_MAX_BYTES || content.includes("\0")) return unresolved;
        if (selected) return { status: "ambiguous", semantic: false };
        selected = { file, content };
      }
      if (!selected) return unresolved;
      const { file, content } = selected;
      seen.add(file);
      const step = await withSyntaxTree(content, language(file)!, signal, (root, deadline) =>
        inspect(root, symbol, deadline, depth === 0 ? input : undefined));
      signal?.throwIfAborted();
      if (typeof step === "string") return { status: step, semantic: false };
      if ("line" in step) {
        const sha256 = createHash("sha256").update(content).digest("hex");
        return { status: "unique", semantic: false, definition: { ...step, file, sha256 } };
      }
      symbol = step.name;
      files = candidates(file, step.source);
    }
  } catch {
    signal?.throwIfAborted(); // Never return a partial answer or disclose a denied path.
  }
  return unresolved;
}

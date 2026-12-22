import { dirname, extname, join } from "node:path";
import { createRequire } from "node:module";
import type { Parser as ParserType, Language as LanguageType, Node } from "@vscode/tree-sitter-wasm";

const extensions: Record<string, string> = { ".ts": "typescript", ".mts": "typescript", ".cts": "typescript", ".tsx": "tsx", ".js": "javascript", ".jsx": "javascript", ".mjs": "javascript", ".cjs": "javascript", ".py": "python", ".rs": "rust", ".go": "go" };
export function syntaxLanguageForFile(path: string): string | undefined {
  return extensions[extname(path)];
}

const require = createRequire(import.meta.url);
// The upstream runtime is UMD; native ESM cannot infer its named exports.
const { Parser, Language } = require("@vscode/tree-sitter-wasm") as typeof import("@vscode/tree-sitter-wasm");
const wasmDir = dirname(require.resolve("@vscode/tree-sitter-wasm"));
const init = () => initialization ??= Parser.init({ locateFile: file => join(wasmDir, file) }).catch(error => {
  initialization = undefined;
  throw error;
});
let initialization: Promise<void> | undefined;
const languages = new Map<string, Promise<LanguageType>>();

/** A synchronous visitor keeps Node handles inside the lifetime of their tree. */
export async function withSyntaxTree<T>(content: string, language: string, signal: AbortSignal | undefined,
  visit: (root: Node, deadline: number) => T,
): Promise<T> {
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
    return visit(tree.rootNode, deadline);
  } finally { tree?.delete(); parser.delete(); }
}

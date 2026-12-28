import type { Node } from "@vscode/tree-sitter-wasm";
import { isScopeName } from "./read-source.js";

// Share the same spelling between structure hints and qualified reads. Follow
// only type fields, never a trait, generic argument, variable or result type.
function baseName(type: Node | null): string | undefined {
  if (type?.type === "generic_type") type = type.childForFieldName("type");
  if (type?.type !== "type_identifier" || type.endIndex - type.startIndex > 80) return undefined;
  const name = type.text;
  return isScopeName(name) ? name : undefined;
}

export function rustImplOwner(impl: Node): string | undefined {
  return impl.type === "impl_item" ? baseName(impl.childForFieldName("type")) : undefined;
}

// Receiver lists and transparent Go type wrappers contain one named child
// plus optional comments. Bound this extra work even when bodies are skipped.
function onlyChild(node: Node | null): Node | null {
  if (!node || node.namedChildCount > 16) return null;
  let found: Node | null = null;
  for (const child of node.namedChildren) {
    if (!child || child.type === "comment") continue;
    if (found) return null;
    found = child;
  }
  return found;
}

export function goReceiverOwner(method: Node): string | undefined {
  const param = onlyChild(method.childForFieldName("receiver"));
  if (param?.type !== "parameter_declaration" || param.namedChildCount > 16 || param.childrenForFieldName("name").length > 1) return undefined;
  let type = param.childForFieldName("type");
  let pointer = false;
  for (let depth = 0; depth < 16; depth++) {
    if (type?.type === "pointer_type" && !pointer) pointer = true;
    else if (type?.type !== "parenthesized_type") return baseName(type);
    type = onlyChild(type);
  }
  return undefined;
}

export function methodOwner(node: Node): string | undefined {
  if (node.type === "method_declaration") return goReceiverOwner(node);
  if (node.type !== "function_item") return undefined;
  const list = node.parent;
  const impl = list?.type === "declaration_list" ? list.parent : null;
  return impl ? rustImplOwner(impl) : undefined;
}

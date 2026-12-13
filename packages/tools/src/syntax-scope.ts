import { relative } from "node:path";
import ignore, { type Ignore } from "ignore";
import { normalizeSlashes } from "./navigate.js";

export const skipped = new Set([".git", "node_modules", "dist", "build", "out", "coverage", "target", ".venv", "venv", "__pycache__", ".cache", ".harness", ".harness-agent"]);
export interface IgnoreLayer { base: string; matcher: Ignore }

/** Syntax traversal and targeted definition probes must agree on nested ignores. */
export function inheritIgnoreLayers(directory: string, inherited: IgnoreLayer[]): IgnoreLayer[] {
  return inherited.map(rule => {
    const rel = normalizeSlashes(relative(rule.base, directory));
    if (!rel || !rule.matcher.ignores(rel + "/")) return rule;
    // A deeper rule re-included this directory. The ignore library also
    // checks parents, so carry that admission into this layer for its children.
    // This matcher lives only in this subtree. A depth pattern admits exactly
    // the current parent here, including names with literal glob characters.
    const allowParent = "!" + "/*".repeat(rel.split("/").length) + "/";
    return { base: rule.base, matcher: ignore().add(rule.matcher).add(allowParent) };
  });
}

export const ignored = (name: string, directory: boolean, rules: IgnoreLayer[]) => {
  let excluded = false;
  for (const rule of rules) {
    const rel = normalizeSlashes(relative(rule.base, name));
    if (!rel || rel === ".." || rel.startsWith("../")) continue;
    const test = rule.matcher.test(rel + (directory ? "/" : ""));
    if (test.ignored) excluded = true; else if (test.unignored) excluded = false;
  }
  return excluded;
};

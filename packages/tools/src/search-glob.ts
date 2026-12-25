import { matchNormalizedSearchGlob, normalizePath } from "@ar/security";

/** A slash anchors a glob to the selected directory (or the selected file's
 * parent). Keep POSIX backslashes in native file names intact. */
export function searchGlob(raw: string) {
  const pattern = normalizePath(raw);
  const usePath = pattern.includes("/");
  const prefix = pattern.startsWith("./") ? "./" : "";
  return {
    pattern,
    prefix,
    matches: (path: string, name: string) => matchNormalizedSearchGlob(pattern, usePath ? prefix + path : name),
    // A terminal globstar can consume every remaining descendant. A matching
    // directory name alone (e.g. "test") must never hide its children.
    excludesTree: (dir: string) => pattern.endsWith("/**") && matchNormalizedSearchGlob(pattern, prefix + dir),
  };
}

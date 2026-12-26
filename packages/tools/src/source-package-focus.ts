import { promises as fs } from "node:fs";
import { dirname, join } from "node:path";
import { resolveSearchScope } from "./navigate.js";
import { readIndexedSource } from "./indexed-source-reader.js";
import { isWorkspaceCandidateDirectory } from "./workspace.js";

const MAX_MANIFEST_BYTES = 256 * 1024;
export const SOURCE_PACKAGE_SELECTOR_ERROR = "forSourceFile requires an exact relative existing source file and cannot be combined with packageFile or scriptName.";

export function validSourceFileSelector(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 1024) return false;
  const parts = value.split("/");
  return parts.length <= 32 && parts.every(part => part !== "" && part !== "." && part !== ".."
    && !/[\\:*?<>|"\u0000-\u001f\u007f]/u.test(part));
}

/** Bounded exact marker paths whose Dirent kinds are observed during the
 * existing enumeration, including closer directories/special files. */
export function sourcePackageMarkers(file: string): string[] {
  const parts = file.split("/").slice(0, -1);
  const markers: string[] = [];
  for (let depth = parts.length; depth >= 0; depth--) markers.push([...parts.slice(0, depth), "package.json"].join("/"));
  return markers;
}

export interface SourcePackageSelection {
  file: string;
  resolved: boolean;
  packageFile?: string;
  reason?: "incomplete-traversal" | "source-not-observed" | "source-unavailable" | "manifest-not-observed"
    | "manifest-unavailable" | "manifest-not-admitted" | "manifest-invalid";
}

/** Source selection is only a projection of the existing completed scan.
 * Never infer a parent after an unavailable closer boundary, or read a
 * candidate outside the ordinary command-discovery inventory. */
export async function locateObservedSourcePackage(
  root: string, file: string, files: ReadonlySet<string>, nonregularMarkers: ReadonlySet<string>, partial: boolean,
  ignored: ReadonlySet<string>, signal: AbortSignal,
): Promise<SourcePackageSelection> {
  const selection: SourcePackageSelection = { file, resolved: false };
  signal.throwIfAborted();
  if (partial) return { ...selection, reason: "incomplete-traversal" };
  if (!files.has(file)) return { ...selection, reason: "source-not-observed" };
  if (!isWorkspaceCandidateDirectory(dirname(file).split("\\").join("/"))) return { ...selection, reason: "source-unavailable" };
  const source = await resolveSearchScope(root, file, ignored);
  signal.throwIfAborted();
  if (source?.type !== "file") return { ...selection, reason: "source-unavailable" };

  for (const candidate of sourcePackageMarkers(file)) {
    if (nonregularMarkers.has(candidate)) return { ...selection, packageFile: candidate, reason: "manifest-unavailable" };
    if (files.has(candidate)) return { ...selection, packageFile: candidate };
  }
  return { ...selection, reason: "manifest-not-observed" };
}

/** Bounded fresh manifest reads for the explicit source mode. The original
 * tree scan does not authorize following links or treat growing files as
 * safe. Metadata is read once and reused for workspace/member/runner hints.
 * Missing inventory entries are not probed; observed failures are not
 * transformed into absence or a fallback parent. */
export async function observedManifestReader(
  root: string, files: ReadonlySet<string>, ignored: ReadonlySet<string>, signal: AbortSignal,
): Promise<(file: string) => Promise<string>> {
  signal.throwIfAborted();
  const realRoot = await fs.realpath(root);
  const values = new Map<string, string>();
  return async file => {
    signal.throwIfAborted();
    if (!files.has(file)) return "";
    const cached = values.get(file);
    if (cached !== undefined) return cached;
    const scope = await resolveSearchScope(root, file, ignored);
    signal.throwIfAborted();
    if (scope?.type !== "file") throw new Error("observed manifest is not a regular non-linked file");
    const text = await readIndexedSource(join(root, file), {
      encoding: "utf8", root, realRoot, signal, maxBytes: MAX_MANIFEST_BYTES, strictUtf8: true,
    });
    values.set(file, text);
    return text;
  };
}

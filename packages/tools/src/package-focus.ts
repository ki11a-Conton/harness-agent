import type { RepoPackage, RepositoryMap } from "./repo-map.js";

const MAX_FOCUS_BYTES = 8192;
const MAX_DEPENDENT_HINTS = 16;

export function validPackageName(name: unknown): name is string {
  return typeof name === "string" && name.length > 0 && name.length <= 256
    && name === name.trim() && !/[\u0000-\u001f\u007f]/u.test(name);
}

interface PackageHint {
  name: string;
  dir: string;
  entrypoints: string[];
  testCommands: string[];
}
export interface PackageFocus {
  source: "observed-package-graph";
  requestedName: string;
  /** The original overview's file traversal flag, NOT dependency completeness. */
  overviewComplete: boolean;
  observedPackages: number;
  /** Always false: manifest parsing, dependency array caps and language support
   * mean the existing graph cannot prove dependency absence. */
  exhaustive: false;
  targetMatches: number;
  selection: "unique" | "ambiguous" | "not-observed";
  target?: PackageHint;
  targetOmitted?: true;
  directDependents?: PackageHint[];
  matchedDirectDependents?: number;
  omittedDirectDependents?: number;
}
export interface PackageFocusOutput {
  overviewOmitted: true;
  relevantCode?: never;
  packageFocus: PackageFocus;
}

function hint(pkg: RepoPackage): PackageHint {
  return { name: pkg.name, dir: pkg.dir, entrypoints: pkg.entrypoints, testCommands: pkg.testCommands };
}
function fits(output: PackageFocusOutput): boolean {
  return Buffer.byteLength(JSON.stringify(output)) <= MAX_FOCUS_BYTES;
}

/** A bounded projection of the existing cached graph, not another scan or a
 * dependency resolver. No filenames or commands are opened or executed here.
 * Never choose an ambiguous package by name. Keep whole rows and positive
 * counts even when a long script or result cap prevents showing a row. */
export function focusPackage(map: RepositoryMap, name: string): PackageFocusOutput {
  const matches = map.packages.filter(pkg => pkg.name === name);
  const focus: PackageFocus = {
    source: "observed-package-graph", requestedName: name,
    overviewComplete: map.complete, exhaustive: false, observedPackages: map.packages.length,
    targetMatches: matches.length,
    selection: matches.length === 1 ? "unique" : matches.length > 1 ? "ambiguous" : "not-observed",
  };
  const output: PackageFocusOutput = { overviewOmitted: true, packageFocus: focus };
  if (matches.length !== 1) return output;

  // The original resolver creates one graph row per package, in package order;
  // use position rather than conflating duplicate names among dependent sources.
  const candidates = map.packages.filter((pkg, index) => {
    const edge = map.dependencyGraph[index];
    return pkg !== matches[0] && edge?.name === pkg.name && edge.internalDeps.includes(name);
  }).sort((a, b) => a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  focus.directDependents = [];
  focus.matchedDirectDependents = candidates.length;
  focus.omittedDirectDependents = candidates.length;
  focus.target = hint(matches[0]!);
  if (!fits(output)) {
    delete focus.target;
    focus.targetOmitted = true;
  }
  for (const pkg of candidates) {
    if (focus.directDependents.length >= MAX_DEPENDENT_HINTS) break;
    focus.directDependents.push(hint(pkg));
    focus.omittedDirectDependents--;
    if (!fits(output)) {
      focus.directDependents.pop();
      focus.omittedDirectDependents++;
    }
  }
  return output;
}

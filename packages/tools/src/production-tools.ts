import type { ToolDefinition } from "@ar/contracts";
import { readFileTool } from "./tools/read-file.js";
import { writeFileTool } from "./tools/write-file.js";
import { editFileTool } from "./tools/edit-file.js";
import { searchFilesTool } from "./tools/search-files.js";
import { execTool } from "./tools/exec.js";
import { grepSearchTool, repoTreeTool, symbolSearchTool, symbolSearchWithDefinition } from "./tools/navigation-tools.js";
import { discoverCommandsTool } from "./tools/discover-commands-tool.js";
import { updatePlanTool } from "./tools/update-plan-tool.js";
import { createRepoMapTool, makeRepoMapResolver, type RepoMapResolver } from "./tools/repo-map-tool.js";
import { createEnvSnapshotTool } from "./tools/env-snapshot-tool.js";
import { NATIVE_TOOL_GUIDANCE } from "./tool-prompt-guidance.js";

/** The shared default repo-map resolver for hosts using createProductionTools
 *  without injecting their own (P0-6: cache survives across calls/turns). */
let sharedRepoMapResolver: RepoMapResolver | undefined;

export function getSharedRepoMapResolver(): RepoMapResolver {
  if (sharedRepoMapResolver === undefined) {
    sharedRepoMapResolver = makeRepoMapResolver();
  }
  return sharedRepoMapResolver;
}

export interface ProductionToolDeps {
  /** Off unless requested by the host. Does not add a new default tool. */
  localJsDefinition?: boolean;
  /** A single literal relative test path. Never advertised or searched for. */
  verificationTarget?: string;
  /** 2–4 explicit test paths, in configured argv order. All must be observed. */
  verificationTargets?: readonly string[];
  /** repo_map resolver; defaults to a shared process-local instance so the
   *  cache is reused by every production host in this process. */
  repoMapResolver?: RepoMapResolver;
  /** Network policy the env_snapshot tool reports (never probed). Read as a
   *  function per call so it always reflects the live composition root. */
  networkMode: string | (() => string);
  /** Tool names visible to the default registry (env_snapshot input). */
  availableTools: () => readonly string[];
  /** Host wiring facts (plan.md P0-7 output additions). */
  workspaceRoot?: () => string;
  harnessProfile?: () => string;
}

/** Only annotate evidence the ordinary search already returned. Do not
 * reorder hits, rescue a missing/omitted path, or copy command bytes. */
function focusedSearch(deps: ProductionToolDeps): typeof searchFilesTool {
  const target = deps.verificationTarget;
  const targets = deps.verificationTargets;
  if ((!target && !targets) || (target !== undefined && targets !== undefined)
      || (targets !== undefined && (targets.length < 2 || targets.length > 4 || new Set(targets).size !== targets.length))) return searchFilesTool;
  return { ...searchFilesTool,
    // Keep the frozen coding-v2-focus prompt byte-for-byte compatible on
    // resume. Only this host-bound tool advertises the multi-target receipt.
    description: targets === undefined ? searchFilesTool.description : searchFilesTool.description
      + " With includeSummary=true, summary.verificationTargetIndices can identify all literal configured test paths by zero-based hit index in configured argument order. No hint means unknown, not absent; inspect actual assertions. These are path matches, not authorization or passes.",
    async execute(input, context) {
    const result = await searchFilesTool.execute(input, context);
    const output = result.output;
    if (result.status !== "success" || !input.includeSummary || (input.mode ?? "glob") !== "glob"
        || deps.workspaceRoot?.() !== context.cwd || !output || Array.isArray(output)
        || !output.summary.complete || output.hits.length > 128) return result;
    if (Buffer.byteLength(JSON.stringify(output)) > 16_384) return result;
    if (targets !== undefined) {
      const indices = targets.map(path => output.hits.indexOf(path));
      if (indices.some(index => index < 0)) return result;
      const annotated = { ...output, summary: { ...output.summary, verificationTargetIndices: indices } };
      return Buffer.byteLength(JSON.stringify(annotated)) > 16_384 ? result : { ...result, output: annotated };
    }
    const index = output.hits.indexOf(target!);
    if (index < 0) return result;
    const summary = { ...output.summary, verificationTargetIndex: index };
    return { ...result, output: { ...output, summary } };
  } };
}

/** Canonical production tool profile (plan.md P0-5): the exact order the
 *  registry must expose. ask_user is a core runtime phase (ASK_GATE_TOOL),
 *  never a ToolDefinition. */
export const CODING_TOOL_PROFILE = [
  "read_file",
  "write_file",
  "edit_file",
  "search_files",
  "grep_search",
  "repo_tree",
  "symbol_search",
  "repo_map",
  "discover_commands",
  "env_snapshot",
  "exec",
  "update_plan",
] as const;

/**
 * Single production tool set (plan.md P0-5): one source of truth so CLI /
 * Web / benchmark cannot drift separate BUILTIN_TOOLS lists. repo_map gets an
 * injected resolver (P0-6), env_snapshot gets the host's network mode +
 * registered tool names instead of an empty list.
 */
export function createProductionTools(deps: ProductionToolDeps): ToolDefinition[] {
  const repoMap = createRepoMapTool(deps.repoMapResolver ?? getSharedRepoMapResolver());
  const networkPolicy = deps.networkMode;
  const networkMode: () => string =
    typeof networkPolicy === "function" ? networkPolicy : () => networkPolicy;
  const envSnapshot = createEnvSnapshotTool({
    networkMode,
    availableTools: deps.availableTools,
    ...(deps.workspaceRoot !== undefined ? { workspaceRoot: deps.workspaceRoot } : {}),
    ...(deps.harnessProfile !== undefined ? { harnessProfile: deps.harnessProfile } : {}),
  });
  return [
    readFileTool,
    writeFileTool,
    editFileTool,
    focusedSearch(deps),
    grepSearchTool,
    repoTreeTool,
    deps.localJsDefinition === true ? symbolSearchWithDefinition : symbolSearchTool,
    repoMap,
    discoverCommandsTool,
    envSnapshot,
    execTool,
    updatePlanTool,
  ].map(tool => ({ ...tool, promptGuidance: NATIVE_TOOL_GUIDANCE[tool.name] }));
}

/** The 11 names in profile order (registry introspection contract). */
export const PRODUCTION_TOOL_NAMES = CODING_TOOL_PROFILE;

/** Default network policy for the interactive/coding profile. */
export const DEFAULT_NETWORK_MODE = "deny";

/** Read-only subset (subagent tools): all profile tools except write/edit/exec/update_plan. */
export const READONLY_TOOL_NAMES = [
  "read_file",
  "search_files",
  "grep_search",
  "repo_tree",
  "symbol_search",
  "repo_map",
  "discover_commands",
  "env_snapshot",
] as const;

export type { RepoMapResolver };

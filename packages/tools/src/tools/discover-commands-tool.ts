import { z } from "zod";
import { resolve } from "node:path";
import type { ToolDefinition, ToolExecutionContext, ToolResult } from "@ar/contracts";
import { errorInfo } from "@ar/contracts";
import { discoverCommands, summarize, type CommandDiscoveryResult, type DiscoveredKind } from "../command-discovery.js";

/**
 * P2-31 discover_commands tool. Read-only; policy (permission + sandbox path
 * scoping) stays in the orchestrator. Returns the repo's discovered test/build/
 * lint/typecheck/check commands plus the strongest per-kind summary, so the
 * agent stops guessing `npm test`.
 */

export interface DiscoverCommandsToolInput {
  path?: string;
  packageFile?: string;
  scriptName?: string;
  kind?: DiscoveredKind;
  includeInvocations?: boolean;
}

const inputSchema = z.object({
  path: z.string().min(1).optional(),
  packageFile: z.string().min(1).max(1024).refine(file => {
    const parts = file.split("/");
    return parts.pop() === "package.json" && parts.every(part =>
      part !== "" && part !== "." && part !== ".." && !/[\\:*?\u0000-\u001f]/u.test(part));
  }, "Expected an exact relative package.json path.").optional()
    .describe("Only scripts from this exact manifest relative to path (apps/web/package.json). Keeps workspace runner evidence; check packageSelection.resolved and omittedCommands."),
  scriptName: z.string().min(1).max(128).refine(name => /^[A-Za-z0-9]/u.test(name) && !/[^A-Za-z0-9_.:-]/u.test(name), "Expected an exact safe script key.").optional()
    .describe("Requires packageFile. Select an exact recognized verification/build script name before the 60-command limit; check scriptSelection.resolved. No wildcard or command execution."),
  kind: z.enum(["test", "build", "lint", "typecheck", "check", "verify"]).optional().describe(
    "Select one classified command kind before the 60-candidate output limit. Counts cover existing bounded discovery candidates only; no hits is not proof of absence. Omit scriptName."),
  includeInvocations: z.boolean().optional().describe("Add exec {command,args,cwd} for Make targets and scripts with a known runner to preserve dependencies and lifecycle."),
}).refine(input => input.scriptName === undefined || input.packageFile !== undefined,
  { message: "scriptName requires packageFile." })
  .refine(input => input.kind === undefined || input.scriptName === undefined, { message: "kind cannot be combined with scriptName." });

export const discoverCommandsTool: ToolDefinition<DiscoverCommandsToolInput, CommandDiscoveryResult & { summary: Partial<Record<string, string>> }> = {
  name: "discover_commands",
  description:
    "Find test/build/lint/typecheck/check commands in package.json, pyproject.toml, Cargo.toml, Makefile, CI and guidance. Returns up to 60 tagged commands and strongest per kind. traversal.complete=false means partial enumeration.",
  inputSchema,
  risk: "readonly",
  metadata: {
    name: "discover_commands",
    version: "1.0.0",
    sideEffect: false,
    network: false,
    filesystem: true,
    process: false,
    interactive: false,
    retry: "safe",
    concurrencySafe: false, // scans the tree; orchestrator serializes heavy calls
  },
  async execute(input: DiscoverCommandsToolInput, context: ToolExecutionContext): Promise<ToolResult<CommandDiscoveryResult & { summary: Partial<Record<string, string>> }>> {
    try {
      const root = resolve(context.cwd, input.path ?? ".");
      const result = await discoverCommands(root, {
        includeInvocations: input.includeInvocations === true, packageFile: input.packageFile, scriptName: input.scriptName, kind: input.kind, signal: context.signal,
      });
      context.signal.throwIfAborted();
      return {
        status: "success",
        output: { ...result, summary: summarize(result.discovered) },
        evidence: [{ type: "file", description: `discover_commands: ${result.discovered.length} command(s) from ${result.sourceFilesChecked.length} source(s)`, source: result.root, timestamp: Date.now() }],
      };
    } catch (err) {
      if (context.signal.aborted) return { status: "cancelled" };
      return {
        status: "failed",
        error: errorInfo("PROCESS_ERROR", err instanceof Error ? err.message : String(err)),
      };
    }
  },
};
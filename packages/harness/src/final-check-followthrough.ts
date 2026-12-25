import type { ContextPipelineBuildOptions, ContextPipelineDeps, ContextPipelineResult } from "@ar/context";
import type { HarnessConfig } from "./config.js";
import { EffectiveInstructionContextPipeline } from "./effective-instruction-context.js";
import { withWorkspaceContext } from "./workspace-context.js";

export const HANDOFF_POLICY = "coding-v2-handoff";
export const HANDOFF_PREFIX = `[${HANDOFF_POLICY}] `;
export const HANDOFF_CHAIN_POLICY = "coding-v2-handoff-chain";
export const HANDOFF_CHAIN_PREFIX = `[${HANDOFF_CHAIN_POLICY}] `;
export const HANDOFF_ADVICE = "Final check overlap: the configured handoff check names the same command as the recent failed reproduction. That failure predates this edit. Only if otherwise ready to finish, avoid an extra manual repeat solely for handoff. Keep explicit user requests, debugging and distinct checks. Report the check as pending, not passed: approval, execution and success are not guaranteed. Respect denials.";

// This is not command discovery. Match a few whole literals, never parts
// of a recipe, another working directory, argv, or a different environment.
const suites = new Set(["node --test", "npm test", "pnpm test", "pytest", "python -m pytest", "go test ./...", "cargo test"]);
type GateConfig = Pick<HarnessConfig, "task" | "verification" | "managedCommands" | "sandboxPolicy" | "agentPromptPolicy">;

export function handoffSuite(config: GateConfig): string | undefined {
  const task = config.task;
  if ((config.agentPromptPolicy?.version !== HANDOFF_POLICY && config.agentPromptPolicy?.version !== HANDOFF_CHAIN_POLICY)
      || config.agentPromptPolicy.handoffAdvice !== HANDOFF_ADVICE
      || config.managedCommands || config.verification || config.sandboxPolicy
      || task?.completionPolicy?.requiresVerification === false || task?.completionPolicy?.requiresNoSideEffects
      || task?.verification?.length !== 1) return;
  const spec = task.verification[0]!;
  if (spec.kind === "command" && spec.args === undefined && suites.has(spec.command)) return spec.command;
}

type History = NonNullable<ContextPipelineBuildOptions["messages"]>;

// Only the last three completed, single-call decisions qualify. A steer,
// denial, preview, unpaired receipt, batch or intervening action breaks it.
function pair(messages: History, offset: number) {
  const ask = messages.at(offset - 1), answer = messages.at(offset);
  if (ask?.role !== "assistant" || ask.toolCalls?.length !== 1 || answer?.role !== "tool") return;
  const call = ask.toolCalls[0]!;
  if (!call.id || answer.toolCallId !== call.id || answer.content.length > 16_384) return;
  return { ...call, content: answer.content };
}

type Pair = ReturnType<typeof pair>;

function failedSuite(command: string, exec: Pair): boolean {
  if (exec?.name !== "exec" || exec.args.command !== command
      || Object.keys(exec.args).length !== 1 || !exec.content.startsWith("[failed] ")) return false;
  try {
    const failure = JSON.parse(exec.content.slice(9))?.output;
    return Number.isSafeInteger(failure?.exitCode) && failure.exitCode > 0 && failure.truncated === false;
  } catch { return false; }
}

function freshEdit(read: Pair, edit: Pair): boolean {
  if (edit?.name !== "edit_file" || read?.name !== "read_file" || read.args.versioned !== true
      || typeof read.args.path !== "string" || read.args.path !== edit.args.path) return false;
  try {
    const previous = JSON.parse(read.content)?.sha256;
    const written = JSON.parse(edit.content);
    return typeof previous === "string" && /^[a-f0-9]{64}$/u.test(previous) && previous === edit.args.expectedSha256
      && typeof written?.sha256 === "string" && /^[a-f0-9]{64}$/u.test(written.sha256)
      && written.sha256 !== previous && Array.isArray(written.diff);
  } catch { return false; }
}

export function followsReproduction(command: string, messages: History = [], chain = false): boolean {
  const edit = pair(messages, -1);
  const middle = pair(messages, -3), first = pair(messages, -5);
  const [read, exec] = middle?.name === "exec" ? [first, middle] : [middle, first];
  if (freshEdit(read, edit) && failedSuite(command, exec)) return true;
  if (!chain) return false;

  // The separate challenger extends only a contiguous sequence of explicit
  // failed reproduction + serialized versioned read/edit pairs. A distinct
  // path is required for each pair; nothing is retained across a steer.
  const paths = new Set<string>(), ids = new Set<string>();
  for (let count = 0; count < 4; count++) {
    const last = pair(messages, -1 - count * 4);
    const earlier = pair(messages, -3 - count * 4);
    if (!freshEdit(earlier, last)) return false;
    const path = earlier!.args.path as string;
    if (paths.has(path) || ids.has(earlier!.id) || ids.has(last!.id) || earlier!.id === last!.id) return false;
    paths.add(path);
    ids.add(earlier!.id);
    ids.add(last!.id);
    const reproduction = pair(messages, -5 - count * 4);
    if (failedSuite(command, reproduction) && !ids.has(reproduction!.id)) return true;
  }
  return false;
}

/** Advisory only: neither tool calls nor verifier results are changed. No
 * message, command or workspace bytes are copied into the trusted hint. */
export class HandoffContextPipeline extends EffectiveInstructionContextPipeline {
  constructor(deps: ContextPipelineDeps, private readonly config: GateConfig) { super(deps); }

  override async build(opts: ContextPipelineBuildOptions): Promise<ContextPipelineResult> {
    const command = handoffSuite(this.config);
    const chain = this.config.agentPromptPolicy?.version === HANDOFF_CHAIN_POLICY;
    const prefix = chain ? HANDOFF_CHAIN_PREFIX : HANDOFF_PREFIX;
    if (!command || !opts.systemPrompt.startsWith(prefix) || !followsReproduction(command, opts.messages, chain)) {
      return super.build(opts);
    }
    const systemPrompt = opts.systemPrompt + "\n\n" + HANDOFF_ADVICE;
    const { system, output, task } = opts.budget.reserved;
    const known = this.estimateTextTokens(withWorkspaceContext(systemPrompt, opts.cwd))
      + this.estimateMessageTokens(opts.messages ?? []) + opts.priorBlocks.reduce((sum, b) => sum + b.tokens, 0);
    // Respect reserves before normal instruction discovery, budgeting and compaction.
    return super.build(known + system + output + task <= opts.budget.maxTokens ? { ...opts, systemPrompt } : opts);
  }
}

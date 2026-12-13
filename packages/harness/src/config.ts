import type {
  ContextBudget,
  ModelProvider,
  ModelRef,
  PermissionPolicy,
  RunLimits,
  SandboxPolicy,
  McpServerConfig,
  SkillIndexEntry,
  TaskSpec,
  VerificationSpec,
  Verifier,
} from "@ar/contracts";
import type { MemoryScope, MemoryType } from "@ar/contracts";
import type { ToolDispatchBudget } from "@ar/tools";

/** Feature toggles of the production composition root (plan.md P0-3). */
export interface HarnessFeatureFlags {
  context: boolean;
  checkpoint: boolean;
  artifacts: boolean;
  memory: boolean;
  learning: boolean;
  skills: boolean;
  delegation: boolean;
  mcp: boolean;
  plugins: boolean;
  observability: boolean;
}

export type HarnessProfile = "interactive" | "batch" | "benchmark" | "test" | "ephemeral" | "champion";

export interface HarnessMemoryConfig {
  enabled: boolean;
  /** SQLite store when provided; JSONL store otherwise. */
  dbPath?: string;
  scope?: MemoryScope;
  topK?: number;
  /** Explicitly advertise scoped memory/current-session search tools. */
  onDemand?: boolean;
}

export interface HarnessDelegationConfig {
  enabled: boolean;
  maxGlobalAgents?: number;
  maxAgentsPerRoot?: number;
  maxDepth?: number;
  maxConcurrent?: number;
  timeoutMs?: number;
  maxToolCalls?: number;
}

/** Validate the existing runtime loop budget before the host creates stores. */
export function resolveMaxIterationsPerTurn(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError("maxIterationsPerTurn must be a finite positive safe integer");
  }
  return value;
}

/** Shared CLI/Web environment entry; never read ambient environment in core. */
export function parseMaxIterationsPerTurn(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^[1-9]\d*$/u.test(value.trim())) {
    throw new RangeError("HARNESS_MAX_ITERATIONS_PER_TURN must be a finite positive safe integer");
  }
  return resolveMaxIterationsPerTurn(Number(value.trim()));
}

export interface HarnessConfig {
  cwd: string;
  dataDir?: string;
  /** P16-5: injected wall-clock for the composition root. Every event the
   *  harness appends uses THIS clock (defaults to Date.now). Tests inject a
   *  deterministic clock so event timestamps/ordering are reproducible. */
  now?: () => number;

  /** P5-3: runtime store backend for a persistent dataDir. `jsonl` (default)
   *  uses the JSONL session/event/inbox/ask/checkpoint stores; `sqlite` uses
   *  one SqliteRuntimeStore (WAL) for all five contracts. Memory keeps its
   *  own DB either way. */
  dataStore?: "jsonl" | "sqlite";

  profile: HarnessProfile;

  modelProvider: ModelProvider;
  model: ModelRef;

  featureFlags?: Partial<HarnessFeatureFlags>;
  limits?: Partial<RunLimits>;

  /** Finite model/tool loop ceiling for one turn. Omitted preserves the
   * runtime's default 20. Frozen when a session is created; all other run
   * limits still apply, and reaching this ceiling never starts a new turn. */
  maxIterationsPerTurn?: number;

  /** Default OFF: bounded local JS/TS definition evidence in symbol_search. */
  localJsDefinition?: boolean;

  /** Default OFF: owner-bound non-interactive command sessions. Requires a
   * finite turn deadline and real command verification; no PTY/stdin. */
  managedCommands?: import("./managed-command-host.js").ManagedCommandConfig;

  /** Overrides the profile's default sandbox policy. Needed to admit real
   *  network access for http MCP tools (the default sandbox denies network;
   *  stdio MCP is local IPC and does not need this). */
  sandboxPolicy?: SandboxPolicy;

  memory?: HarnessMemoryConfig;
  delegation?: HarnessDelegationConfig;

  /**
   * R3/F4 — the campaign's PRE-DISPATCH tool budget, supplied by the host that
   * opened the pre-registered campaign (`admission.toolDispatchBudget`). When set,
   * the harness forwards it to `ToolOrchestrator`, so one reservation is taken at
   * the REAL dispatch point and `maxToolCalls` constrains execution BEFORE the
   * side effect instead of tallying it afterwards. When absent the harness behaves
   * exactly as before (no budget wired) — this is a capability, not a config flag,
   * and `@ar/harness` never fabricates one.
   */
  toolDispatchBudget?: ToolDispatchBudget;

  /**
   * R3/F4 — the campaign's SINGLE wall-clock deadline (epoch ms), supplied by the
   * same host (`admission.campaignDeadlineAtMs`). The harness forwards it to the
   * orchestrator, which refuses any tool dispatch after it. Absent → no deadline.
   */
  campaignDeadlineAtMs?: number;

  /** Explicit budget wins over capability-derived budget. */
  contextBudget?: ContextBudget;
  /** Optional Agent summary strategy on the existing single compactor. */
  contextSummary?: import("@ar/context").CodingSummaryPolicy;
  /** Opt-in experimental discovery; omitted preserves default behavior/hash. */
  instructionDiscovery?: import("./path-scoped-instructions.js").PathScopedInstructionsConfig;

  /** P2-8: skill index pruning before injection (progressive disclosure:
   *  index → selection → body on demand). Receives the metadata rows and
   *  returns the subset to inject. Default: identity (all skills indexed). */
  skillSelector?: (entries: SkillIndexEntry[], context: import("@ar/contracts").SkillSelectionContext) => SkillIndexEntry[];
  /** Default OFF. Metadata selection is the only experimental strategy delta. */
  skillSelection?: import("@ar/skills").TaskScopedSkillSelectionConfig;

  /**
   * E4-R05 (F12): optional system-prompt SUFFIX for the main agent installed by
   * a champion application (e.g. the budget-aware completion guidance). When
   * present, `mainAgent` appends it after the default prompt so a real turn
   * exhibits the mechanism; the champion application records it in the
   * AppliedProof's field checks (origin "champion"). Never contains secrets.
   */
  completionGuidance?: string;

  /** Explicit Agent-layer coding challenger. Omitted preserves the legacy
   * baseline. Actual compiled text is session-frozen by the config fingerprint;
   * this does not change permissions or the champion's completion suffix. */
  agentPromptPolicy?: import("./coding-prompt-policy.js").AgentPromptPolicy;

  /** P7-1/P7-2: progressive tool disclosure — a ToolSelector narrows the
   *  tool schemas advertised to the model per goal. Default: identity (every
   *  schema advertised, pre-P7 behavior). */
  toolSelector?: import("@ar/core").ToolSelector;

  /**
   * MCP server configs. When present (or the mcp feature flag is on), the
   * harness CONNECTS each server over its real transport (http → JSON-RPC
   * over fetch, stdio → spawned child process), adapts the advertised tools
   * into the registry and exposes them to the main agent. A server whose
   * tool descriptions carry prompt-injection material is rejected
   * fail-closed at registration (P0-8). Connection failures abort harness
   * creation — a misconfigured server is never silently dropped.
   */
  mcp?: McpServerConfig[];

  /**
   * Task whose verification specs gate completion (P8-1). When set, the
   * harness wires a TaskVerifier AND a verification plan builder: a task with
   * no declared specs gets an auto-orchestrated plan derived from the change
   * set + discovered commands (buildVerificationPlan). Explicit specs win.
   */
  task?: TaskSpec;
  verification?: {
    /** Plan builder override. Default: buildVerificationPlan consuming the
     *  P7-6 command discovery hints. */
    planner?: (input: {
      task: TaskSpec;
      changedPaths: string[];
      cwd: string;
    }) => VerificationSpec[] | Promise<VerificationSpec[]>;
    /** Verifier override. Default: TaskVerifier emitting
     *  verification.step_started/step_completed events (P8-2). */
    verifier?: Verifier;
  };
}

export const DEFAULT_FEATURE_FLAGS: HarnessFeatureFlags = {
  context: true,
  checkpoint: true,
  artifacts: true,
  memory: false,
  learning: false,
  skills: true,
  delegation: false,
  mcp: false,
  plugins: false,
  observability: true,
};

export const DEFAULT_CONTEXT_BUDGET: ContextBudget = {
  maxTokens: 32_000,
  reserved: { system: 1_500, task: 2_000, output: 2_000 },
  dynamic: 0,
};

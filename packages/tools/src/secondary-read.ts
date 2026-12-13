import type { ToolExecutionContext } from "@ar/contracts";

/** Internal opt-in for a read-only tool which discovers other paths after
 * dispatch. Neither an external tool name nor any model argument can opt in. */
export const needsReadGuard = Symbol("needsReadGuard");

// The caller and its initial permission request must use the same spelling.
// Strip just one leading "./", never fold an internal segment or a parent.
export const definitionCaller = (path: string) => path.startsWith("./") ? path.slice(2) : path;

export interface GuardedReadContext extends ToolExecutionContext {
  canReadFile?: (target: string) => Promise<boolean>;
}

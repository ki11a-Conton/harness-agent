import type { ToolExecutionContext } from "@ar/contracts";

/** Internal opt-in for a read-only tool which discovers other paths after
 * dispatch. Neither an external tool name nor any model argument can opt in. */
export const needsReadGuard = Symbol("needsReadGuard");
export interface GuardedReadContext extends ToolExecutionContext {
  canReadFile?: (target: string) => Promise<boolean>;
}

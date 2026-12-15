import { isAbsolute, relative, sep } from "node:path";
import { toolNameOf, type Session } from "@ar/contracts";
import { latestReceipt, type ReceiptDeps } from "./chat-receipt.js";

const MAX_ROWS = 30;
const scope = "Only recorded write_file/edit_file successes; not a Git diff. Shell and external changes are not included.";

/** Read the existing durable journal. No working-tree reads, tool execution,
 * model calls or model-generated diff claims belong in this command. */
export async function chatChanges(session: Session, deps: ReceiptDeps): Promise<string[]> {
  const receipt = await latestReceipt(session.id, deps);
  if (!receipt) return ["changes: no settled turn in this session"];
  const { turn, events } = receipt;
  const paths = new Map<string, number>();
  for (const event of events) {
    const tool = toolNameOf(event.payload);
    if (event.type !== "tool.completed" || event.payload.status !== "success" || event.payload.hostOnly === true
      || (tool !== "write_file" && tool !== "edit_file") || !Array.isArray(event.payload.evidence)) continue;
    for (const row of event.payload.evidence) {
      if (row?.type !== "file" || typeof row.source !== "string" || !isAbsolute(row.source) || row.source.length > 4096) continue;
      const file = relative(session.cwd, row.source);
      // The receipt may be old or use an absolute path; display only paths
      // lexically beneath the selected session, never follow them.
      if (!file || isAbsolute(file) || file === ".." || file.startsWith(".." + sep)) continue;
      const key = file.split(sep).join("/");
      paths.set(key, (paths.get(key) ?? 0) + 1);
    }
  }
  const latestCheck = events.findLast(event => event.type === "verification.completed" || event.type === "verification.failed");
  const check = latestCheck?.type === "verification.failed" ? "failed"
    : latestCheck?.type === "verification.completed" && latestCheck.payload.passed === true ? "passed" : "not recorded";
  const rows = [...paths.entries()].slice(0, MAX_ROWS);
  return [
    `changes: ${turn.id} (${turn.status})`,
    `verification: ${check}`,
    `recorded file writes: ${paths.size}`,
    ...rows.map(([file, count]) => `  ${display(file)}${count > 1 ? ` (${count} writes)` : ""}`),
    ...(paths.size > rows.length ? [`  … ${paths.size - rows.length} more`] : []),
    scope,
  ];
}

function display(path: string): string {
  const chars = Array.from(path);
  const bounded = chars.length > 240 ? chars.slice(0, 239).join("") + "…" : path;
  return JSON.stringify(bounded).replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ch => `\\u{${ch.codePointAt(0)!.toString(16)}}`);
}

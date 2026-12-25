import type { AdmittedPrompt, Message, SessionId } from "@ar/contracts";
import type { PromptReceipt } from "./metadata.js";

function matches(id: SessionId, receipt: PromptReceipt, row: AdmittedPrompt): boolean {
  return row.sessionId === id && row.text === receipt.text
    && row.kind === (receipt.mode === "queue" ? "followup" : "steer");
}

/** The captured inbox IDs are the before/after boundary. Wall-clock times
 * are not an admission fence: a rollback can make a real new prompt look
 * older, or hide an overlapping claim and falsely resolve an ambiguity. */
export function admittedSince(id: SessionId, receipt: PromptReceipt, inbox: readonly AdmittedPrompt[]) {
  const before = new Set(receipt.beforePromptIds);
  return inbox.filter(row => !before.has(row.id) && matches(id, receipt, row));
}

/** Recovery and history must agree on the same one-to-one ownership. Explicit
 * durable IDs take precedence. Never break a tie by object enumeration order. */
export function promptOwners(id: SessionId, requests: Record<string, PromptReceipt>,
  inbox: readonly AdmittedPrompt[], messages: readonly Message[]) {
  const byId = new Map<string, AdmittedPrompt>(inbox.map(row => [row.id, row]));
  const reserved = new Set<string>();
  const snapshots: Set<string>[] = [];
  for (const receipt of Object.values(requests)) {
    if (receipt.promptId !== undefined) reserved.add(receipt.promptId);
    if (receipt.status === "admitting") snapshots.push(new Set(receipt.beforePromptIds));
  }
  snapshots.sort((a, b) => a.size - b.size);
  const claims = new Map<string, number>();
  const owners = new Map<string, AdmittedPrompt>();
  for (const [requestId, receipt] of Object.entries(requests)) {
    if (receipt.status === "accepted") {
      const row = receipt.promptId === undefined ? undefined : byId.get(receipt.promptId);
      if (row && matches(id, receipt, row)) {
        claims.set(row.id, (claims.get(row.id) ?? 0) + 1);
        owners.set(requestId, row);
      }
      continue;
    }
    // Admissions are serialized per session. A strictly larger snapshot
    // containing our entire prefix closes this admission's window. Equal
    // snapshots give no ordering evidence, even if the timestamps differ.
    const next = snapshots.find(ids => ids.size > receipt.beforePromptIds.length
      && receipt.beforePromptIds.every(promptId => ids.has(promptId)));
    const candidates = admittedSince(id, receipt, inbox).filter(row =>
      !reserved.has(row.id) && (next === undefined || next.has(row.id)));
    // Even a non-unique claim can overlap another interrupted admission.
    for (const row of candidates) claims.set(row.id, (claims.get(row.id) ?? 0) + 1);
    if (candidates.length !== 1) continue;
    const row = candidates[0]!;
    // The actor also consumes a rejected steer to release its reservation.
    // Only an injected user message proves that a consumed correction landed.
    if (row.kind === "steer" && row.status === "consumed" && !messages.some(message =>
      message.role === "user" && message.promptId === row.id && message.turnId === row.promotedTurnId)) continue;
    owners.set(requestId, row);
  }
  for (const [requestId, row] of owners) if (claims.get(row.id) !== 1) owners.delete(requestId);
  return owners;
}

export function acceptPrompt(receipt: PromptReceipt, row: AdmittedPrompt): void {
  receipt.status = "accepted";
  receipt.promptId = row.id;
  // The stable prompt ID supersedes the recovery snapshot. Keeping all earlier
  // prompt IDs on every accepted receipt makes the metadata grow quadratically.
  receipt.beforePromptIds = [];
}

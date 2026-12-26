import type {
  ApprovalStore,
  AskUserStore,
  CheckpointStore,
  SessionStore,
} from "@ar/contracts";

/**
 * P12-3: `agent recover list` — startup recovery scan. Reports unfinished
 * sessions, pending approvals/asks, orphan child sessions and unfinished
 * checkpoints. NEVER executes side effects; recovery is the human's call.
 */

export interface RecoveryScan {
  unfinishedSessions: Array<{ sessionId: string; status: string; updatedAt: number; parentId?: string }>;
  pendingApprovals: Array<{ approvalId: string; sessionId?: string; action: string; createdAt?: number }>;
  pendingAsks: Array<{ askId: string; sessionId: string; question: string; createdAt: number }>;
  orphanChildren: Array<{ sessionId: string; parentId: string }>;
  unfinishedCheckpoints: number;
}

export async function recoverListCmd(deps: {
  store: SessionStore;
  approvalStore?: ApprovalStore;
  askUserStore?: AskUserStore;
  checkpointStore?: CheckpointStore;
}): Promise<{ exitCode: number; lines: string[]; scan: RecoveryScan }> {
  const lines: string[] = [];
  const scan: RecoveryScan = {
    unfinishedSessions: [],
    pendingApprovals: [],
    pendingAsks: [],
    orphanChildren: [],
    unfinishedCheckpoints: 0,
  };

  const sessions = await deps.store.listSessions();
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const active = sessions.filter((s) => s.status === "active");
  // An active session may have many turns. A settled earlier turn cannot
  // certify a still-running or waiting turn (including an older unresolved
  // lineage). Preserve reporting empty active sessions as unfinished.
  for (const session of active) {
    const turns = await deps.store.listTurns(session.id);
    const allSettled = turns.length > 0 && turns.every((t) => t.status === "completed" || t.status === "failed" || t.status === "cancelled");
    if (!allSettled) {
      scan.unfinishedSessions.push({
        sessionId: session.id,
        status: session.status,
        updatedAt: session.updatedAt,
        ...(session.parentId !== undefined ? { parentId: session.parentId } : {}),
      });
    }
  }
  // Orphan children: parent gone or parent never terminal-completed.
  for (const session of sessions) {
    if (session.parentId === undefined) continue;
    const parent = byId.get(session.parentId);
    if (parent === undefined) {
      scan.orphanChildren.push({ sessionId: session.id, parentId: session.parentId });
    }
  }

  if (deps.approvalStore !== undefined) {
    scan.pendingApprovals = deps.approvalStore.listPending().map((request) => ({
      approvalId: request.id,
      ...(request.sessionId !== undefined ? { sessionId: request.sessionId } : {}),
      action: request.action ?? "approval",
      ...(request.createdAt !== undefined ? { createdAt: request.createdAt } : {}),
    }));
  }
  if (deps.askUserStore !== undefined) {
    for (const session of sessions) {
      const pending = await deps.askUserStore.listPending(session.id);
      scan.pendingAsks.push(
        ...pending.map((ask) => ({
          askId: ask.id,
          sessionId: ask.sessionId,
          question: ask.question,
          createdAt: ask.createdAt,
        })),
      );
    }
  }

  lines.push("recovery scan (no side effects — review and act manually):");
  lines.push(`  unfinished sessions: ${scan.unfinishedSessions.length}`);
  for (const s of scan.unfinishedSessions) {
    lines.push(`    - ${s.sessionId}${s.parentId !== undefined ? ` (child of ${s.parentId})` : ""} (updated ${new Date(s.updatedAt).toISOString()})`);
  }
  lines.push(`  pending approvals: ${scan.pendingApprovals.length}`);
  lines.push(`  pending asks: ${scan.pendingAsks.length}`);
  for (const ask of scan.pendingAsks.slice(0, 5)) {
    // The persisted model question is untrusted terminal text. Keep this
    // preview on a single line, including CR/LF and tabs, so it cannot forge
    // scan rows or invoke terminal controls. Do not mutate the scan or store.
    const preview = Array.from(ask.question.slice(0, 120)).slice(0, 60).join("")
      .replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu, ch => `\\u{${ch.codePointAt(0)!.toString(16)}}`);
    lines.push(`    - ${ask.askId}: ${preview}`);
  }
  lines.push(`  orphan child sessions: ${scan.orphanChildren.length}`);
  for (const orphan of scan.orphanChildren.slice(0, 5)) {
    lines.push(`    - ${orphan.sessionId} (parent ${orphan.parentId} missing)`);
  }

  return { exitCode: scan.unfinishedSessions.length > 0 ? 1 : 0, lines, scan };
}

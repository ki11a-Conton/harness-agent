import { gradeCompletion, isTerminationReason, type Session, type SessionStore, type Turn, type TurnStatus } from "@ar/contracts";

const LIMIT = 10;
const statuses = new Set<TurnStatus>(["running", "waiting_for_user", "waiting_for_approval", "completed", "failed", "cancelled"]);

function row(turn: Turn): string {
  const outcome = turn.terminalOutcome;
  const settled = turn.status === "completed" || turn.status === "failed" || turn.status === "cancelled";
  const reason = settled && outcome?.version === 1 && outcome.status === turn.status && isTerminationReason(outcome.terminationReason)
    ? outcome.terminationReason : undefined;
  // Check the stored grade, never synthesize one for legacy or pending turns.
  const evidence = outcome?.completionEvidence;
  const validEvidence = evidence === undefined || (evidence !== null && Number.isSafeInteger(evidence.totalSteps)
    && Number.isSafeInteger(evidence.passedSteps) && evidence.passedSteps >= 0 && evidence.passedSteps <= evidence.totalSteps);
  const grade = reason && outcome && (reason !== "model_stopped" || validEvidence)
    && outcome.grade === gradeCompletion(reason, evidence) ? outcome.grade : undefined;
  return [new Date(turn.startedAt).toISOString(), turn.status, grade ?? "not recorded", reason ?? "not recorded", turn.id].join(" | ");
}

/** Only turn metadata: even a user-role message can contain model-only Web
 * references. A fork's inherited transcript is not work done on the fork. */
export async function chatTurns(session: Pick<Session, "id">, deps: { store: Pick<SessionStore, "listTurns"> }): Promise<string[]> {
  const turns = (await deps.store.listTurns(session.id)).filter(turn => turn.sessionId === session.id);
  if (!turns.length) return ["turns: no turns in this session"];
  if (turns.some(turn => typeof turn.id !== "string" || !/^turn_[A-Za-z0-9_-]{1,64}$/u.test(turn.id)
    || !statuses.has(turn.status) || !Number.isSafeInteger(turn.startedAt) || turn.startedAt < 0 || !Number.isFinite(new Date(turn.startedAt).getTime()))) {
    return ["turns unavailable: invalid turn metadata"];
  }
  // Store order differs for equal timestamps. Make the boundary deterministic.
  turns.sort((a, b) => b.startedAt - a.startedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const recent = turns.slice(0, LIMIT);
  return [
    `turns: ${recent.length} of ${turns.length} (newest first by start time)`,
    "started (UTC) | status | outcome grade | termination | turn ID",
    ...recent.map(row),
  ];
}

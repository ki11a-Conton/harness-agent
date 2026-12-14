import type { EventStore, Session, SessionStore } from "@ar/contracts";

const unavailable = "reply: no final answer for the latest turn";

/** Preserve code indentation and emoji sequences, not terminal commands. */
function display(text: string): string {
  return text.replaceAll("\r\n", "\n").replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu,
    ch => ch === "\n" || ch === "\t" ? ch : `\\u{${ch.codePointAt(0)!.toString(16)}}`);
}

/** The journal attests finality; only the matching stored message is displayed.
 * Never search backwards for an older success, even within the same turn. */
export async function chatReply(session: Pick<Session, "id">, deps: {
  store: Pick<SessionStore, "listTurns" | "listMessagesByTurn">;
  events: Pick<EventStore, "list">;
}): Promise<string> {
  const turn = (await deps.store.listTurns(session.id)).at(-1);
  if (!turn) return "reply: no turns in this session";
  const outcome = turn.terminalOutcome;
  // A length-limited stream can be "completed" with reason context_limit.
  if (turn.sessionId !== session.id || turn.status !== "completed" || outcome?.version !== 1 || outcome.status !== "completed"
    || (outcome.terminationReason !== "model_stopped" && outcome.terminationReason !== "verified_complete")) return unavailable;

  const journal = await deps.events.list(session.id);
  // listTurns uses wall-clock time. Don't present a stale answer if the
  // append order disagrees (clock rollback, missing turn or missing events).
  const latest = journal.findLast(event => event.sessionId === session.id && event.type === "turn.started");
  if (latest?.turnId !== turn.id) return unavailable;
  const events = journal.filter(event => event.sessionId === session.id && event.turnId === turn.id);
  const terminal = events.findLast(event => event.type === "turn.completed" || event.type === "turn.failed" || event.type === "turn.cancelled");
  if (terminal?.type !== "turn.completed" || terminal.id !== outcome.eventId || terminal.payload.status !== "completed"
    || terminal.payload.terminationReason !== outcome.terminationReason) return unavailable;

  // A stop followed by failed verification may have final=true too. Take
  // the last model outcome first, then decide whether that one is usable.
  const final = events.findLast(event => event.type.startsWith("model.") || event.type === "verification.failed");
  if (final?.type !== "model.completed" || final.sequence >= terminal.sequence || final.payload.purpose !== undefined
    || final.payload.final !== true || final.payload.finishReason !== "stop" || final.payload.toolCalls !== 0) return unavailable;
  const call = events.findLast(event => event.type === "model.started");
  if (!call || call.sequence >= final.sequence || call.payload.purpose !== undefined
    || typeof call.payload.callId !== "string" || call.payload.callId !== final.payload.callId) return unavailable;
  if (outcome.terminationReason === "verified_complete") {
    const check = events.findLast(event => event.type === "verification.completed");
    if (check?.payload.passed !== true || check.sequence <= final.sequence || check.sequence >= terminal.sequence) return unavailable;
  }

  const messages = await deps.store.listMessagesByTurn(session.id, turn.id);
  // The verifier may append synthetic assistant/exec and tool records AFTER
  // the answer. Unlike those records, model responses carry provenance.
  const answer = messages.findLast(message => message.role !== "tool"
    && !(message.role === "assistant" && message.model === undefined && message.content === "" && message.toolCalls?.length));
  if (answer?.role !== "assistant" || !answer.model || answer.sessionId !== session.id || answer.turnId !== turn.id || answer.incomplete !== undefined
    || answer.toolCalls !== undefined || answer.toolCallId !== undefined || answer.contextCheckpoint !== undefined
    || typeof answer.content !== "string" || !answer.content.trim() || answer.content !== final.payload.text) return unavailable;
  return `reply:\n${display(answer.content)}`;
}

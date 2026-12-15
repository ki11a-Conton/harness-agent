import type { AgentEvent, EventStore, SessionId, SessionStore, Turn } from "@ar/contracts";

export interface ReceiptDeps {
  store: Pick<SessionStore, "listTurns">;
  events: Pick<EventStore, "list">;
}

/** Select the last admitted turn that has settled, together with its own journal. */
export async function latestReceipt(sessionId: SessionId, deps: ReceiptDeps): Promise<{ turn: Turn; events: AgentEvent[] } | undefined> {
  const settled = (await deps.store.listTurns(sessionId)).filter(row => row.sessionId === sessionId
    && (row.status === "completed" || row.status === "failed" || row.status === "cancelled"));
  const fallback = settled.at(-1);
  if (!fallback) return undefined;
  const journal = await deps.events.list(sessionId);

  // Durable stores sort by startedAt, which can tie or move backwards.
  // Use the journal's admission order, not terminal events that recovery can
  // publish late. Keep store order if legacy history lacks any of the starts.
  const unseen = new Map(settled.map(row => [row.id, row]));
  let turn = fallback;
  for (const event of journal) {
    if (event.sessionId !== sessionId || event.type !== "turn.started" || !event.turnId) continue;
    const row = unseen.get(event.turnId);
    if (!row) continue;
    unseen.delete(row.id);
    if (!unseen.size) { turn = row; break; }
  }
  return { turn, events: journal.filter(event => event.sessionId === sessionId && event.turnId === turn.id) };
}

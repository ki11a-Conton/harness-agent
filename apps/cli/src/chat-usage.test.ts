import { expect, it } from "vitest";
import { newAgentId, newEventId, newSessionId, newTurnId, type AgentEvent, type Session, type Turn } from "@ar/contracts";
import { chatChanges } from "./chat-changes.js";
import { chatUsage } from "./chat-usage.js";

const session: Session = { id: newSessionId(), agentId: newAgentId(), cwd: ".", status: "active",
  model: { providerId: "fixture", modelId: "fixture" }, createdAt: 0, updatedAt: 0 };
// Reproduce the valid UUID prefix observed in CI. Its four-digit sequence
// matches the excluded earlier turn's usage count by coincidence.
const turn: Turn = { id: "turn_0b9999aa-5a32-4315-ab05-0d574fcb6e31" as Turn["id"], sessionId: session.id, input: { sessionId: session.id, text: "private prompt" },
  startedAt: 2, status: "failed" };
const earlier: Turn = { ...turn, id: newTurnId(), startedAt: 1, status: "completed" };
const pending: Turn = { ...turn, id: newTurnId(), startedAt: 3, status: "waiting_for_user" };
const event = (type: AgentEvent["type"], payload: AgentEvent["payload"], turnId = turn.id): AgentEvent => ({
  type, payload, sessionId: session.id, turnId, sequence: 0, id: newEventId(), timestamp: 3,
});
const started = (callId: string) => event("model.started", { callId });
const completed = (callId: string, usage: Record<string, unknown>) => event("model.completed", { callId, usage, text: "private reply" });
const deps = (events: AgentEvent[], turns = [earlier, turn, pending]) => ({
  store: { listTurns: async () => turns }, events: { list: async () => events },
});

it("counts each correlated attempt once, only from the latest settled turn", async () => {
  const measured = { source: "measured", inputTokens: 200, outputTokens: 20, cacheReadTokens: 60, cacheCreationTokens: 30 };
  const lines = await chatUsage(session, deps([
    event("model.completed", { callId: "before", usage: { ...measured, inputTokens: 9999 } }, earlier.id),
    event("model.completed", { callId: "during", usage: measured }, pending.id),
    { ...completed("other", measured), sessionId: newSessionId() },
    started("a"), event("model.delta", { callId: "a", usage: measured }), completed("a", measured), completed("a", measured),
    started("b"), completed("b", { source: "measured", inputTokens: 80, outputTokens: 0, cacheReadTokens: 0 }),
    started("c"), event("model.failed", { callId: "c", usage: measured }),
    completed("d", { source: "estimated", inputTokens: 1000, outputTokens: 1000 }),
    event("model.completed", { usage: measured }),
  ]));
  expect(lines).toEqual([
    `usage: ${turn.id} (failed)`, "journal model attempts: 4", "uncorrelated model start/completion records omitted: 1",
    "input tokens (includes cache): 280 (2/4 correlated attempts measured)",
    "output tokens: 20 (2/4 correlated attempts measured)",
    "cache read tokens (input subset): 60 (2/4 correlated attempts measured)",
    "cache write tokens (input subset): 30 (1/4 correlated attempts measured)",
    "Measured journal records only. Missing counts are not zero; not billing or account quota.",
  ]);
  expect(lines.join("\n")).not.toMatch(/private/u);
  // The exact header asserted above may legitimately include the digits 9999.
  // Keep checking every receipt body line for the excluded earlier count.
  expect(lines.slice(1).join("\n")).not.toMatch(/9999/u);
});

it("keeps missing/invalid counts and conflicting duplicate completions out of the totals", async () => {
  const lines = await chatUsage(session, deps([
    completed("a", { source: "measured", inputTokens: 40, outputTokens: -7, cacheReadTokens: 39, cacheCreationTokens: 2 }),
    completed("b", { source: "measured", outputTokens: Number.MAX_SAFE_INTEGER }),
    completed("c", { source: "measured", inputTokens: 111, outputTokens: 111 }),
    completed("c", { source: "measured", inputTokens: 112, outputTokens: 112 }),
    completed("d", { source: "measured", outputTokens: Number.MAX_SAFE_INTEGER, cacheReadTokens: 1 }),
    completed("e", { inputTokens: 1 }),
    completed("f", { source: "measured", inputTokens: 10, outputTokens: 0, cacheReadTokens: 5, cacheUsageIssue: "conflict" }),
  ]));
  expect(lines).toContain("input tokens (includes cache): 50 (2/6 correlated attempts measured)");
  expect(lines).toContain("output tokens: 18014398509481982 (3/6 correlated attempts measured)");
  expect(lines).toContain("cache read tokens (input subset): not reported (0/6 correlated attempts measured)");
  expect(lines).toContain("cache write tokens (input subset): not reported (0/6 correlated attempts measured)");
  expect(await chatUsage(session, deps([], [pending]))).toEqual(["usage: no settled turn in this session"]);
});

it.each([
  ["clock rollback", 10, "failed"],
  ["equal timestamps", 2, "cancelled"],
] as const)("keeps /usage and /changes on the last settled turn across %s", async (_, previousStart, status) => {
  const previous = { ...earlier, startedAt: previousStart };
  const latest = { ...turn, status };
  const running: Turn = { ...turn, id: newTurnId(), startedAt: 12, status: "running" };
  const events = [
    event("turn.started", {}, previous.id),
    event("model.completed", { callId: "old", usage: { source: "measured", inputTokens: 20 } }, previous.id),
    event("verification.completed", { passed: true }, previous.id),
    event("turn.started", {}, latest.id),
    completed("current", { source: "measured", inputTokens: 200 }),
    event(status === "cancelled" ? "turn.cancelled" : "turn.failed",
      { status, terminationReason: status === "cancelled" ? "cancelled" : "model_error" }, latest.id),
    // An older terminal outbox may be published later. Neither it nor an
    // unfinished turn can move the receipt off the latest settled turn.
    event("turn.completed", { status: "completed" }, previous.id),
    event("turn.started", {}, pending.id),
    event("turn.started", {}, running.id),
    { ...event("turn.started", {}, previous.id), sessionId: newSessionId() },
  ].map((record, sequence) => ({ ...record, sequence }));
  const history = deps(events, [latest, previous, pending, running].sort((a, b) => a.startedAt - b.startedAt));
  const usage = await chatUsage(session, history);
  const changes = await chatChanges(session, history);
  expect.soft(usage[0]).toBe(`usage: ${latest.id} (${status})`);
  expect.soft(usage).toContain("input tokens (includes cache): 200 (1/1 correlated attempts measured)");
  expect.soft(changes[0]).toBe(`changes: ${latest.id} (${status})`);
  expect.soft(changes).toContain("verification: not recorded");
});

it("does not prefer an old recorded start to a later settled turn missing a start event", async () => {
  const history = deps([event("turn.started", {}, earlier.id)]);
  expect((await chatUsage(session, history))[0]).toBe(`usage: ${turn.id} (failed)`);
  expect((await chatChanges(session, history))[0]).toBe(`changes: ${turn.id} (failed)`);
});

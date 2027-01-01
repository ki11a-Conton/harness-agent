import { appendFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { newAskId, newPromptId, newSessionId, newTurnId, type AskUserRequest, type InboxStore } from "@ar/contracts";
import { JSONLAskUserStore, JSONLInboxStore, MemInboxStore, SessionInbox } from "@ar/session";
import { SqliteRuntimeStore } from "@ar/store";

let dataDir: string;
const connections: SqliteRuntimeStore[] = [];
beforeEach(async () => { dataDir = await mkdtemp(join(tmpdir(), "queue-life-")); });
afterEach(async () => {
  for (const store of connections.splice(0)) store.close();
  await rm(dataDir, { recursive: true, force: true });
});

function db() {
  const connection = new SqliteRuntimeStore({ dataDir });
  connections.push(connection);
  return connection;
}

describe.each(["memory", "jsonl", "sqlite"])("%s followups", backend => {
  function clients(): [InboxStore, InboxStore] {
    if (backend === "sqlite") return [db(), db()];
    if (backend === "jsonl") return [new JSONLInboxStore({ dataDir }), new JSONLInboxStore({ dataDir })];
    const store = new MemInboxStore();
    return [store, store];
  }

  it("claims each followup once across concurrent drains and skips steers", async () => {
    const session = newSessionId();
    const [first, second] = clients();
    const a = new SessionInbox(first), b = new SessionInbox(second);
    const steer = await a.admit(session, "steer", "steer");
    const one = await a.admit(session, "first", "followup", () => 40);
    const two = await a.admit(session, "second", "followup", () => 10);
    const claims = await Promise.all([a.nextFollowup(session), b.nextFollowup(session), a.nextFollowup(session)]);
    expect(claims.map(p => p?.id)).toEqual([one.id, two.id, undefined]);
    expect(claims.slice(0, 2).map(p => p?.status)).toEqual(["promoted", "promoted"]);
    expect(await second.listPending(session)).toEqual([steer]);
  });

  it("keeps consumption terminal even after delayed retries of promotion and binding", async () => {
    const session = newSessionId(), turn = newTurnId();
    const [store, observer] = clients();
    const prompt = await new SessionInbox(store).admit(session, "once");
    await store.bindPromotion(prompt.id, turn);
    await store.markConsumed(prompt.id);
    const snapshot = await store.listAll(session);
    await store.markPromoted(prompt.id);
    await store.bindPromotion(prompt.id, turn);
    expect(await store.listRecoverable(session)).toEqual([]);
    await expect(store.bindPromotion(prompt.id, newTurnId())).rejects.toMatchObject({ code: "PROMOTION_CONFLICT" });
    await store.markConsumed(prompt.id);
    expect(await observer.listAll(session)).toEqual(snapshot);
    await expect(store.admit(prompt)).rejects.toThrow();
  });

  it("does not rewrite historical timestamps on replay", async () => {
    const sessionId = newSessionId(), turn = newTurnId();
    const [store] = clients();
    const prompt = { id: newPromptId(), sessionId, text: "seed", admittedAt: 1, kind: "followup" as const,
      status: "promoted" as const, promotedAt: 5, promotedTurnId: turn };
    await store.admit(prompt);
    await store.bindPromotion(prompt.id, turn);
    await store.markPromoted(prompt.id);
    expect((await store.listAll(sessionId))[0]?.promotedAt).toBe(5);
  });

  it("does not change the original consumption time on retry", async () => {
    const sessionId = newSessionId(), id = newPromptId();
    const [store] = clients();
    await store.admit({ id, sessionId, text: "done", admittedAt: 1, kind: "steer",
      status: "consumed", promotedAt: 2, consumedAt: 3 });
    await store.markConsumed(id);
    expect((await store.listAll(sessionId))[0]?.consumedAt).toBe(3);
  });

  it("reports missing durable state instead of acknowledging a lost promotion or consumption", async () => {
    const [store] = clients(), missing = newPromptId();
    await expect(store.bindPromotion(missing, newTurnId())).rejects.toMatchObject({ code: "UNKNOWN_PROMPT" });
    await expect(store.markPromoted(missing)).rejects.toMatchObject({ code: "UNKNOWN_PROMPT" });
    await expect(store.markConsumed(missing)).rejects.toMatchObject({ code: "UNKNOWN_PROMPT" });
    const session = newSessionId();
    const prompt = await new SessionInbox(store).admit(session, "after rollback");
    await store.markPromoted(prompt.id);
    expect((await store.listAll(session))[0]?.status).toBe("promoted");
  });

  it("isolates public prompts and prevents duplicate ids even across sessions", async () => {
    const session = newSessionId();
    const [store] = clients();
    const row = await new SessionInbox(store).admit(session, "original");
    const snapshot = { ...row };
    row.text = "changed";
    (await store.listAll(session))[0]!.status = "consumed";
    (await store.listRecoverable(session))[0]!.text = "changed again";
    expect(await store.listPending(session)).toEqual([snapshot]);
    await expect(store.admit({ ...snapshot, sessionId: newSessionId() })).rejects.toThrow();
  });
});

function question(): AskUserRequest {
  return { id: newAskId(), sessionId: newSessionId(), reason: "missing_critical_input",
    status: "pending", createdAt: 1, question: "which?", options: ["a", "b"] };
}

describe.each(["jsonl", "sqlite"])("%s questions", backend => {
  const open = () => backend === "sqlite" ? db().askUser : new JSONLAskUserStore({ dataDir });

  it("rejects a reply for a different request without closing this question", async () => {
    const q = question(), store = open();
    await store.create(q);
    await expect(store.markAnswered(q.id, { requestId: newAskId(), text: "a", answeredAt: 2 })).rejects.toThrow();
    expect(await open().get(q.id)).toEqual(q);
  });

  it("keeps the original reply and timestamp after a late withdrawal from another client", async () => {
    const q = question(), first = open(), second = open();
    await first.create(q);
    await second.get(q.id);
    await first.markAnswered(q.id, { requestId: q.id, text: "a", answeredAt: 42 });
    await second.markWithdrawn(q.id);
    expect(await open().get(q.id)).toEqual({ ...q, status: "answered", answerText: "a", answeredAt: 42 });
  });

  it("does not reopen a withdrawn question by replaying create", async () => {
    const q = question(), store = open();
    await store.create(q);
    await store.markWithdrawn(q.id);
    await expect(open().create(q)).rejects.toThrow();
    expect((await open().get(q.id))?.status).toBe("withdrawn");
  });

  it("persists the submitted reply time and text without substitutions", async () => {
    const q = question(), store = open();
    await store.create(q);
    const reply = { requestId: q.id, text: "a", answeredAt: 12 };
    const commit = store.markAnswered(q.id, reply);
    reply.text = "changed";
    await commit;
    expect(await open().get(q.id)).toEqual({ ...q, status: "answered", answerText: "a", answeredAt: 12 });
  });

  it("snapshots the request and options before awaiting a write and on each read", async () => {
    const q = question(), store = open();
    const original = structuredClone(q);
    const commit = store.create(q);
    (q.options as string[])[0] = "changed";
    await commit;
    (await store.get(q.id))!.question = "changed";
    (await store.listPending(q.sessionId))[0]!.status = "withdrawn";
    expect(await store.get(q.id)).toEqual(original);
    expect(await open().get(q.id)).toEqual(original);
  });
});

it("does not drop other clients' commits after both JSONL queues have been read", async () => {
  const a = new JSONLInboxStore({ dataDir }), b = new JSONLInboxStore({ dataDir });
  const session = newSessionId();
  await Promise.all([a.listAll(session), b.listAll(session)]);
  const rows = await Promise.all([new SessionInbox(a).admit(session, "a"), new SessionInbox(b).admit(session, "b")]);
  expect(await new JSONLInboxStore({ dataDir }).listAll(session)).toEqual(rows);
  expect(await a.listAll(session)).toEqual(rows);
});

it.each(["inbox", "ask-users"])("retains unreadable and future %s records while updating valid rows", async name => {
  const path = join(dataDir, name + ".jsonl");
  const raw = Buffer.concat([Buffer.from('{"schemaVersion":1}\r\n{"schemaVersion":2}\n'), Buffer.from([255, 10])]);
  await appendFile(path, raw);
  if (name === "inbox") {
    const store = new JSONLInboxStore({ dataDir });
    const p = await new SessionInbox(store).admit(newSessionId(), "valid");
    await store.markPromoted(p.id);
    expect(await store.listPending(p.sessionId)).toEqual([]);
  } else {
    const q = question(), store = new JSONLAskUserStore({ dataDir });
    await store.create(q);
    await store.markWithdrawn(q.id);
    expect((await store.get(q.id))?.status).toBe("withdrawn");
  }
  expect((await readFile(path)).subarray(0, raw.length).equals(raw)).toBe(true);
});

it("serializes SessionInbox drains for an adapter without an atomic claim method", async () => {
  const store = new MemInboxStore();
  const legacy: InboxStore = {
    admit: p => store.admit(p), listPending: id => store.listPending(id),
    listRecoverable: id => store.listRecoverable(id), listAll: id => store.listAll(id),
    markPromoted: id => store.markPromoted(id), bindPromotion: (id, turn) => store.bindPromotion(id, turn),
    markConsumed: id => store.markConsumed(id),
  };
  const a = new SessionInbox(legacy), b = new SessionInbox(legacy), session = newSessionId();
  const p = await a.admit(session, "first");
  expect(await Promise.all([a.nextFollowup(session), b.nextFollowup(session)]))
    .toEqual([expect.objectContaining({ id: p.id, status: "promoted" }), undefined]);
});

it("preserves legacy formatting and supplies a missing final LF when appending another question", async () => {
  const old = question(), next = question();
  const original = JSON.stringify({ schemaVersion: 1, source: "legacy", ask: old });
  const file = join(dataDir, "ask-users.jsonl");
  await appendFile(file, original);
  const store = new JSONLAskUserStore({ dataDir });
  await store.create(next);
  expect((await readFile(file, "utf8")).startsWith(original + "\n")).toBe(true);
  const reopened = new JSONLAskUserStore({ dataDir });
  expect(await reopened.get(old.id)).toEqual(old);
  expect(await reopened.get(next.id)).toEqual(next);
});

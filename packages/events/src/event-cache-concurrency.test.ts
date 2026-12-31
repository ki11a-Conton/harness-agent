import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeEvent, newSessionId } from "@ar/contracts";
import { appendDurable } from "@ar/store-integrity";
import { JSONLEventStore } from "./event-store.js";

vi.mock("@ar/store-integrity", { spy: true });

let dataDir: string;
beforeEach(async () => { dataDir = await mkdtemp(join(tmpdir(), "event-cache-")); });
afterEach(async () => {
  vi.mocked(appendDurable).mockRestore();
  await rm(dataDir, { recursive: true, force: true });
});

it("shares the initial disk read across concurrent readers and the next writer", async () => {
  const sessionId = newSessionId();
  await new JSONLEventStore({ dataDir }).append({ ...makeEvent(), sessionId });
  const store = new JSONLEventStore({ dataDir });
  const reference = new JSONLEventStore({ dataDir });
  await reference.list(sessionId);
  await Promise.all([
    store.list(sessionId), store.nextSequence(sessionId), store.list(sessionId),
    store.append({ ...makeEvent(), sessionId }),
  ]);
  expect(store.debugStats().linesRead).toBe(reference.debugStats().linesRead);
  expect((await store.list(sessionId)).map(event => event.sequence)).toEqual([0, 1]);
});

it.each(["session", "all"])("preserves the committed sequence when the %s cache is cleared during append", async scope => {
  const sessionId = newSessionId();
  const store = new JSONLEventStore({ dataDir });
  await store.append({ ...makeEvent(), sessionId });
  let signalEntered!: () => void;
  let resumeWrite!: () => void;
  const entered = new Promise<void>(resolve => { signalEntered = resolve; });
  const gate = new Promise<void>(resolve => { resumeWrite = resolve; });
  const actual = await vi.importActual<typeof import("@ar/store-integrity")>("@ar/store-integrity");
  vi.mocked(appendDurable).mockImplementationOnce(async (file, line) => {
    signalEntered();
    await gate;
    await actual.appendDurable(file, line);
  });
  const writing = store.append({ ...makeEvent(), sessionId });
  try {
    await entered;
    store.clearCache(scope === "session" ? sessionId : undefined);
    expect(await store.nextSequence(sessionId)).toBe(1);
  } finally {
    resumeWrite();
    await writing;
  }
  const last = await store.append({ ...makeEvent(), sessionId });
  expect(last.sequence).toBe(2);
  const reopened = await new JSONLEventStore({ dataDir }).list(sessionId);
  expect(reopened.map(event => event.sequence)).toEqual([0, 1, 2]);
  expect(await store.list(sessionId)).toEqual(reopened);
});

it("can read a repaired journal after a shared cold read fails", async () => {
  const sessionId = newSessionId();
  const store = new JSONLEventStore({ dataDir });
  const file = join(dataDir, sessionId + ".jsonl");
  await writeFile(file, "invalid json\n");
  const failed = await Promise.allSettled([store.list(sessionId), store.nextSequence(sessionId)]);
  expect(failed.map(result => result.status)).toEqual(["rejected", "rejected"]);
  await writeFile(file, "");
  expect(await store.nextSequence(sessionId)).toBe(0);
  expect((await store.append({ ...makeEvent(), sessionId })).sequence).toBe(0);
});

it.each([false, true])("resynchronizes after an append error (bytes written: %s)", async wroteBytes => {
  const sessionId = newSessionId();
  const store = new JSONLEventStore({ dataDir });
  await store.append({ ...makeEvent(), sessionId });
  const attempted = { ...makeEvent(), sessionId };
  const actual = await vi.importActual<typeof import("@ar/store-integrity")>("@ar/store-integrity");
  vi.mocked(appendDurable).mockImplementationOnce(async (file, line) => {
    if (wroteBytes) await actual.appendDurable(file, line);
    throw new Error("append failed");
  });
  await expect(store.append(attempted)).rejects.toThrow("append failed");
  if (wroteBytes) await expect(store.append(attempted)).rejects.toThrow("duplicate event id");
  else expect((await store.append(attempted)).sequence).toBe(1);
  expect((await store.append({ ...makeEvent(), sessionId })).sequence).toBe(2);
  const replay = await new JSONLEventStore({ dataDir }).list(sessionId);
  expect(replay.map(event => event.sequence)).toEqual([0, 1, 2]);
  expect(replay.filter(event => event.id === attempted.id)).toHaveLength(1);
});

describe("event journal ownership", () => {
  it.each(["append", "list", "stream"])("keeps sequence and nested payload private after %s", async api => {
    const store = new JSONLEventStore({ dataDir }), sessionId = newSessionId();
    const first = await store.append({ ...makeEvent(), sessionId, payload: { nested: { label: "original" } } });
    const returned = api === "append" ? first : api === "list" ? (await store.list(sessionId))[0]!
      : (await store.stream(sessionId)[Symbol.asyncIterator]().next()).value!;
    Object.assign(returned, { sequence: 98 });
    Object.assign(returned.payload.nested as object, { label: "edited view" });
    const second = await store.append({ ...makeEvent(), sessionId });
    expect(second.sequence).toBe(1);
    const current = await store.list(sessionId);
    expect(current[0]?.payload).toEqual({ nested: { label: "original" } });
    expect(current).toEqual(await new JSONLEventStore({ dataDir }).list(sessionId));
  });

  it("serializes the payload at submission and replays the same JSON from cache and disk", async () => {
    const sessionId = newSessionId(), store = new JSONLEventStore({ dataDir });
    const nested = { value: "original", extra: undefined };
    const pending = store.append({ ...makeEvent(), sessionId, payload: { nested } });
    nested.value = "later";
    const result = await pending;
    expect(result.payload).toStrictEqual({ nested: { value: "original" } });
    expect(await store.list(sessionId)).toStrictEqual(await new JSONLEventStore({ dataDir }).list(sessionId));
  });

  it("appends after a complete final record without a newline and reloads both events", async () => {
    const sessionId = newSessionId(), file = join(dataDir, sessionId + ".jsonl");
    const first = await new JSONLEventStore({ dataDir }).append({ ...makeEvent(), sessionId });
    await writeFile(file, (await readFile(file)).subarray(0, -1));
    const second = await new JSONLEventStore({ dataDir }).append({ ...makeEvent(), sessionId });
    expect(await new JSONLEventStore({ dataDir }).list(sessionId)).toEqual([first, second]);
  });

  it("rejects malformed UTF-8 in an otherwise valid event", async () => {
    const sessionId = newSessionId(), file = join(dataDir, sessionId + ".jsonl");
    await new JSONLEventStore({ dataDir }).append({ ...makeEvent(), sessionId, payload: { value: "fixture" } });
    const bytes = await readFile(file);
    bytes[bytes.indexOf("fixture")] = 0xff;
    await writeFile(file, bytes);
    await expect(new JSONLEventStore({ dataDir }).list(sessionId)).rejects.toThrow(/corrupt event file/);
  });
});

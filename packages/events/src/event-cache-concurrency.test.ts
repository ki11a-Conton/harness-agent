import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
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

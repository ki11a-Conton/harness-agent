import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildCheckpoint, newAgentId, newCheckpointId, newEventId, newMessageId,
  newSessionId, newToolCallId, newWorkingState, type CheckpointData, type SessionId,
} from "@ar/contracts";
import { DurableCheckpointStore } from "@ar/checkpoint";
import { SqliteRuntimeStore } from "@ar/store";

let dataDir: string, sessionId: SessionId, db: DatabaseSync, runtime: SqliteRuntimeStore;
beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "checkpoint-recovery-"));
  sessionId = newSessionId();
  db = new DatabaseSync(join(dataDir, "runtime.db"));
  runtime = new SqliteRuntimeStore({ db });
});
afterEach(async () => {
  runtime.close();
  await rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
});

function checkpoint(sequence: number, owner = sessionId): CheckpointData {
  return buildCheckpoint({
    checkpointId: newCheckpointId(), sessionId: owner, schemaVersion: 1, agentId: newAgentId(),
    createdAt: sequence + 1, reason: "periodic", phase: "observing", iteration: sequence + 1,
    lastEventSequence: sequence, state: newWorkingState("saved"), toolLedger: [], childSessions: [],
    effectiveAgentConfigRef: "cfg", contextRefs: [], budgetUsage: { maxTokens: 100, usedTokens: 40 },
  });
}

describe.each(["json", "sqlite"])("%s checkpoint recovery", backend => {
  const store = () => backend === "sqlite" ? runtime.checkpoints : new DurableCheckpointStore({ dataDir });

  it("commits the submitted snapshot even when the caller reuses the working state immediately", async () => {
    const record = checkpoint(1), original = structuredClone(record);
    const saved = store().save(record);
    record.state.goal = "later";
    record.budgetUsage!.usedTokens = 80;
    await saved;
    expect(await store().loadLatest(sessionId)).toEqual(original);
    expect(await store().list(sessionId)).toEqual([original]);
  });

  it.each(["checksum", "version"])("rejects invalid %s before displacing the last good save", async mode => {
    const good = checkpoint(1), bad = checkpoint(2);
    await store().save(good);
    if (mode === "checksum") bad.state.goal = "changed";
    else Object.assign(bad, { schemaVersion: 99 });
    await expect(store().save(bad)).rejects.toThrow();
    expect(await store().loadLatest(sessionId)).toEqual(good);
    expect(await store().list(sessionId)).toEqual([good]);
  });

  it.each(["truncated", "version", "checksum", "other session", "other id"])(
    "recovers the prior snapshot when the newest record is %s", async mode => {
      const good = checkpoint(1), bad = checkpoint(2);
      await store().save(good);
      await store().save(bad);
      const raw = mode === "truncated" ? '{"state":' : JSON.stringify(
        mode === "version" ? { ...bad, schemaVersion: 42 } :
        mode === "checksum" ? { ...bad, iteration: 99 } :
        mode === "other session" ? checkpoint(3, newSessionId()) : checkpoint(3),
      );
      if (backend === "sqlite") {
        db.prepare("UPDATE checkpoints SET doc=? WHERE checkpoint_id=?").run(raw, bad.checkpointId);
      } else {
        const dir = join(dataDir, "checkpoints", sessionId);
        await writeFile(join(dir, bad.checkpointId + ".json"), raw);
        // The pointer holds a full snapshot. A mismatched record filename must
        // be rejected during fallback, even if the embedded snapshot is valid.
        await writeFile(join(dir, "latest.json"), mode === "other id" ? "{" : raw);
      }
      expect(await store().loadLatest(sessionId)).toEqual(good);
      expect(await store().list(sessionId)).toEqual([good]);
    });
});

it("preserves an existing JSON checkpoint if a second save with the same id differs", async () => {
  const store = new DurableCheckpointStore({ dataDir }), original = checkpoint(1);
  await store.save(original);
  const { checksum: _, ...next } = checkpoint(2);
  const replacement = buildCheckpoint({ ...next, checkpointId: original.checkpointId });
  await expect(store.save(replacement)).rejects.toThrow();
  expect(await store.list(sessionId)).toEqual([original]);
  expect(await store.loadLatest(sessionId)).toEqual(original);
});

it("skips an invalid UTF-8 latest pointer even when decoding would produce a matching replacement character", async () => {
  const store = new DurableCheckpointStore({ dataDir }), good = checkpoint(1);
  await store.save(good);
  const { checksum: _, ...rest } = checkpoint(2);
  const later = buildCheckpoint({ ...rest, reason: "bad�" });
  const path = join(dataDir, "checkpoints", sessionId, "latest.json");
  const raw = Buffer.from(JSON.stringify(later)), pos = raw.indexOf("�");
  const bytes = Buffer.concat([raw.subarray(0, pos), Buffer.from([255]), raw.subarray(pos + 3)]);
  await writeFile(path, bytes);
  expect(await store.loadLatest(sessionId)).toEqual(good);
  expect(await readFile(path)).toEqual(bytes);
});

it.each(["checkpoint", "session", "event"])("rolls back a tool outcome on inconsistent %s", async mode => {
  const toolCallId = newToolCallId();
  const cp = checkpoint(0, mode === "session" ? newSessionId() : sessionId);
  if (mode === "checkpoint") cp.state.goal = "uncommitted";
  await expect(runtime.commitToolOutcome({
    toolMessage: { id: newMessageId(), sessionId, role: "tool", content: "ok", toolCallId, createdAt: 1 },
    outcomeEvent: { id: newEventId(), sessionId: mode === "event" ? newSessionId() : sessionId,
      timestamp: 1, type: "tool.completed", payload: { toolCallId } },
    checkpoint: cp,
  })).rejects.toThrow();
  expect(await runtime.listMessages(sessionId)).toEqual([]);
  expect(await runtime.list(sessionId)).toEqual([]);
  expect(await runtime.checkpoints.list(cp.sessionId)).toEqual([]);
});

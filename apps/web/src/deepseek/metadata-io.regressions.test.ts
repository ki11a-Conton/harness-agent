import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createHarness } from "@ar/harness";
import { ScriptedModelProvider } from "@ar/model";
import { LegacySendReceipts } from "../legacy-send-receipts.js";
import { ActivityStore } from "./activity-store.js";
import { createHostTools } from "./host-tools.js";
import { SessionMetadataStore } from "./metadata.js";
import { createWorkspaceMetadataStore, createWorkspaceService } from "./workspace.js";

// Each fault affects only the selected metadata file, after the initial
// observation. All other operations, including the restart, use the filesystem.
const fault = vi.hoisted(() => ({ path: "", mode: "" }));
vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, async open(...args: Parameters<typeof actual.open>) {
    if (String(args[0]) !== fault.path) return actual.open(...args);
    const missing = () => Object.assign(new Error("metadata temporarily unavailable"), { code: "ENOENT" });
    if (fault.mode === "open") throw missing();
    const handle = await actual.open(...args);
    const read = handle.read.bind(handle);
    let total = 0;
    vi.spyOn(handle, "read").mockImplementation((async (buffer: Buffer, offset: number, length: number, position: number | null) => {
      if (fault.mode === "read") throw missing();
      if (fault.mode === "short" && total) return { buffer, bytesRead: 0 };
      const got = await read(buffer, offset, fault.mode === "short" ? Math.min(length, 24) : length, position);
      total += got.bytesRead;
      return got;
    }) as typeof handle.read);
    return handle;
  } };
});

let root: string;
beforeEach(async () => { root = await realpath(await mkdtemp(join(tmpdir(), "metadata-io-"))); });
afterEach(async () => {
  fault.path = fault.mode = "";
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true, maxRetries: 8 });
});

it.each(["open", "read"])("preserves earlier sessions on ENOENT during %s", async mode => {
  const path = join(root, "sessions.json");
  const store = new SessionMetadataStore(path);
  const saved = await store.update("first", row => { row.title = "保留 🧪"; });
  const before = await readFile(path);
  Object.assign(fault, { path, mode });
  const change = vi.fn();
  await expect(store.update("second", change)).rejects.toThrow();
  expect(change).not.toHaveBeenCalled();
  fault.path = "";
  expect(await readFile(path)).toEqual(before);
  expect(await new SessionMetadataStore(path).read("first")).toEqual(saved);
});

it.each(["open", "read"])("does not reserve a previously accepted message again on %s failure", async mode => {
  const path = join(root, "receipts.json");
  const ledger = new LegacySendReceipts(path), from = "session-one", id = Date.now() + "." + randomUUID();
  await ledger.reserve(from, id, "accepted");
  await ledger.accept(from, id);
  const before = await readFile(path);
  Object.assign(fault, { path, mode });
  await expect(ledger.reserve(from, id, "accepted")).rejects.toThrow();
  fault.path = "";
  expect(await readFile(path)).toEqual(before);
  expect(await new LegacySendReceipts(path).reserve(from, id, "accepted")).toBe("accepted");
});

it.each(["open", "read", "short"])("does not overwrite a schedule on %s failure, even with a parseable prefix", async mode => {
  const path = join(root, "tasks.json");
  const bytes = '{"version":1,"tasks":{}}   ';
  await writeFile(path, bytes);
  Object.assign(fault, { path, mode });
  const change = vi.fn();
  await expect(new ActivityStore(path).update(change)).rejects.toThrow();
  expect(change).not.toHaveBeenCalled();
  fault.path = "";
  expect(await readFile(path, "utf8")).toBe(bytes);
  expect(await new ActivityStore(path).read()).toEqual({ version: 1, tasks: {} });
});

it("does not replace malformed UTF-8 in a saved title during an unrelated update", async () => {
  const path = join(root, "sessions.json");
  const bytes = Buffer.from(JSON.stringify({ version: 1, sessions: { first: { revision: 1, title: "kept", requests: {}, answers: {} } } }));
  bytes[bytes.indexOf("kept")] = 0xff;
  await writeFile(path, bytes);
  await expect(new SessionMetadataStore(path).update("second", () => {})).rejects.toThrow();
  expect(await readFile(path)).toEqual(bytes);
});

it.each(["open", "read"])("propagates a workspace read failure during %s through the real host", async mode => {
  const dataDir = join(root, "state"), cwd = join(root, "project");
  await Promise.all([mkdir(dataDir), mkdir(cwd)]);
  const provider = new ScriptedModelProvider([]);
  const harness = await createHarness({ cwd, dataDir, profile: "test", modelProvider: provider,
    model: { providerId: provider.id, modelId: "scripted-model" } });
  try {
    const host = { harness, cwd, dataDir, ...createHostTools(harness, cwd, dataDir) };
    createWorkspaceService(host);
    const store = createWorkspaceMetadataStore(host), signal = new AbortController().signal;
    const saved = await store.update(doc => doc.pinnedSessionIds.push("kept"), signal);
    Object.assign(fault, { path: store.path, mode });
    await expect(store.read(signal)).rejects.toThrow();
    fault.path = "";
    expect(await store.read(signal)).toEqual(saved);
  } finally { await harness.close(); }
});

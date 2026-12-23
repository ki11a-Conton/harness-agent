import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { SessionMetadataStore } from "./metadata.js";

it("rejects unreadable session rows before they can invalidate other sessions", async () => {
  const root = await mkdtemp(join(tmpdir(), "session-rows-"));
  try {
    const path = join(root, "deepseek", "session-metadata.json");
    const store = new SessionMetadataStore(path);
    const kept = await store.update("first", row => { row.title = "saved"; });
    const before = await readFile(path, "utf8");
    await expect(store.update("second", row => {
      row.displayTexts = { ["a".repeat(64)]: "x".repeat(64001) };
    }).then(() => "saved")).rejects.toThrow("Invalid session display text");
    expect(await readFile(path, "utf8")).toEqual(before);
    expect(await new SessionMetadataStore(path).read("first")).toEqual(kept);
    expect((await store.update("second", row => { row.title = "valid"; })).revision).toBe(1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("does not advance a session revision past the last safe integer", async () => {
  const store = new SessionMetadataStore();
  const saved = await store.update("s", row => { row.revision = Number.MAX_SAFE_INTEGER - 1; });
  await expect(store.update("s", row => { row.title = "would overflow"; })).rejects.toThrow("Invalid session metadata row");
  expect(await store.read("s")).toEqual(saved);
});

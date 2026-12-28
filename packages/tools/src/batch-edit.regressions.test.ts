import { promises as nativeFs } from "node:fs";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { newAgentId, newSessionId, newToolCallId, newTurnId, type ToolExecutionContext } from "@ar/contracts";
import { applyBatchReplace, MAX_BATCH_EDITS, type TextEdit } from "./edit.js";
import { editFileTool, type EditFileInput } from "./tools/edit-file.js";
import { readFileTool } from "./tools/read-file.js";
import { ToolRegistry } from "./registry.js";
import { ToolOrchestrator } from "./orchestrator.js";

const writes = vi.hoisted(() => ({ path: "", count: 0 }));
beforeEach(() => {
  const open = nativeFs.open.bind(nativeFs);
  vi.spyOn(nativeFs, "open").mockImplementation(async (...args) => {
    const handle = await open(...args);
    const write = handle.writeFile.bind(handle);
    vi.spyOn(handle, "writeFile").mockImplementation(async (...options: Parameters<typeof handle.writeFile>) => {
      if (String(args[0]) === writes.path) writes.count++;
      return write(...options);
    });
    return handle;
  });
});
const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  writes.path = ""; writes.count = 0;
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true, maxRetries: process.platform === "win32" ? 8 : 0, retryDelay: 50 });
});
const hash = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
async function fixture(content: string | Buffer = "const first = 1;\nconst second = 2;\nconst third = 3;\n") {
  const root = await realpath(await mkdtemp(join(tmpdir(), "coding-batch-"))); roots.push(root);
  const path = join(root, "code.ts"); await writeFile(path, content);
  const context: ToolExecutionContext = {
    sessionId: newSessionId(), turnId: newTurnId(), agentId: newAgentId(), cwd: root, signal: new AbortController().signal,
    permissions: { rules: [{ action: "*", resource: "*", pattern: "**/*", effect: "allow" }] },
    sandboxPolicy: { filesystem: { mode: "workspace-write", allowedPaths: [root] }, network: { mode: "deny" }, process: {} },
  };
  writes.path = path; writes.count = 0;
  return { root, path, context, content, expectedSha256: hash(content) };
}
const edits: TextEdit[] = [{ oldText: "first = 1", newText: "first = 10" }, { oldText: "second = 2", newText: "second = 20" }, { oldText: "third = 3", newText: "third = 30" }];

it("batch edit preserves BOM and mixed line endings with one real write", async () => {
  const original = "\ufeffconst first = 1;\r\n// untouched 🙂 ‘quoted’  \nconst second = 2;\nconst third = 3;";
  const f = await fixture(original);
  const result = await editFileTool.execute({ path: f.path, expectedSha256: f.expectedSha256, edits }, f.context);
  expect(result.status).toBe("success"); expect(result.output?.replacements).toBe(3); expect(writes.count).toBe(1);
  const expected = "\ufeffconst first = 10;\r\n// untouched 🙂 ‘quoted’  \nconst second = 20;\nconst third = 30;";
  expect(await readFile(f.path)).toEqual(Buffer.from(expected));
});

it("batch anchors all match the original snapshot rather than previous replacements", async () => {
  const f = await fixture("alpha beta");
  const result = await editFileTool.execute({ path: f.path, expectedSha256: f.expectedSha256, edits: [
    { oldText: "alpha", newText: "created" }, { oldText: "created", newText: "incorrect cascade" },
  ] }, f.context);
  expect(result.status).toBe("failed"); expect(result.error?.message).toContain("edits[1]");
  expect(await readFile(f.path, "utf8")).toBe("alpha beta"); expect(writes.count).toBe(0);
});

it.each([
  { name: "missing later anchor", body: "abc def", edits: [{ oldText: "abc", newText: "A" }, { oldText: "missing", newText: "B" }] },
  { name: "nested anchors", body: "abcdef", edits: [{ oldText: "abcde", newText: "A" }, { oldText: "bcd", newText: "B" }] },
  { name: "overlapping anchors", body: "abcdef", edits: [{ oldText: "abcd", newText: "A" }, { oldText: "def", newText: "B" }] },
  { name: "duplicate anchors", body: "abc def", edits: [{ oldText: "abc", newText: "A" }, { oldText: "abc", newText: "B" }] },
  { name: "repeated anchor", body: "abc abc def", edits: [{ oldText: "abc", newText: "A" }] },
  { name: "overlapping occurrences within an anchor", body: "aaa", edits: [{ oldText: "aa", newText: "B" }] },
  { name: "empty anchor", body: "abc", edits: [{ oldText: "", newText: "A" }] },
  { name: "BOM-only anchor", body: "\ufeffabc", edits: [{ oldText: "\ufeff", newText: "A" }] },
])("batch preflight makes zero writes for $name", async sample => {
  const f = await fixture(sample.body);
  const r = await editFileTool.execute({ path: f.path, expectedSha256: f.expectedSha256, edits: sample.edits }, f.context);
  expect(r.status).toBe("failed"); expect(await readFile(f.path, "utf8")).toBe(sample.body); expect(writes.count).toBe(0);
});

it.each<Partial<EditFileInput>>([{ oldText: "x" }, { newText: "x" }, { replaceAll: false }, { occurrence: 1 }, { lineStart: 1 }, { lineEnd: 1 }, { replacement: "x" }])("batch rejects legacy selection fields before writing: %j", async extra => {
  const f = await fixture();
  const r = await editFileTool.execute({ path: f.path, edits, expectedSha256: f.expectedSha256, ...extra }, f.context);
  expect(r.status).toBe("failed"); expect(r.error?.code).toBe("TOOL_SCHEMA_ERROR");
  expect(await readFile(f.path, "utf8")).toBe(f.content); expect(writes.count).toBe(0);
});

it("batch requires a read version even with compatibility profile", async () => {
  const f = await fixture(); const r = await editFileTool.execute({ path: f.path, edits, profile: "compatibility" }, f.context);
  expect(r.error?.code).toBe("TOOL_SCHEMA_ERROR"); expect(writes.count).toBe(0); expect(await readFile(f.path, "utf8")).toBe(f.content);
});
it("batch rejects a stale read without overwriting concurrent content", async () => {
  const f = await fixture(); writes.path = ""; await writeFile(f.path, "user edits retained\n"); writes.path = f.path;
  const r = await editFileTool.execute({ path: f.path, edits, expectedSha256: f.expectedSha256 }, f.context);
  expect(r.status).toBe("failed"); expect(r.error?.safeToRetry).toBe(false); expect(await readFile(f.path, "utf8")).toBe("user edits retained\n"); expect(writes.count).toBe(0);
});
it("two concurrent batches with one read version commit only one whole result", async () => {
  const f = await fixture();
  const results = await Promise.all([editFileTool.execute({ path: f.path, edits, expectedSha256: f.expectedSha256 }, f.context),
    editFileTool.execute({ path: f.path, edits: edits.map(e => ({ ...e, newText: e.newText + "0" })), expectedSha256: f.expectedSha256 }, f.context)]);
  expect(results.filter(r => r.status === "success")).toHaveLength(1); expect(results.filter(r => r.status === "failed")).toHaveLength(1); expect(writes.count).toBe(1);
  const bytes = await readFile(f.path, "utf8"); expect(["const first = 10;\nconst second = 20;\nconst third = 30;\n", "const first = 100;\nconst second = 200;\nconst third = 300;\n"]).toContain(bytes);
});
it("cancelled batch does not read or write its target", async () => {
  const f = await fixture(); const controller = new AbortController(); controller.abort();
  expect((await editFileTool.execute({ path: f.path, edits, expectedSha256: f.expectedSha256 }, { ...f.context, signal: controller.signal })).status).toBe("cancelled");
  expect(writes.count).toBe(0); expect(await readFile(f.path, "utf8")).toBe(f.content);
});
it("batch rejects invalid UTF-8 without a lossy rewrite", async () => {
  const f = await fixture(Buffer.from([0xff, 0xfe, 0x61]));
  expect((await editFileTool.execute({ path: f.path, expectedSha256: f.expectedSha256, edits }, f.context)).status).toBe("failed");
  expect(await readFile(f.path)).toEqual(f.content); expect(writes.count).toBe(0);
});
it.each(["permission", "sandbox"])("batch retains the real orchestrator %s denial boundary", async gate => {
  const f = await fixture(); const registry = new ToolRegistry(); registry.register(editFileTool);
  const orch = new ToolOrchestrator({ registry, workspaceRoot: f.root });
  const context: ToolExecutionContext = gate === "permission" ? { ...f.context, permissions: { rules: [{ action: "*", resource: "*", pattern: "**/*", effect: "deny" as const }] } }
    : { ...f.context, sandboxPolicy: { ...f.context.sandboxPolicy, filesystem: { mode: "read-only" as const } } };
  const r = await orch.execute({ id: newToolCallId(), sessionId: context.sessionId, turnId: context.turnId, agentId: context.agentId,
    call: { id: newToolCallId(), name: "edit_file", args: { path: f.path, expectedSha256: f.expectedSha256, edits } } }, context);
  expect(r.status).toBe("denied"); expect(await readFile(f.path, "utf8")).toBe(f.content); expect(writes.count).toBe(0);
});
it("batch ordering cannot change disjoint results and does not homogenize untouched lines", () => {
  const body = "\ufeffalpha\r\nunchanged\nbravo\ncharlie\r\n";
  const jobs = [{ oldText: "\ufeffalpha\n", newText: "\ufeffALPHA\nMORE\n" }, { oldText: "bravo", newText: "BRAVO\nB" }, { oldText: "charlie", newText: "" }];
  const expected = "\ufeffALPHA\r\nMORE\r\nunchanged\nBRAVO\nB\n\r\n";
  for (const order of [jobs, [...jobs].reverse(), [jobs[1]!, jobs[2]!, jobs[0]!]]) expect(applyBatchReplace(body, order)).toMatchObject({ ok: true, content: expected, count: 3 });
});
it("adjacent original anchors can swap text without cascading", () => {
  expect(applyBatchReplace("leftRIGHT", [{ oldText: "left", newText: "RIGHT" }, { oldText: "RIGHT", newText: "left" }])).toMatchObject({ ok: true, content: "RIGHTleft" });
});
it("batch does not normalize distinct Unicode source characters", () => {
  for (const [body, oldText] of [["Ａ", "A"], ["‘x’", "'x'"]]) expect(applyBatchReplace(body!, [{ oldText: oldText!, newText: "changed" }])).toMatchObject({ ok: false, content: body });
});
it("batch schemas and pure preflight share a bounded 1..64 edit contract", () => {
  for (const count of [0, MAX_BATCH_EDITS + 1]) {
    const jobs = Array.from({ length: count }, () => ({ oldText: "a", newText: "b" }));
    expect(editFileTool.inputSchema.safeParse({ path: "x", edits: jobs }).success).toBe(false); expect(applyBatchReplace("a", jobs).ok).toBe(false);
  }
  const jobs = Array.from({ length: 64 }, (_, i) => ({ oldText: `key_${i}=`, newText: `changed_${i}=` }));
  expect(applyBatchReplace(jobs.map(e => e.oldText).join("\n"), jobs)).toMatchObject({ ok: true, count: 64 });
});
it("a no-op batch never writes", async () => {
  const f = await fixture("retained"); const r = await editFileTool.execute({ path: f.path, expectedSha256: f.expectedSha256, edits: [{ oldText: "retained", newText: "retained" }] }, f.context);
  expect(r.status).toBe("failed"); expect(writes.count).toBe(0); expect(await readFile(f.path, "utf8")).toBe("retained");
});

const selectedText = { oldText: "tag", newText: "changed" };
const selectedRange = { lineStart: 1, lineEnd: 1, replacement: "changed" };

it.each([
  { ...selectedText, occurrence: 2, replaceAll: true },
  { ...selectedText, lineEnd: 2 },
  { ...selectedText, replacement: "ignored" },
  { ...selectedRange, occurrence: 2 },
  { ...selectedRange, replaceAll: true },
])("rejects conflicting edit selectors before opening the source: %j", async selectors => {
  const body = "tag tag tag\nsecond\n";
  const f = await fixture(body);
  const opens = vi.mocked(nativeFs.open);
  const result = await editFileTool.execute({ path: f.path, expectedSha256: f.expectedSha256, ...selectors }, f.context);
  expect(result.status).toBe("failed");
  expect(result.error?.code).toBe("TOOL_SCHEMA_ERROR");
  expect(opens.mock.calls.some(([path]) => path === f.path)).toBe(false);
  expect(await readFile(f.path, "utf8")).toBe(body);
});

it.each([
  { body: "\ufeff🙂aaa\r\n", anchor: "aa", first: "line 1, column 4", second: "line 1, column 5" },
  { body: "head\r\nA\r\nA\nA\nend", anchor: "A\nA", first: "line 2, column 1", second: "line 3, column 1" },
])("reports both overlapping source positions before strict or batch edits for $anchor", async ({ body, anchor, first, second }) => {
  const f = await fixture(body);
  const pair = { oldText: anchor, newText: "replacement" };
  for (const input of [{ ...pair, profile: "strict" as const }, { edits: [pair], expectedSha256: f.expectedSha256 }]) {
    const result = await editFileTool.execute({ path: f.path, ...input }, f.context);
    expect(result.status).toBe("failed");
    expect(result.error?.message).toContain(first);
    expect(result.error?.message).toContain(second);
    expect(result.evidence).toBeUndefined();
  }
  expect(writes.count).toBe(0);
  expect(await readFile(f.path, "utf8")).toBe(body);
});

it.each([
  { body: "aaa", input: { oldText: "aa", newText: "X" }, versioned: false, expected: "Xa" },
  { body: "aaa", input: { oldText: "aa", newText: "X", profile: "strict" as const }, versioned: true, expected: "Xa" },
  { body: "tag tag", input: { ...selectedText, occurrence: 2, replaceAll: false }, versioned: true, expected: "tag changed" },
  { body: "\ufeffaa aa", input: { oldText: "\ufeffaa", newText: "X", profile: "strict" as const }, versioned: false, expected: "\ufeffX aa" },
])("keeps valid selection semantics for $input on $body", async ({ body, input, versioned, expected }) => {
  const f = await fixture(body);
  const result = await editFileTool.execute({ path: f.path, ...(versioned ? { expectedSha256: f.expectedSha256 } : {}), ...input }, f.context);
  expect(result.status).toBe("success");
  expect(result.output?.sha256).toBe(hash(expected));
  expect(writes.count).toBe(1);
  expect(await readFile(f.path, "utf8")).toBe(expected);
});

it("commits repeated anchors on their selected starting lines in one authorized batch", async () => {
  const before = "\ufeffhead\r\n  return 1;\r\n  return 1;\n  return 1;\r\n";
  const expected = "\ufeffhead\r\n  return 10;\r\n  return 1;\n  return 30;\r\n";
  const f = await fixture(before);
  const registry = new ToolRegistry();
  registry.register(editFileTool);
  const orch = new ToolOrchestrator({ registry, workspaceRoot: f.root });
  const r = await orch.execute({
    id: newToolCallId(), sessionId: f.context.sessionId, turnId: f.context.turnId, agentId: f.context.agentId,
    call: { id: newToolCallId(), name: "edit_file", args: {
      path: f.path, expectedSha256: f.expectedSha256, edits: [
        { oldText: "return 1;", newText: "return 30;", startLine: 4 },
        { oldText: "return 1;", newText: "return 10;", startLine: 2 },
      ],
    } },
  }, f.context);
  expect(r.status).toBe("success");
  expect(r.output).toMatchObject({ replacements: 2, sha256: hash(expected) });
  expect(await readFile(f.path)).toEqual(Buffer.from(expected));
  expect(writes.count).toBe(1);
});

it("checks a multiline anchor's first line and renders its replacement with local EOL", () => {
  const source = "A\r\nB\r\nA\nB\n";
  const result = applyBatchReplace(source, [{ oldText: "A\nB", newText: "one\ntwo", startLine: 3 }]);
  expect(result).toMatchObject({ ok: true, content: "A\r\nB\r\none\ntwo\n", count: 1 });
});

it.each([
  { label: "ambiguous on the selected line", source: "a b\na a\n", job: { oldText: "a", newText: "X", startLine: 2 }, reason: "ambiguous at line 2, column 1 and line 2, column 3" },
  { label: "unique anchor only on another line", source: "a\nb\n", job: { oldText: "a", newText: "X", startLine: 2 }, reason: "on line 2" },
  { label: "beyond EOF", source: "a\nb", job: { oldText: "a", newText: "X", startLine: Number.MAX_SAFE_INTEGER }, reason: "outside the original snapshot" },
])("keeps the whole batch unchanged for $label", async ({ source, job, reason }) => {
  const f = await fixture(source);
  const r = await editFileTool.execute({ path: f.path, expectedSha256: f.expectedSha256, edits: [job] }, f.context);
  expect(r.status).toBe("failed");
  expect(r.error?.message).toContain(reason);
  expect(await readFile(f.path, "utf8")).toBe(source);
  expect(writes.count).toBe(0);
});

it("keeps overlap checks after starting lines disambiguate the matches", () => {
  const result = applyBatchReplace("x\ny\nx\ny\n", [
    { oldText: "x\ny", newText: "X", startLine: 3 }, { oldText: "y", newText: "Y", startLine: 4 },
  ]);
  expect(result).toMatchObject({ ok: false, error: expect.stringContaining("overlap"), content: "x\ny\nx\ny\n" });
});

it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])("rejects an invalid batch startLine %d", startLine => {
  const edits = [{ oldText: "a", newText: "b", startLine }];
  expect(editFileTool.inputSchema.safeParse({ path: "x", edits }).success).toBe(false);
  expect(applyBatchReplace("a", edits)).toMatchObject({ ok: false, content: "a" });
});

it("never uses line selection to bypass the original file hash", async () => {
  const f = await fixture("repeat\nrepeat\n");
  await writeFile(f.path, "inserted\nrepeat\nrepeat\n");
  const result = await editFileTool.execute({
    path: f.path, expectedSha256: f.expectedSha256, edits: [{ oldText: "repeat", newText: "changed", startLine: 2 }],
  }, f.context);
  expect(result.status).toBe("failed");
  expect(result.error?.message).toMatch(/stale|version/i);
  expect(writes.count).toBe(0);
  expect(await readFile(f.path, "utf8")).toBe("inserted\nrepeat\nrepeat\n");
});

it("shows both distant edits in a receipt without reporting untouched lines as changed", async () => {
  const middle = Array.from({ length: 80 }, (_, i) => "unchanged " + i);
  const original = ["fee: 1", ...middle, "tax: 2"].join("\n");
  const f = await fixture(original);
  const result = await editFileTool.execute({ path: f.path, expectedSha256: f.expectedSha256, edits: [
    { oldText: "tax: 2", newText: "tax: 4" },
    { oldText: "unchanged 40", newText: "unchanged 40" },
    { oldText: "fee: 1", newText: "fee: 3" },
  ] }, f.context);
  expect(result.status).toBe("success");
  expect(result.output?.diff).toEqual(["- fee: 1", "- tax: 2", "+ fee: 3", "+ tax: 4"]);
  expect(result.output?.sha256).toBe(hash(["fee: 3", ...middle, "tax: 4"].join("\n")));
  expect(writes.count).toBe(1);
});

it("aligns later receipt lines after a multiline edit with a BOM and mixed terminators", async () => {
  const f = await fixture("\uFEFFfirst\r\nkeep🙂\nkeep2\r\nlast");
  const result = await editFileTool.execute({ path: f.path, expectedSha256: f.expectedSha256, edits: [
    { oldText: "first", newText: "one\ntwo" }, { oldText: "last", newText: "done" },
  ] }, f.context);
  expect(result.output?.diff).toEqual(["- \uFEFFfirst\r", "- last", "+ \uFEFFone\r", "+ two\r", "+ done"]);
  expect(await readFile(f.path, "utf8")).toBe("\uFEFFone\r\ntwo\r\nkeep🙂\nkeep2\r\ndone");
});

it("shares the receipt budget across distant edits and counts only their changed lines", async () => {
  const jobs = Array.from({ length: 9 }, (_, i) => ({ oldText: "old" + i, newText: "new" + i }));
  const f = await fixture(jobs.map(edit => edit.oldText).join("\nsame\nsame\n"));
  const result = await editFileTool.execute({ path: f.path, expectedSha256: f.expectedSha256, edits: jobs }, f.context);
  expect(result.output?.diff).toEqual([
    ...jobs.slice(0, 6).map(edit => "- " + edit.oldText), "…9 line(s) removed",
    ...jobs.slice(0, 6).map(edit => "+ " + edit.newText), "…9 line(s) added",
  ]);
});

it("does not charge an intact line to a neighboring edit that removes its preceding line", async () => {
  const f = await fixture("drop\nkept\nend");
  const result = await editFileTool.execute({ path: f.path, expectedSha256: f.expectedSha256, edits: [
    { oldText: "drop\n", newText: "" }, { oldText: "end", newText: "END" },
  ] }, f.context);
  expect(result.output?.diff).toEqual(["- drop", "- end", "+ END"]);
});

it("shows each touched line once when several anchors share it", async () => {
  const f = await fixture("a=10, b=20\nkeep\nlast\n");
  const result = await editFileTool.execute({ path: f.path, expectedSha256: f.expectedSha256, edits: [
    { oldText: "20", newText: "21" }, { oldText: "10", newText: "11" }, { oldText: "last", newText: "final" },
  ] }, f.context);
  expect(result.output?.diff).toEqual(["- a=10, b=20", "- last", "+ a=11, b=21", "+ final"]);
});

it("recovers distant failed edits from one authorized reread and rejects a stale retry", async () => {
  const first = "function first() {\r\n  preserve();\r\n  return 1;\r\n}";
  const second = "function second() {\n  audit();\n  return 2;\n}";
  const content = "\ufeffhead\n" + first + "\n" + "// gap\n".repeat(100) + second + "\n";
  const f = await fixture(content);
  const path = "code.ts";
  const registry = new ToolRegistry();
  registry.register(editFileTool); registry.register(readFileTool);
  const orchestrator = new ToolOrchestrator({ registry, workspaceRoot: f.root });
  const invoke = (name: string, args: Record<string, unknown>, deny = false) => {
    const id = newToolCallId(), ctx = f.context;
    return orchestrator.execute({ id, sessionId: ctx.sessionId, turnId: ctx.turnId, agentId: ctx.agentId,
      call: { id, name, args } }, deny ? { ...ctx, permissions: { rules: [{ action: "read", resource: "file", effect: "deny" }] } } : ctx);
  };
  const edits = [
    { oldText: second.replace("audit();", "obsolete();"), newText: "unused" },
    { oldText: "head", newText: "title" },
    { oldText: first.replace("  preserve();\r\n", ""), newText: "unused" },
  ];
  const fail = await invoke("edit_file", { path, expectedSha256: f.expectedSha256, edits });
  expect(fail.status).toBe("failed");
  expect(fail.output).toBeUndefined();
  expect(fail.evidence).toBeUndefined();
  expect(writes.count).toBe(0);
  expect(await readFile(f.path, "utf8")).toBe(content);
  const message = fail.error!.message;
  expect(message).not.toMatch(/preserve|audit|obsolete|unused|return |gap/);
  expect(message).toContain("edits[0]");
  expect(message).toContain("edits[2]");
  const json = /read_file (\{.*\})/.exec(message)?.[1];
  expect(json).toBeDefined();
  const args = JSON.parse(json!);
  expect(args).toEqual({ path, versioned: true, ranges: [{ startLine: 2, endLine: 5 }, { startLine: 106, endLine: 109 }] });
  expect((await invoke("read_file", args, true)).status).toBe("denied");
  const read = await invoke("read_file", args);
  const current = read.output as { sha256: string; ranges: Array<{ content: string }> };
  expect(current.ranges.map(r => r.content)).toEqual([first, second]);
  const retry = { path, expectedSha256: current.sha256, edits: [
    edits[1], ...current.ranges.map(({ content: oldText }) => ({ oldText, newText: oldText.replace(/return \d/, "return 3") })),
  ] };
  await writeFile(f.path, content + "// later\n");
  const conflict = await invoke("edit_file", retry);
  expect(conflict.error?.message).toContain("version changed");
  expect(conflict.error?.message).not.toContain("ranges");
  expect(await readFile(f.path, "utf8")).toBe(content + "// later\n");
  const fresh = await invoke("read_file", args);
  const result = await invoke("edit_file", { ...retry, expectedSha256: (fresh.output as typeof current).sha256 });
  expect(result.status).toBe("success");
  expect(writes.count).toBe(1);
  expect(await readFile(f.path, "utf8")).toBe((content + "// later\n").replace("head", "title").replace(/return \d/g, "return 3"));
});

it("suggests a guarded replacement check on a miss without inferring presence, revealing text or bypassing read permission", async () => {
  const first = { oldText: "exports.alpha = 1;", newText: "exports.alpha = 2;" };
  const second = { oldText: "exports.beta = 1;", newText: "exports.beta = 2;" };
  const responses = [];
  for (const current of [first.newText, "// different content"]) {
    const f = await fixture(current + "\n" + second.oldText + "\n");
    const registry = new ToolRegistry();
    registry.register(editFileTool); registry.register(readFileTool);
    const tools = new ToolOrchestrator({ registry, workspaceRoot: f.root });
    const invoke = (name: string, args: Record<string, unknown>, deny = false) => {
      const id = newToolCallId(), ctx = f.context;
      return tools.execute({ id, sessionId: ctx.sessionId, turnId: ctx.turnId, agentId: ctx.agentId,
        call: { id, name, args: { path: "code.ts", ...args } } }, deny
        ? { ...ctx, permissions: { rules: [{ action: "read", resource: "file", effect: "deny" }] } } : ctx);
    };
    const failure = await invoke("edit_file", { expectedSha256: f.expectedSha256, edits: [second, first] });
    expect(failure.status).toBe("failed");
    expect(failure.evidence).toBeUndefined();
    expect(failure.output).toBeUndefined();
    expect(failure.error?.message).toContain("edits[1]");
    expect(failure.error?.message).toMatch(/read_file.*anchor.*newText/);
    expect(failure.error?.message).not.toMatch(/alpha|beta|different|offset=|[a-f0-9]{64}/);
    responses.push(failure.error!.message.replace(f.path, "code.ts"));
    const check = { anchor: first.newText, versioned: true };
    expect((await invoke("read_file", check, true)).status).toBe("denied");
    expect(writes.count).toBe(0);
    expect(await readFile(f.path, "utf8")).toBe(f.content);
    const read = await invoke("read_file", check);
    if (current !== first.newText) {
      expect(read.status).toBe("failed");
      expect(read.output).toBeUndefined();
      continue;
    }
    const page = read.output as { sha256: string; anchorStartLine: number; content: string };
    expect(page.content).toBe(first.newText + "\n" + second.oldText);
    expect(page.anchorStartLine).toBe(1);
    const guarded = { expectedSha256: page.sha256, edits: [second] };
    writes.path = "";
    await writeFile(f.path, f.content + "// external\n");
    writes.path = f.path;
    const stale = await invoke("edit_file", guarded);
    expect(stale.error?.message).toContain("version changed");
    expect(stale.error?.message).not.toContain("newText");
    expect(writes.count).toBe(0);
    const fresh = await invoke("read_file", check);
    const retry = await invoke("edit_file", { ...guarded, expectedSha256: (fresh.output as typeof page).sha256 });
    expect(retry.status).toBe("success");
    expect(writes.count).toBe(1);
    expect(await readFile(f.path, "utf8")).toBe(first.newText + "\n" + second.newText + "\n// external\n");
  }
  expect(responses[0]).toBe(responses[1]);
});

it("does not imply a replacement at another site satisfied a selected edit", async () => {
  const f = await fixture("// active\nreturn current;\n// example\nreturn proposed;\n");
  const edit = { oldText: "return previous;", newText: "return proposed;" };
  const guard = { path: f.path, expectedSha256: f.expectedSha256 };
  const single = await editFileTool.execute({ ...guard, ...edit }, f.context);
  expect(single.status).toBe("failed");
  expect(single.error?.message).toContain("matching text alone does not prove completion");
  const check = await readFileTool.execute({ path: f.path, versioned: true, anchor: edit.newText }, f.context);
  expect(check.output).toMatchObject({ anchorStartLine: 4, content: "// example\nreturn proposed;" });
  for (const args of [{ ...edit, occurrence: 1 }, { ...edit, replaceAll: true }, { ...edit, newText: "" },
    { edits: [{ ...edit, startLine: 2 }] }, { ...edit, expectedSha256: undefined }]) {
    const result = await editFileTool.execute({ ...guard, ...args }, f.context);
    expect(result.status).toBe("failed");
    expect(result.error?.message).not.toContain("newText");
  }
  expect(writes.count).toBe(0);
  expect(await readFile(f.path, "utf8")).toBe(f.content);
});

const lineEdit = (startLine: number, endLine: number, replacement: string) => ({ startLine, endLine, replacement });
const lineEdits = [lineEdit(3, 3, "last"), lineEdit(1, 1, "first\nextra")];

it("lineEdits uses the original coordinates, a single write and a bounded diff", async () => {
  const f = await fixture("\ufeffrepeat\r\nuntouched\nrepeat\r\n");
  const result = await editFileTool.execute({ path: f.path, expectedSha256: f.expectedSha256, lineEdits }, f.context);
  const expected = "\ufefffirst\r\nextra\r\nuntouched\nlast\r\n";
  expect(result.status, result.error?.message).toBe("success");
  expect(result.output).toMatchObject({ replacedLines: 2, sha256: hash(expected) });
  expect(result.output?.diff.join("\n")).not.toContain("untouched");
  expect(await readFile(f.path, "utf8")).toBe(expected);
  expect(writes.count).toBe(1);
});

it("lineEdits validates every range before writing or returning evidence", async () => {
  const f = await fixture("one\ntwo\nthree\n");
  for (const extra of [
    { lineEdits: [lineEdit(3, 3, "ok"), lineEdit(1, 3, "overlap")] },
    { lineEdits: [lineEdit(1, 1, "ok"), lineEdit(4, 4, "phantom")] },
    { lineEdits: [lineEdit(1, 1, "ok"), lineEdit(2, 4, "past end")] },
    { lineEdits: [lineEdit(2, 1, "backwards")] }, { lineEdits: [lineEdit(1, 2, "one\ntwo")] },
    { lineEdits: [lineEdit(1, 1, "\ud800")] }, { lineEdits: [lineEdit(1.5, 2, "")] },
    { lineEdits: [] }, { lineEdits: Array.from({length: 65}, () => lineEdits[0]!) },
    { expectedSha256: undefined }, { oldText: "one", newText: "wrong" }, { edits: [{ oldText: "two", newText: "wrong" }] },
    { lineStart: 1, lineEnd: 1, replacement: "wrong" }, { replaceAll: false }, { occurrence: 2 },
  ]) {
    const result = await editFileTool.execute({ path: f.path, expectedSha256: f.expectedSha256, lineEdits, ...extra }, f.context);
    expect(result.status, JSON.stringify(extra)).toBe("failed");
    expect(result.output).toBeUndefined();
    expect(result.evidence).toBeUndefined();
  }
  expect(writes.count).toBe(0);
  expect(await readFile(f.path, "utf8")).toBe(f.content);
});

it("lineEdits supports adjacent changes, deletions at unterminated EOF and source order permutations", async () => {
  for (const [body, jobs, expected] of [
    ["a\r\nb\nc", [lineEdit(3, 3, ""), lineEdit(2, 2, "")], "a"],
    ["a\r\nb\nc", [lineEdit(1, 1, "A\nnew"), lineEdit(2, 3, "")], "A\r\nnew"],
    ["a\r\nb\nc\n", [lineEdit(1, 1, ""), lineEdit(3, 3, "")], "b\n"],
    ["\ufeffa\r\nb\nc", [lineEdit(1, 1, "\ufeff前🙂"), lineEdit(2, 3, "后\n末")], "\ufeff前🙂\r\n后\n末"],
    ["one\ntwo", [lineEdit(1, 1, ""), lineEdit(2, 2, "")], ""],
    ["a\nb\nc", [lineEdit(1, 2, "A\nB"), lineEdit(3, 3, "C")], "A\nB\nC"],
  ] as const) {
    for (const order of [jobs, [...jobs].reverse()]) {
      const f = await fixture(body);
      const result = await editFileTool.execute({ path: f.path, expectedSha256: f.expectedSha256, lineEdits: order }, f.context);
      expect(result.status, result.error?.message).toBe("success");
      expect(await readFile(f.path, "utf8")).toBe(expected);
      expect(result.output?.sha256).toBe(hash(expected));
      expect(writes.count).toBe(1);
    }
  }
});

it("lineEdits rejects malformed entries at the tool schema boundary", () => {
  const valid = { path: "code.ts", expectedSha256: hash("abc"), lineEdits };
  expect(editFileTool.inputSchema.parse(valid)).toEqual(valid);
  for (const entry of [null, {}, lineEdit(0, 1, "bad"), lineEdit(1, 1.2, "bad"), { ...lineEdits[0], oldText: "ambiguous" }])
    expect(editFileTool.inputSchema.safeParse({ ...valid, lineEdits: [entry] }).success).toBe(false);
});

it.each(["permission", "sandbox", "cancelled"] as const)("lineEdits honors %s before a write", async gate => {
  const f = await fixture(), registry = new ToolRegistry();
  registry.register(editFileTool);
  const orch = new ToolOrchestrator({ registry, workspaceRoot: f.root });
  const context: ToolExecutionContext = { ...f.context };
  if (gate === "permission") context.permissions = { rules: [{ action: "*", resource: "*", effect: "deny" }] };
  if (gate === "sandbox") context.sandboxPolicy = { ...context.sandboxPolicy, filesystem: { mode: "read-only" } };
  if (gate === "cancelled") context.signal = AbortSignal.abort();
  const id = newToolCallId();
  const result = await orch.execute({ id, sessionId: context.sessionId, turnId: context.turnId, agentId: context.agentId,
    call: { id, name: "edit_file", args: { path: f.path, expectedSha256: f.expectedSha256, lineEdits } } }, context);
  expect(result.status).toBe(gate === "cancelled" ? "cancelled" : "denied");
  expect(writes.count).toBe(0);
  expect(await readFile(f.path, "utf8")).toBe(f.content);
});

it("lineEdits counts changed ranges only and reports conflicting request indices", async () => {
  const f = await fixture("tag\r\n".repeat(MAX_BATCH_EDITS));
  const jobs = Array.from({ length: MAX_BATCH_EDITS }, (_, i) => lineEdit(i + 1, i + 1, i % 2 ? "tag" : "new"));
  const conflict = await editFileTool.execute({ path: f.path, expectedSha256: f.expectedSha256,
    lineEdits: [lineEdit(4, 4, "a"), lineEdit(1, 1, "b"), lineEdit(3, 5, "c")] }, f.context);
  expect(conflict.error?.message).toMatch(/lineEdits\[2\].*lineEdits\[0\].*overlap/);
  expect(writes.count).toBe(0);
  const result = await editFileTool.execute({ path: f.path, expectedSha256: f.expectedSha256, lineEdits: jobs.reverse() }, f.context);
  expect(result.output?.replacedLines).toBe(MAX_BATCH_EDITS / 2);
  expect(result.output?.diff).toHaveLength(14);
  expect(await readFile(f.path, "utf8")).toBe("new\r\ntag\r\n".repeat(MAX_BATCH_EDITS / 2));
  expect(writes.count).toBe(1);
});

it("lineEdits lets only one writer commit the shared version", async () => {
  const f = await fixture("a\nb\nc");
  const runs = await Promise.all(["A", "B"].map(tag => editFileTool.execute({
    path: f.path, expectedSha256: f.expectedSha256,
    lineEdits: [lineEdit(1, 1, tag), lineEdit(3, 3, tag)],
  }, f.context)));
  expect(runs.map(r => r.status).sort()).toEqual(["failed", "success"]);
  expect(runs.find(r => r.status === "failed")?.error?.message).toContain("version changed");
  const bytes = await readFile(f.path, "utf8");
  expect(["A\nb\nA", "B\nb\nB"]).toContain(bytes);
  expect(runs.find(r => r.status === "success")?.output?.sha256).toBe(hash(bytes));
  expect(writes.count).toBe(1);
});

it.each(["\r\n", "\n"])("lineEdits preserves the selected final separator on append and undo, inner EOL=%j", async inner => {
  const boundary = inner === "\n" ? "\r\n" : "\n";
  const original = "first" + inner + "last" + boundary;
  const f = await fixture(original);
  const append = await editFileTool.execute({
    path: f.path, expectedSha256: f.expectedSha256,
    lineEdits: [lineEdit(1, 2, "first\nlast\nadded")],
  }, f.context);
  expect(append.status).toBe("success");
  expect(await readFile(f.path, "utf8")).toBe(original + "added" + boundary);
  const undo = await editFileTool.execute({
    path: f.path, expectedSha256: append.output!.sha256, lineEdits: [lineEdit(3, 3, "")],
  }, f.context);
  expect(undo.output?.sha256).toBe(f.expectedSha256);
  expect(await readFile(f.path, "utf8")).toBe(original);
});

it.each(["\r\n", "\n"])("single line range uses the same final separator as the batch path, inner EOL=%j", async inner => {
  const boundary = inner === "\n" ? "\r\n" : "\n";
  for (const tail of ["", "untouched\n"]) {
    const block = "first" + inner + "last" + boundary;
    const original = "\ufeff" + block + tail;
    const f = await fixture(original);
    const patch = { path: f.path, profile: "strict" as const, expectedSha256: f.expectedSha256,
      lineStart: 1, lineEnd: 2, replacement: "first\nlast\nadded" };
    const append = await editFileTool.execute(patch, f.context);
    expect(append.status).toBe("success");
    expect(await readFile(f.path, "utf8")).toBe("\ufeff" + block + "added" + boundary + tail);
    const undo = await editFileTool.execute({ ...patch, expectedSha256: append.output!.sha256,
      lineStart: 3, lineEnd: 3, replacement: "" }, f.context);
    expect(undo.output?.sha256).toBe(f.expectedSha256);
    expect(await readFile(f.path, "utf8")).toBe(original);
  }
});

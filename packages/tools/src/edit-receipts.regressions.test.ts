import { promises as fs } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { newAgentId, newSessionId, newToolCallId, newTurnId, type ToolExecutionContext } from "@ar/contracts";
import { editFileTool, type EditFileInput } from "./tools/edit-file.js";
import { ToolRegistry } from "./registry.js";
import { ToolOrchestrator } from "./orchestrator.js";

const control = vi.hoisted(() => ({ diffFailure: false }));
vi.mock("./edit.js", async original => {
  const actual = await original<typeof import("./edit.js")>();
  return { ...actual, lineDiff: (...args: Parameters<typeof actual.lineDiff>) => {
    if (control.diffFailure) throw new Error("injected diff receipt failure");
    return actual.lineDiff(...args);
  } };
});
vi.mock("node:fs/promises", async original => ({
  ...await original<typeof import("node:fs/promises")>(),
  open: (...args: Parameters<typeof fs.open>) => fs.open(...args),
}));
const roots: string[] = [];
const digest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
afterEach(async () => {
  control.diffFailure = false; vi.restoreAllMocks();
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true, maxRetries: process.platform === "win32" ? 8 : 0, retryDelay: 50 });
});
async function fixture(body: string) {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "edit-receipt-"))); roots.push(root);
  const path = join(root, "source.txt"); await fs.writeFile(path, body);
  const context: ToolExecutionContext = {
    sessionId: newSessionId(), turnId: newTurnId(), agentId: newAgentId(), cwd: root, signal: new AbortController().signal,
    permissions: { rules: [{ action: "*", resource: "*", effect: "allow" }] },
    sandboxPolicy: { filesystem: { mode: "workspace-write", allowedPaths: [root] }, network: { mode: "deny" }, process: {} },
  };
  let writes = 0;
  const open = fs.open.bind(fs);
  vi.spyOn(fs, "open").mockImplementation(async (...args) => {
    const handle = await open(...args);
    if (String(args[0]) === path) {
      const write = handle.writeFile.bind(handle);
      vi.spyOn(handle, "writeFile").mockImplementation((...options) => { writes++; return write(...options); });
    }
    return handle;
  });
  return { root, path, context, writes: () => writes,
    edit: (input: Omit<EditFileInput, "path">) => editFileTool.execute({ path: "source.txt", expectedSha256: digest(body), ...input }, context) };
}

it.each<{ name: string; body: string; input: Omit<EditFileInput, "path"> }>([
  { name: "anchor", body: "alpha\nbravo\n", input: { oldText: "alpha", newText: "alpha" } },
  { name: "occurrence", body: "repeat repeat\n", input: { oldText: "repeat", newText: "repeat", occurrence: 2 } },
  { name: "replaceAll", body: "repeat repeat\n", input: { oldText: "repeat", newText: "repeat", replaceAll: true } },
  { name: "range", body: "alpha\nbravo\n", input: { lineStart: 1, lineEnd: 1, replacement: "alpha" } },
  { name: "strict range", body: "alpha\nbravo\n", input: { profile: "strict", lineStart: 1, lineEnd: 1, replacement: "alpha" } },
  { name: "BOM and CRLF normalization", body: "\ufeffalpha\r\nbravo\r\n", input: { oldText: "alpha\nbravo", newText: "alpha\r\nbravo" } },
  { name: "batch", body: "alpha bravo", input: { edits: [{ oldText: "alpha", newText: "alpha" }, { oldText: "bravo", newText: "bravo" }] } },
  { name: "trailing empty logical line", body: "alpha\n", input: { lineStart: 2, lineEnd: 2, replacement: "" } },
  { name: "empty range beyond EOF", body: "alpha\n", input: { lineStart: 999, lineEnd: 999, replacement: "" } },
  { name: "empty file", body: "", input: { lineStart: 1, lineEnd: 1, replacement: "" } },
])("$name no-op makes no write and cannot claim a successful edit", async ({ body, input }) => {
  const f = await fixture(body); const result = await f.edit(input);
  expect(result.status).toBe("failed"); expect(result.error?.message).toMatch(/no change|identical/i);
  expect(result.output).toBeUndefined(); expect(result.evidence).toBeUndefined();
  expect(f.writes()).toBe(0); expect(await fs.readFile(f.path)).toEqual(Buffer.from(body));
});

it.each<Omit<EditFileInput, "path">>([
  { oldText: "alpha", newText: "ALPHA" },
  { oldText: "alpha", newText: "汉字😀" },
  { oldText: "alpha", newText: "�" },
  { oldText: "repeat", newText: "changed", occurrence: 2 },
  { oldText: "repeat", newText: "changed", replaceAll: true },
  { lineStart: 1, lineEnd: 1, replacement: "ALPHA", profile: "strict" },
  { edits: [{ oldText: "alpha", newText: "ALPHA" }, { oldText: "bravo", newText: "BRAVO" }] },
])("successful edit returns the SHA of the actual written bytes: %j", async input => {
  const body = "\ufeffalpha\r\nbravo\nrepeat repeat\r\n";
  const f = await fixture(body); const result = await f.edit(input); const bytes = await fs.readFile(f.path);
  expect(result.status).toBe("success"); expect(f.writes()).toBe(1);
  expect(result.output).toMatchObject({ sha256: digest(bytes) }); expect(digest(bytes)).not.toBe(digest(body));
  expect(bytes.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
});

it.each<{ name: string; input: Omit<EditFileInput, "path"> }>([
  { name: "high surrogate", input: { oldText: "alpha", newText: "\ud800" } },
  { name: "low surrogate", input: { oldText: "alpha", newText: "\udc00" } },
  { name: "split existing emoji", input: { oldText: "\ud83d", newText: "x" } },
  { name: "range", input: { lineStart: 1, lineEnd: 1, replacement: "\ud800" } },
])("unpaired Unicode is refused before writing: $name", async ({ input }) => {
  const body = "alpha🙂\n"; const f = await fixture(body); const result = await f.edit(input);
  expect(result.status).toBe("failed"); expect(result.error?.message).toMatch(/unicode|surrogate/i);
  expect(result.output).toBeUndefined(); expect(result.evidence).toBeUndefined();
  expect(f.writes()).toBe(0); expect(await fs.readFile(f.path)).toEqual(Buffer.from(body));
});

it("a diff preparation failure leaves the real file untouched", async () => {
  const f = await fixture("alpha\nbravo\n"); control.diffFailure = true;
  const result = await f.edit({ oldText: "alpha", newText: "ALPHA" });
  expect(result.status).toBe("failed"); expect(result.error?.message).toContain("injected diff receipt failure");
  expect(f.writes()).toBe(0); expect(await fs.readFile(f.path, "utf8")).toBe("alpha\nbravo\n");
});

it("the returned version does not authorize overwriting a later external change", async () => {
  const f = await fixture("alpha\nbravo\n"); const first = await f.edit({ oldText: "alpha", newText: "ALPHA" });
  expect(first.status).toBe("success");
  const receipt = first.output as unknown as { sha256: string }; expect(receipt.sha256).toMatch(/^[a-f0-9]{64}$/);
  await fs.writeFile(f.path, "external writer wins\n");
  const next = await f.edit({ expectedSha256: receipt.sha256, oldText: "ALPHA", newText: "wrong overwrite" });
  expect(next.status).toBe("failed"); expect(next.error?.safeToRetry).toBe(false);
  expect(f.writes()).toBe(1); expect(await fs.readFile(f.path, "utf8")).toBe("external writer wins\n");
});

it.each(["permission", "sandbox"])("no-op detection retains the actual orchestrator %s boundary", async gate => {
  const f = await fixture("alpha\n"); const registry = new ToolRegistry(); registry.register(editFileTool);
  const orchestrator = new ToolOrchestrator({ registry, workspaceRoot: f.root });
  const context: ToolExecutionContext = gate === "permission"
    ? { ...f.context, permissions: { rules: [{ action: "*", resource: "*", effect: "deny" }] } }
    : { ...f.context, sandboxPolicy: { ...f.context.sandboxPolicy, filesystem: { mode: "read-only" } } };
  const id = newToolCallId(); const result = await orchestrator.execute({ id, sessionId: context.sessionId, turnId: context.turnId,
    agentId: context.agentId, call: { id, name: "edit_file", args: { path: "source.txt", oldText: "alpha", newText: "alpha" } } }, context);
  expect(result.status).toBe("denied"); expect(f.writes()).toBe(0); expect(await fs.readFile(f.path, "utf8")).toBe("alpha\n");
});

const mixed = "first\r\nsecond\nthird";
const normalized = "first\nsecond\nthird";
it.each<{ name: string; input: Omit<EditFileInput, "path"> }>([
  { name: "copied anchor", input: { oldText: mixed, newText: mixed } },
  { name: "LF anchor", input: { oldText: normalized, newText: normalized } },
  { name: "normalized batch", input: { edits: [{ oldText: mixed, newText: normalized }] } },
  { name: "line range", input: { lineStart: 1, lineEnd: 3, replacement: normalized } },
  { name: "range through EOF", input: { lineStart: 1, lineEnd: 99, replacement: mixed + "\n" } },
])("rejects a mixed-EOL no-op without writing: $name", async ({ input }) => {
  const body = "\ufeff" + mixed + "\n";
  const f = await fixture(body);
  const result = await f.edit(input);
  expect(result.status).toBe("failed");
  expect(result.error?.message).toMatch(/identical|no change/i);
  expect(result.output).toBeUndefined();
  expect(result.evidence).toBeUndefined();
  expect(f.writes()).toBe(0);
  expect(await fs.readFile(f.path)).toEqual(Buffer.from(body));
});

it.each<{ name: string; input: Omit<EditFileInput, "path"> }>([
  { name: "text", input: { oldText: normalized, newText: normalized.replace("first", "前🙂") } },
  { name: "batch", input: { edits: [{ oldText: normalized, newText: normalized.replace("first", "前🙂") }] } },
  { name: "line range", input: { lineStart: 2, lineEnd: 4, replacement: normalized.replace("first", "前🙂") } },
])("preserves context bytes and excludes unchanged lines from a $name receipt", async ({ input }) => {
  const body = "\ufeffhead\n" + mixed + "\r\ntail\n";
  const f = await fixture(body);
  const result = await f.edit(input);
  const expected = body.replace("first", "前🙂");
  expect(result.status).toBe("success");
  expect(f.writes()).toBe(1);
  expect(await fs.readFile(f.path)).toEqual(Buffer.from(expected));
  expect(result.output).toMatchObject({ sha256: digest(expected), diff: ["- first\r", "+ 前🙂\r"] });
});

it.each([
  ["all", { replaceAll: true }, "X\r\nsecond\nthird\nX\nsecond\r\nthird"],
  ["second", { occurrence: 2 }, "first\r\nsecond\nthird\nX\nsecond\r\nthird"],
] as const)("maps each selected mixed-EOL occurrence independently: %s", async (_name, selector, expected) => {
  const f = await fixture(mixed + "\nfirst\nsecond\r\nthird");
  const result = await f.edit({ oldText: normalized, newText: "X\nsecond\nthird", ...selector });
  expect(result.status).toBe("success");
  expect(await fs.readFile(f.path, "utf8")).toBe(expected);
  expect(result.output?.sha256).toBe(digest(expected));
});

it("reports only changed replacements when a mixed-EOL anchor is unchanged", async () => {
  const body = mixed + "\ntail";
  const f = await fixture(body);
  const result = await f.edit({ edits: [
    { oldText: normalized, newText: normalized }, { oldText: "tail", newText: "end" },
  ] });
  expect(result.status).toBe("success");
  expect(await fs.readFile(f.path, "utf8")).toBe(mixed + "\nend");
  expect(result.output).toMatchObject({ replacements: 1, diff: ["- tail", "+ end"] });
});

it.each([
  ["insert", "a\r\nb\nc\r\nd", "a\nx\nb\nc\nd", "a\r\nx\nb\nc\r\nd"],
  ["remove", "a\r\nx\nb\nc\r\nd", "a\nb\nc\nd", "a\r\nb\nc\r\nd"],
  ["change and insert", "a\r\nb\nc\r\nd", "A\nb\nx\nc\nd", "A\r\nb\nx\r\nc\r\nd"],
  ["change and remove", "a\r\nb\nx\r\nc\r\nd", "A\nb\nc\nd", "A\r\nb\nc\r\nd"],
  ["append", "a\r\nb\nc", "A\nb\nc\nd", "A\r\nb\nc\nd"],
  ["literal CR", "a\r\r\nb\nc", "a\r\r\nb\nC", "a\r\r\nb\nC"],
])("keeps unchanged context around a mixed-EOL %s", async (_label, body, replacement, expected) => {
  const f = await fixture(body);
  const result = await f.edit({ oldText: body, newText: replacement });
  expect(result.status).toBe("success");
  expect(await fs.readFile(f.path, "utf8")).toBe(expected);
  expect(result.output?.sha256).toBe(digest(expected));
});

it("counts a changed batch entry separately from an identical plain-text entry", async () => {
  const f = await fixture("keep\ntail");
  const result = await f.edit({ edits: [
    { oldText: "keep", newText: "keep" }, { oldText: "tail", newText: "end" },
  ] });
  expect(result.status).toBe("success");
  expect(result.output).toMatchObject({ replacements: 1, diff: ["- tail", "+ end"] });
  expect(f.writes()).toBe(1);
  expect(await fs.readFile(f.path, "utf8")).toBe("keep\nend");
});

it.each([
  {
    name: "same-line and adjacent matches",
    body: "tag tag\ntag\nkeep\nlast tag",
    replacement: "X",
    expected: "X X\nX\nkeep\nlast X",
    replacements: 4,
    diff: ["- tag tag", "- tag", "- last tag", "+ X X", "+ X", "+ last X"],
  },
  {
    name: "line insertion with a BOM and local terminators",
    body: "\ufefftag\r\nkeep🙂\nmore\r\ntag\n",
    replacement: "one\ntwo",
    expected: "\ufeffone\r\ntwo\r\nkeep🙂\nmore\r\none\ntwo\n",
    replacements: 2,
    diff: ["- \ufefftag\r", "- tag", "+ \ufeffone\r", "+ two\r", "+ one", "+ two"],
  },
  {
    name: "multiline anchors consuming their own CRLF or LF",
    body: "tag\r\nkeep\nmore\ntag\nend",
    anchor: "tag\n",
    replacement: "",
    expected: "keep\nmore\nend",
    replacements: 2,
    diff: ["- tag\r", "- tag"],
  },
])("guarded replaceAll reports only changed lines for $name", async ({ body, anchor, replacement, replacements, diff, expected }) => {
  const f = await fixture(body);
  const result = await f.edit({ profile: "strict", replaceAll: true, oldText: anchor ?? "tag", newText: replacement });
  expect(result.status).toBe("success");
  expect(f.writes()).toBe(1);
  expect(await fs.readFile(f.path)).toEqual(Buffer.from(expected));
  expect(result.output).toMatchObject({ sha256: digest(expected), replacements, diff });
});

it("shares the replaceAll preview budget across distant changes without counting untouched lines", async () => {
  const lines = Array.from({ length: 9 }, (_, i) => "old " + i);
  const body = lines.join("\nsame\nsame\n");
  const f = await fixture(body);
  const result = await f.edit({ oldText: "old", newText: "new", replaceAll: true });
  expect(result.output?.diff).toEqual([
    ...lines.slice(0, 6).map(line => "- " + line), "…9 line(s) removed",
    ...lines.slice(0, 6).map(line => "+ " + line.replace("old", "new")), "…9 line(s) added",
  ]);
});

it.each([
  { body: "alpha\nbravo", lineStart: 20, lineEnd: 20 },
  { body: "alpha\nbravo", lineStart: 2, lineEnd: 20 },
  { body: "\ufeffalpha\r\nbravo\r\n", lineStart: 3, lineEnd: 3 },
  { body: "alpha\n", lineStart: 1, lineEnd: 2 },
  { body: "", lineStart: 1, lineEnd: 1 },
])("strict range rejects missing physical lines without writing: %j", async ({ body, lineStart, lineEnd }) => {
  const f = await fixture(body);
  const result = await f.edit({ profile: "strict", lineStart, lineEnd, replacement: "changed" });
  expect(result.status).toBe("failed");
  expect(result.error?.message).toMatch(/outside|beyond/);
  expect(result.output).toBeUndefined();
  expect(result.evidence).toBeUndefined();
  expect(f.writes()).toBe(0);
  expect(await fs.readFile(f.path)).toEqual(Buffer.from(body));
});

it.each([
  { body: "alpha\nbravo", expected: "alpha\nchanged" },
  { body: "\ufeffalpha\r\nbravo\r\n", expected: "\ufeffalpha\r\nchanged\r\n" },
  { body: "alpha\n\n", expected: "alpha\nchanged\n" },
])("strict range still replaces the last physical line: %j", async ({ body, expected }) => {
  const f = await fixture(body);
  const result = await f.edit({ profile: "strict", lineStart: 2, lineEnd: 2, replacement: "changed" });
  expect(result.status).toBe("success");
  expect(result.output).toMatchObject({ replacedLines: 1, sha256: digest(expected) });
  expect(await fs.readFile(f.path, "utf8")).toBe(expected);
});

it("retains legacy append behavior outside a strict range edit", async () => {
  const f = await fixture("alpha");
  const result = await f.edit({ lineStart: 20, lineEnd: 20, replacement: "bravo" });
  expect(result.status).toBe("success");
  expect(await fs.readFile(f.path, "utf8")).toBe("alpha\nbravo");
});

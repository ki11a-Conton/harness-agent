import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { newAgentId, newSessionId, newTurnId, type ToolExecutionContext } from "@ar/contracts";
import { readFileTool, type ReadFileInput } from "./tools/read-file.js";
import { editFileTool } from "./tools/edit-file.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true, maxRetries: 8 });
});
async function fixture(source = "\ufefffirst\r\nuntouched 🙂\nsecond\r\nthird") {
  const root = await realpath(await mkdtemp(join(tmpdir(), "anchor-batch-"))); roots.push(root);
  const path = join(root, "sample.txt"); await writeFile(path, source);
  const context: ToolExecutionContext = {
    sessionId: newSessionId(), turnId: newTurnId(), agentId: newAgentId(), cwd: root, signal: new AbortController().signal,
    permissions: { rules: [{ action: "*", resource: "*", pattern: "**/*", effect: "allow" }] },
    sandboxPolicy: { filesystem: { mode: "workspace-write", allowedPaths: [root] }, network: { mode: "deny" }, process: {} },
  };
  const read = (input: Partial<ReadFileInput>) => readFileTool.execute({ path, versioned: true, anchors: ["third", "first"], ...input }, context);
  return { root, path, context, read, source };
}

it("returns request coordinates, source-order content and exact raw hash from the same snapshot", async () => {
  const f = await fixture();
  const result = await f.read({});
  expect(result.status).toBe("success");
  expect(result.output).toMatchObject({
    sha256: createHash("sha256").update(f.source).digest("hex"),
    bytes: Buffer.byteLength(f.source),
    anchors: [{ startLine: 4, endLine: 4 }, { startLine: 1, endLine: 1 }],
    ranges: [{ startLine: 1, endLine: 1, content: "\ufefffirst" }, { startLine: 4, endLine: 4, content: "third" }],
  });
  const receipt = result.output as {sha256: string};
  const edit = await editFileTool.execute({ path: f.path, profile: "strict", expectedSha256: receipt.sha256,
    edits: [{ oldText: "first", newText: "FIRST" }, { oldText: "third", newText: "THIRD" }] }, f.context);
  expect(edit.status).toBe("success");
  expect(await readFile(f.path, "utf8")).toBe(f.source.replace("first", "FIRST").replace("third", "THIRD"));
});

it.each([
  { anchors: ["first", "missing"], message: "not found" },
  { anchors: ["first", "second"], body: "first\nsecond\nsecond\n", message: "ambiguous" },
  { anchors: ["first\nuntouched 🙂", "untouched 🙂"], message: "disjoint" },
  { anchors: ["first", "first\n"], message: "distinct exact anchors" },
  { anchors: ["first", "third"], maxBytes: 5, message: "exceeds maxBytes" },
  { anchors: ["first", "third"], versioned: false, message: "versioned=true" },
  { anchors: ["first", "third"], offset: 1, message: "optional maxBytes only" },
  { anchors: ["first", "third"], anchor: "first", message: "optional maxBytes only" },
  { anchors: ["first", "third"], scopeLine: 1, message: "Only path" },
])("fails closed for $message without content/hash", async ({ body, message, ...input }) => {
  const f = await fixture(body);
  const result = await f.read(input);
  expect(result.status).toBe("failed");
  expect(result.error?.message).toContain(message);
  expect(result.output).toBeUndefined();
  expect(await readFile(f.path, "utf8")).toBe(f.source);
});
it("rejects ignored files and symlinks; preserves default and single-anchor shapes", async () => {
  const f = await fixture();
  await mkdir(join(f.root, "node_modules"));
  await writeFile(join(f.root, "node_modules", "ignored.txt"), f.source);
  expect((await f.read({ path: join(f.root, "node_modules", "ignored.txt") })).status).toBe("failed");
  if (process.platform !== "win32") {
    await symlink(f.path, join(f.root, "link.txt"));
    expect((await f.read({ path: join(f.root, "link.txt") })).status).toBe("failed");
  }
  const single = await f.read({ anchors: undefined, anchor: "third" });
  expect(single.output).toMatchObject({ anchorStartLine: 4, anchorEndLine: 4 });
  expect((await f.read({ anchors: undefined, versioned: false })).output).toBe(f.source);
});
it("preserves failed guard after external change before editing", async () => {
  const f = await fixture();
  const result = await f.read({});
  const external = f.source.replace("untouched", "edited outside");
  await writeFile(f.path, external);
  const edited = await editFileTool.execute({ path: f.path, profile: "strict", expectedSha256: (result.output as {sha256: string}).sha256,
    edits: [{ oldText: "first", newText: "FIRST" }, { oldText: "third", newText: "THIRD" }] }, f.context);
  expect(edited.status).toBe("failed");
  expect(await readFile(f.path, "utf8")).toBe(external);
});
it.each([
  { body: "first\n" + "x".repeat(256 * 1024) + "\nthird", message: "256 KiB" },
  { body: "first\n" + "x\n".repeat(8192) + "third", message: "8192 lines" },
  { body: "first\n\0\nthird", message: "binary" },
])("rejects unsupported source $message", async ({body, message}) => {
  const f = await fixture(body);
  const result = await f.read({});
  expect(result.status).toBe("failed");
  expect(result.error?.message).toContain(message);
  expect(result.output).toBeUndefined();
});
it("honours cancellation before reading", async () => {
  const f = await fixture();
  const controller = new AbortController(); controller.abort();
  expect((await readFileTool.execute({path: f.path, anchors: ["first", "third"], versioned:true},
    {...f.context, signal: controller.signal})).status).toBe("cancelled");
});

import { createHash } from "node:crypto";
import { mkdtemp, readFile, realpath, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { newAgentId, newSessionId, newTurnId, type ToolExecutionContext } from "@ar/contracts";
import { MAX_FULL_READ_BYTES, readFileTool, type ReadFileInput } from "./tools/read-file.js";
import { editFileTool } from "./tools/edit-file.js";
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, {recursive:true, force:true, maxRetries:8}); });
const hash = (x: string | Buffer) => createHash("sha256").update(x).digest("hex");
async function fixture(source: string | Buffer = "\ufeffhello\r\nworld🙂\n") {
  const root = await realpath(await mkdtemp(join(tmpdir(), "compare-read-"))); roots.push(root);
  const path = join(root, "sample.txt"); await writeFile(path, source);
  const context: ToolExecutionContext = {
    sessionId: newSessionId(), turnId: newTurnId(), agentId: newAgentId(), cwd: root, signal: new AbortController().signal,
    permissions: { rules: [{ action: "*", resource: "*", pattern: "**/*", effect: "allow" }] },
    sandboxPolicy: { filesystem: { mode: "workspace-write", allowedPaths: [root] }, network: { mode: "deny" }, process: {} },
  };
  const read = (input: Partial<ReadFileInput> = {}) => readFileTool.execute({ path, versioned:true, compareSha256:hash(source), ...input }, context);
  return {root,path,context,source,read};
}
it("provides raw content for the runtime security boundary even when actual bytes match, including BOM and CRLF", async () => {
  const f = await fixture();
  const result = await f.read({compareSha256:hash(f.source).toUpperCase()});
  expect(result.status).toBe("success");
  expect(result.output).toEqual({path:f.path,sha256:hash(f.source),bytes:Buffer.byteLength(f.source),content:f.source,unchanged:true});
  expect((await f.read({compareSha256:undefined})).output).toEqual({path:f.path,content:f.source,sha256:hash(f.source),bytes:Buffer.byteLength(f.source)});
});
it("recomputes the hash even when size and mtime are restored", async () => {
  const f = await fixture("one");
  const before = await stat(f.path);
  await writeFile(f.path,"two"); await utimes(f.path,before.atime,before.mtime);
  expect((await f.read()).output).toEqual({path:f.path,content:"two",sha256:hash("two"),bytes:3,unchanged:false});
});
it("does not rely on unchanged size or decoded text", async () => {
  const f = await fixture(Buffer.from([0xff]));
  await writeFile(f.path,Buffer.from([0xfe]));
  expect((await f.read()).output).toEqual({path:f.path,content:"�",sha256:hash(Buffer.from([0xfe])),bytes:1,unchanged:false});
});
it.each([
 {versioned:false}, {compareSha256:"bad"}, {anchor:"hello"}, {anchors:["hello","world"]}, {ranges:[{startLine:1,endLine:1}]},
 {scopeLine:1}, {scopeSymbol:"foo"}, {scopeSymbols:["foo","bar"]}, {maxBytes:100},
 {offset:1}, {limit:2}, {scan:"window" as const}, {anchors:["hello","world"]} as Partial<ReadFileInput>,
])("rejects selectors and invalid digest %j",async input => {
  const f=await fixture(); const result=await f.read(input); expect(result.status).toBe("failed");
  expect(result.error?.code).toBe("TOOL_SCHEMA_ERROR"); expect(result.output).toBeUndefined();
});
it("fresh read receipt does not authorize stale edit after intervening write",async () => {
  const f=await fixture("hello");
  const receipt=await f.read(); expect(receipt.output).toMatchObject({unchanged:true});
  await writeFile(f.path,"other");
  const result=await editFileTool.execute({path:f.path,profile:"strict",expectedSha256:hash(f.source),oldText:"hello",newText:"world"},f.context);
  expect(result.status).toBe("failed"); expect(await readFile(f.path,"utf8")).toBe("other");
});
it("retains full-read resource limit and cancellation",async () => {
  const f=await fixture("a".repeat(MAX_FULL_READ_BYTES+1));
  expect((await f.read()).status).toBe("failed");
  const controller=new AbortController();controller.abort();
  expect((await readFileTool.execute({path:f.path, versioned:true,compareSha256:hash(f.source)}, {...f.context,signal:controller.signal})).status).toBe("cancelled");
});

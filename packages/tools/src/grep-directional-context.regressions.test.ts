import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { newAgentId, newSessionId, newToolCallId, newTurnId, type ToolExecutionContext } from "@ar/contracts";
import { ToolRegistry } from "./registry.js";
import { ToolOrchestrator } from "./orchestrator.js";
import { grepSearchTool } from "./tools/navigation-tools.js";
const roots:string[]=[];
afterEach(async ()=>{await Promise.all(roots.splice(0).map(root=>rm(root,{recursive:true,force:true})));});
async function fixture(text:string){
  const cwd=await mkdtemp(join(tmpdir(),"grep-directed-"));roots.push(cwd);
  await writeFile(join(cwd,"test.txt"),text);return cwd;
}
async function invoke(cwd:string,args:Record<string,unknown>,signal=new AbortController().signal,allow=true){
  const registry=new ToolRegistry();registry.register(grepSearchTool);
  const orch=new ToolOrchestrator({registry,workspaceRoot:cwd});
  const ctx:ToolExecutionContext={cwd,signal,sessionId:newSessionId(),agentId:newAgentId(),turnId:newTurnId(),
    permissions:{rules:[{action:"read",resource:"file",effect:allow?"allow":"deny"}]},
    sandboxPolicy:{filesystem:{mode:"workspace-write"},network:{mode:"deny"},process:{maxOutputBytes:100000}}};
  const id=newToolCallId();
  return orch.execute({id,sessionId:ctx.sessionId,agentId:ctx.agentId,turnId:ctx.turnId,call:{id,name:"grep_search",args}},ctx);
}
const match={pattern:"NEEDLE",literal:true,path:"test.txt"};
it("returns only the requested after context and preserves hit coords and scan summary",async ()=>{
  const cwd=await fixture("a\nb\nNEEDLE\nc\nd\n");
  const after=await invoke(cwd,{...match,contextAfter:2});
  const before=await invoke(cwd,{...match,contextBefore:2});
  expect(after.output).toMatchObject({summary:{complete:true},hits:[{file:"test.txt",line:3,column:1,text:"NEEDLE"}],context:[
    {file:"test.txt",line:4,text:"c"},{file:"test.txt",line:5,text:"d"}]});
  expect(before.output).toMatchObject({summary:{complete:true},context:[{file:"test.txt",line:1,text:"a"},{file:"test.txt",line:2,text:"b"}]});
});
it("deduplicates overlaps and doesn't echo matching lines in asymmetric windows",async ()=>{
  const cwd=await fixture("a\nNEEDLE\nb\nNEEDLE\nc\nd\ne");
  const result=await invoke(cwd,{...match,contextBefore:1,contextAfter:2});
  expect((result.output as {context:{line:number}[]}).context.map(row=>row.line)).toEqual([1,3,5,6]);
});
it("doesn't spend context budget on unused upstream long lines",async ()=>{
  const cwd=await fixture(Array(10).fill("a".repeat(900)).join("\n")+"\nNEEDLE\n"+Array(9).fill("x").join("\n")+"\nrelevant");
  const old=await invoke(cwd,{...match,contextLines:10});
  const next=await invoke(cwd,{...match,contextAfter:10});
  expect(old.output).toMatchObject({summary:{contextTruncated:true}});
  expect(next.output).toMatchObject({summary:{complete:true},context:expect.arrayContaining([{file:"test.txt",line:21,text:"relevant"}])});
  expect(next.output).not.toHaveProperty("summary.contextTruncated");
});
it("preserves bounded context truncation including long after-only lines",async ()=>{
  const cwd=await fixture("NEEDLE\n"+"⚙".repeat(900)+"\n");
  const next=await invoke(cwd,{...match,contextAfter:1});
  expect(next.output).toMatchObject({summary:{contextTruncated:true},context:[{line:2,truncated:true}]});
  expect(Buffer.byteLength((next.output as {context:{text:string}[]}).context[0]!.text)).toBeLessThanOrEqual(768);
});
it("applies directional bounds under round-robin per-file sampling",async ()=>{
  const cwd=await fixture("left\nNEEDLE\nright\nfar");
  await mkdir(join(cwd,"sub"));await writeFile(join(cwd,"sub","test.txt"),"left2\nNEEDLE\nright2\nfar2");
  const out=await invoke(cwd,{pattern:"NEEDLE",maxResultsPerFile:1,contextAfter:2});
  const rows=(out.output as {context:{file:string,line:number,text:string}[]}).context;
  expect(rows).toHaveLength(4);
  expect(rows.every(row=>row.line===3||row.line===4)).toBe(true);
});
it.each([{contextBefore:0},{contextAfter:-1},{contextAfter:11},{contextBefore:1.5},{contextLines:1,contextAfter:1},
  {outputMode:"files",contextAfter:1},{outputMode:"count",contextBefore:1},{contextBefore:0,contextAfter:0}])
("rejects invalid context selection %j",async args=>{
  const cwd=await fixture("NEEDLE");
  const result=await invoke(cwd,{...match,...args});expect(result.error?.code).toBe("TOOL_SCHEMA_ERROR");
});
it("keeps legacy arrays and symmetric output unchanged, permission and cancellation fail closed",async ()=>{
  const cwd=await fixture("a\nNEEDLE\nb\n");
  const legacy=await invoke(cwd,match);expect(Array.isArray(legacy.output)).toBe(true);
  const symmetrical=await invoke(cwd,{...match,contextLines:1});
  expect(symmetrical.output).toMatchObject({context:[{line:1,text:"a"},{line:3,text:"b"}]});
  const ac=new AbortController();ac.abort();
  expect((await invoke(cwd,{...match,contextAfter:1},ac.signal)).status).toBe("cancelled");
  expect((await invoke(cwd,{...match,contextAfter:1},undefined,false)).status).toBe("denied");
  expect((await invoke(cwd,{...match,path:"../",contextAfter:1})).status).toBe("denied");
});
it("explicit equal before and after lengths equal the symmetric result even under per-file sampling",async ()=>{
  const cwd=await fixture("a\nNEEDLE\nb\nNEEDLE\nc\nd\n");
  const symmetric=await invoke(cwd,{...match,contextLines:2,maxResultsPerFile:1});
  const explicit=await invoke(cwd,{...match,contextBefore:2,contextAfter:2,maxResultsPerFile:1});
  expect(explicit.output).toEqual(symmetric.output);
});
it("rejects incompatible directional fields through direct tool entry before scanning",async ()=>{
  const result=await grepSearchTool.execute({pattern:"NEEDLE",contextAfter:1,outputMode:"files"},
    {signal:new AbortController().signal} as never);
  expect(result.error?.code).toBe("TOOL_SCHEMA_ERROR");
});

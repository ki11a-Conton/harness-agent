import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { ToolExecutionContext } from "@ar/contracts";
import { ProcessExecutor, type ExecOutcome } from "./process/executor.js";
import { createEnvSnapshotTool } from "./tools/env-snapshot-tool.js";
import { ToolRegistry } from "./registry.js";
import { ToolOrchestrator } from "./orchestrator.js";
import { newAgentId, newSessionId, newToolCallId, newTurnId } from "@ar/contracts";

const fixtures: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(fixtures.splice(0).map(cwd => rm(cwd, {recursive:true, force:true})));
});
async function fixture() {
  const cwd = await mkdtemp(join(tmpdir(), "env-selected-")); fixtures.push(cwd);
  await writeFile(join(cwd,"pnpm-lock.yaml"), "# lock");
  return cwd;
}
function ctx(cwd: string, signal = new AbortController().signal, allow = true): ToolExecutionContext {
  return { cwd, signal, sessionId:newSessionId(), agentId:newAgentId(), turnId:newTurnId(),
    permissions:{rules:[{action:"exec",resource:"command",effect:allow?"allow":"deny"}]},
    sandboxPolicy:{filesystem:{mode:"workspace-write"},network:{mode:"deny"},process:{maxOutputBytes:100000}} };
}
const tool = () => createEnvSnapshotTool({ networkMode:()=> "deny", availableTools:()=>["env_snapshot"] });
const ok = (stdout:string): ExecOutcome => ({status:"success",stdout,stderr:"",exitCode:0,truncated:false,durationMs:1});
function mockProbes() {
  return vi.spyOn(ProcessExecutor.prototype,"runArgv").mockImplementation(async (options) => {
    if (options.args?.[0] === "-C") return ok(options.args.includes("--abbrev-ref") ? "main" :
      options.args.includes("--short") ? "abc123" : options.args.includes("get-url") ? "https://user:passwd@example.invalid/repo" : "");
    if (options.file === "cargo") return {...ok("not usable"),status:"failed",exitCode:1};
    return ok(options.file+" version fixture");
  });
}
async function invoke(context:ToolExecutionContext,args:Record<string,unknown>) {
  const registry = new ToolRegistry(); registry.register(tool());
  const orch = new ToolOrchestrator({registry,workspaceRoot: context.cwd});
  const id = newToolCallId();
  return orch.execute({id,sessionId:context.sessionId,agentId:context.agentId,turnId:context.turnId!,
    call:{id,name:"env_snapshot",args}},context);
}
it("selects late runtimes, keeps their order canonical and preserves shared metadata", async () => {
  const cwd = await fixture(), probe = mockProbes(), context = ctx(cwd);
  const result = await invoke(context,{runtimeNames:["git","pnpm"]});
  expect(result.status).toBe("success");
  expect(result.output).toMatchObject({
    runtimes:[{name:"pnpm",found:true,version:"pnpm version fixture"},{name:"git",found:true,version:"git version fixture"}],
    runtimeSelection:{requested:["pnpm","git"],omitted:["node","npm","yarn","bun","python3","go","cargo","rustc","docker","make"]},
    git:{available:true,branch:"main",head:"abc123",remote:"https://example.invalid/repo"},
    packageManager:{detected:"pnpm",lockfile:"pnpm-lock.yaml",version:"pnpm version fixture"},
    network:{mode:"deny"},security:{envValuesRedacted:true}
  });
  expect(probe.mock.calls.filter(([o]) => o.args?.[0] !== "-C").map(([o])=>o.file)).toEqual(["pnpm","git"]);
});
it("distinguishes an omitted runtime from a failed probe", async () => {
  const cwd = await fixture(); mockProbes();
  const result = await invoke(ctx(cwd),{runtimeNames:["cargo"]});
  expect(result.output).toMatchObject({runtimes:[{name:"cargo",found:false,version:null}],
    runtimeSelection:{omitted:expect.arrayContaining(["node","git","pnpm"])},
    packageManager:{detected:"pnpm",version:null}});
});
it.each([ {runtimeNames:[]},{runtimeNames:["node","node"]},{runtimeNames:["sh"]},{runtimeNames:["git","../git"]},
  {runtimeNames:["git"],probeLimit:1},{runtimeNames:Array(13).fill("node")} ])("rejects invalid selections without probes %j",async args=>{
  const cwd=await fixture(), probe=mockProbes();
  const result=await invoke(ctx(cwd),args);
  expect(result.error?.code).toBe("TOOL_SCHEMA_ERROR");
  expect(probe).not.toHaveBeenCalled();
});
it("preserves cancellation and read authorization",async ()=>{
  const cwd=await fixture(), probe=mockProbes(), args={runtimeNames:["git"]};
  expect((await invoke(ctx(cwd, undefined,false),args)).status).toBe("denied");
  const ac=new AbortController(); ac.abort();
  expect((await invoke(ctx(cwd,ac.signal),args)).status).toBe("cancelled");
  expect(probe).not.toHaveBeenCalled();
});
it("keeps legacy probeLimit shape and ordering",async ()=>{
  const cwd=await fixture(), probe=mockProbes();
  const result=await invoke(ctx(cwd),{probeLimit:1});
  expect(result.output).toMatchObject({runtimes:[{name:"node",found:true,version:"node version fixture"}]});
  expect(result.output).not.toHaveProperty("runtimeSelection");
  expect(probe.mock.calls.filter(([o])=>o.args?.[0] !== "-C").map(([o])=>o.file)).toEqual(["node"]);
});
it("rejects invalid direct tool input before starting a process", async () => {
  const cwd=await fixture(), probe=mockProbes();
  const result=await tool().execute({runtimeNames:["evil"]} as never,ctx(cwd));
  expect(result.error?.code).toBe("TOOL_SCHEMA_ERROR");
  expect(probe).not.toHaveBeenCalled();
});
it("cancellation during selected probe prevents remaining probes",async ()=>{
  const cwd=await fixture(), ac=new AbortController();
  const probe=vi.spyOn(ProcessExecutor.prototype,"runArgv").mockImplementation(async options=>{
    expect(options.file).toBe("pnpm"); ac.abort(); return { ...ok(""), status:"cancelled",exitCode:null };
  });
  expect((await tool().execute({runtimeNames:["pnpm","git"]},ctx(cwd,ac.signal))).status).toBe("cancelled");
  expect(probe).toHaveBeenCalledTimes(1);
});

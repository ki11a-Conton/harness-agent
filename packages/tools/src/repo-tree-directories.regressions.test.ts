import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newAgentId, newSessionId, newToolCallId, newTurnId, type ToolExecutionContext } from "@ar/contracts";
import { ToolRegistry } from "./registry.js";
import { ToolOrchestrator } from "./orchestrator.js";
import { repoTreeTool } from "./tools/navigation-tools.js";

let root: string;
beforeEach(async () => { root = await fs.mkdtemp(join(tmpdir(), "ar-tree-breadth-")); });
afterEach(async () => { vi.restoreAllMocks(); await fs.rm(root, { recursive: true, force: true }); });

function setup(signal = new AbortController().signal, allow = true) {
  const registry = new ToolRegistry(); registry.register(repoTreeTool);
  const orch = new ToolOrchestrator({ registry, workspaceRoot: root });
  const context: ToolExecutionContext = {
    cwd: root, sessionId: newSessionId(), turnId: newTurnId(), agentId: newAgentId(), signal,
    permissions: { rules: [{ action: "read", resource: "file", effect: allow ? "allow" : "deny" }] },
    sandboxPolicy: { filesystem: { mode: "workspace-write" }, network: { mode: "deny" }, process: { timeoutMs: 2000, maxOutputBytes: 100000 } },
  };
  return async (args: Record<string, unknown>) => {
    const id = newToolCallId();
    return orch.execute({ id, sessionId: context.sessionId, turnId: context.turnId,
      agentId: context.agentId, call: { id, name: "repo_tree", args } }, context);
  };
}

async function file(path: string) {
  await fs.mkdir(dirname(join(root, path)), { recursive: true });
  await fs.writeFile(join(root, path), "contents must never appear in tree");
}
const scoped = { path: "services", depthBase: "scope", depth: 3, maxEntries: 4, includeSummary: true };
const breadth = { traversal: "breadth-first" };
const paths = (result: { output?: unknown }): string[] => (result.output as { entries: Array<{ path: string }> }).entries.map(entry => entry.path);


describe("repo_tree directory-only bounded orientation", () => {
  it.each(["breadth-first","depth-first"])("directory filter preserves qualifying dirs and does not spend cap on files (%s)",async traversal=>{
    for (let i=0;i<10;i++) await file("services/00-file-"+i+".txt");
    await file("services/z-live/quote.cjs");
    await file("services/y-old/quote.cjs");
    const actual=fs.readdir.bind(fs);
    vi.spyOn(fs,"readdir").mockImplementation((async (...args:Parameters<typeof fs.readdir>)=>
      (await actual(...args)).sort((a,b)=>Buffer.compare(Buffer.from(a.name),Buffer.from(b.name)))) as typeof fs.readdir);
    const args={...scoped,depth:3,traversal};
    const base=await setup()(args);
    expect(paths(base)).not.toContain("services/z-live");
    const result=await setup()({...args,entryType:"directories",includeSummary:false});
    expect(result.output).toMatchObject({summary:{entryType:"directories",complete:true,limitReached:false,entriesScanned:14},
      entries:[{path:"services/y-old",type:"dir",depth:2},{path:"services/z-live",type:"dir",depth:2}]});
  });
  it("works with scoped and legacy ancestor depth and conservative entry cap",async ()=>{
    await file("services/z-live/child/quote.cjs");
    const invoke=setup();
    const args={path:"services/z-live",maxEntries:3,depth:4,entryType:"directories"};
    expect((await invoke(args)).output).toMatchObject({summary:{entryType:"directories",complete:false,limitReached:true},
      entries:[{path:"services",type:"dir",depth:1},{path:"services/z-live",type:"dir",depth:2},{path:"services/z-live/child",type:"dir",depth:3}]});
    const list=vi.spyOn(fs,"readdir");
    expect((await invoke({...args,depthBase:"scope",depth:1})).output).toMatchObject({summary:{entryType:"directories",complete:false,depthLimitReached:true},
      entries:[{path:"services/z-live/child",type:"dir",depth:3}]});
    expect(list.mock.calls.map(call=>String(call[0]))).toEqual([join(root,"services","z-live")]);
  });
  it("counts skipped file work and honestly stops at a separate entry scan ceiling",async ()=>{
    await file("a.txt");await file("z/quote.cjs");
    const actual=fs.readdir.bind(fs);
    const list=vi.spyOn(fs,"readdir").mockImplementation((async (...args:Parameters<typeof fs.readdir>)=>{
      const entries=await actual(...args);
      if(String(args[0])!==root)return entries;
      const prototype=entries.find(entry=>entry.isFile())!;
      return [...Array.from({length:8193},(_,i)=>Object.assign(Object.create(Object.getPrototypeOf(prototype)),
        prototype,{name:Buffer.from("a"+String(i).padStart(6,"0"))})), ...entries.filter(entry=>entry.isDirectory())];
    }) as typeof fs.readdir);
    const result=await setup()({entryType:"directories",traversal:"breadth-first",maxEntries:2});
    expect(result.output).toMatchObject({summary:{entryType:"directories",complete:false,entryScanLimitReached:true,
      entriesScanned:8192,limitReached:false},entries:[]});
    expect(list.mock.calls.map(call=>String(call[0]))).toEqual([root]);
  });
  it("shares the examined-entry ceiling across traversed subdirectories",async ()=>{
    await file("a/model.txt");await file("z/model.txt");
    const actual=fs.readdir.bind(fs);
    vi.spyOn(fs,"readdir").mockImplementation((async (...args:Parameters<typeof fs.readdir>)=>{
      const entries=await actual(...args);
      if(String(args[0])===root)return entries;
      const prototype=entries.find(entry=>entry.isFile())!;
      return Array.from({length:5000},(_,i)=>Object.assign(Object.create(Object.getPrototypeOf(prototype)),
        prototype,{name:Buffer.from("file-"+i)}));
    }) as typeof fs.readdir);
    expect((await setup()({entryType:"directories",traversal:"breadth-first",maxEntries:10})).output)
      .toMatchObject({summary:{entryType:"directories",complete:false,entryScanLimitReached:true,entriesScanned:8192},
        entries:[{path:"a",type:"dir",depth:1},{path:"z",type:"dir",depth:1}]});
  });
  it("does not follow links, ignores dependency dirs, and marks unreadable dirs partial",async ()=>{
    await file("node_modules/secret/x.txt");await file("a/hidden/x.txt");await file("z/visible/x.txt");
    await fs.symlink(join(root,"node_modules"),join(root,"alias"),process.platform==="win32"?"junction":"dir");
    const actual=fs.readdir.bind(fs);
    const list=vi.spyOn(fs,"readdir").mockImplementation((async (...args:Parameters<typeof fs.readdir>)=>{
      if(String(args[0])===join(root,"a"))throw Object.assign(new Error("unreadable"),{code:"EACCES"});
      return actual(...args);
    }) as typeof fs.readdir);
    const result=await setup()({entryType:"directories",traversal:"breadth-first",maxEntries:10});
    expect(result.output).toMatchObject({summary:{entryType:"directories",complete:false,unreadableDirectories:1},
      entries:[{path:"a",type:"dir",depth:1},{path:"z",type:"dir",depth:1},{path:"z/visible",type:"dir",depth:2}]});
    expect(list.mock.calls.map(call=>String(call[0]))).not.toContain(join(root,"alias"));
    expect(list.mock.calls.map(call=>String(call[0]))).not.toContain(join(root,"node_modules"));
  });
  it("revalidates a discovered directory before descending even in explicit directory-only depth-first mode",async ()=>{
    await file("a/normal/file.txt");await file("node_modules/secret/file.txt");
    const actual=fs.readdir.bind(fs);
    const list=vi.spyOn(fs,"readdir").mockImplementation((async (...args:Parameters<typeof fs.readdir>)=>{
      const entries=await actual(...args);
      if(String(args[0])===root){
        await fs.rm(join(root,"a"),{recursive:true});
        await fs.symlink(join(root,"node_modules"),join(root,"a"),process.platform==="win32"?"junction":"dir");
      }
      return entries;
    }) as typeof fs.readdir);
    const result=await setup()({entryType:"directories",maxEntries:10});
    expect(result.output).toMatchObject({summary:{entryType:"directories",complete:false,unreadableDirectories:1},
      entries:[{path:"a",type:"dir",depth:1}]});
    expect(list.mock.calls.map(call=>String(call[0]))).not.toContain(join(root,"a"));
  });
  it("reports a complete empty directory projection for file-only scope without modifying default arrays",async ()=>{
    await file("a.txt");
    const invoke=setup();
    expect((await invoke({})).output).toEqual([{path:"a.txt",type:"file",depth:1}]);
    expect((await invoke({entryType:"directories"})).output).toMatchObject({summary:{entryType:"directories",complete:true,entriesScanned:1},entries:[]});
  });
  it("keeps guards for out-of-workspace paths, denial, cancellation, and invalid schema",async ()=>{
    const args={entryType:"directories"};
    const list=vi.spyOn(fs,"readdir");
    expect((await setup(undefined,false)(args)).status).toBe("denied");
    expect((await setup()({...args,path:"../"})).status).toBe("denied");
    const ac=new AbortController(); ac.abort();expect((await setup(ac.signal)(args)).status).toBe("cancelled");
    expect((await setup()({entryType:"anything"})).error?.code).toBe("TOOL_SCHEMA_ERROR");
    expect(list).not.toHaveBeenCalled();
  });
});

import { promises as fs } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { discoverCommands, summarize, type DiscoveredKind } from "./command-discovery.js";
import { discoverCommandsTool } from "./tools/discover-commands-tool.js";

const roots:string[]=[];
afterEach(async()=>{for(const root of roots.splice(0))await rm(root,{recursive:true,force:true,maxRetries:8});});
async function fixture(count=72){
  const root=await realpath(await mkdtemp(join(tmpdir(),"discover-kind-")));roots.push(root);
  const scripts=Object.fromEntries(Array.from({length:count},(_,i)=>["test:"+i,"node fixture.cjs"]));
  await writeFile(join(root,"package.json"),JSON.stringify({packageManager:"npm@11.0.0",scripts}));
  await writeFile(join(root,"Makefile"),"lint: prepare\n\tnode check.cjs\nprepare:\n\tnode prep.cjs\ncheck:\n\tnode safe.cjs\n");
  await mkdir(join(root,".github","workflows"),{recursive:true});
  await writeFile(join(root,".github","workflows","ci.yml"),"jobs:\n  checks:\n    steps:\n      - run: npm run lint\n");
  return root;
}
it("retains the requested category across sources before the global output cap",async()=>{
  const root=await fixture();
  const broad=await discoverCommands(root,{includeInvocations:true});
  expect(broad.discovered).toHaveLength(60);
  expect(broad.discovered.every(row=>row.kind==="test")).toBe(true);
  expect(broad.kindSelection).toBeUndefined();
  const focused=await discoverCommands(root,{includeInvocations:true,kind:"lint"});
  expect(focused.discovered.map(row=>row.kind)).toEqual(["lint","lint"]);
  expect(focused.discovered).toContainEqual(expect.objectContaining({source:"Makefile",command:"node check.cjs",
    invocation:{command:"make",args:["-f","Makefile","lint"],cwd:root}}));
  expect(focused.kindSelection).toEqual({kind:"lint",matchedCommands:2,excludedCommands:73,omittedCommands:0,scope:"discovered-candidates"});
  expect(Object.keys(summarize(focused.discovered))).toEqual(["lint"]);
  expect(focused.sourceFilesChecked).toEqual(broad.sourceFilesChecked);
});
it("reports separate excluded and omitted candidates for a flooded selected kind",async()=>{
  const root=await fixture();
  const focused=await discoverCommands(root,{kind:"test"});
  expect(focused.discovered).toHaveLength(60);
  expect(focused.kindSelection).toEqual({kind:"test",matchedCommands:72,excludedCommands:3,omittedCommands:12,scope:"discovered-candidates"});
});
it("does not overclaim absence when no candidate matched",async()=>{
  const root=await fixture(2);
  const focused=await discoverCommands(root,{kind:"verify"});
  expect(focused.discovered).toEqual([]);
  expect(focused.kindSelection).toEqual({kind:"verify",matchedCommands:0,excludedCommands:5,omittedCommands:0,scope:"discovered-candidates"});
});
it("retains package focus and original exact script behavior",async()=>{
  const root=await fixture();
  const kind=await discoverCommands(root,{packageFile:"package.json",kind:"test",includeInvocations:true});
  expect(kind.kindSelection?.matchedCommands).toBe(72);
  expect(kind.packageSelection).toEqual({file:"package.json",resolved:true,omittedCommands:12});
  const exact=await discoverCommands(root,{packageFile:"package.json",scriptName:"test:71"});
  expect(exact.discovered).toHaveLength(1);expect(exact.scriptSelection).toEqual({name:"test:71",resolved:true});
  expect(exact.kindSelection).toBeUndefined();
  await expect(discoverCommands(root,{kind:"test",packageFile:"package.json",scriptName:"test:71"})).rejects.toThrow("cannot be combined");
});
it("rejects invalid kinds and selector conflicts in the advertised schema before discovery",async()=>{
  const root=await fixture();
  expect(discoverCommandsTool.inputSchema.safeParse({kind:"lint"}).success).toBe(true);
  expect(discoverCommandsTool.inputSchema.safeParse({kind:"anything"}).success).toBe(false);
  expect(discoverCommandsTool.inputSchema.safeParse({kind:"test",packageFile:"package.json",scriptName:"test:0"}).success).toBe(false);
  await expect(discoverCommands(root,{kind:"invalid" as DiscoveredKind})).rejects.toThrow("recognized");
});
it("retains abort behavior without manufacturing an absence finding",async()=>{
  const root=await fixture();const c=new AbortController();c.abort();
  await expect(discoverCommands(root,{kind:"lint",signal:c.signal})).rejects.toThrow();
});

it("preserves incomplete traversal and does not infer missing commands from unreadable directories",async()=>{
  const root=await fixture(2);
  const hidden=join(root,"unknown");
  await mkdir(hidden);
  await writeFile(join(hidden,"package.json"),JSON.stringify({scripts:{verify:"node hidden.cjs"}}));
  const readdir=fs.readdir.bind(fs);
  const spy=vi.spyOn(fs,"readdir").mockImplementation((...args: Parameters<typeof fs.readdir>)=>{
    if(String(args[0])===hidden)return Promise.reject(Error("unreadable directory"));
    return Reflect.apply(readdir,fs,args) as ReturnType<typeof fs.readdir>;
  });
  try {
    const result=await discoverCommands(root,{kind:"verify"});
    expect(result.traversal).toMatchObject({complete:false,unreadableDirectories:1});
    expect(result.kindSelection).toMatchObject({matchedCommands:0,scope:"discovered-candidates"});
    expect(result.discovered).toEqual([]);
  } finally { spy.mockRestore(); }
});

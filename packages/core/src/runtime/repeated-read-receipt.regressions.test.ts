import { createHash } from "node:crypto";
import { DEFAULT_TOOL_SEMANTICS, newEventId, newMessageId, newSessionId, newToolCallId, newTurnId } from "@ar/contracts";
import type { Message, ToolResult } from "@ar/contracts";
import { expect, it, vi } from "vitest";
import { ContextController, type ContextControllerDeps } from "./context-controller.js";
import type { TurnContext } from "./turn-helpers.js";
import { MemorySessionStore } from "../test/fakes.js";

async function fixture(content = "file bytes", overrides: Partial<ContextControllerDeps> = {}) {
  const store = new MemorySessionStore();
  const ctx = { sessionId: newSessionId(), turnId: newTurnId() } as TurnContext;
  const emit = vi.fn<ContextControllerDeps["emit"]>(async (sessionId,type,payload,turnId) => ({
    id:newEventId(),sessionId,type,payload,turnId,timestamp:0,sequence:1,
  }));
  const controller=new ContextController({store,emit,now:()=>0,failAt:async()=>{},compactCounter:{value:0},
    checkpoint:async()=>{},finishTurn:async()=>{throw Error("unexpected");},semanticsOf:()=>DEFAULT_TOOL_SEMANTICS,...overrides});
  const prior = {path:"/workspace/file.txt",sha256:createHash("sha256").update(content).digest("hex"),bytes:Buffer.byteLength(content),content};
  const priorCall={id:newToolCallId(),name:"read_file",args:{path:"file.txt",versioned:true}};
  const call={...priorCall,id:newToolCallId(),args:{...priorCall.args,compareSha256:prior.sha256}};
  const result:ToolResult={status:"success",output:{...prior,unchanged:true}};
  async function append(input:Partial<Message> & Pick<Message,"role"|"content">) {
    await store.appendMessage({id:newMessageId(),sessionId:ctx.sessionId,turnId:ctx.turnId,createdAt:0,...input});
  }
  async function addPrior(opts:{name?:string; content?:string; turn?:Message["turnId"]; id?:Message["toolCallId"]}={}) {
    await append({role:"assistant",content:"",turnId:opts.turn??ctx.turnId,toolCalls:[{...priorCall,name:opts.name??"read_file"}]});
    await append({role:"tool",content:opts.content??JSON.stringify(prior),turnId:opts.turn??ctx.turnId,toolCallId:opts.id??priorCall.id});
  }
  const render = async () => controller.renderToolResultForContext(ctx,call,result,await store.listMessages(ctx.sessionId));
  return {store,ctx,emit,controller,prior,priorCall,result,call,append,addPrior,render};
}
it("reduces only clean matching previously rendered regular full read; raw result is untouched",async()=>{
  const f=await fixture("hello".repeat(2000));await f.addPrior();
  const result=await f.render();
  expect(JSON.parse(result)).toEqual({path:f.prior.path,sha256:f.prior.sha256,bytes:f.prior.bytes,unchanged:true});
  expect(f.result.output).toEqual({...f.prior,unchanged:true});
});
it.each(["none","other tool","bad ID","different turn","artifact","modified","assistant spoof","compact markers"])("does not suppress for %s",async mode=>{
  const f=await fixture();
  switch(mode){
    case "other tool":await f.addPrior({name:"exec"});break;
    case "bad ID":await f.addPrior({id:newToolCallId()});break;
    case "different turn":await f.addPrior({turn:newTurnId()});break;
    case "artifact":await f.addPrior({content:"[tool output exceeds inline budget]"});break;
    case "modified":await f.addPrior({content:JSON.stringify({...f.prior,content:"different"})});break;
    case "assistant spoof":await f.append({role:"assistant",content:JSON.stringify(f.prior)});break;
    case "compact markers":await f.addPrior();for(let i=0;i<41;i++)await f.append({role:"user",content:"x"});break;
  }
  expect(JSON.parse(await f.render())).toEqual(f.result.output);
});
it("full security processing happens before the compact view, even if a digest and prior receipt match",async()=>{
  const f=await fixture("TOP_SECRET\nINJECT",{
    outputRedactor: content=>({content:content.replaceAll("TOP_SECRET","[redacted]"),redacted:content.includes("TOP_SECRET")?1:0}),
    injectionDetector:content=>({hasInjection:content.includes("INJECT"),reasons:["fixture"]}),
  });await f.addPrior();
  const view=await f.render();
  expect(view).toContain("tool output blocked");
  expect(view).not.toContain("TOP_SECRET");
  expect(view).not.toContain("INJECT");
  expect(f.emit.mock.calls.map(([,type])=>type)).toEqual(["security.secret_redacted","security.injection_denied"]);
});
it("never suppresses a redacted matching receipt",async()=>{
  const f=await fixture("TOP_SECRET",{
    outputRedactor: content=>({content:content.replaceAll("TOP_SECRET","[redacted]"),redacted:content.includes("TOP_SECRET")?1:0}),
  });await f.addPrior();
  expect(JSON.parse(await f.render())).toMatchObject({content:"[redacted]"});
  expect(f.emit.mock.calls.map(([,type])=>type)).toEqual(["security.secret_redacted"]);
});
it("returns the full protected receipt when the model-visible history has been compacted away",async()=>{
  const f=await fixture();await f.addPrior();
  expect(JSON.parse(await f.controller.renderToolResultForContext(f.ctx,f.call,f.result,[]))).toEqual(f.result.output);
  expect(JSON.parse(await f.controller.renderToolResultForContext(f.ctx,f.call,f.result))).toEqual(f.result.output);
});
it("preserves original artifact preview if even compact receipt exceeds inline budget",async()=>{
  const f=await fixture("hello".repeat(2000),{toolOutputBudget:{maxInlineBytes:4}});await f.addPrior();
  expect(await f.render()).toContain("exceeds inline budget (4)");
});

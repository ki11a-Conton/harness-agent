// Actual compiled CLI offline arms with a real Makefile verification goal.
import assert from "node:assert/strict";
import {spawn,spawnSync} from "node:child_process";
import {once} from "node:events";
import {readFile,realpath,rm,writeFile} from "node:fs/promises";
import {createServer} from "node:http";
import { createAuditWorkspace } from "./source-audit-20261007/process-owner.mjs";
import {join,resolve} from "node:path";
const roots=process.argv.slice(2);assert.equal(roots.length,2);
const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(path|systemroot|windir|comspec|pathext|temp|tmp|tmpdir)$/i.test(k)));
async function replay(root,arm,mode){
  const cwd=await realpath(await createAuditWorkspace({ prefix: "kind-discovery-" }));
  const path="rates.cjs";
  const original="exports.local = () => 500;\n";
  const expected=original.replace("500",mode==="wrong"?"1":"0");
  const makefile="lint: prepare\n\tnode check.cjs\nprepare:\n\tnode prep.cjs\n";
  const checker="const r=require('./rates.cjs');if(r.local() !== 0)process.exit(1);";
  const prep="require('node:fs').accessSync('rates.cjs');";
  const dense=mode!=="small";
  const manifest=JSON.stringify({packageManager:"npm@11.0.0",scripts:Object.fromEntries(Array.from({length:dense?72:2},(_,i)=>["test:"+i,"node obsolete.cjs"]))});
  let supports,requests=0,toolsSeen=[],receiptBytes=0,phase="discover",error;
  const peer=createServer(async(req,res)=>{
    try {
      let body="";for await(const chunk of req)body+=chunk;
      const {messages,tools}=JSON.parse(body);requests++;
      supports??=!!tools.find(t=>t.function.name==="discover_commands").function.parameters.properties.kind;
      const last=messages.filter(m=>m.role==="tool").at(-1)?.content??"";
      const call=(name,args)=>{toolsSeen.push(name);return {role:"assistant",content:null,tool_calls:[{index:0,type:"function",id:"kind"+requests,function:{name,arguments:JSON.stringify(args)}}]}};
      let delta={role:"assistant",content:"Verify the lint target."};
      const selected=supports&&dense&&mode!=="manual";
      if(requests===1)delta=call("discover_commands",{includeInvocations:true,...(selected?{kind:"lint"}:{})});
      else if(phase==="discover"){
        receiptBytes+=Buffer.byteLength(last);
        const result=JSON.parse(last);
        const row=result.discovered.find(d=>d.source==="Makefile"&&d.kind==="lint");
        if(selected)assert.deepEqual(result.kindSelection,{kind:"lint",matchedCommands:1,excludedCommands:72,omittedCommands:0,scope:"discovered-candidates"});
        if(!row){assert.ok(dense&&!selected);phase="makefile";delta=call("read_file",{path:"Makefile",versioned:true});}
        else {
          assert.deepEqual(row.invocation,{command:"make",args:["-f","Makefile","lint"],cwd:result.root});
          assert.equal(row.command,"node check.cjs");
          phase="checker";delta=call("read_file",{path:"check.cjs",versioned:true});
        }
      } else if(phase==="makefile"){
        receiptBytes+=Buffer.byteLength(last);
        const body=JSON.parse(last).content;
        assert.equal(body,makefile);assert.match(body,/lint: prepare\n\tnode check\.cjs/);
        phase="checker";delta=call("read_file",{path:"check.cjs",versioned:true});
      } else if(phase==="checker"){
        assert.equal(JSON.parse(last).content,checker);
        assert.match(JSON.parse(last).content,/r\.local\(\) !== 0/);
        phase="source";delta=call("read_file",{path,versioned:true});
      } else if(phase==="source"){
        const row=JSON.parse(last);assert.equal(row.content,original);
        phase="done";delta=call("edit_file",{path,profile:"strict",expectedSha256:row.sha256,oldText:"500",newText:mode==="wrong"?"1":"0"});
      }
      res.writeHead(200,{"Content-Type":"text/event-stream"});
      res.end("data: "+JSON.stringify({choices:[{index:0,delta,finish_reason:delta.tool_calls?"tool_calls":"stop"}]})+"\n\ndata: [DONE]\n\n");
    } catch(e){error=e;res.writeHead(500).end();}
  });
  try{
    for(const [name,data] of Object.entries({"package.json":manifest,Makefile:makefile,"check.cjs":checker,"prep.cjs":prep,[path]:original}))await writeFile(join(cwd,name),data);
    peer.listen(0,"127.0.0.1");await once(peer,"listening");
    const prompt="Find the project's lint verification entrypoint and repair the rate code to pass it. Do not modify verification or unrelated scripts."
      +(mode==="manual"?" Inspect the full broad command inventory first, including tests.":"");
    const child=spawn(process.execPath,[resolve(root,"apps/cli/dist/main.js"),"run",cwd,prompt,"--verify","make -f Makefile lint","--data-dir",join(cwd,"data")],{
      cwd,windowsHide:true,timeout:60000,env:{...env,OPENAI_BASE_URL:"http://127.0.0.1:"+peer.address().port+"/v1",OPENAI_MODEL:"offline",OPENAI_API_KEY:"offline-fixture",OPENAI_MAX_PROVIDER_RETRIES:"0"},
    });
    let log="";child.stdout.on("data",d=>log+=d);child.stderr.on("data",d=>log+=d);
    child.stdin.end(mode==="deny"?"allow\ndeny\ndeny\ndeny\n":"allow\n".repeat(8));
    const [code]=await once(child,"close");if(error)throw error;
    const approvals=(log.match(/allowed for this call/g)??[]).length;
    const independent=spawnSync("make",["-f","Makefile","lint"],{cwd,env,timeout:10000}).status;
    const verified=log.includes("grade: verified_complete");
    console.log(JSON.stringify({arm,mode,requests,tools:toolsSeen,approvals,receiptBytes,code,verified,independent}));
    const fail=mode==="wrong"||mode==="deny";
    assert.equal(code,fail?1:0,log);assert.equal(verified,!fail,log);assert.equal(independent,mode==="wrong"?2:0);
    assert.equal(approvals,mode==="wrong"?4:mode==="deny"?1:2);
    assert.equal(supports,arm==="candidate");
    assert.equal(await readFile(join(cwd,path),"utf8"),expected);
    for(const [name,data] of Object.entries({"package.json":manifest,Makefile:makefile,"check.cjs":checker,"prep.cjs":prep}))assert.equal(await readFile(join(cwd,name),"utf8"),data);
    if(!fail)assert.equal(requests,dense&&!(supports&&mode!=="manual")?6:5);
  }finally{peer.close();await rm(cwd,{recursive:true,force:true,maxRetries:8});}
}
for(const mode of ["dense","small","manual","wrong","deny"])
  for(const [i,root] of roots.entries())await replay(root,i?"candidate":"baseline",mode);

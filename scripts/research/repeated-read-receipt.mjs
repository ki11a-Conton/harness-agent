// Actual CLI paired scripted loopback, no purchased model calls.
import assert from "node:assert/strict";
import {spawn,spawnSync} from "node:child_process";
import {once} from "node:events";
import {readFile,realpath,rm,writeFile} from "node:fs/promises";
import {createServer} from "node:http";
import { createAuditWorkspace } from "./source-audit-20261007/process-owner.mjs";
import {join,resolve} from "node:path";
const roots=process.argv.slice(2);
assert.equal(roots.length,2);
const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(path|systemroot|windir|comspec|pathext|temp|tmp|tmpdir)$/i.test(k)));
async function replay(root,arm,mode){
  const cwd=await realpath(await createAuditWorkspace({ prefix: "repeated-read-" }));
  const path="rates.cjs";
  const original="exports.local = () => 500;\n"+(mode==="small"?"// tiny\n":"// unchanged discount policy\n".repeat(300))+"exports.other = () => 9;\n";
  const external=mode==="changed"?original.replace("other = () => 9","other = () => 8"):original;
  const expected=external.replace("=> 500",mode==="wrong"?"=> 1":"=> 0");
  const precheck=mode==="changed"?"const f=require('node:fs');const p='rates.cjs';f.writeFileSync(p,f.readFileSync(p,'utf8').replace('other = () => 9','other = () => 8'));":"require('./rates.cjs');";
  const checker="const r=require('./rates.cjs');if(r.local()!==0||r.other()!=="+(mode==="changed"?8:9)+")process.exit(1);";
  let first,supports,requests=0,toolsSeen=[],bytes=0,compact=false;
  const peer=createServer(async(req,res)=>{
    let body="";for await(const chunk of req)body+=chunk;
    const {messages,tools}=JSON.parse(body);requests++;
    supports??=!!tools.find(t=>t.function.name==="read_file").function.parameters.properties.compareSha256;
    const last=messages.filter(m=>m.role==="tool").at(-1)?.content??"";
    const call=(name,args)=>{toolsSeen.push(name);return {role:"assistant",content:null,tool_calls:[{index:0,type:"function",id:"t"+requests,function:{name,arguments:JSON.stringify(args)}}]}};
    let delta={role:"assistant",content:"Verify the rates."};
    if(requests===1)delta=call("read_file",{path,versioned:true});
    else if(requests===2){first=JSON.parse(last);assert.equal(first.content,original);delta=call("exec",{command:"node",args:["precheck.cjs"]});}
    else if(requests===3) {
      assert.equal(JSON.parse(last).exitCode,0);
      delta=call("read_file",{path,versioned:true,...(supports&&!["small","manual"].includes(mode)?{compareSha256:first.sha256}:{})});
    } else if(requests===4){
      const second=JSON.parse(last);
      bytes=Buffer.byteLength(last);
      compact=second.unchanged===true&&second.content===undefined;
      const body=compact?first.content:second.content;
      assert.equal(body,external);
      if(mode==="changed")assert.notEqual(second.sha256,first.sha256);
      else assert.equal(second.sha256,first.sha256);
      const oldText=body.split("\n")[0];delta=call("edit_file",{path,profile:"strict",expectedSha256:second.sha256,oldText,newText:oldText.replace("500",mode==="wrong"?"1":"0")});
    }
    res.writeHead(200,{"Content-Type":"text/event-stream"});
    res.end("data: "+JSON.stringify({choices:[{index:0,delta,finish_reason:delta.tool_calls?"tool_calls":"stop"}]})+"\n\ndata: [DONE]\n\n");
  });
  try{
    await writeFile(join(cwd,path),original);await writeFile(join(cwd,"precheck.cjs"),precheck);await writeFile(join(cwd,"check.cjs"),checker);
    peer.listen(0,"127.0.0.1");await once(peer,"listening");
    const prompt="Read rates.cjs in full, run node precheck.cjs, then check the current file version and set local to 0. Preserve all other source."
      +(mode==="manual"?" Explicitly reread the full current file content.":"");
    const child=spawn(process.execPath,[resolve(root,"apps/cli/dist/main.js"),"run",cwd,prompt,"--verify","node check.cjs","--data-dir",join(cwd,"data")],{
      cwd,windowsHide:true,timeout:60000,env:{...env,OPENAI_BASE_URL:"http://127.0.0.1:"+peer.address().port+"/v1",OPENAI_MODEL:"offline",OPENAI_API_KEY:"offline-fixture",OPENAI_MAX_PROVIDER_RETRIES:"0"},
    });
    let log="";child.stdout.on("data",d=>log+=d);child.stderr.on("data",d=>log+=d);
    child.stdin.end(mode==="deny"?"allow\nallow\ndeny\ndeny\ndeny\n":"allow\n".repeat(8));
    const [code]=await once(child,"close");
    const verified=log.includes("grade: verified_complete");
    const approvals=(log.match(/allowed for this call/g)??[]).length;
    const independent=spawnSync(process.execPath,["check.cjs"],{cwd,env,timeout:10000}).status;
    console.log(JSON.stringify({arm,mode,requests,tools:toolsSeen,approvals,bytes,compact,code,verified,independent}));
    const fail=mode==="wrong"||mode==="deny";
    assert.equal(code,fail?1:0,log);assert.equal(verified,!fail,log);assert.equal(independent,mode==="wrong"?1:0);
    assert.equal(approvals,mode==="wrong"?5:mode==="deny"?2:3);
    assert.equal(supports,arm==="candidate");
    assert.equal(compact,arm==="candidate"&&!["small","manual","changed"].includes(mode));
    assert.equal(await readFile(join(cwd,path),"utf8"),expected);
    assert.equal(await readFile(join(cwd,"check.cjs"),"utf8"),checker);
    assert.equal(await readFile(join(cwd,"precheck.cjs"),"utf8"),precheck);
    if(!fail)assert.equal(requests,5);
  }finally{peer.close();await rm(cwd,{recursive:true,force:true,maxRetries:8});}
}
for(const mode of ["dense","small","manual","changed","wrong","deny"])
  for(const [i,root] of roots.entries())await replay(root,i?"candidate":"baseline",mode);

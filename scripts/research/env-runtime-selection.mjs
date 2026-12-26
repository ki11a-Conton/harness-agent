import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createAuditWorkspace } from "./source-audit-20261007/process-owner.mjs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const file = "version.txt", source = "unmeasured\n";
const hash = value => createHash("sha256").update(value).digest("hex");

function decide(run, body) {
  if (run.phase === "done") return [];
  const last = body.messages.filter(m => m.role === "tool").at(-1)?.content;
  if (!last) {
    const tool = body.tools.find(t => t.function.name === "env_snapshot").function;
    run.schemaBytes = Buffer.byteLength(JSON.stringify(tool));
    run.selectable = !!tool.parameters.properties.runtimeNames;
    return ["env_snapshot", run.selectable && run.dense ? {runtimeNames:["git"]} : {probeLimit:run.dense?10:1}];
  }
  if (run.deny && run.phase === "discover") {
    assert.match(last,/^\[denied\]/);
    run.phase="done"; return [];
  }
  const result = JSON.parse(last);
  if (run.phase === "discover") {
    run.evidenceBytes=Buffer.byteLength(last);
    run.probes=result.runtimes.map(r=>r.name);
    const target=result.runtimes.find(r=>r.name===run.runtime);
    assert(target?.found);
    run.version=target.version;
    assert.equal(run.version,run.expected);
    if (run.selectable && run.dense) {
      assert.deepEqual(result.runtimeSelection.requested,["git"]);
      assert(result.runtimeSelection.omitted.includes("node"));
    }
    run.phase="read";
    return ["read_file",{path:file,versioned:true}];
  }
  if (run.phase==="read") {
    assert.equal(result.content,source);
    run.before=result.sha256;
    run.phase="receipt";
    return ["edit_file",{path:file,profile:"strict",expectedSha256:result.sha256,oldText:"unmeasured",newText:run.version}];
  }
  assert.equal(run.phase,"receipt");
  assert.equal(result.replacements,1);
  run.after=result.sha256;
  run.phase="done";
  return [];
}

async function probe(root,dense,deny=false) {
  const dir=await realpath(await createAuditWorkspace({ prefix: "env-selection-" }));
  const project=join(dir,"project");
  const binary=dense?"git":process.execPath;
  const run={dense,deny,phase:"discover",tools:[],requests:0,runtime:dense?"git":"node",
    expected:execFileSync(binary,["--version"],{encoding:"utf8"}).trim()};
  let failure;
  const server=createServer(async (request,response)=>{
    try {
      assert.equal(request.url,"/v1/chat/completions");
      let raw=""; for await(const chunk of request) raw+=chunk;
      const [name,args]=decide(run,JSON.parse(raw));
      if(name)run.tools.push(name);
      run.requests++;
      const delta=name?{role:"assistant",content:null,tool_calls:[{index:0,id:"lookup_"+run.requests,type:"function",function:{name,arguments:JSON.stringify(args)}}]}:{role:"assistant",content:"Ready for verification."};
      response.writeHead(200,{"content-type":"text/event-stream"});
      response.end("data: "+JSON.stringify({choices:[{index:0,delta,finish_reason:name?"tool_calls":"stop"}]})+"\n\ndata: [DONE]\n\n");
    } catch(error){failure=error;response.writeHead(500).end();}
  });
  try {
    const files={
      [file]:source,
      "verify.cjs":"const fs=require('node:fs'), cp=require('node:child_process'); const expected=cp.execFileSync("+JSON.stringify(binary)+",['--version'],{encoding:'utf8'}).trim()+'\\n'; require('node:assert/strict').equal(fs.readFileSync('version.txt','utf8'),expected); fs.appendFileSync('passed.txt','ok\\n');",
      "package.json":JSON.stringify({name:"receipt-fixture"})
    };
    await mkdir(project,{recursive:true});
    for(const [path,text] of Object.entries(files))await writeFile(join(project,path),text);
    await new Promise((ok,reject)=>{server.once("error",reject);server.listen(0,"127.0.0.1",ok);});
    const env={PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,OPENAI_MODEL:"local-fixture",OPENAI_API_KEY:"offline",
      OPENAI_BASE_URL:"http://127.0.0.1:"+server.address().port+"/v1",OPENAI_MAX_PROVIDER_RETRIES:"0",HARNESS_AGENT_PROMPT:"coding-v2",HARNESS_MEMORY:"0"};
    const args=[join(root,"apps/cli/dist/main.js"),"--data-dir",join(dir,"data"),"run",project,
      "Update version.txt with the exact measured "+run.runtime+" version from env_snapshot. Preserve verifier. Verify.","--verify","node verify.cjs"];
    await new Promise((ok,reject)=>{
      const child=execFile(process.execPath,args,{cwd:dir,env,timeout:60000},(err,stdout,stderr)=>{
        if(failure)return reject(failure);
        if(deny){if(!err||err.code!==1||stdout.includes("grade: verified_complete"))return reject(new Error(stdout+stderr));}
        else if(err||!stdout.includes("grade: verified_complete"))return reject(err??new Error(stdout+stderr));
        run.approvals=(stderr.match(/allowed for this call/g)??[]).length;
        ok();
      });
      child.stdin.end((deny?"deny\n":"allow\n").repeat(8));
    });
    assert.equal(run.phase,"done");
    if(deny){assert.equal(run.approvals,0);await assert.rejects(readFile(join(project,"passed.txt"),"utf8"),{code:"ENOENT"});}
    else {assert(run.approvals>=2);assert.equal(await readFile(join(project,"passed.txt"),"utf8"),"ok\n");}
    for(const [path,text] of Object.entries(files)){
      const actual=await readFile(join(project,path),"utf8");
      assert.equal(actual,path===file&&!deny?run.version+"\n":text);
      if(path===file&&!deny){assert.equal(run.before,hash(source));assert.equal(run.after,hash(actual));}
    }
    return run;
  }finally{
    server.closeAllConnections();await new Promise(done=>server.close(done));await rm(dir,{recursive:true,force:true,maxRetries:8});
  }
}
assert(process.argv[2],"Supply compiled baseline checkout");
for(const dense of [true,false]){
  const baseline=await probe(resolve(process.argv[2]),dense);
  const candidate=await probe(fileURLToPath(new URL("../../",import.meta.url)),dense);
  console.log(JSON.stringify({baseline,candidate}));
  for(const field of ["before","after","approvals","version"])assert.equal(baseline[field],candidate[field]);
  assert.deepEqual(baseline.tools,["env_snapshot","read_file","edit_file"]);
  assert.deepEqual(candidate.tools,baseline.tools);
  assert.equal(baseline.requests,candidate.requests);
  assert.equal(baseline.probes.length,dense?10:1);
  assert.equal(candidate.probes.length,1);
  if(dense)assert(candidate.evidenceBytes<baseline.evidenceBytes);
}
const deniedBaseline=await probe(resolve(process.argv[2]),true,true);
const deniedCandidate=await probe(fileURLToPath(new URL("../../",import.meta.url)),true,true);
assert.equal(deniedBaseline.approvals,0);assert.equal(deniedCandidate.approvals,0);
assert.deepEqual(deniedBaseline.tools,["env_snapshot"]);assert.deepEqual(deniedCandidate.tools,["env_snapshot"]);
console.log(JSON.stringify({deniedBaseline,deniedCandidate}));

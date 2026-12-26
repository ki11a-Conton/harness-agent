// Offline compiled CLI comparison. Supply a compiled baseline directory.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createAuditWorkspace } from "./source-audit-20261007/process-owner.mjs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const hash = text => createHash("sha256").update(text).digest("hex");
const file="src/z-live.cjs";
const source="function quote() { return 1; }\nexports.quote = quote;\n";
const goal="Find the exact lowercase function quote in src (not differently cased identifiers) using syntax navigation with a small result cap. Update it to return 2; never modify other files. Verify.";
const search={path:"src",symbol:"quote",mode:"syntax",role:"definition",maxResults:1};
function decide(run,body){
  if(run.phase==="done")return [];
  const last=body.messages.filter(m=>m.role==="tool").at(-1)?.content;
  if(!last){
    const tool=body.tools.find(t=>t.function.name==="symbol_search").function;
    run.schemaBytes=Buffer.byteLength(JSON.stringify(tool));
    run.exactName=!!tool.parameters.properties.nameMatch;
    return ["symbol_search",{...search,...(run.exactName?{nameMatch:"exact"}:{})}];
  }
  if(run.deny&&run.phase==="receipt"){run.phase="done";return [];}
  const result=JSON.parse(last);
  if(run.phase==="discover"){
    run.discoveryBytes+=Buffer.byteLength(last);
    if(run.exactName)assert.equal(result.nameMatch,"exact");
    const hit=result.hits.find(entry=>entry.name==="quote" && entry.role==="definition");
    if(!hit){
      assert.equal(result.complete,false);
      assert(!run.retried&&!run.exactName);
      run.retried=true;
      return ["symbol_search",{...search,maxResults:64}];
    }
    assert.equal(hit.file,file);
    assert.equal(result.complete,true);
    assert.equal(hit.sha256,hash(source));
    run.phase="read";
    return ["read_file",{path:file,versioned:true}];
  }
  if(run.phase==="read"){
    assert.equal(result.content,source);
    run.before=result.sha256;
    run.phase="receipt";
    return ["edit_file",{path:file,profile:"strict",expectedSha256:result.sha256,oldText:"return 1",newText:"return 2"}];
  }
  assert.equal(run.phase,"receipt");
  assert.equal(result.replacements,1);
  run.after=result.sha256;
  run.phase="done";
  return [];
}
async function probe(root, dense, deny = false) {
  const dir = await realpath(await createAuditWorkspace({ prefix: "syntax-exact-name-" }));
  const project = join(dir, "project");
  const run = { dense, deny, phase:"discover", discoveryBytes:0, tools:[], requests:0 };
  let failure;
  const server = createServer(async (request, response) => {
    try {
      assert.equal(request.url, "/v1/chat/completions");
      let raw = "";
      for await (const chunk of request) raw += chunk;
      const [name, args] = decide(run, JSON.parse(raw));
      if (name) run.tools.push(name);
      run.requests++;
      const delta = name ? { role: "assistant", content: null, tool_calls: [{
        index: 0, id: "lookup_" + run.requests, type: "function", function: { name, arguments: JSON.stringify(args) },
      }] } : { role: "assistant", content: "Updated the price display. Ready for verification." };
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end("data: " + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: name ? "tool_calls" : "stop" }] }) + "\n\ndata: [DONE]\n\n");
    } catch (error) {
      failure = error;
      response.writeHead(500).end();
    }
  });
  try {
    const files={
      [file]:source,
      "src/readme.txt":"orientation",
      ...(dense?Object.fromEntries(Array.from({length:20},(_,i)=>["src/a-"+String(i).padStart(3,"0")+".cjs","function Quote() { return 0; }"])):{ }),
      "verify.cjs":"require('node:assert/strict').equal(require('./"+file+"').quote(),2); require('node:fs').appendFileSync('passed.txt','ok\\n');",
    };
    await mkdir(project,{recursive:true});
    for(const [path,text] of Object.entries(files)){
      await mkdir(join(project,path,".."),{recursive:true});
      await writeFile(join(project,path),text);
    }
    await new Promise((ok, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", ok); });
    const env = {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, OPENAI_MODEL: "local-fixture", OPENAI_API_KEY: "offline",
      OPENAI_BASE_URL: "http://127.0.0.1:" + server.address().port + "/v1", OPENAI_MAX_PROVIDER_RETRIES: "0",
      HARNESS_AGENT_PROMPT: "coding-v2", HARNESS_MEMORY: "0",
    };
    const args = [join(root, "apps/cli/dist/main.js"), "--data-dir", join(dir, "data"), "run", project, goal, "--verify", "node verify.cjs"];
    await new Promise((ok, reject) => {
      const child = execFile(process.execPath, args, { cwd: dir, env, timeout: 60000 }, (err, stdout, stderr) => {
        if (failure) return reject(failure);
        if (deny) {
          if (!err || err.code !== 1 || stdout.includes("grade: verified_complete")) return reject(new Error(stdout + stderr));
        } else if (err || !stdout.includes("grade: verified_complete")) return reject(err ?? new Error(stdout + stderr));
        run.approvals = (stderr.match(/allowed for this call/g) ?? []).length;
        ok();
      });
      child.stdin.end((deny ? "deny\n" : "allow\n").repeat(8));
    });
    assert.equal(run.phase, "done");
    if (deny) {
      assert.equal(run.approvals, 0);
      await assert.rejects(readFile(join(project, "passed.txt"), "utf8"), {code: "ENOENT"});
    } else {
      assert(run.approvals >= 2);
      assert.equal(await readFile(join(project, "passed.txt"), "utf8"), "ok\n");
    }
    for (const [path, text] of Object.entries(files)) {
      const actual = await readFile(join(project, path), "utf8");
      assert.equal(actual, path === file && !deny ? source.replace("return 1","return 2") : text);
      if (path === file) {
        assert.equal(run.before, hash(source));
        if (!deny) assert.equal(run.after, hash(actual));
      }
    }
    return run;
  } finally {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
    await rm(dir, { recursive: true, force: true, maxRetries: 8 });
  }
}

assert(process.argv[2], "Supply a compiled baseline checkout directory.");
for (const dense of [true, false]) {
  const baseline = await probe(resolve(process.argv[2]), dense);
  const candidate = await probe(fileURLToPath(new URL("../../", import.meta.url)), dense);
  console.log(JSON.stringify({ baseline, candidate }));
  for (const field of ["before", "after", "approvals"]) assert.equal(baseline[field], candidate[field]);

  assert.deepEqual(candidate.tools, ["symbol_search","read_file","edit_file"]);
  assert.deepEqual(baseline.tools, dense ? ["symbol_search", ...candidate.tools] : candidate.tools);
  assert.equal(baseline.requests - candidate.requests, dense ? 1 : 0);
  if (dense) assert(candidate.discoveryBytes < baseline.discoveryBytes);
  else assert(Math.abs(candidate.discoveryBytes - baseline.discoveryBytes) <= 50);
}

const deniedBaseline = await probe(resolve(process.argv[2]), true, true);
const deniedCandidate = await probe(fileURLToPath(new URL("../../", import.meta.url)), true, true);
assert.equal(deniedBaseline.approvals, 0);
assert.equal(deniedCandidate.approvals, 0);
console.log(JSON.stringify({ deniedBaseline, deniedCandidate }));

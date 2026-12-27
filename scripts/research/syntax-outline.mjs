// Offline compiled CLI comparison. Supply a compiled baseline directory.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createAuditWorkspace } from "./source-audit-20261007/process-owner.mjs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// --structure compares a baseline that already has outline with the scoped view.
const compareStructure = process.argv.includes("--structure");
const hash = text => createHash("sha256").update(text).digest("hex");
const file = "src/prices.cjs";
const implementation = "function quoteRetail() {\n  return 1;\n}";
const prelude = compareStructure
  ? "function calculate() {\n" + Array.from({ length: 64 }, (_, i) => `  const quotePart${i} = ${i};\n`).join("") + "}\n"
  : "";
const source = prelude + "/* Usage examples\n" + "function quoteRetail() { return sample; }\n".repeat(12)
  + "*/\n" + implementation + "\nexports.quote = quoteRetail;\n";
const goal = "Find the sole quote-prefixed function in src/prices.cjs. Ignore commented examples. Confirm the declaration with syntax tags, read its versioned range, change its return value to 2 and verify.";
const named = symbol => ["symbol_search", { path: file, mode: "syntax", symbol, role: "definition", nameMatch: "exact" }];

// Each arm needs syntax evidence before requesting the same versioned range.
// A caller that knows the name already can go straight to a named lookup.
function decide(run, body) {
  if (run.phase === "done") return [];
  const last = body.messages.filter(m => m.role === "tool").at(-1)?.content;
  if (!last) {
    const tool = body.tools.find(t => t.function.name === "symbol_search").function;
    run.schemaBytes = Buffer.byteLength(JSON.stringify(tool));
    run.outline = tool.parameters.properties.mode.enum.includes("outline");
    if (run.known) return named("quoteRetail");
    if (compareStructure) {
      assert(run.outline);
      const fields = tool.parameters.properties;
      run.scoped = !!fields.outlineScope && !!fields.outlineQuery;
      return ["symbol_search", { path: file, mode: "outline", maxResults: 8,
        ...(run.scoped ? { outlineScope: "structure", outlineQuery: "quote" } : {}) }];
    }
    if (run.outline) return ["symbol_search", { path: file, mode: "outline" }];
    run.phase = "findName";
    return ["grep_search", { path: file, pattern: "^function quote[a-zA-Z]+", includeSummary: true }];
  }
  if (run.deny && run.phase === "receipt") { run.phase = "done"; return []; }
  const result = JSON.parse(last);
  if (run.phase === "findName") {
    run.discoveryBytes += Buffer.byteLength(last);
    assert.equal(result.summary.complete, true);
    const names = new Set(result.hits.map(hit => /^function (quote\w+)/.exec(hit.text)[1]));
    assert.equal(names.size, 1);
    run.phase = "discover";
    return named([...names][0]);
  }
  if (run.phase === "discover") {
    run.discoveryBytes += Buffer.byteLength(last);
    if (compareStructure && result.limitReason === "max_results" && !run.retried) {
      assert.equal(result.complete, false);
      assert.equal(result.sha256, hash(source));
      run.retried = true;
      return ["symbol_search", { path: file, mode: "outline", maxResults: 128 }];
    }
    if (run.scoped) {
      assert.equal(result.outlineScope, "structure");
      assert.equal(result.definitionsObserved, 2);
      assert.equal(result.definitionsMatched, 1);
    }
    assert.equal(result.complete, true);
    const hits = result.hits.filter(hit => hit.kind === "function_declaration" && hit.name.startsWith("quote"));
    assert.equal(hits.length, 1);
    const [hit] = hits;
    if (result.mode === "outline") assert(!("text" in hit));
    run.version = result.sha256 ?? hit.sha256;
    assert.equal(run.version, hash(source));
    assert(hit.declarationRange);
    run.phase = "read";
    return ["read_file", { path: file, versioned: true, ranges: [hit.declarationRange] }];
  }
  if (run.phase === "read") {
    assert.equal(result.ranges[0].content, implementation);
    assert.equal(result.sha256, run.version);
    run.before = result.sha256;
    run.phase = "receipt";
    return ["edit_file", { path: file, profile: "strict", expectedSha256: result.sha256, oldText: "return 1", newText: "return 2" }];
  }
  assert.equal(run.phase, "receipt");
  assert.equal(result.replacements, 1);
  run.after = result.sha256;
  run.phase = "done";
  return [];
}
async function probe(root, known, deny = false) {
  const dir = await realpath(await createAuditWorkspace({ prefix: "syntax-outline-" }));
  const project = join(dir, "project");
  const run = { known, deny, phase: "discover", discoveryBytes: 0, tools: [], requests: 0 };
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
      }] } : { role: "assistant", content: "Updated the function. Ready for verification." };
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end("data: " + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: name ? "tool_calls" : "stop" }] }) + "\n\ndata: [DONE]\n\n");
    } catch (error) {
      failure = error;
      response.writeHead(500).end();
    }
  });
  try {
    const files = {
      [file]: source,
      "src/readme.txt": "orientation",
      "verify.cjs": `require('node:assert/strict').equal(require('./${file}').quote(), 2); require('node:fs').appendFileSync('passed.txt', 'ok\\n');`,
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
    const args = [join(root, "apps/cli/dist/main.js"), "--data-dir", join(dir, "data"), "run", project, known ? goal + " Its name is quoteRetail." : goal, "--verify", "node verify.cjs"];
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
      assert.equal(actual, path === file && !deny ? source.replace("return 1", "return 2") : text);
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
for (const [known, deny] of [[false, false], [true, false], [false, true]]) {
  const baseline = await probe(resolve(process.argv[2]), known, deny);
  const candidate = await probe(fileURLToPath(new URL("../../", import.meta.url)), known, deny);
  console.log(JSON.stringify({ baseline, candidate }));
  if (compareStructure) {
    assert(baseline.outline && candidate.outline);
    if (!known) assert(!baseline.scoped && baseline.retried && candidate.scoped && !candidate.retried);
  } else assert(!baseline.outline && candidate.outline);
  for (const field of ["before", "after", "approvals"]) assert.equal(baseline[field], candidate[field]);
  assert.deepEqual(candidate.tools, ["symbol_search", "read_file", "edit_file"]);
  assert.deepEqual(baseline.tools, known ? candidate.tools : [compareStructure ? "symbol_search" : "grep_search", ...candidate.tools]);
  assert.equal(baseline.requests - candidate.requests, known ? 0 : 1);
  if (known) assert.equal(candidate.discoveryBytes, baseline.discoveryBytes);
  else assert(candidate.discoveryBytes < baseline.discoveryBytes);
}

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
const file = "src/display.cjs";
const test = "tests/format-spec.cjs";
const source = "exports.display = (a, b) => a + '-' + b;\r\n";
const goal = "Locate display.cjs and its format-spec.cjs test; fix display to satisfy the test. Do not change tests. Verify.";

function decide(run, body) {
  if (run.phase === "done") return [];
  const last = body.messages.filter(m => m.role === "tool").at(-1)?.content;
  if (!last) {
    const tool = body.tools.find(t => t.function.name === "search_files").function;
    run.schemaBytes = Buffer.byteLength(JSON.stringify(tool));
    run.union = !!tool.parameters.properties.additionalPatterns;
    return ["search_files", { pattern: "display.cjs", includeSummary: true,
      ...(run.union && run.dense ? { additionalPatterns: ["format-spec.cjs"] } : {}) }];
  }
  if (run.deny && run.phase === "receipt") { run.phase = "done"; return []; }
  const result = JSON.parse(last);
  if (run.phase === "discover" || run.phase === "test-search") {
    assert.equal(result.summary.complete, true);
    run.discoveryBytes += Buffer.byteLength(last);
    run.hits.push(...result.hits);
    if (run.phase === "discover" && run.dense && !run.union) {
      run.phase = "test-search";
      return ["search_files", { pattern: "format-spec.cjs", includeSummary: true }];
    }
    assert(run.hits.includes(file));
    if (run.dense) assert(run.hits.includes(test));
    run.phase = "test";
    return ["read_file", { path: test, versioned: true }];
  }
  if (run.phase === "test") {
    run.separator = /'12([.,])34'/.exec(result.content)?.[1];
    assert(run.separator);
    run.phase = "edit-source";
    return ["read_file", { path: file, versioned: true }];
  }
  if (run.phase === "edit-source") {
    run.before = result.sha256;
    assert.equal(result.content.trim(), source.trim());
    run.phase = "receipt";
    return ["edit_file", { path: file, profile: "strict", expectedSha256: result.sha256,
      oldText: "'-'", newText: "'" + run.separator + "'" }];
  }
  assert.equal(run.phase, "receipt");
  assert.equal(result.replacements, 1);
  run.after = result.sha256;
  run.phase = "done";
  return [];
}

async function probe(root, dense, deny = false) {
  const dir = await realpath(await createAuditWorkspace({ prefix: "workspace-discovery-" }));
  const project = join(dir, "project");
  const run = { dense, deny, phase: "discover", discoveryBytes: 0, hits: [], tools: [], requests: 0 };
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
    const files = {
      [file]: source,
      [test]: "require('node:assert/strict').equal(require('../src/display.cjs').display('12','34'), '12,34');",
      "verify.cjs": "require('./tests/format-spec.cjs'); require('node:fs').appendFileSync('passed.txt','ok\\n');",
      "package.json": JSON.stringify({ name: "fixture" }),
      ...(dense ? Object.fromEntries(Array.from({length:60}, (_, i) => ["unrelated/extra"+i+".cjs", "exports.noop = () => {};"])) : {}),
    };
    await mkdir(project, { recursive: true });
    for (const [path, text] of Object.entries(files)) {
      await mkdir(join(project, path, ".."), {recursive:true});
      await writeFile(join(project, path), text);
    }
    await new Promise((ok, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", ok); });
    const env = {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, OPENAI_MODEL: "local-fixture", OPENAI_API_KEY: "offline",
      OPENAI_BASE_URL: "http://127.0.0.1:" + server.address().port + "/v1", OPENAI_MAX_PROVIDER_RETRIES: "0",
      HARNESS_AGENT_PROMPT: "coding-v2", HARNESS_MEMORY: "0",
    };
    const args = [join(root, "apps/cli/dist/main.js"), "--data-dir", join(dir, "data"), "run", project, dense ? goal : "Locate display.cjs and repair against tests/format-spec.cjs. Do not change tests. Verify.", "--verify", "node verify.cjs"];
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
      assert.equal(actual, path === file && !deny ? source.replace("'-'", "','") : text);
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
  assert.deepEqual([...baseline.hits].sort(), [...candidate.hits].sort());
  assert.deepEqual(candidate.tools, ["search_files", "read_file", "read_file", "edit_file"]);
  assert.deepEqual(baseline.tools, dense ? ["search_files", ...candidate.tools] : candidate.tools);
  assert.equal(baseline.requests - candidate.requests, dense ? 1 : 0);
  if (dense) assert(candidate.discoveryBytes < baseline.discoveryBytes);
  else assert.equal(candidate.discoveryBytes, baseline.discoveryBytes);
}

const deniedBaseline = await probe(resolve(process.argv[2]), true, true);
const deniedCandidate = await probe(fileURLToPath(new URL("../../", import.meta.url)), true, true);
assert.equal(deniedBaseline.approvals, 0);
assert.equal(deniedCandidate.approvals, 0);
console.log(JSON.stringify({ deniedBaseline, deniedCandidate }));

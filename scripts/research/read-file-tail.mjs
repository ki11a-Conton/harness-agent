/* Real compiled CLI, local scripted SSE provider; no paid model. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createAuditWorkspace } from "./source-audit-20261007/process-owner.mjs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const hash = text => createHash("sha256").update(text).digest("hex");
const file = "src/quote.cjs";
const before = "exports.quote = () => 1;\n";
const after = before.replace("=> 1", "=> 2");
const lastLines = "FINAL FAILURE: src/quote.cjs\nEXPECTED: quote returns 2";
const goal = "Read build.log's final two lines to identify the exact failing module and expected result. Fix only that module and verify. Do not modify the log.";
const maxBytes = 4096;
function decide(run, body) {
  if (run.phase === "done") return [];
  const previous = body.messages.filter(m => m.role === "tool").at(-1)?.content;
  if (!previous) {
    const schema = body.tools.find(t => t.function.name === "read_file").function;
    run.supportsTail = !!schema.parameters.properties.tailLines;
    run.schemaBytes = Buffer.byteLength(JSON.stringify(schema));
    run.providerSchema = schema.parameters;
    return ["read_file", run.supportsTail
      ? { path: "build.log", tailLines: 2, maxBytes }
      : { path: "build.log", offset: 1, limit: 100, maxBytes }];
  }
  if (run.deny && run.phase === "edit") { run.phase = "done"; return []; }
  const result = JSON.parse(previous);
  if (run.phase === "discover") {
    run.discoveryBytes += Buffer.byteLength(previous);
    if (run.supportsTail) {
      assert.equal(result.tailComplete, true); assert.equal(result.returnedLines, 2);
      assert(result.scannedBytes <= maxBytes + 1);
      assert(!("sha256" in result) && !("totalLines" in result));
      assert.equal(result.content, lastLines);
    } else if (!result.content.endsWith(lastLines)) {
      assert(!run.retried && result.truncated && result.totalLines > 2);
      run.retried = true;
      return ["read_file", { path: "build.log", offset: result.totalLines - 1, limit: 2, maxBytes }];
    }
    assert(result.content.endsWith(lastLines));
    run.phase = "read";
    return ["read_file", { path: file, versioned: true }];
  }
  if (run.phase === "read") {
    assert.equal(result.content, before); assert.equal(result.sha256, hash(before));
    run.before = result.sha256; run.phase = "edit";
    return ["edit_file", { path: file, profile: "strict", expectedSha256: run.before, oldText: "=> 1", newText: "=> 2" }];
  }
  assert.equal(run.phase, "edit"); assert.equal(result.replacements, 1);
  run.after = result.sha256; run.phase = "done";
  return [];
}

async function probe(root, dense, deny = false) {
  const run = { dense, deny, phase: "discover", discoveryBytes: 0, tools: [], requests: 0 };
  const dir = await realpath(await createAuditWorkspace({ prefix: "read-tail-" }));
  const project = join(dir, "project");
  let failure;
  const server = createServer(async (request, response) => {
    try {
      assert.equal(request.url, "/v1/chat/completions");
      let raw = ""; for await (const chunk of request) raw += chunk;
      const [name, args] = decide(run, JSON.parse(raw));
      run.requests++; if (name) run.tools.push(name);
      const delta = name ? { role: "assistant", content: null, tool_calls: [{
        index: 0, id: "call_" + run.requests, type: "function", function: { name, arguments: JSON.stringify(args) },
      }] } : { role: "assistant", content: "Ready for independent verification." };
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end("data: " + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: name ? "tool_calls" : "stop" }] }) + "\n\ndata: [DONE]\n\n");
    } catch (error) { failure = error; response.writeHead(500).end(); }
  });
  try {
    const files = {
      "build.log": (dense ? Array.from({ length: 2000 }, (_, index) =>
        "DEBUG previous successful check " + index + " " + "x".repeat(35) + "\n").join("") : "") + lastLines,
      [file]: before,
      "verify.cjs": "require('node:assert/strict').equal(require('./" + file + "').quote(),2); require('node:fs').appendFileSync('passed.txt','ok\\n');",
    };
    for (const [name, input] of Object.entries(files)) {
      const path = join(project, name);
      await mkdir(dirname(path), { recursive: true }); await writeFile(path, input);
    }
    await new Promise((ok, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", ok); });
    const env = {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      OPENAI_MODEL: "local-fixture", OPENAI_API_KEY: "offline",
      OPENAI_BASE_URL: "http://127.0.0.1:" + server.address().port + "/v1", OPENAI_MAX_PROVIDER_RETRIES: "0",
      HARNESS_AGENT_PROMPT: "coding-v2", HARNESS_MEMORY: "0",
    };
    const args = [join(root, "apps/cli/dist/main.js"), "--data-dir", join(dir, "data"), "run", project, goal, "--verify", "node verify.cjs"];
    await new Promise((ok, reject) => {
      const child = execFile(process.execPath, args, { cwd: dir, env, timeout: 60000 }, (error, stdout, stderr) => {
        if (failure) return reject(failure);
        if (deny) {
          if (!error || error.code !== 1 || stdout.includes("grade: verified_complete")) return reject(new Error(stdout + stderr));
        } else if (error || !stdout.includes("grade: verified_complete")) return reject(error ?? new Error(stdout + stderr));
        run.approvals = (stderr.match(/allowed for this call/g) ?? []).length;
        run.exit = error?.code ?? 0;
        ok();
      });
      child.stdin.end((deny ? "deny\n" : "allow\n").repeat(8));
    });
    assert.equal(run.phase, "done"); assert.equal(run.before, hash(before));
    assert.equal(run.approvals, deny ? 0 : 2);
    if (deny) await assert.rejects(readFile(join(project, "passed.txt"), "utf8"), { code: "ENOENT" });
    else {
      assert.equal(run.after, hash(after));
      assert.equal(await readFile(join(project, "passed.txt"), "utf8"), "ok\n");
    }
    for (const [path, contents] of Object.entries(files)) assert.equal(await readFile(join(project, path), "utf8"), path === file && !deny ? after : contents);
    return run;
  } finally {
    server.closeAllConnections(); await new Promise(done => server.close(done));
    await rm(dir, { recursive: true, force: true, maxRetries: 8 });
  }
}

assert(process.argv[2], "Pass compiled baseline checkout directory.");
const baselineRoot = resolve(process.argv[2]);
const candidateRoot = fileURLToPath(new URL("../../", import.meta.url));
// Resume config freezes compiled prompt text; no same-version prompt drift.
const policy = async root => (await import(pathToFileURL(join(root, "packages/harness/dist/coding-prompt-policy.js")).href)).createCodingPromptPolicy;
const oldPolicy = await policy(baselineRoot), newPolicy = await policy(candidateRoot);
for (const version of ["coding-v1", "coding-v2", ...[
  "progress", "focus", "handoff", "handoff-chain", "ranges", "coverage", "evidence", "receipt-review", "batch-recovery"
].map(s => "coding-v2-" + s)]) assert.deepEqual(newPolicy(version), oldPolicy(version), version);
console.log("All 11 frozen coding prompt policies identical.");
for (const [dense, deny] of [[true,false],[false,false],[true,true]]) {
  const baseline = await probe(baselineRoot, dense, deny);
  const candidate = await probe(candidateRoot, dense, deny);
  assert.equal(candidate.providerSchema.type, "object");
  assert.deepEqual(candidate.providerSchema.required, ["path"]);
  assert.deepEqual(candidate.providerSchema.properties.tailLines.type, "integer");
  assert.equal(candidate.providerSchema.properties.tailLines.exclusiveMinimum, 0);
  assert.equal(candidate.providerSchema.properties.tailLines.maximum, 2000);
  delete candidate.providerSchema.properties.tailLines;
  // The shared pre-merge baseline predates the optional full-read digest.
  // Account for only that known addition, and compare it unchanged when present.
  if (!Object.hasOwn(baseline.providerSchema.properties, "compareSha256")) {
    const { compareSha256 } = candidate.providerSchema.properties;
    assert.equal(compareSha256.type, "string");
    assert.equal(compareSha256.pattern, "^[a-fA-F0-9]{64}$");
    assert.match(compareSha256.description, /full versioned=true reads/);
    delete candidate.providerSchema.properties.compareSha256;
  }
  // Actual provider-visible JSON schema must retain every legacy property.
  assert.deepEqual(candidate.providerSchema, baseline.providerSchema);
  delete baseline.providerSchema; delete candidate.providerSchema;
  console.log(JSON.stringify({ baseline, candidate }));
  assert(!baseline.supportsTail && candidate.supportsTail);
  assert.equal(baseline.exit, candidate.exit);
  assert.equal(baseline.before, candidate.before); assert.equal(baseline.after, candidate.after);
  assert.equal(baseline.approvals, candidate.approvals);
  assert.deepEqual(candidate.tools, ["read_file","read_file","edit_file"]);
  assert.deepEqual(baseline.tools, dense ? ["read_file", ...candidate.tools] : candidate.tools);
  assert.equal(baseline.requests - candidate.requests, dense ? 1 : 0);
  if (dense) assert(candidate.discoveryBytes < baseline.discoveryBytes);
}

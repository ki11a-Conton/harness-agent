/* Real CLI paired local scripted model; same files/task/verifier, no paid model. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createAuditWorkspace } from "./source-audit-20261007/process-owner.mjs";
import { dirname, join, resolve } from "node:path";

const hash = text => createHash("sha256").update(text).digest("hex");
const file = "src/consumer.mjs";
const before = "import { calculate } from './engine.mjs';\nexport const value = calculate(1);\n";
const after = before.replace("calculate(1)", "calculate(2)");
const task = "Locate the actual calculate call reference in src, ignoring import and definition occurrences, change its argument from 1 to 2. Do not modify definition, imports, or other files. Verify.";
const query = { symbol: "calculate", path: "src", mode: "syntax", maxResults: 3 };

function decide(run, body) {
  const previous = body.messages.filter(m => m.role === "tool").at(-1)?.content;
  if (!previous) {
    const schema = body.tools.find(t => t.function.name === "symbol_search").function;
    run.supportsRole = schema.parameters.properties.role?.enum?.includes("reference") ?? false;
    return ["symbol_search", { ...query, ...(run.supportsRole ? { role: "reference" } : {}) }];
  }
  const result = JSON.parse(previous);
  if (run.phase === "search") {
    run.searchBytes += Buffer.byteLength(previous);
    run.searchResults.push(result);
    assert.equal(result.semantic, false);
    if (run.supportsRole) assert.equal(result.roleFilter, "reference");
    const references = result.hits.filter(hit => hit.role === "reference");
    if (!references.length) {
      assert(!run.retried && run.dense && !run.supportsRole && result.limitReason === "max_results");
      run.retried = true;
      return ["symbol_search", { ...query, maxResults: 10 }];
    }
    assert.equal(references.length, 1);
    assert(result.complete);
    const [hit] = references;
    assert.equal(hit.file, file); assert.equal(hit.line, 2);
    run.hitSha = hit.sha256;
    run.phase = "read";
    return ["read_file", { path: hit.file, versioned: true }];
  }
  if (run.phase === "read") {
    assert.equal(result.content, before);
    assert.equal(result.sha256, hash(before)); assert.equal(result.sha256, run.hitSha);
    run.before = result.sha256;
    run.phase = "edit";
    return ["edit_file", { path: file, profile: "strict", expectedSha256: run.before, oldText: "calculate(1)", newText: "calculate(2)" }];
  }
  assert.equal(run.phase, "edit"); assert.equal(result.replacements, 1);
  run.after = result.sha256; run.phase = "done";
  return [];
}

async function probe(root, dense) {
  const run = { dense, phase: "search", searchBytes: 0, searchResults: [], tools: [], requests: 0 };
  const dir = await realpath(await createAuditWorkspace({ prefix: "symbol-role-" }));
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
      }] } : { role: "assistant", content: "Updated the calculate call. Ready for verification." };
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end("data: " + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: name ? "tool_calls" : "stop" }] }) + "\n\ndata: [DONE]\n\n");
    } catch (error) { failure = error; response.writeHead(500).end(); }
  });
  try {
    const files = {
      ...(dense ? Object.fromEntries([0, 1, 2, 3].map(i =>
        ["src/example" + i + ".mjs", "export function calculate(n) { return n; }\n"])) : {}),
      [file]: before, "src/engine.mjs": "export function calculate(n) { return n * 10; }\n",
      "verify.mjs": "import assert from 'node:assert/strict';\nimport { value } from './" + file + "';\nimport { appendFileSync } from 'node:fs';\nassert.equal(value, 20); appendFileSync('passed.txt', 'ok\\n');\n",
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
    const args = [join(root, "apps/cli/dist/main.js"), "--data-dir", join(dir, "data"), "run", project, task, "--verify", "node verify.mjs"];
    await new Promise((ok, reject) => {
      const child = execFile(process.execPath, args, { cwd: dir, env, timeout: 60000 },
        (error, stdout, stderr) => {
          if (failure || error) return reject(failure ?? new Error(stdout + stderr, { cause: error }));
          if (!stdout.includes("grade: verified_complete")) return reject(new Error(stdout + stderr));
          run.approvals = (stderr.match(/allowed for this call/g) ?? []).length;
          run.grade = "verified_complete"; ok();
        });
      child.stdin.end("allow\n".repeat(8));
    });
    assert.equal(run.phase, "done"); assert.equal(run.after, hash(after));
    assert.equal(await readFile(join(project, "passed.txt"), "utf8"), "ok\n");
    for (const [path, contents] of Object.entries(files)) {
      assert.equal(await readFile(join(project, path), "utf8"), path === file ? after : contents);
    }
    return run;
  } finally {
    server.closeAllConnections(); await new Promise(done => server.close(done));
    await rm(dir, { recursive: true, force: true, maxRetries: 8 });
  }
}
assert(process.argv[2], "Pass compiled checkout directory.");
for (const dense of [true, false]) {
  const result = await probe(resolve(process.argv[2]), dense);
  const expected = dense && !result.supportsRole
    ? ["symbol_search", "symbol_search", "read_file", "edit_file"] : ["symbol_search", "read_file", "edit_file"];
  assert.deepEqual(result.tools, expected);
  assert.equal(result.requests, expected.length + 1); assert.equal(result.approvals, 2);
  console.log(JSON.stringify(result));
}

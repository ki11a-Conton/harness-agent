/* Paired real CLI using its production repo_map and a local scripted model. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createAuditWorkspace } from "./source-audit-20261007/process-owner.mjs";
import { dirname, join, resolve } from "node:path";

const hash = text => createHash("sha256").update(text).digest("hex");
const file = "src/live.mjs";
const before = "export function calculateTotal(n) { return n * 10; }\n";
const after = before.replace("n * 10", "n * 20");
const task = "The production calculateTotal function is under src. Obtain its task-related code graph, locate the implementation, change its multiplier from 10 to 20, and independently verify. Avoid modifying any unrelated files.";
const query = { query: "Find `calculateTotal` declaration", queryPath: "src", maxCodeTokens: 512 };

function decide(run, body) {
  const previous = body.messages.filter(m => m.role === "tool").at(-1)?.content;
  if (!previous) {
    const schema = body.tools.find(t => t.function.name === "repo_map").function;
    run.supportsOnly = !!schema.parameters.properties.includeOverview;
    return ["repo_map", { ...query, ...(run.supportsOnly ? { includeOverview: false } : {}) }];
  }
  const output = JSON.parse(previous);
  if (run.phase === "map") {
    run.mapBytes += Buffer.byteLength(previous);
    if (run.supportsOnly) {
      assert.equal(output.overviewOmitted, true);
      assert.deepEqual(Object.keys(output).sort(), ["overviewOmitted", "relevantCode"]);
    } else {
      assert.equal(output.complete, true);
      assert.equal(output.fileCount, run.dense ? 83 : 2);
    }
    const graph = output.relevantCode;
    assert.equal(graph.scope, "src"); assert.equal(graph.semantic, false);
    assert.equal(graph.filesIndexed, 1); assert.equal(graph.complete, true);
    assert.equal(graph.files.length, 1);
    const [hit] = graph.files;
    assert.equal(hit.path, file);
    assert(hit.symbols.some(symbol => symbol.name === "calculateTotal"));
    run.graph = graph; run.hitSha = hit.sha256; run.phase = "read";
    return ["read_file", { path: hit.path, versioned: true }];
  }
  if (run.phase === "read") {
    assert.equal(output.content, before); assert.equal(output.sha256, hash(before));
    assert.equal(output.sha256, run.hitSha); run.before = output.sha256;
    run.phase = "edit";
    return ["edit_file", { path: file, profile: "strict", expectedSha256: run.before, oldText: "n * 10", newText: "n * 20" }];
  }
  assert.equal(run.phase, "edit"); assert.equal(output.replacements, 1);
  run.after = output.sha256; run.phase = "done";
  return [];
}

async function probe(root, dense) {
  const run = { dense, phase: "map", mapBytes: 0, tools: [], requests: 0 };
  const dir = await realpath(await createAuditWorkspace({ prefix: "repo-map-query-only-" }));
  const project = join(dir, "project");
  let failure;
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.url, "/v1/chat/completions");
      let raw = ""; for await (const chunk of req) raw += chunk;
      const [name, args] = decide(run, JSON.parse(raw));
      run.requests++; if (name) run.tools.push(name);
      const delta = name ? { role: "assistant", content: null, tool_calls: [{
        index: 0, id: "call_" + run.requests, type: "function", function: { name, arguments: JSON.stringify(args) },
      }] } : { role: "assistant", content: "Updated calculateTotal. Ready for verification." };
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end("data: " + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: name ? "tool_calls" : "stop" }] }) + "\n\ndata: [DONE]\n\n");
    } catch (error) { failure = error; res.writeHead(500).end(); }
  });
  try {
    const files = {
      ...(dense ? {
        ...Object.fromEntries(Array.from({ length: 80 }, (_, i) => ["archive/snapshots/inactive-module-" + String(i).padStart(3, "0") + ".txt", "unrelated archive\n"])),
        "archive/package.json": '{"name":"archive-package","version":"1.0.0"}\n',
      } : {}),
      [file]: before,
      "verify.mjs": "import assert from 'node:assert/strict';\nimport { calculateTotal } from './" + file + "';\nimport { appendFileSync } from 'node:fs';\nassert.equal(calculateTotal(3), 60); assert.equal(calculateTotal(0), 0); appendFileSync('passed.txt', 'ok\\n');\n",
    };
    for (const [name, input] of Object.entries(files)) {
      const path = join(project, name); await mkdir(dirname(path), { recursive: true }); await writeFile(path, input);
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
          run.approvals = (stderr.match(/allowed for this call/g) ?? []).length; run.grade = "verified_complete"; ok();
        });
      child.stdin.end("allow\n".repeat(8));
    });
    assert.equal(run.phase, "done"); assert.equal(run.after, hash(after));
    assert.equal(await readFile(join(project, "passed.txt"), "utf8"), "ok\n");
    for (const [path, contents] of Object.entries(files)) assert.equal(await readFile(join(project, path), "utf8"), path === file ? after : contents);
    return run;
  } finally {
    server.closeAllConnections(); await new Promise(done => server.close(done));
    await rm(dir, { recursive: true, force: true, maxRetries: 8 });
  }
}
const roots = process.argv.slice(2).map(path => resolve(path));
assert(roots.length >= 1 && roots.length <= 2, "Pass one compiled checkout, or baseline and candidate.");
for (const dense of [true, false]) {
  const arms = [];
  for (const root of roots) {
    const result = await probe(root, dense);
    assert.deepEqual(result.tools, ["repo_map", "read_file", "edit_file"]);
    assert.equal(result.requests, 4); assert.equal(result.approvals, 2);
    arms.push(result); console.log(JSON.stringify(result));
  }
  if (arms.length === 2) {
    assert.equal(arms[0].supportsOnly, false); assert.equal(arms[1].supportsOnly, true);
    // The candidate is not a cheaper ranking or an incomplete substitute.
    assert.deepEqual(arms[0].graph, arms[1].graph);
    assert.equal(arms[0].after, arms[1].after);
    assert(arms[0].mapBytes > arms[1].mapBytes);
  }
}

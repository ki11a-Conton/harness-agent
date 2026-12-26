/* Offline, schema-aware scripted-model comparison on compiled checkouts.
   No paid model; identical files, task, verifier, depth and initial cap. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createAuditWorkspace } from "./source-audit-20261007/process-owner.mjs";
import { dirname, join, resolve } from "node:path";

const hash = text => createHash("sha256").update(text).digest("hex");
const file = "services/10-live/quote.cjs";
const before = "exports.quote = () => 1;\n", after = "exports.quote = () => 2;\n";
const task = "Orient in services with a bounded tree up to three directory levels and four entries. Locate the live production quote implementation, change the quote to return 2, and verify. Do not modify any other files.";
const tree = { path: "services", depthBase: "scope", depth: 3, maxEntries: 4, includeSummary: true };

function decide(run, body) {
  const previous = body.messages.filter(m => m.role === "tool").at(-1)?.content;
  if (!previous) {
    const schema = body.tools.find(t => t.function.name === "repo_tree").function;
    run.supportsBreadth = schema.parameters.properties.traversal?.enum?.includes("breadth-first") ?? false;
    return ["repo_tree", { ...tree, ...(run.supportsBreadth ? { traversal: "breadth-first" } : {}) }];
  }
  const result = JSON.parse(previous);
  if (run.phase === "tree") {
    run.treeBytes += Buffer.byteLength(previous);
    run.treeResults.push(result);
    const fileEntry = result.entries.find(entry => entry.type === "file" && /\/10-live\/quote\.cjs$/.test(entry.path));
    if (!fileEntry) {
      assert(!run.retried && run.dense && !run.supportsBreadth && result.summary.limitReached);
      run.retried = true;
      // A narrower depth is a valid old-tool recovery. Keep the same result cap.
      return ["repo_tree", { ...tree, depth: 2 }];
    }
    assert.equal(fileEntry.path, file);
    assert(!result.summary.unavailableScope);
    run.phase = "read";
    return ["read_file", { path: fileEntry.path, versioned: true }];
  }
  if (run.phase === "read") {
    assert.equal(result.content, before);
    assert.equal(result.sha256, hash(before));
    run.before = result.sha256;
    run.phase = "edit";
    return ["edit_file", { path: file, profile: "strict", expectedSha256: run.before, oldText: "=> 1", newText: "=> 2" }];
  }
  assert.equal(run.phase, "edit");
  assert.equal(result.replacements, 1);
  run.after = result.sha256;
  run.phase = "done";
  return [];
}

async function probe(root, dense) {
  const run = { dense, phase: "tree", treeBytes: 0, treeResults: [], tools: [], requests: 0 };
  const dir = await realpath(await createAuditWorkspace({ prefix: "repo-tree-breadth-" }));
  const project = join(dir, "project");
  let failure;
  const server = createServer(async (request, response) => {
    try {
      assert.equal(request.url, "/v1/chat/completions");
      let raw = "";
      for await (const chunk of request) raw += chunk;
      const [name, args] = decide(run, JSON.parse(raw));
      run.requests++;
      if (name) run.tools.push(name);
      const delta = name ? { role: "assistant", content: null, tool_calls: [{
        index: 0, id: "call_" + run.requests, type: "function", function: { name, arguments: JSON.stringify(args) },
      }] } : { role: "assistant", content: "Updated the live quote. Ready for verification." };
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end("data: " + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: name ? "tool_calls" : "stop" }] }) + "\n\ndata: [DONE]\n\n");
    } catch (error) {
      failure = error;
      response.writeHead(500).end();
    }
  });
  try {
    const files = {
      ...(dense ? Object.fromEntries(["a", "b", "c"].map(name =>
        ["services/00-archive/copies/" + name + ".cjs", "exports.quote = () => 99;\n"])) : {}),
      [file]: before,
      "verify.cjs": "require('node:assert/strict').equal(require('./" + file + "').quote(), 2); require('node:fs').appendFileSync('passed.txt', 'ok\\n');\n",
    };
    for (const [name, input] of Object.entries(files)) {
      const path = join(project, name);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, input);
    }
    await new Promise((ok, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", ok); });
    const env = {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      OPENAI_MODEL: "local-fixture", OPENAI_API_KEY: "offline",
      OPENAI_BASE_URL: "http://127.0.0.1:" + server.address().port + "/v1", OPENAI_MAX_PROVIDER_RETRIES: "0",
      HARNESS_AGENT_PROMPT: "coding-v2", HARNESS_MEMORY: "0",
    };
    const args = [join(root, "apps/cli/dist/main.js"), "--data-dir", join(dir, "data"), "run", project, task, "--verify", "node verify.cjs"];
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
    assert.equal(run.phase, "done");
    assert.equal(run.after, hash(after));
    assert.equal(await readFile(join(project, "passed.txt"), "utf8"), "ok\n");
    for (const [path, contents] of Object.entries(files)) {
      assert.equal(await readFile(join(project, path), "utf8"), path === file ? after : contents);
    }
    return run;
  } finally {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
    await rm(dir, { recursive: true, force: true, maxRetries: 8 });
  }
}

assert(process.argv[2], "Pass compiled checkout directory.");
for (const dense of [true, false]) {
  const result = await probe(resolve(process.argv[2]), dense);
  const expected = dense && !result.supportsBreadth
    ? ["repo_tree", "repo_tree", "read_file", "edit_file"] : ["repo_tree", "read_file", "edit_file"];
  assert.deepEqual(result.tools, expected);
  assert.equal(result.requests, expected.length + 1);
  assert.equal(result.approvals, 2);
  console.log(JSON.stringify(result));
}

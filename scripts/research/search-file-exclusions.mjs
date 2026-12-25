/* Offline scripted-model comparison. Run against a compiled checkout;
   no real model or external endpoint is used. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const hash = text => createHash("sha256").update(text).digest("hex");
const file = "services/production/shipping.cjs";
const before = "exports.quote = () => 1;\n";
const after = "exports.quote = () => 2;\n";
const goal = "Locate the production shipping module under services by its filename, ignoring generated and test copies. Change its quote to return 2. Do not modify other files. Verify.";

function decide(run, body) {
  const previous = body.messages.filter(m => m.role === "tool").at(-1)?.content;
  if (!previous) {
    const schema = body.tools.find(t => t.function.name === "search_files").function;
    run.exclusions = !!schema.parameters.properties.excludeGlobs;
    const args = { path: "services", pattern: "shipping*.cjs", maxResults: 2, includeSummary: true };
    return ["search_files", { ...args, ...(run.exclusions && run.dense ? { excludeGlobs: ["**/00-generated/**", "*.test.cjs"] } : {}) }];
  }
  if (run.phase === "search") {
    run.searchBytes += Buffer.byteLength(previous);
    const { summary, hits } = JSON.parse(previous);
    run.searchResults.push({ summary, hits });
    const matches = hits.filter(path => !path.includes("/00-generated/") && !path.endsWith(".test.cjs"));
    if (!matches.length) {
      assert(!run.retried && run.dense && !run.exclusions && summary.limitReached);
      run.retried = true;
      return ["search_files", { path: "services", pattern: "shipping*.cjs", includeSummary: true, maxResults: 6 }];
    }
    assert.deepEqual(matches, [file]);
    assert(summary.complete);
    run.phase = "read";
    return ["read_file", { path: matches[0], versioned: true }];
  }
  const result = JSON.parse(previous);
  if (run.phase === "read") {
    assert.equal(result.content, before);
    run.before = result.sha256;
    assert.equal(run.before, hash(before));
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
  const run = { dense, phase: "search", searchBytes: 0, searchResults: [], tools: [], requests: 0 };
  const dir = await realpath(await mkdtemp(join(tmpdir(), "search-exclusions-")));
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
      }] } : { role: "assistant", content: "Updated the production quote. Ready for verification." };
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end("data: " + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: name ? "tool_calls" : "stop" }] }) + "\n\ndata: [DONE]\n\n");
    } catch (error) {
      failure = error;
      response.writeHead(500).end();
    }
  });
  try {
    const files = {
      ...(dense ? {
        "services/00-generated/a/shipping.cjs": "exports.quote = () => 99;\n",
        "services/00-generated/b/shipping.cjs": "exports.quote = () => 99;\n",
        "services/01-tests/shipping.test.cjs": "exports.quote = () => 100;\n",
      } : {}),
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
    const args = [join(root, "apps/cli/dist/main.js"), "--data-dir", join(dir, "state"), "run", project, goal, "--verify", "node verify.cjs"];
    await new Promise((ok, reject) => {
      const child = execFile(process.execPath, args, { cwd: dir, env, timeout: 60000 },
        (error, stdout, stderr) => {
          if (failure || error) return reject(failure ?? new Error(stdout + stderr, { cause: error }));
          if (!stdout.includes("grade: verified_complete")) return reject(new Error(stdout + stderr));
          run.approvals = (stderr.match(/allowed for this call/g) ?? []).length;
          run.grade = "verified_complete";
          ok();
        });
      child.stdin.end("allow\n".repeat(8));
    });
    assert.equal(run.phase, "done");
    assert.equal(run.after, hash(after));
    assert.equal(await readFile(join(project, "passed.txt"), "utf8"), "ok\n");
    for (const [path, text] of Object.entries(files)) {
      assert.equal(await readFile(join(project, path), "utf8"), path === file ? after : text);
    }
    return run;
  } finally {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
    await rm(dir, { recursive: true, force: true, maxRetries: 8 });
  }
}

assert(process.argv[2], "Pass compiled checkout directory.");
const root = resolve(process.argv[2]);
for (const dense of [true, false]) {
  const result = await probe(root, dense);
  const expectedTools = !result.exclusions && dense ? ["search_files", "search_files", "read_file", "edit_file"]
    : ["search_files", "read_file", "edit_file"];
  assert.deepEqual(result.tools, expectedTools);
  assert.equal(result.requests, expectedTools.length + 1);
  assert.equal(result.approvals, 2);
  if (dense && result.exclusions) {
    assert.deepEqual(result.searchResults, [{ hits: [file], summary: { complete: true, limitReached: false, excludedFiles: 1, excludedDirectories: 1 } }]);
  }
  console.log(JSON.stringify(result));
}

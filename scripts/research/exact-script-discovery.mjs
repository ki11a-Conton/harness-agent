// Offline local SSE, compiled CLI and independently verified identical edit.
// Run from candidate with the compiled baseline checkout as the argument.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const hash = text => createHash("sha256").update(text).digest("hex");
const pkg = "modules/prices";
const manifest = pkg + "/package.json";
const scriptName = "test:zz-display";
const file = pkg + "/display.cjs";
const source = "exports.display = (a, b) => a + '-' + b;\r\n";
const goal = "Find the declared test:zz-display script from modules/prices/package.json, with its workspace runner. Fix the price display based on the test assertion. Do not change tests or other packages. Verify.";

function selectTest(run, command) {
  // Only use the literal source filename for a subsequent read. This experiment
  // never executes a discovered command or treats the discovery as approval.
  const test = /^node ([a-z-]+\.cjs)$/.exec(command)?.[1];
  assert(test);
  run.test = pkg + "/" + test;
  run.phase = "test";
  return ["read_file", { path: run.test, versioned: true }];
}
function decide(run, body) {
  const last = body.messages.filter(m => m.role === "tool").at(-1)?.content;
  if (!last) {
    const tool = body.tools.find(t => t.function.name === "discover_commands").function;
    run.schemaBytes = Buffer.byteLength(JSON.stringify(tool));
    run.focused = !!tool.parameters.properties.scriptName;
    return ["discover_commands", { packageFile: manifest, includeInvocations: true, ...(run.focused ? { scriptName } : {}) }];
  }
  if (run.phase === "discover") {
    const result = JSON.parse(last);
    assert(!result.traversal);
    run.discoveryBytes += Buffer.byteLength(last);
    run.seen = result.discovered.length;
    assert.equal(result.packageSelection.file, manifest);
    assert(result.packageSelection.resolved);
    assert(result.sourceFilesChecked.includes(manifest));
    const row = result.discovered.find(d => d.file === manifest && d.scriptName === scriptName);
    if (!row) {
      assert(!run.focused && run.dense && result.packageSelection.omittedCommands > 0);
      // Discovery provided the runner for the same manifest, not the missing
      // script. Read the actual manifest to inspect that exact declared key.
      const evidence = result.discovered.find(d => d.file === manifest && d.invocation);
      assert(evidence);
      assert.equal(evidence.invocation.command, "npm");
      assert.equal(evidence.invocation.cwd, join(result.root, pkg));
      run.runner = evidence.invocation.command;
      run.phase = "manifest";
      return ["read_file", { path: manifest, versioned: true }];
    }
    if (run.focused) assert.deepEqual(result.scriptSelection, { name: scriptName, resolved: true });
    assert.deepEqual(row.invocation, { command: "npm", args: ["run", scriptName], cwd: join(result.root, pkg) });
    run.runner = row.invocation.command;
    return selectTest(run, row.command);
  }
  const result = JSON.parse(last);
  if (run.phase === "manifest") {
    run.manifestBytes = Buffer.byteLength(last);
    return selectTest(run, JSON.parse(result.content).scripts[scriptName]);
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

async function probe(root, dense) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "exact-script-discovery-")));
  const project = join(dir, "project");
  const run = { dense, phase: "discover", discoveryBytes: 0, manifestBytes: 0, tools: [], requests: 0 };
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
    const scripts = Object.fromEntries(Array.from({ length: dense ? 65 : 0 }, (_, i) => ["test:" + String(i).padStart(2, "0"), "node old.cjs"]));
    const files = {
      "package.json": JSON.stringify({ packageManager: "npm@11.0.0", workspaces: ["modules/*"], scripts: { [scriptName]: "node wrong.cjs" } }),
      [manifest]: JSON.stringify({ scripts: { ...scripts, [scriptName]: "node format-spec.cjs" } }),
      [pkg + "/old.cjs"]: "throw new Error('Do not execute unrelated tests');",
      [file]: source,
      [pkg + "/format-spec.cjs"]: "require('node:assert/strict').equal(require('./display.cjs').display('12','34'), '12,34');",
      "verify.cjs": "require('./modules/prices/format-spec.cjs'); require('node:fs').appendFileSync('passed.txt','ok\\n');",
    };
    await mkdir(join(project, pkg), { recursive: true });
    for (const [path, text] of Object.entries(files)) await writeFile(join(project, path), text);
    await new Promise((ok, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", ok); });
    const env = {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, OPENAI_MODEL: "local-fixture", OPENAI_API_KEY: "offline",
      OPENAI_BASE_URL: "http://127.0.0.1:" + server.address().port + "/v1", OPENAI_MAX_PROVIDER_RETRIES: "0",
      HARNESS_AGENT_PROMPT: "coding-v2", HARNESS_MEMORY: "0",
    };
    const args = [join(root, "apps/cli/dist/main.js"), "--data-dir", join(dir, "state"), "run", project, goal, "--verify", "node verify.cjs"];
    await new Promise((ok, reject) => {
      const child = execFile(process.execPath, args, { cwd: dir, env, timeout: 60000 }, (err, stdout, stderr) => {
        if (failure || err) return reject(failure ?? new Error(stdout + stderr, { cause: err }));
        if (!stdout.includes("grade: verified_complete")) return reject(new Error(stdout + stderr));
        run.grade = "verified_complete";
        run.approvals = (stderr.match(/allowed for this call/g) ?? []).length;
        ok();
      });
      child.stdin.end("allow\n".repeat(8));
    });
    assert.equal(run.phase, "done");
    assert.equal(run.approvals, 2);
    assert.equal(await readFile(join(project, "passed.txt"), "utf8"), "ok\n");
    for (const [path, text] of Object.entries(files)) {
      const actual = await readFile(join(project, path), "utf8");
      assert.equal(actual, path === file ? source.replace("'-'", "','") : text);
      if (path === file) {
        assert.equal(run.before, hash(source));
        assert.equal(run.after, hash(actual));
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
  for (const field of ["test", "before", "after", "approvals", "runner", "grade"]) assert.equal(baseline[field], candidate[field]);
  assert.deepEqual(candidate.tools, ["discover_commands", "read_file", "read_file", "edit_file"]);
  assert.deepEqual(baseline.tools, dense ? ["discover_commands", "read_file", "read_file", "read_file", "edit_file"] : candidate.tools);
  assert.equal(baseline.requests - candidate.requests, dense ? 1 : 0);
  assert.equal(candidate.seen, 1);
  assert.equal(baseline.seen, dense ? 60 : 1);
  if (dense) assert(candidate.discoveryBytes < baseline.discoveryBytes + baseline.manifestBytes);
}

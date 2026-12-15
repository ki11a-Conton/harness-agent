// Offline compiled CLI comparison. Supply a compiled baseline directory.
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
const file = pkg + "/display.cjs";
const source = "exports.display = (a, b) => a + '-' + b;\r\n";
const goal = "Fix modules/prices/display.cjs to match that package's test. Do not change tests or other packages. Verify.";

// Ask the workspace for package evidence first. If the manifest was checked
// but the ranking lacks its script, query the package alone. Never run a
// discovered script; use the literal filename solely to request a test read.
function decide(run, body) {
  const last = body.messages.filter(m => m.role === "tool").at(-1)?.content;
  if (!last) {
    const tool = body.tools.find(t => t.function.name === "discover_commands").function;
    run.schemaBytes = Buffer.byteLength(JSON.stringify(tool));
    run.focused = !!tool.parameters.properties.packageFile;
    return ["discover_commands", { includeInvocations: true, ...(run.focused ? { packageFile: manifest } : {}) }];
  }
  if (run.phase === "discover") {
    const result = JSON.parse(last);
    assert(!result.traversal);
    run.discoveryBytes += Buffer.byteLength(last);
    const target = run.retry ? "package.json" : manifest;
    assert(result.sourceFilesChecked.includes(target));
    run.seen.push(result.discovered.length);
    const row = result.discovered.find(d => d.file === target && d.scriptName === "test");
    if (!row) {
      assert(!run.retry && !run.focused);
      run.retry = true;
      return ["discover_commands", { path: pkg, includeInvocations: true }];
    }
    if (run.focused) assert.deepEqual(result.packageSelection, { file: manifest, resolved: true, omittedCommands: 0 });
    if (row.invocation) {
      assert.deepEqual(row.invocation, { command: "npm", args: ["run", "test"], cwd: join(result.root, pkg) });
      run.runner = row.invocation.command;
    } else assert(run.retry);
    const test = /^node ([a-z-]+\.cjs)$/.exec(row.command)?.[1];
    assert(test);
    run.test = pkg + "/" + test;
    run.phase = "test";
    return ["read_file", { path: run.test, versioned: true }];
  }
  const result = JSON.parse(last);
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
  const dir = await realpath(await mkdtemp(join(tmpdir(), "workspace-discovery-")));
  const project = join(dir, "project");
  const run = { dense, phase: "discover", discoveryBytes: 0, seen: [], tools: [], requests: 0 };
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
    const scripts = Object.fromEntries(Array.from({ length: dense ? 60 : 2 }, (_, i) => ["test:" + i, "node old.cjs"]));
    const files = {
      "package.json": JSON.stringify({ packageManager: "npm@11.0.0", workspaces: ["modules/*"], scripts }),
      "old.cjs": "require('node:assert/strict').equal('12.34', '12.34');",
      [manifest]: JSON.stringify({ scripts: { test: "node format-spec.cjs" } }),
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
        if (failure || err) return reject(failure ?? err);
        if (!stdout.includes("grade: verified_complete")) return reject(new Error(stdout + stderr));
        run.approvals = (stderr.match(/allowed for this call/g) ?? []).length;
        ok();
      });
      child.stdin.end("allow\n".repeat(8));
    });
    assert.equal(run.phase, "done");
    assert(run.approvals >= 2);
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
  for (const field of ["test", "before", "after", "approvals"]) assert.equal(baseline[field], candidate[field]);
  assert.deepEqual(candidate.tools, ["discover_commands", "read_file", "read_file", "edit_file"]);
  assert.deepEqual(baseline.tools, dense ? ["discover_commands", ...candidate.tools] : candidate.tools);
  assert.equal(baseline.requests - candidate.requests, dense ? 1 : 0);
  assert.equal(candidate.runner, "npm");
  assert.deepEqual(candidate.seen, [1]);
  assert.deepEqual(baseline.seen, dense ? [60, 1] : [3]);
  assert(candidate.discoveryBytes < baseline.discoveryBytes);
}

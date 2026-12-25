// Compile both checkouts first. Uses a loopback provider, real tools and --verify.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const hash = text => createHash("sha256").update(text).digest("hex");
const oldText = "exports.lineLimit = 40;", newText = "exports.lineLimit = 32;";
const contents = oldText + "\nexports.weightLimit = 20;\n";
const split = "modules/shipping/Postal/Label.cjs";
const simple = "modules/shipping/postal-label.cjs";
const other = ["modules/docs/postal-label.sample.cjs", "modules/archive/postal-old-label.cjs",
  ...Array.from({ length: 24 }, (_, i) => "modules/depot-" + i + "/label.cjs")];
const scope = { path: "modules", includeSummary: true };

// Same policy on both builds: use the exact basename when supplied, otherwise
// request ranked paths if available or a scoped glob. If no unique normalized
// stem is visible, expand to all CommonJS modules and apply the same filter.
function decide(run, body) {
  const last = body.messages.filter(m => m.role === "tool").at(-1)?.content;
  if (!last) {
    const spec = body.tools.find(t => t.function.name === "search_files").function;
    run.schemaBytes = Buffer.byteLength(JSON.stringify(spec));
    const fuzzy = spec.parameters.properties.mode.enum.includes("fuzzy");
    if (run.known) return ["search_files", { ...scope, pattern: "Label.cjs" }];
    return ["search_files", fuzzy ? { ...scope, mode: "fuzzy", pattern: "postal label" }
      : { ...scope, pattern: "**/**postal**label**.cjs" }];
  }
  const result = JSON.parse(last);
  if (run.phase === "search") {
    run.searchBytes += Buffer.byteLength(last);
    run.results.push(result.hits.length);
    const matches = result.hits.filter(p => p.toLowerCase().replace(/[./_-]/g, "").endsWith("postallabelcjs"));
    if (!result.summary.complete || matches.length !== 1) {
      assert.equal(run.results.length, 1, "ambiguous path after fallback");
      return ["search_files", { ...scope, pattern: "*.cjs" }];
    }
    run.selected = matches[0];
    run.phase = "read";
    return ["read_file", { path: run.selected, versioned: true }];
  }
  if (run.phase === "read") {
    assert.equal(result.content.trim(), contents.trim());
    assert.equal(result.sha256, hash(contents));
    run.phase = "edit";
    return ["edit_file", { path: run.selected, oldText, newText, expectedSha256: result.sha256, profile: "strict" }];
  }
  assert.equal(run.phase, "edit");
  assert.equal(result.replacements, 1);
  assert.equal(result.sha256, hash(contents.replace(oldText, newText)));
  run.phase = "done";
  return [];
}

async function probe(root, target, known) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "fuzzy-files-")));
  const project = join(dir, "project");
  const run = { known, phase: "search", results: [], searchBytes: 0, tools: [], requests: 0 };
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
      }] } : { role: "assistant", content: "Updated the postal label line limit. Ready for verification." };
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end("data: " + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: name ? "tool_calls" : "stop" }] }) + "\n\ndata: [DONE]\n\n");
    } catch (error) {
      failure = error;
      response.writeHead(500).end();
    }
  });
  try {
    const files = [target, ...other];
    const checks = ["const assert = require('node:assert/strict');"];
    for (const path of files) {
      await mkdir(dirname(join(project, path)), { recursive: true });
      await writeFile(join(project, path), contents);
      checks.push("assert.deepEqual(require('./" + path + "'), { lineLimit: " + (path === target ? 32 : 40) + ", weightLimit: 20 });");
    }
    checks.push("require('node:fs').appendFileSync('verified.txt', 'passed\\n');");
    const check = checks.join("\n");
    await writeFile(join(project, "check.cjs"), check);
    await new Promise((ok, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", ok); });
    const env = {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, OPENAI_MODEL: "local-fixture", OPENAI_API_KEY: "offline",
      OPENAI_BASE_URL: "http://127.0.0.1:" + server.address().port + "/v1", OPENAI_MAX_PROVIDER_RETRIES: "0",
      HARNESS_AGENT_PROMPT: "coding-v2", HARNESS_MEMORY: "0",
    };
    const goal = "Under modules, change only the postal label line limit from 40 to 32. Preserve weights and other labels. Verify."
      + (known ? " Its exact basename is Label.cjs." : "");
    const args = [join(root, "apps/cli/dist/main.js"), "--data-dir", join(dir, "state"), "run", project, goal, "--verify", "node check.cjs"];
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
    assert.equal(await readFile(join(project, "check.cjs"), "utf8"), check);
    assert.equal(await readFile(join(project, "verified.txt"), "utf8"), "passed\n");
    assert.equal(run.selected, target);
    for (const path of files) {
      assert.equal(await readFile(join(project, path), "utf8"), path === target ? contents.replace(oldText, newText) : contents);
    }
    return run;
  } finally {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
    await rm(dir, { recursive: true, force: true, maxRetries: 8 });
  }
}

assert(process.argv[2], "Supply the compiled baseline checkout directory.");
for (const [target, known] of [[split, false], [simple, false], [split, true]]) {
  const baseline = await probe(resolve(process.argv[2]), target, known);
  const candidate = await probe(fileURLToPath(new URL("../../", import.meta.url)), target, known);
  console.log(JSON.stringify({ baseline, candidate }));
  const fallback = target === split && !known;
  assert.equal(baseline.approvals, candidate.approvals);
  assert.deepEqual(candidate.tools, ["search_files", "read_file", "edit_file"]);
  assert.deepEqual(baseline.tools, fallback ? ["search_files", ...candidate.tools] : candidate.tools);
  assert.equal(baseline.requests - candidate.requests, fallback ? 1 : 0);
  // Schema bytes are measured, not asserted smaller: advertise the new mode explicitly.
  if (fallback) assert(candidate.searchBytes < baseline.searchBytes);
  if (known) assert.equal(candidate.searchBytes, baseline.searchBytes);
}

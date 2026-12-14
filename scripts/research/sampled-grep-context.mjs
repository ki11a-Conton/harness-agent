/* Offline paired CLI probe. Build both checkouts and pass baseline root as argv[2]. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const hash = text => createHash("sha256").update(text).digest("hex");
const shops = ["cafe", "cinema", "books", "museum"];
const flag = "exports.enabled = false;";
const enabled = "exports.enabled = true;";
const goal = "Compare all four shop settings, enable the books shop only and verify.";
const code = (shop, dense) => {
  const padding = ("// " + (dense ? "z".repeat(720) : "help") + "\r\n").repeat(9);
  return padding + "exports.shop = '" + shop + "';\r\n" + flag + "\r\nexports.rate = 40;\r\n" + padding;
};
const search = contextLines => ["grep_search", {
  path: "config", fileGlob: "*.cjs", pattern: flag, literal: true, maxResultsPerFile: 1, contextLines,
}];

// Both checkouts follow the same rule. Don't infer a shop from a file name.
// If the requested windows lack identifiers, ask for one narrower sample.
function decide(run, last) {
  if (!last) return search(10);
  if (run.phase === "exec") {
    assert(last.includes("VERIFIED_SHOPS"));
    run.phase = "done";
    return [];
  }
  const result = JSON.parse(last);
  if (run.phase === "search") {
    assert.equal(result.hits.length, 4);
    assert(result.summary.complete);
    assert.equal(result.summary.scannedFiles, 4);
    assert(Buffer.byteLength(last) <= 32768);
    const known = result.hits.flatMap(({ file, line }) => {
      const neighbor = delta => result.context.find(row => row.file === file && row.line === line + delta && !row.truncated)?.text;
      const shop = /^exports.shop = '(\w+)';$/.exec(neighbor(-1))?.[1];
      return shop && neighbor(1) === "exports.rate = 40;" ? [{ file, line, shop }] : [];
    });
    run.evidence.push(known.length);
    if (known.length < result.hits.length) {
      assert.equal(run.evidence.length, 1);
      assert(result.summary.contextTruncated);
      return search(1);
    }
    const books = known.filter(row => row.shop === "books");
    assert.equal(books.length, 1);
    run.selected = books[0].file;
    run.phase = "read";
    return ["read_file", { path: run.selected, versioned: true, offset: books[0].line - 1, limit: 3 }];
  }
  if (run.phase === "read") {
    assert.equal(result.content, "exports.shop = 'books';\r\n" + flag + "\r\nexports.rate = 40;");
    assert.match(result.sha256, /^[a-f0-9]{64}$/);
    run.phase = "edit";
    return ["edit_file", { path: run.selected, expectedSha256: result.sha256, oldText: flag, newText: enabled }];
  }
  assert.equal(run.phase, "edit");
  assert.equal(result.replacements, 1);
  run.phase = "exec";
  return ["exec", { command: process.execPath, args: ["check.cjs"] }];
}

async function probe(root, dense) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "sampled-grep-")));
  const project = join(dir, "project");
  const run = { dense, phase: "search", evidence: [], tools: [], requests: 0, hashes: [] };
  let failure;
  const server = createServer(async (request, response) => {
    try {
      assert.equal(request.url, "/v1/chat/completions");
      let raw = "";
      for await (const chunk of request) raw += chunk;
      const last = JSON.parse(raw).messages.filter(m => m.role === "tool").at(-1)?.content;
      const [name, args] = decide(run, last);
      if (name) run.tools.push(name);
      run.requests++;
      const delta = name ? { role: "assistant", content: null, tool_calls: [{
        index: 0, id: "sample_" + run.requests, type: "function", function: { name, arguments: JSON.stringify(args) },
      }] } : { role: "assistant", content: "Verified the four shops." };
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end("data: " + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: name ? "tool_calls" : "stop" }] }) + "\n\ndata: [DONE]\n\n");
    } catch (error) {
      failure = error;
      response.writeHead(500).end();
    }
  });
  try {
    await mkdir(join(project, "config"), { recursive: true });
    const checks = [];
    for (const [i, shop] of shops.entries()) {
      await writeFile(join(project, "config", i + ".cjs"), code(shop, dense));
      const expected = { shop, enabled: shop === "books", rate: 40 };
      checks.push("require('node:assert/strict').deepEqual(require('./config/" + i + ".cjs')," + JSON.stringify(expected) + ");");
    }
    await writeFile(join(project, "check.cjs"), checks.join("\n") + "\nconsole.log('VERIFIED_SHOPS');\n");
    await new Promise((ok, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", ok); });
    const env = {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, OPENAI_MODEL: "local-fixture", OPENAI_API_KEY: "offline",
      OPENAI_BASE_URL: "http://127.0.0.1:" + server.address().port + "/v1", OPENAI_MAX_PROVIDER_RETRIES: "0",
      HARNESS_AGENT_PROMPT: "coding-v2", HARNESS_MEMORY: "0",
    };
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
    for (const [i, shop] of shops.entries()) {
      const text = await readFile(join(project, "config", i + ".cjs"), "utf8");
      const original = code(shop, dense);
      assert.equal(text, shop === "books" ? original.replace(flag, enabled) : original);
      run.hashes.push(hash(text));
    }
    return run;
  } finally {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
    await rm(dir, { recursive: true, force: true, maxRetries: 8 });
  }
}

assert(process.argv[2], "Supply the compiled baseline checkout directory.");
for (const dense of [true, false]) {
  const baseline = await probe(resolve(process.argv[2]), dense);
  const candidate = await probe(fileURLToPath(new URL("../../", import.meta.url)), dense);
  console.log(JSON.stringify({ baseline, candidate }));
  assert.deepEqual(baseline.hashes, candidate.hashes);
  assert.equal(baseline.approvals, candidate.approvals);
  assert.deepEqual(candidate.evidence, [4]);
  assert.deepEqual(candidate.tools, ["grep_search", "read_file", "edit_file", "exec"]);
  assert.equal(baseline.requests - candidate.requests, dense ? 1 : 0);
  assert.deepEqual(baseline.tools, dense ? ["grep_search", ...candidate.tools] : candidate.tools);
}

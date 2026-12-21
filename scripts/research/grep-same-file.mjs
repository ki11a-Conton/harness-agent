// Build both checkouts first; pass the baseline checkout as argv[2].
// Add --exclusions to compare two fileContains-capable builds on a noisy ranking.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const hash = text => createHash("sha256").update(text).digest("hex");
const inventories = [["west", 2400], ["east", 900], ["east", 1750], ["west", 1500]];
const compareExclusions = process.argv.includes("--exclusions");
const decoys = ["generated/sample.cjs", "sample.test.cjs"];
const marker = "exports.region = 'east';";
const oldText = "exports.cache = false;", newText = "exports.cache = true;";
const paths = [...inventories.map((_, i) => i + ".cjs"), ...decoys];
const pathOf = i => "stores/" + paths[i];
function inventory([region, count]) {
  const rows = Array.from({ length: count }, (_, i) => "exports.items.push('item-" + i + "');");
  return ["exports.region = '" + region + "';", oldText, "exports.items = [];", ...rows, ""].join("\r\n");
}
const scope = { path: "stores", fileGlob: "*.cjs", literal: true, caseSensitive: true };

// Ask for two leaders in the noisy case. If neither is eligible, widen
// the ranking and filter the returned paths before choosing a file.
function ranking(run, maxResults) {
  return ["grep_search", { ...scope, pattern: "exports.items.push(", outputMode: "count",
    ...(run.filtered ? { fileContains: marker } : {}),
    ...(run.excluded ? { excludeGlobs: ["**/generated/**", "*.test.cjs"] } : {}),
    ...(maxResults ? { maxResults } : {}) }];
}

// If the tool lacks the file-level condition, intersect the full
// ranking with a separate list of qualifying files. Never guess from paths.
function decide(run, body) {
  const last = body.messages.filter(m => m.role === "tool").at(-1)?.content;
  if (!last) {
    const grep = body.tools.find(tool => tool.function.name === "grep_search").function;
    run.schemaBytes = Buffer.byteLength(JSON.stringify(grep));
    run.filtered = run.east && !!grep.parameters.properties.fileContains;
    run.excluded = run.noisy && !!grep.parameters.properties.excludeGlobs;
    if (run.noisy) assert(run.filtered, "Both builds need fileContains for --exclusions");
    return ranking(run, run.noisy ? 2 : undefined);
  }
  const result = JSON.parse(last);
  if (run.phase === "rank" || run.phase === "paths") {
    if (!run.noisy) assert(result.summary.complete);
    run.scannedFiles += result.summary.scannedFiles;
    run.searchBytes += Buffer.byteLength(last);
    if (run.phase === "rank") {
      assert(result.summary.scanComplete);
      run.rows = result.counts;
      if (run.noisy) {
        const eligible = run.rows.filter(row => !row.file.includes("/generated/") && !row.file.endsWith(".test.cjs"));
        if (!result.summary.complete) {
          assert(!run.excluded && !run.firstPage && eligible.length === 0);
          assert.deepEqual(run.rows.map(row => row.file), decoys.map(path => "stores/" + path));
          run.firstPage = run.rows;
          return ranking(run, 4);
        }
        if (run.excluded) {
          assert.equal(result.summary.excludedDirectories, 1);
          assert.equal(result.summary.excludedFiles, 1);
          assert.deepEqual(run.rows, eligible);
        }
        run.rows = eligible;
      }
      if (run.east && !run.filtered) {
        run.phase = "paths";
        return ["grep_search", { ...scope, pattern: marker, outputMode: "files" }];
      }
    } else {
      run.rows = run.rows.filter(row => result.files.includes(row.file));
    }
    assert(run.rows[0].matchingLines > run.rows[1].matchingLines);
    run.selected = run.rows[0].file;
    run.phase = "read";
    return ["read_file", { path: run.selected, offset: 1, limit: 2, versioned: true }];
  }
  if (run.phase === "read") {
    const [region, setting] = result.content.split("\r\n");
    if (run.east) assert.equal(region, marker);
    assert.equal(setting, oldText);
    assert.match(result.sha256, /^[a-f0-9]{64}$/);
    run.before = result.sha256;
    run.phase = "edit";
    return ["edit_file", { path: run.selected, oldText: setting, newText, expectedSha256: result.sha256, profile: "strict" }];
  }
  assert.equal(run.phase, "edit");
  assert.equal(result.replacements, 1);
  run.after = result.sha256;
  run.phase = "done";
  return []; // --verify runs the independent check.
}

async function probe(root, east) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "grep-same-file-")));
  const project = join(dir, "project");
  const noisy = compareExclusions && east;
  const stores = noisy ? [...inventories, ["east", 2700], ["east", 2100]] : inventories;
  const run = { east, noisy, phase: "rank", scannedFiles: 0, searchBytes: 0, tools: [], requests: 0 };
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
      }] } : { role: "assistant", content: "Updated the selected store. Ready for verification." };
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end("data: " + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: name ? "tool_calls" : "stop" }] }) + "\n\ndata: [DONE]\n\n");
    } catch (error) {
      failure = error;
      response.writeHead(500).end();
    }
  });
  try {
    const winner = east ? 2 : 0;
    const checks = ["const assert = require('node:assert/strict');"];
    await mkdir(join(project, "stores", noisy ? "generated" : "."), { recursive: true });
    for (const [i, row] of stores.entries()) {
      await writeFile(join(project, pathOf(i)), inventory(row));
      const store = "require('./" + pathOf(i) + "')";
      checks.push("assert.equal(" + store + ".items.length, " + row[1] + ");", "assert.equal(" + store + ".cache, " + (i === winner) + ");");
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
    const goal = "Enable caching only for the " + (east ? "east-region " : "") + "store with the most item push lines." +
      (noisy ? " Exclude generated directories and *.test.cjs files." : "") + " Verify.";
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
    assert.equal(run.selected, pathOf(winner));
    for (const [i, row] of stores.entries()) {
      const text = await readFile(join(project, pathOf(i)), "utf8");
      const original = inventory(row);
      assert.equal(text, i === winner ? original.replace(oldText, newText) : original);
      if (i === winner) {
        assert.equal(run.before, hash(original));
        assert.equal(run.after, hash(text));
      }
    }
    return run;
  } finally {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
    await rm(dir, { recursive: true, force: true, maxRetries: 8 });
  }
}

assert(process.argv[2], "Supply the compiled baseline checkout directory.");
for (const east of [true, false]) {
  const baseline = await probe(resolve(process.argv[2]), east);
  const candidate = await probe(fileURLToPath(new URL("../../", import.meta.url)), east);
  console.log(JSON.stringify({ baseline, candidate }));
  for (const field of ["rows", "selected", "before", "after", "approvals"]) assert.deepEqual(baseline[field], candidate[field]);
  assert.deepEqual(candidate.tools, ["grep_search", "read_file", "edit_file"]);
  assert.deepEqual(baseline.tools, east ? ["grep_search", ...candidate.tools] : candidate.tools);
  assert.equal(baseline.requests - candidate.requests, east ? 1 : 0);
  assert(candidate.schemaBytes <= baseline.schemaBytes);
  assert.equal(candidate.scannedFiles, inventories.length);
  if (candidate.noisy) {
    assert(candidate.excluded && !baseline.excluded);
    assert.equal(baseline.scannedFiles, (inventories.length + decoys.length) * 2);
  } else assert.equal(baseline.scannedFiles, inventories.length * (east ? 2 : 1));
  if (east) assert(candidate.searchBytes < baseline.searchBytes);
  else assert.equal(candidate.searchBytes, baseline.searchBytes);
}

// Run after compiling both trees: node scripts/research/syntax-declaration-ranges.mjs <baseline>
// Add --scope-line for a baseline with declarationRange but without read_file.scopeLine.
// Add --scope-symbol for a baseline with scopeLine but without read_file.scopeSymbol.
// Add --scope-symbols to compare two named reads with a shared snapshot.
// Add --line-edits for a versioned whole-line refactor and two small edit controls.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const compareScopes = process.argv.includes("--scope-line");
const compareSymbols = process.argv.includes("--scope-symbol");
const compareBatch = process.argv.includes("--scope-symbols");
const compareLines = process.argv.includes("--line-edits");
assert([compareScopes, compareSymbols, compareBatch, compareLines].filter(Boolean).length <= 1, "Use one baseline comparison per run.");
const states = "AL AK AZ AR CA CO CT DE FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY".split(" ");
const fees = Object.fromEntries(states.map((state, i) => [state, 25 * (1 + i % 8)]));
const goal = "Waive the 500-cent base fee in quoteStandard on orders of at least $100. Keep surcharges and express pricing unchanged. Verify.";
const file = "shipping.cjs";
const checker = both => `
const assert = require('node:assert/strict');
const { quoteStandard, quoteExpress } = require('./shipping.cjs');
for (const [state, fee] of Object.entries(${JSON.stringify({ ...fees, other: 0 })})) {
  for (const cents of [9999, 10000, 10001]) {
    assert.equal(quoteStandard(state, cents), fee + (cents < 10000 ? 500 : 0));
    assert.equal(quoteExpress(state, cents), fee + ${both ? "(cents < 10000 ? 1200 : 700)" : "1200"});
  }
}
console.log("VERIFIED_PRICING");
`;
function source(compact) {
  const table = JSON.stringify(fees, null, 2).replaceAll("\n", "\n  ");
  const quote = (name, base) => {
    const open = "function " + name + "(state, subtotalCents) {";
    const ret = "return " + base + " + extra;";
    return compact ? [open + " const extra = fees[state] ?? 0; " + ret + " }"]
      : [open, "  const extra = " + table + "[state] ?? 0;", "  " + ret, "}"];
  };
  return ["'use strict';", ...(compact ? ["const fees = " + table + ";"] : []),
    ...quote("quoteStandard", 500), ...quote("quoteExpress", 1200),
    ...(compareLines && !compact ? ["function feeFor(state) {", "  return " + table + "[state] ?? 0;", "}"] : []),
    "module.exports = { quoteStandard, quoteExpress };", ""].join("\n").replaceAll("\n", "\r\n");
}

// Both builds must read both declarations before submitting one batch.
function readPair(run, last, tools) {
  const names = ["quoteStandard", "quoteExpress"];
  if (run.refactor) names.push("feeFor");
  const args = { path: file, versioned: true };
  if (!last) {
    run.phase = "read";
    const schema = tools.find(t => t.function.name === "read_file").function.parameters;
    return ["read_file", schema.properties.scopeSymbols
      ? { ...args, scopeSymbols: names } : { ...args, scopeSymbol: names[0] }];
  }
  const result = JSON.parse(last);
  run.evidenceBytes += Buffer.byteLength(last);
  assert.equal(result.sha256, createHash("sha256").update(source(run.compact)).digest("hex"));
  run.version = result.sha256;
  for (const page of result.ranges ?? [result]) {
    assert(page.content.startsWith("function " + names[run.body.length] + "("));
    assert(page.content.endsWith("}"));
    run.body.push(page.content);
    run.readBytes += Buffer.byteLength(page.content);
    run.pages.push([page.startLine, page.endLine]);
  }
  if (run.body.length === 1) return ["read_file", { ...args, scopeSymbol: names[1] }];
  assert.equal(run.body.length, names.length);
  if (run.refactor) {
    const schema = tools.find(t => t.function.name === "edit_file").function.parameters;
    const mode = schema.properties.lineEdits ? "lineEdits" : "edits";
    assert(run.body[2].startsWith("function feeFor(state)"));
    const changes = run.body.slice(0, 2).map((body, i) => {
      const lines = body.split(/\r?\n/);
      const [start, end] = run.pages[i];
      assert.equal(end - start + 1, lines.length);
      const amount = /^function \w+\(state, (\w+)\)/.exec(lines[0])?.[1];
      const old = /return (\d+) \+ extra;/.exec(lines.at(-2));
      assert(amount && old && lines[1].startsWith("  const extra = "));
      const replacement = "  return (" + amount + " >= 10000 ? " + (Number(old[1]) - 500) + " : " + old[1] + ") + feeFor(state);";
      return mode === "lineEdits" ? { startLine: start + 1, endLine: end - 1, replacement }
        : { oldText: lines.slice(1, -1).join("\n"), newText: replacement };
    });
    run.phase = "edit";
    run.mode = mode;
    return ["edit_file", { path: file, expectedSha256: result.sha256, profile: "strict", [mode]: changes }];
  }
  const edits = run.body.map(body => {
    const amount = /^function \w+\(state, (\w+)\)/.exec(body)?.[1];
    const old = /return (\d+) \+ (\w+);/.exec(body);
    assert(amount && old);
    return { oldText: old[0], newText: "return (" + amount + " >= 10000 ? " + (Number(old[1]) - 500) + " : " + old[1] + ") + " + old[2] + ";" };
  });
  run.phase = "edit";
  return ["edit_file", { path: file, profile: "strict", expectedSha256: result.sha256, edits }];
}

// Same policy for both trees: read a known declaration or page until the closing
// brace. Derive the edit from the actual versioned source, not the search text.
function decide(run, last, tools) {
  if (run.both && (run.phase === "search" || run.phase === "read")) return readPair(run, last, tools);
  if (!last && run.diagnosticLine && tools.find(t => t.function.name === "read_file").function.parameters.properties.scopeLine) {
    run.phase = "read";
    return ["read_file", { path: file, versioned: true, scopeLine: run.diagnosticLine }];
  }
  if (!last && (compareSymbols || compareBatch || compareLines) && tools.find(t => t.function.name === "read_file").function.parameters.properties.scopeSymbol) {
    run.phase = "read";
    return ["read_file", { path: file, versioned: true, scopeSymbol: "quoteStandard" }];
  }
  if (!last) return ["symbol_search", { path: file, symbol: "quoteStandard", mode: "syntax" }];
  if (run.phase === "exec") {
    assert(last.includes("VERIFIED_PRICING"));
    run.phase = "done";
    return [];
  }
  if (run.phase === "search" || run.phase === "read") run.evidenceBytes += Buffer.byteLength(last);
  const result = JSON.parse(last);
  if (run.phase === "search") {
    assert(result.complete);
    const defs = result.hits.filter(h => h.role === "definition");
    assert.equal(defs.length, 1);
    const { file: path, line, declarationRange, sha256 } = defs[0];
    assert.equal(path, file);
    assert.match(sha256, /^[a-f0-9]{64}$/);
    run.version = sha256;
    run.phase = "read";
    const page = declarationRange ? { ranges: [declarationRange] } : { offset: line, limit: run.limit };
    return ["read_file", { path, versioned: true, ...page }];
  }
  if (run.phase === "read") {
    if (result.scope) {
      assert.equal(result.scope.name, "quoteStandard");
      if (run.diagnosticLine) assert.equal(result.scopeLine, run.diagnosticLine);
      else {
        assert.equal(result.scopeSymbol, "quoteStandard");
        assert.equal(result.scopeLine, result.startLine);
      }
      assert.equal(result.truncated, false);
      assert.equal(result.sha256, createHash("sha256").update(source(run.compact)).digest("hex"));
      run.version = result.sha256;
    }
    assert.equal(result.sha256, run.version);
    const page = result.ranges?.[0] ?? result;
    run.readBytes += Buffer.byteLength(page.content);
    run.pages.push([page.startLine, page.endLine]);
    run.body.push(...page.content.split("\r\n"));
    const stop = run.body.findIndex(line => line.endsWith("}"));
    if (stop < 0) {
      assert(result.nextOffset && run.pages.length < 3);
      return ["read_file", { path: file, versioned: true, offset: result.nextOffset, limit: run.limit }];
    }
    const body = run.body.slice(0, stop + 1).join("\n");
    const amount = /^function quoteStandard\(state, (\w+)\)/.exec(body)?.[1];
    const original = /return 500 \+ (\w+);/.exec(body);
    assert(amount && original);
    const newText = "return (" + amount + " >= 10000 ? 0 : 500) + " + original[1] + ";";
    run.phase = "edit";
    return ["edit_file", { path: file, expectedSha256: result.sha256, profile: "strict", oldText: original[0], newText }];
  }
  assert.equal(run.phase, "edit");
  if (run.mode === "lineEdits") assert.equal(result.replacedLines, run.pages.slice(0, 2).reduce((n, [a, b]) => n + b - a - 1, 0));
  else assert.equal(result.replacements, run.both ? 2 : 1);
  run.phase = "exec";
  return ["exec", { command: process.execPath, args: ["check.cjs"] }];
}

async function probe(root, compact, limit) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "syntax-ranges-")));
  const project = join(dir, "project");
  const run = { compact, limit, phase: "search", body: [], tools: [], pages: [], evidenceBytes: 0, readBytes: 0, requests: 0 };
  if (compareBatch || compareLines) run.both = limit === 40;
  if (compareLines) run.refactor = run.both && !compact;
  const check = checker(run.both);
  // For the symbol comparison, the 128-line control has a known diagnostic
  // and must retain the same scopeLine lookup on both builds.
  if ((compareScopes && limit === 40) || (compareSymbols && limit === 128))
    run.diagnosticLine = source(compact).split("\n").findIndex(line => line.includes("return 500")) + 1;
  let failure;
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.url, "/v1/chat/completions");
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const { messages, tools } = JSON.parse(raw);
      if (compareScopes || compareSymbols || compareBatch || compareLines) {
        run.requestBytes = (run.requestBytes ?? 0) + Buffer.byteLength(raw);
        run.schemaBytes ??= Buffer.byteLength(JSON.stringify(tools.find(t => t.function.name === (compareLines ? "edit_file" : "read_file"))));
      }
      const last = messages.filter(m => m.role === "tool").at(-1)?.content;
      const [name, args] = decide(run, last, tools);
      if (compareLines && name === "edit_file") run.editBytes = Buffer.byteLength(JSON.stringify(args));
      if (name) run.tools.push(name);
      run.requests++;
      const delta = name ? { role: "assistant", content: null, tool_calls: [{
        index: 0, id: "call_" + run.requests, type: "function", function: { name, arguments: JSON.stringify(args) },
      }] } : { role: "assistant", content: "Verified both shipping prices." };
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end("data: " + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: name ? "tool_calls" : "stop" }] }) + "\n\ndata: [DONE]\n\n");
    } catch (error) {
      failure = error;
      res.writeHead(500).end();
    }
  });
  try {
    await mkdir(project);
    await writeFile(join(project, file), source(compact));
    await writeFile(join(project, "check.cjs"), check);
    await new Promise((ok, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", ok); });
    const env = {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, OPENAI_MODEL: "local-fixture", OPENAI_API_KEY: "offline",
      OPENAI_BASE_URL: "http://127.0.0.1:" + server.address().port + "/v1", OPENAI_MAX_PROVIDER_RETRIES: "0",
      HARNESS_AGENT_PROMPT: "coding-v2", HARNESS_MEMORY: "0",
    };
    const prompt = run.diagnosticLine ? goal + " The failing return is at " + file + ":" + run.diagnosticLine + "."
      : run.refactor ? "In shipping.cjs replace the inline tables in both quote functions with calls to feeFor and discount each base fee by 500 cents at $100. Verify."
      : run.both ? "In shipping.cjs discount both quoteStandard and quoteExpress by 500 cents for orders of at least $100. Keep surcharges unchanged. Verify."
      : compareSymbols || compareBatch || compareLines ? goal + " The function is in " + file + "." : goal;
    const args = [join(root, "apps/cli/dist/main.js"), "--data-dir", join(dir, "state"), "run", project, prompt, "--verify", "node check.cjs"];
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
    const final = await readFile(join(project, file), "utf8");
    const standard = source(compact).replace("return 500 +", "return (subtotalCents >= 10000 ? 0 : 500) +");
    const expected = run.both ? standard.replace("return 1200 +", "return (subtotalCents >= 10000 ? 700 : 1200) +") : standard;
    assert.equal(final, run.refactor ? expected.replace(/  const extra = [^;]+;\r\n/g, "").replaceAll("+ extra;", "+ feeFor(state);") : expected);
    assert.equal(await readFile(join(project, "check.cjs"), "utf8"), check);
    const { body, ...metrics } = run;
    return { ...metrics, final: createHash("sha256").update(final).digest("hex") };
  } finally {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
    await rm(dir, { recursive: true, force: true, maxRetries: 8 });
  }
}

assert(process.argv[2], "Supply the compiled baseline checkout directory.");
for (const [compact, limit] of [[false, 40], [false, 128], [true, 40]]) {
  const baseline = await probe(resolve(process.argv[2]), compact, limit);
  const candidate = await probe(fileURLToPath(new URL("../../", import.meta.url)), compact, limit);
  console.log(JSON.stringify({ baseline, candidate }));
  assert.equal(baseline.final, candidate.final);
  assert.equal(baseline.version, candidate.version);
  assert.equal(baseline.approvals, candidate.approvals);
  if (compareLines) {
    assert.deepEqual(candidate.tools, ["read_file", "edit_file", "exec"]);
    assert.deepEqual(candidate.tools, baseline.tools);
    assert.deepEqual(candidate.pages, baseline.pages);
    assert.equal(candidate.readBytes, baseline.readBytes);
    assert.equal(candidate.requests, baseline.requests);
    assert(candidate.schemaBytes <= baseline.schemaBytes);
    assert(candidate.requestBytes <= baseline.requestBytes);
    if (candidate.refactor) {
      assert.equal(baseline.mode, "edits");
      assert.equal(candidate.mode, "lineEdits");
      assert(candidate.editBytes < baseline.editBytes);
      assert(candidate.requestBytes < baseline.requestBytes);
    } else assert.equal(candidate.editBytes, baseline.editBytes);
    continue;
  }
  if (compareBatch) {
    const single = ["read_file", "edit_file", "exec"];
    assert.deepEqual(candidate.tools, single);
    assert.deepEqual(baseline.tools, candidate.both ? ["read_file", ...single] : single);
    assert.deepEqual(candidate.pages, baseline.pages);
    assert.equal(candidate.readBytes, baseline.readBytes);
    assert.equal(candidate.requests, baseline.requests - Number(candidate.both));
    assert(candidate.schemaBytes <= baseline.schemaBytes);
    if (candidate.both) assert(candidate.requestBytes < baseline.requestBytes);
    continue;
  }
  if (compareSymbols) {
    assert(candidate.schemaBytes <= baseline.schemaBytes, JSON.stringify([baseline.schemaBytes, candidate.schemaBytes]));
    assert.deepEqual(candidate.tools, ["read_file", "edit_file", "exec"]);
    if (candidate.diagnosticLine) {
      assert.deepEqual(candidate.tools, baseline.tools);
      assert.deepEqual(candidate.pages, baseline.pages);
      assert.equal(candidate.requests, baseline.requests);
      assert.equal(candidate.readBytes, baseline.readBytes);
    } else {
      assert.deepEqual(baseline.tools, ["symbol_search", "read_file", "edit_file", "exec"]);
      assert.equal(candidate.requests, baseline.requests - 1);
      assert(candidate.requestBytes < baseline.requestBytes);
      assert(candidate.readBytes <= baseline.readBytes);
      if (!compact) assert.deepEqual(candidate.pages, baseline.pages);
    }
    continue;
  }
  if (compareScopes) {
    assert.deepEqual(baseline.tools, ["symbol_search", "read_file", "edit_file", "exec"]);
    assert(candidate.schemaBytes <= baseline.schemaBytes);
    if (candidate.diagnosticLine) {
      assert.deepEqual(candidate.tools, ["read_file", "edit_file", "exec"]);
      assert.equal(candidate.requests, baseline.requests - 1);
      assert(candidate.requestBytes < baseline.requestBytes);
      assert(candidate.readBytes <= baseline.readBytes);
      if (!compact) assert.deepEqual(candidate.pages, baseline.pages);
    } else {
      assert.deepEqual(candidate.tools, baseline.tools);
      assert.deepEqual(candidate.pages, baseline.pages);
      assert.equal(candidate.requests, baseline.requests);
    }
    continue;
  }
  assert.deepEqual(candidate.tools, ["symbol_search", "read_file", "edit_file", "exec"]);
  assert.equal(baseline.requests - candidate.requests, !compact && limit === 40 ? 1 : 0);
  if (compact) assert.deepEqual(baseline, candidate);
  else {
    assert.deepEqual(candidate.pages, [[2, 56]]);
    assert(candidate.readBytes < baseline.readBytes);
    assert(candidate.evidenceBytes < baseline.evidenceBytes);
  }
}

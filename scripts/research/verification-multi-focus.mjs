// Actual compiled CLI against a local deterministic model, with a two-file Node verifier.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createAuditWorkspace } from "./source-audit-20261007/process-owner.mjs";
import { dirname, join, resolve } from "node:path";
const roots = process.argv.slice(2, 4); assert.equal(roots.length, 2);
const modes = process.argv.length > 4 ? process.argv.slice(4) : ["dense", "small", "explicit", "nohint", "default", "wrong", "deny"];
assert(modes.every(mode => ["dense", "small", "explicit", "nohint", "default", "wrong", "deny"].includes(mode)));
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(path|systemroot|windir|comspec|pathext|temp|tmp|tmpdir)$/i.test(k)));
const hash = text => createHash("sha256").update(text).digest("hex");
const path = "rates.cjs", original = "exports.rate = n => n * 1;\n";
const targets = ["tests/current-b/flow.test.cjs", "tests/current-a/flow.test.cjs"];
const testCode = amount => "// CURRENT RATE assertion\nconst test = require('node:test'); const assert = require('node:assert/strict');\nconst { rate } = require('../../rates.cjs');\ntest('rate contract " + amount + "', () => assert.equal(rate(" + amount + "), " + (amount * 2) + "));\n";
const decoyCode = index => "// ARCHIVED unrelated test, not the current rate contract\nconst test = require('node:test'); const assert = require('node:assert/strict');\ntest('archived " + index + "', () => assert.equal(" + index + ", " + index + "));\n";
async function replay(root, arm, mode) {
  const dir = await realpath(await createAuditWorkspace({ prefix: "verification-multi-focus-" }));
  const cwd = join(dir, "project");
  const dense = mode !== "small";
  const fixtures = {
    [path]: original, [targets[0]]: testCode(7), [targets[1]]: testCode(3),
    ...(dense ? Object.fromEntries(Array.from({ length: 6 }, (_, i) => ["archive/retired-" + i + "/flow.test.cjs", decoyCode(i)])) : {}),
  };
  const final = original.replace("* 1", mode === "wrong" ? "* 3" : "* 2");
  let requests = 0, errors, phase = "search", receiptBytes = 0, approvals, sha, hadHint = false;
  const toolsSeen = [], queue = [], audited = [];
  let current;
  const peer = createServer(async (req, res) => {
    try {
      let body = ""; for await (const chunk of req) body += chunk;
      const { messages, tools } = JSON.parse(body); requests++;
      const last = messages.filter(m => m.role === "tool").at(-1)?.content ?? "";
      const call = (name, args) => {
        toolsSeen.push(name); return { role: "assistant", content: null, tool_calls: [{ index: 0, type: "function", id: "focus" + requests, function: { name, arguments: JSON.stringify(args) } }] };
      };
      const next = () => {
        if (queue.length) { current = queue.shift(); phase = "test"; return call("read_file", { path: current, versioned: true }); }
        assert.deepEqual([...audited].sort(), [...targets].sort());
        phase = "source"; return call("read_file", { path, versioned: true });
      };
      let delta = { role: "assistant", content: "The source is repaired; verify both current tests." };
      if (requests === 1) {
        const description = tools.find(tool => tool.function.name === "search_files").function.description;
        assert.equal(description.includes("verificationTargetIndices"), arm === "candidate" && mode !== "nohint" && mode !== "default");
        delta = call("search_files", { pattern: "flow.test.cjs", includeSummary: true });
      }
      else if (phase === "search") {
        receiptBytes += Buffer.byteLength(last);
        const map = JSON.parse(last); assert.equal(map.summary.complete, true);
        assert.equal(map.hits.length, dense ? 8 : 2);
        const hints = map.summary.verificationTargetIndices;
        hadHint = Array.isArray(hints);
        assert.equal(hadHint, arm === "candidate" && mode !== "nohint" && mode !== "default");
        if (hadHint) assert.deepEqual(hints.map(i => map.hits[i]), targets);
        queue.push(...(hadHint && mode !== "explicit" ? hints.map(i => map.hits[i]) : map.hits));
        delta = next();
      } else if (phase === "test") {
        receiptBytes += Buffer.byteLength(last);
        const row = JSON.parse(last);
        assert.equal(row.path, resolve(cwd, current)); assert.equal(row.content, fixtures[current]);
        assert.equal(row.sha256, hash(fixtures[current]));
        if (row.content.startsWith("// CURRENT RATE assertion")) audited.push(current);
        delta = next();
      } else if (phase === "source") {
        const row = JSON.parse(last); assert.equal(row.content, original); assert.equal(row.sha256, hash(original));
        phase = "done";
        delta = call("edit_file", { path, profile: "strict", expectedSha256: row.sha256, oldText: "* 1", newText: mode === "wrong" ? "* 3" : "* 2" });
      } else if (last.startsWith("{")) {
        const row = JSON.parse(last); if (row.sha256) sha = row.sha256;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end("data: " + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }] }) + "\n\ndata: [DONE]\n\n");
    } catch (e) { errors = e; res.writeHead(500).end(); }
  });
  try {
    for (const [name, data] of Object.entries(fixtures)) {
      const full = join(cwd, name); await mkdir(dirname(full), { recursive: true }); await writeFile(full, data);
    }
    peer.listen(0, "127.0.0.1"); await once(peer, "listening");
    const prompt = "Locate and inspect the two current rate contract tests, ignoring unrelated archived tests, and repair the common rate source. Do not modify any tests."
      + (mode === "explicit" ? " Inspect all test candidates first including archived tests." : "");
    // Reporter flag is a real executable but deliberately unsupported by the literal hint grammar.
    const argv = ["--test", ...(mode === "nohint" ? ["--test-reporter=tap"] : []), ...targets];
    const child = spawn(process.execPath, [resolve(root, "apps/cli/dist/main.js"), "run", cwd, prompt, "--verify", "node " + argv.join(" "), "--data-dir", join(dir, "data")], {
      cwd, windowsHide: true, timeout: 60000, env: { ...env, OPENAI_BASE_URL: "http://127.0.0.1:" + peer.address().port + "/v1", OPENAI_MODEL: "offline", OPENAI_API_KEY: "offline-fixture", OPENAI_MAX_PROVIDER_RETRIES: "0", HARNESS_MEMORY: "0", HARNESS_AGENT_PROMPT: mode === "default" ? "coding-v2" : "coding-v2-focus" },
    });
    let log = ""; child.stdout.on("data", d => log += d); child.stderr.on("data", d => log += d);
    child.stdin.end(mode === "deny" ? "allow\ndeny\ndeny\ndeny\n" : "allow\n".repeat(8));
    const [code] = await once(child, "close"); if (errors) throw errors;
    approvals = (log.match(/allowed for this call/g) ?? []).length;
    const independent = spawnSync(process.execPath, argv, { cwd, env, timeout: 10000 }).status;
    const verified = log.includes("grade: verified_complete");
    console.log(JSON.stringify({ arm, mode, requests, tools: toolsSeen, approvals, receiptBytes, code, verified, independent, sha, hadHint }));
    const fail = mode === "wrong" || mode === "deny";
    assert.equal(code, fail ? 1 : 0, log); assert.equal(verified, !fail, log);
    assert.equal(independent, mode === "wrong" ? 1 : 0);
    assert.equal(approvals, mode === "wrong" ? 4 : mode === "deny" ? 1 : 2);
    assert.equal(await readFile(join(cwd, path), "utf8"), final);
    assert.equal(sha, hash(final));
    for (const [name, data] of Object.entries(fixtures)) if (name !== path) assert.equal(await readFile(join(cwd, name), "utf8"), data);
    return { receiptBytes, requests, approvals, tools: toolsSeen.length };
  } finally { peer.closeAllConnections(); await new Promise(ok => peer.close(ok)); await rm(dir, { recursive: true, force: true, maxRetries: 8 }); }
}
for (const mode of modes) {
  const a = await replay(roots[0], "baseline", mode);
  const b = await replay(roots[1], "candidate", mode);
  assert.equal(a.approvals, b.approvals);
  if (["dense", "wrong", "deny"].includes(mode)) {
    assert.equal(a.requests - b.requests, 6); assert.equal(a.tools - b.tools, 6); assert(a.receiptBytes > b.receiptBytes);
  } else { assert.equal(a.requests, b.requests); assert.equal(a.tools, b.tools); }
}

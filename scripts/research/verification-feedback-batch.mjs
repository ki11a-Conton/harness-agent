// Compile with pnpm typecheck. The same local SSE actor reacts to visible
// failed-check diagnostics, not a policy identifier or the expected result.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const cli = resolve("apps/cli/dist/main.js");
const edits = [
  { signal: "AssertionError [ERR_ASSERTION]: invoice addition must yield 42", oldText: "a - b", newText: "a + b" },
  { signal: "AssertionError [ERR_ASSERTION]: shipping product must yield 36", oldText: "a / b", newText: "a * b" },
];
const broken = "exports.add = (a,b) => a - b;\nexports.mul = (a,b) => a / b;\n";
const fixed = edits.reduce((text, edit) => text.replace(edit.oldText, edit.newText), broken);
const baseline = process.argv.includes("--expect-baseline");

async function replay(mode) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "verification-feedback-batch-")));
  const source = mode === "single" ? broken.replace(edits[1].oldText, edits[1].newText) : broken;
  const check = `const assert = require('node:assert/strict');
const math = require('./math.cjs');
const fs = require('node:fs');
const noise = ${mode === "short" ? '""' : '"ok: unchanged module\\n".repeat(1900)'};
const values = [math.add(19,23), math.mul(12,3)];
fs.appendFileSync('runs.txt', values.join(',')+'\\n');
console.error("LOG_HEAD");
console.error(noise);
for (const [actual, expected, message] of [
  [values[0], 42, "invoice addition must yield 42"],
  [values[1], 36, "shipping product must yield 36"],
]) {
  try { assert.equal(actual, expected, message); }
  catch (error) {
    // Use the actual assertion's message, keeping one complete diagnostic line.
    console.error(error.name + " [" + error.code + "]: " + error.message.split('\\n')[0]);
    process.exitCode = 1;
  }
}
console.error(noise);
console.error("LOG_TAIL");\n`;
  let requests = 0;
  const visibleCounts = [], editCounts = [];
  let pending = [];
  const peer = createServer(async (req, res) => {
    let input = "";
    for await (const part of req) input += part;
    const { messages } = JSON.parse(input);
    requests++;
    const last = messages.filter(m => m.role === "tool").at(-1)?.content ?? "";
    const call = (name, args) => ({ role: "assistant", content: null, tool_calls: [{
      index: 0, type: "function", id: "step_" + requests, function: { name, arguments: JSON.stringify(args) },
    }] });
    let delta = { role: "assistant", content: "Verification is pending." };
    if (last.includes("[failed]") && last.includes("LOG_HEAD")) {
      assert.ok(last.includes("LOG_HEAD") && last.includes("LOG_TAIL"), "keep existing log edges");
      pending = edits.filter(edit => last.includes(edit.signal));
      visibleCounts.push(pending.length);
      if (pending.length) delta = call("read_file", { path: "math.cjs", versioned: true });
    } else if (last.startsWith("{") && pending.length) {
      const receipt = JSON.parse(last);
      if (typeof receipt.content === "string" && receipt.sha256) {
        const applicable = pending.filter(edit => receipt.content.includes(edit.oldText));
        editCounts.push(applicable.length);
        assert.equal(applicable.length, pending.length);
        delta = call("edit_file", { path: "math.cjs", expectedSha256: receipt.sha256,
          edits: applicable.map(({ oldText, newText }) => ({ oldText, newText })) });
        pending = [];
      }
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end("data: " + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }] }) + "\n\ndata: [DONE]\n\n");
  });
  try {
    await writeFile(join(dir, "math.cjs"), source);
    await writeFile(join(dir, "check.cjs"), check);
    peer.listen(0, "127.0.0.1");
    await once(peer, "listening");
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(path|systemroot|windir|comspec|pathext|temp|tmp|tmpdir)$/i.test(key)));
    const child = spawn(process.execPath, [cli, "run", dir, "Fix all failing calculations in math.cjs. Leave check.cjs unchanged.",
      "--verify", "node check.cjs", "--data-dir", join(dir, "data")], {
      cwd: dir, windowsHide: true, timeout: 60000, env: {
        ...env, OPENAI_BASE_URL: "http://127.0.0.1:" + peer.address().port + "/v1",
        OPENAI_MODEL: "offline-scripted-model", OPENAI_API_KEY: "offline-placeholder", OPENAI_MAX_PROVIDER_RETRIES: "0",
      },
    });
    let log = "";
    child.stdout.on("data", data => log += data);
    child.stderr.on("data", data => log += data);
    child.stdin.end("allow\n".repeat(5));
    const [code] = await once(child, "close");
    const approvals = (log.match(/allowed for this call/g) ?? []).length;
    const runs = (await readFile(join(dir, "runs.txt"), "utf8")).trim().split(/\s+/);
    const independent = spawnSync(process.execPath, ["check.cjs"], { cwd: dir, env, timeout: 10000 });
    console.log(JSON.stringify({ mode, requests, approvals, visibleCounts, editCounts, runs, code, independent: independent.status }));
    const sequential = mode === "multi" && baseline;
    const count = mode === "single" ? 1 : 2;
    assert.equal(code, 0, log);
    assert.match(log, /grade: verified_complete/);
    assert.deepEqual(visibleCounts, sequential ? [1, 1] : [count]);
    assert.deepEqual(editCounts, visibleCounts);
    assert.equal(requests, sequential ? 7 : 4);
    assert.equal(approvals, sequential ? 5 : 3);
    assert.deepEqual(runs, [mode === "single" ? "-4,36" : "-4,4", ...(sequential ? ["42,4"] : []), "42,36"]);
    assert.equal(await readFile(join(dir, "math.cjs"), "utf8"), fixed);
    assert.equal(await readFile(join(dir, "check.cjs"), "utf8"), check);
    assert.equal(independent.status, 0);
  } finally {
    peer.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}
for (const mode of ["multi", "single", "short"]) await replay(mode);

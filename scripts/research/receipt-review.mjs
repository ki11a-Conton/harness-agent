// Compile both trees first. Use only a loopback scripted model; the same
// policy-independent actor and exact verifier run in each arm.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createAuditWorkspace } from "./source-audit-20261007/process-owner.mjs";
import { join, resolve } from "node:path";

const cli = resolve("apps/cli/dist/main.js");
const baselineCli = process.argv[2] ? resolve(process.argv[2]) : cli;
const original = "exports.total = (price, qty) => price + qty;\n// Keep this comment.\n";
const repaired = original.replace("+", "*");
const verification = "const assert = require('node:assert/strict'); assert.equal(require('./invoice.cjs').total(12,3),36);\n";
const marker = "Exact edit receipt:";
const target = "invoice.cjs";

function decide(messages, n, mode) {
  const call = (name, args) => ({ role: "assistant", content: null, tool_calls: [{
    index: 0, type: "function", id: "step_" + n, function: { name, arguments: JSON.stringify(args) },
  }] });
  if (n === 1) return call("read_file", { path: target, versioned: true,
    ...(mode === "partial" ? { offset: 1, limit: 1 } : {}) });
  const last = messages.filter(m => m.role === "tool").at(-1);
  if (n === 2) {
    const read = JSON.parse(last.content);
    assert.match(read.content, /price \+ qty/);
    return call("edit_file", { path: target, expectedSha256: read.sha256, oldText: "price + qty",
      newText: mode === "wrong" ? "price - qty" : "price * qty" });
  }
  if (n === 3) {
    const edit = JSON.parse(last.content);
    assert.equal(edit.replacements, 1);
    assert.ok(edit.diff.length);
    const proof = messages.some(m => m.role === "system" && m.content.includes(marker));
    const reread = messages.some(m => m.role === "user" && m.content.includes("Read the updated file again"));
    if (!proof || reread) return call("read_file", { path: target, versioned: true });
  }
  return { role: "assistant", content: "Updated the calculation. Host verification is still pending." };
}

async function replay(mode, policy, entry) {
  const cwd = await realpath(await createAuditWorkspace({ prefix: "receipt-review-" }));
  const requests = [], hints = [];
  const peer = createServer(async (req, res) => {
    try {
      let body = "";
      for await (const chunk of req) body += chunk;
      const { messages } = JSON.parse(body);
      requests.push(messages);
      if (messages.some(m => m.role === "system" && m.content.includes(marker))) hints.push(requests.length);
      const delta = decide(messages, requests.length, mode);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end("data: " + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }] }) + "\n\ndata: [DONE]\n\n");
    } catch (error) {
      res.writeHead(500);
      res.end(String(error));
    }
  });
  try {
    await writeFile(join(cwd, target), original);
    await writeFile(join(cwd, "check.cjs"), verification);
    peer.listen(0, "127.0.0.1");
    await once(peer, "listening");
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(path|systemroot|windir|comspec|pathext|temp|tmp|tmpdir)$/i.test(key)));
    const prompt = "Repair invoice multiplication, preserving the comment and check."
      + (mode === "manual" ? " Read the updated file again after writing." : "");
    const child = spawn(process.execPath, [entry, "run", cwd, prompt,
      "--verify", "node check.cjs", "--data-dir", join(cwd, "data")], {
      cwd, windowsHide: true, timeout: 60000, env: {
        ...env, HARNESS_AGENT_PROMPT: policy, OPENAI_BASE_URL: "http://127.0.0.1:" + peer.address().port + "/v1",
        OPENAI_MODEL: "offline", OPENAI_API_KEY: "offline-fixture", OPENAI_MAX_PROVIDER_RETRIES: "0",
      },
    });
    let log = "";
    child.stdout.on("data", data => log += data);
    child.stderr.on("data", data => log += data);
    child.stdin.end(mode === "deny" ? "allow\ndeny\ndeny\ndeny\n" : "allow\n".repeat(6));
    const [code] = await once(child, "close");
    const approvals = (log.match(/allowed for this call/g) ?? []).length;
    const calls = requests.flatMap(messages => messages.filter(m => m.role === "assistant").flatMap(m => m.tool_calls ?? []));
    const uniqueCalls = [...new Map(calls.map(c => [c.id, c.function.name])).values()];
    const independent = spawnSync(process.execPath, ["check.cjs"], { cwd, env, timeout: 10000 });
    console.log(JSON.stringify({ mode, policy, code, requests: requests.length, approvals, tools: uniqueCalls, hints,
      independent: independent.status, verified: log.includes("grade: verified_complete") }));
    const expectedHint = policy === "coding-v2-receipt-review" && mode !== "partial";
    const expectedRead = !expectedHint || mode === "manual";
    if (mode === "normal" || mode === "manual" || mode === "partial") {
      assert.equal(code, 0, log);
      assert.match(log, /grade: verified_complete/);
      assert.equal(approvals, 2);
      assert.equal(requests.length, expectedRead ? 4 : 3);
      assert.deepEqual(uniqueCalls, expectedRead ? ["read_file", "edit_file", "read_file"] : ["read_file", "edit_file"]);
      assert.deepEqual(hints, expectedHint ? [3] : []);
      assert.equal(independent.status, 0);
    } else {
      assert.equal(code, 1, log);
      assert.doesNotMatch(log, /grade: verified_complete/);
      assert.equal(independent.status, mode === "deny" ? 0 : 1);
    }
    assert.equal(await readFile(join(cwd, target), "utf8"), mode === "wrong" ? original.replace("+", "-") : repaired);
    assert.equal(await readFile(join(cwd, "check.cjs"), "utf8"), verification);
  } finally {
    peer.close();
    await rm(cwd, { recursive: true, force: true, maxRetries: 5 });
  }
}

for (const mode of ["normal", "manual", "partial"]) {
  await replay(mode, "coding-v2", baselineCli);
  await replay(mode, "coding-v2-receipt-review", cli);
}
for (const mode of ["wrong", "deny"]) await replay(mode, "coding-v2-receipt-review", cli);

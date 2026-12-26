// Compile both worktrees. Replay the same local scripted model against the
// actual CLI; no remote provider, no model cost or quality claim.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createAuditWorkspace } from "./source-audit-20261007/process-owner.mjs";
import { join, resolve } from "node:path";

const cli = resolve("apps/cli/dist/main.js");
const baselineCli = process.argv[2] ? resolve(process.argv[2]) : cli;
const reference = "exports.multiplier = 12;\n// " + "reference context ".repeat(180) + "\n";
const original = "exports.total = qty => qty * 1;\n";
const updated = original.replace("1", "12");
const marker = "Partial read batch:";

async function replay(mode, policy, entry) {
  const cwd = await realpath(await createAuditWorkspace({ prefix: "batch-read-" }));
  const target = mode === "complete" ? "invoice.cjs" : "src/invoice.cjs";
  const check = `require('node:assert/strict').equal(require('./${target}').total(3),36);\n`;
  const requests = [], hints = [], receipts = new Map(), readPaths = [];
  let edited = false;
  function decide(messages, n) {
    const calls = specs => ({ role: "assistant", content: null, tool_calls: specs.map(([name, args], index) => ({
      index, type: "function", id: "step_" + n + "_" + index, function: { name, arguments: JSON.stringify(args) },
    })) });
    const reads = paths => {
      readPaths.push(...paths);
      return calls(paths.map(path => ["read_file", { path, versioned: true }]));
    };
    if (n === 1) return reads(["reference.cjs", "invoice.cjs"]);
    for (const message of messages) if (message.role === "tool" && message.tool_call_id) receipts.set(message.tool_call_id, message.content);
    const snapshots = [...receipts.values()].filter(content => content.startsWith("{"))
      .map(content => JSON.parse(content)).filter(value => typeof value.content === "string" && typeof value.sha256 === "string");
    const rate = snapshots.find(value => value.path === join(cwd, "reference.cjs"));
    const invoice = snapshots.find(value => value.path === join(cwd, target));
    assert.ok(rate);
    if (!invoice) {
      const proof = messages.some(m => m.role === "system" && m.content.includes(marker));
      const manual = messages.some(m => m.role === "user" && m.content.includes("Read reference again"));
      return reads(proof && !manual ? ["src/invoice.cjs"] : ["reference.cjs", "src/invoice.cjs"]);
    }
    if (!edited) {
      edited = true;
      const multiplier = /multiplier = (\d+)/u.exec(rate.content)?.[1];
      assert.equal(multiplier, "12");
      return calls([["edit_file", { path: target, oldText: "qty * 1", newText: "qty * " + multiplier, expectedSha256: invoice.sha256 }]]);
    }
    return { role: "assistant", content: "Updated multiplier; verification pending." };
  }
  const peer = createServer(async (req, res) => {
    try {
      let body = "";
      for await (const chunk of req) body += chunk;
      const { messages } = JSON.parse(body);
      requests.push(messages);
      if (messages.some(m => m.role === "system" && m.content.includes(marker))) hints.push(requests.length);
      const delta = decide(messages, requests.length);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end("data: " + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }] }) + "\n\ndata: [DONE]\n\n");
    } catch (error) {
      res.writeHead(500);
      res.end(String(error));
    }
  });
  try {
    await mkdir(join(cwd, "src"));
    await writeFile(join(cwd, "reference.cjs"), reference);
    await writeFile(join(cwd, target), original);
    await writeFile(join(cwd, "check.cjs"), check);
    peer.listen(0, "127.0.0.1");
    await once(peer, "listening");
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(path|systemroot|windir|comspec|pathext|temp|tmp|tmpdir)$/i.test(key)));
    const prompt = "Use the reference multiplier in invoice.cjs. If absent, look in src/invoice.cjs. Preserve reference and check."
      + (mode === "manual" ? " Read reference again after locating the invoice." : "");
    const child = spawn(process.execPath, [entry, "run", cwd, prompt, "--verify", "node check.cjs", "--data-dir", join(cwd, "data")],
      { cwd, windowsHide: true, timeout: 60000, env: {
        ...env, HARNESS_AGENT_PROMPT: policy, OPENAI_BASE_URL: "http://127.0.0.1:" + peer.address().port + "/v1",
        OPENAI_MODEL: "offline", OPENAI_API_KEY: "offline-fixture", OPENAI_MAX_PROVIDER_RETRIES: "0",
      } });
    let log = "";
    child.stdout.on("data", data => log += data);
    child.stderr.on("data", data => log += data);
    child.stdin.end("allow\n".repeat(6));
    const [code] = await once(child, "close");
    const approvals = (log.match(/allowed for this call/g) ?? []).length;
    const totalReadBytes = [...receipts.values()].reduce((sum, content) => {
      try { return typeof JSON.parse(content).content === "string" ? sum + Buffer.byteLength(content) : sum; }
      catch { return sum; }
    }, 0);
    const independent = spawnSync(process.execPath, ["check.cjs"], { cwd, env, timeout: 10000 });
    const expectedHint = mode !== "complete" && policy === "coding-v2-batch-recovery";
    const expectedReads = mode === "complete" ? 2 : expectedHint && mode === "mixed" ? 3 : 4;
    console.log(JSON.stringify({ mode, policy, code, requests: requests.length, approvals, readPaths, totalReadBytes, hints,
      independent: independent.status, verified: log.includes("grade: verified_complete") }));
    assert.equal(code, 0, log);
    assert.match(log, /grade: verified_complete/);
    assert.equal(approvals, 2);
    assert.equal(requests.length, mode === "complete" ? 3 : 4);
    assert.equal(readPaths.length, expectedReads);
    assert.deepEqual(hints, expectedHint ? [2] : []);
    assert.equal(independent.status, 0);
    assert.equal(await readFile(join(cwd, target), "utf8"), updated);
    assert.equal(await readFile(join(cwd, "reference.cjs"), "utf8"), reference);
    assert.equal(await readFile(join(cwd, "check.cjs"), "utf8"), check);
    return { totalReadBytes };
  } finally {
    peer.close();
    await rm(cwd, { recursive: true, force: true, maxRetries: 5 });
  }
}
for (const mode of ["mixed", "manual", "complete"]) {
  const baseline = await replay(mode, "coding-v2", baselineCli);
  const candidate = await replay(mode, "coding-v2-batch-recovery", cli);
  if (mode === "mixed") assert.ok(baseline.totalReadBytes - candidate.totalReadBytes > 3000);
}

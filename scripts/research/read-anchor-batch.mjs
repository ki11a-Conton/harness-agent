// Pair actual compiled CLI offline against baseline and candidate.
// Usage: node scripts/research/read-anchor-batch.mjs /path/base /path/candidate
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createAuditWorkspace } from "./source-audit-20261007/process-owner.mjs";
import { join, resolve } from "node:path";
const roots = process.argv.slice(2);
assert.equal(roots.length, 2);
const file = "rates.cjs";
const anchors = ["exports.local = () => 500;", "exports.express = () => 1200;"];
const original = anchors.join("\n" + "// unrelated rate policy\n".repeat(2400)) + "\nexports.untouched = () => 9;\n";
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(path|systemroot|windir|comspec|pathext|temp|tmp|tmpdir)$/i.test(key)));
async function replay(root, arm, mode) {
  const cwd = await realpath(await createAuditWorkspace({ prefix: "anchor-pair-" }));
  const selected = mode === "single" ? anchors.slice(0, 1) : anchors;
  const updated = selected.reduce((s, a) => s.replace(a, a.replace(/\d+/, n => Number(n) - 500)), original);
  const check = "const r=require('./rates.cjs');if(r.local()!==0 || r.express()!=="
    + (mode === "single" ? "1200" : "700") + " || r.untouched()!==9)process.exit(1);";
  let requests = 0, calls = [], receipts = [], positions = [], sha, supports, receiptBytes = 0;
  const peer = createServer(async (req, res) => {
    let body = ""; for await (const chunk of req) body += chunk;
    const { messages, tools } = JSON.parse(body); requests++;
    supports ??= !!tools.find(t => t.function.name === "read_file").function.parameters.properties.anchors;
    const last = messages.filter(m => m.role === "tool").at(-1)?.content ?? "";
    const call = (name, args) => {
      calls.push(name); return { role: "assistant", content: null, tool_calls: [{
        index: 0, type: "function", id: "step_" + requests, function: { name, arguments: JSON.stringify(args) },
      }] };
    };
    const batch = supports && selected.length > 1 && mode !== "manual";
    let delta = { role: "assistant", content: "Verify the rates." };
    if (requests === 1) delta = call("read_file", { path: file, versioned: true,
      ...(batch ? { anchors: selected } : { anchor: selected[0] }) });
    else if (calls.at(-1) === "read_file" && positions.length < selected.length) {
      const result = JSON.parse(last);
      receiptBytes += Buffer.byteLength(last);
      if (sha) assert.equal(sha, result.sha256);
      sha = result.sha256;
      if (batch) {
        assert.equal(result.ranges.length, selected.length);
        selected.forEach((a, i) => {
          assert.equal(result.ranges.find(r => r.startLine === result.anchors[i].startLine).content, a);
          positions.push(result.anchors[i].startLine);
        });
      } else {
        assert.ok(result.content.includes(selected[positions.length]));
        positions.push(result.anchorStartLine);
      }
      receipts.push(result);
      if (positions.length < selected.length) delta = call("read_file", { path: file, versioned: true, anchor: selected[positions.length] });
      else delta = call("edit_file", { path: file, profile: "strict", expectedSha256: sha,
        edits: selected.map((a, i) => ({ oldText: a, startLine: positions[i], newText: a.replace(/\d+/, n => mode === "wrong" ? Number(n) - 499 : Number(n) - 500) })) });
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end("data: " + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }] }) + "\n\ndata: [DONE]\n\n");
  });
  try {
    await writeFile(join(cwd, file), original); await writeFile(join(cwd, "check.cjs"), check);
    peer.listen(0, "127.0.0.1"); await once(peer, "listening");
    const prompt = "Apply a 500 discount to " + selected.join(" and ") + ". Preserve everything else."
      + (mode === "manual" ? " Inspect each anchor individually before editing." : "");
    const child = spawn(process.execPath, [resolve(root, "apps/cli/dist/main.js"), "run", cwd, prompt,
      "--verify", "node check.cjs", "--data-dir", join(cwd, "data")], {
      cwd, timeout: 60000, windowsHide: true, env: { ...env, OPENAI_BASE_URL: "http://127.0.0.1:" + peer.address().port + "/v1",
        OPENAI_MODEL: "offline", OPENAI_API_KEY: "offline-fixture", OPENAI_MAX_PROVIDER_RETRIES: "0" },
    });
    let log = ""; child.stdout.on("data", d => log += d); child.stderr.on("data", d => log += d);
    child.stdin.end(mode === "deny" ? "allow\ndeny\ndeny\ndeny\n" : "allow\n".repeat(6));
    const [code] = await once(child, "close");
    const approvals = (log.match(/allowed for this call/g) ?? []).length;
    const independent = spawnSync(process.execPath, ["check.cjs"], { cwd, env, timeout: 10000 }).status;
    const verified = log.includes("grade: verified_complete");
    console.log(JSON.stringify({ arm, mode, requests, calls, approvals, receiptBytes, code, verified, independent }));
    assert.equal(supports, arm === "candidate");
    const failed = mode === "wrong" || mode === "deny";
    assert.equal(code, failed ? 1 : 0, log); assert.equal(verified, !failed, log);
    assert.equal(independent, mode === "wrong" ? 1 : 0);
    assert.equal(approvals, mode === "deny" ? 1 : mode === "wrong" ? 4 : 2);
    assert.equal(await readFile(join(cwd, file), "utf8"), mode === "wrong" ? selected.reduce((s, a) => s.replace(a, a.replace(/\d+/, n => Number(n) - 499)), original) : updated);
    assert.equal(await readFile(join(cwd, "check.cjs"), "utf8"), check);
    if (!failed) assert.equal(requests, (supports && mode !== "manual" ? 1 : selected.length) + 2);
  } finally {
    peer.close(); await rm(cwd, { recursive: true, force: true, maxRetries: 8 });
  }
}
for (const mode of ["dense", "single", "manual", "wrong", "deny"]) {
  for (const [i, root] of roots.entries()) await replay(root, i ? "candidate" : "baseline", mode);
}

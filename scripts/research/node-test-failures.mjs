// Compile both worktrees. Same local scripted model, literal reproduction
// command, artifact and host verifier. No external/cost model calls.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createAuditWorkspace } from "./source-audit-20261007/process-owner.mjs";
import { basename, join, resolve } from "node:path";

const candidateCli = resolve("apps/cli/dist/main.js");
const baselineCli = resolve(process.argv[2] ?? candidateCli);
const original = "exports.total = qty => qty * 1;\n";
const updated = "exports.total = qty => qty * 12;\n";
const common = "const {test}=require('node:test');const assert=require('node:assert/strict');\n";
const failing = "test('billing multiplier',()=>assert.equal(require('./billing.cjs').total(3),36));\n";
const alpha = n => common + `for(let i=0;i<${n};i++)test('alpha stable '+i,()=>assert.equal(1,1));\n`;
const omega = n => common + `for(let i=0;i<${n};i++)test('omega before '+i,()=>assert.equal(1,1));\n` +
  failing + `for(let i=0;i<${n};i++)test('omega after '+i,()=>assert.equal(1,1));\n`;

function locationHint(text) {
  // The same model first uses structured locations when available; otherwise
  // it extracts a visible native TAP location (only the two fixture targets).
  // A long tool preview is intentionally incomplete JSON.
  const structured = /"nodeTestFailures":(\{"source":"node-test-tap-stdout","locations":\[[^\]]+\]\})/u.exec(text);
  if (structured) return JSON.parse(structured[1]).locations[0].path;
  try {
    const raw = JSON.parse(text.replace(/^\[failed\] /u, ""));
    const match = /\n  location: '([^'\r\n]+):\d+:\d+'/u.exec(raw.output.stdout);
    if (match) return basename(match[1]);
  } catch {
    return undefined;
  }
}

async function replay(mode, entry, arm) {
  const cwd = await realpath(await createAuditWorkspace({ prefix: "tap-failure-cli-" }));
  const n = mode === "small" ? 1 : 300;
  const a = alpha(n), z = omega(n);
  const requests = [], selectedReads = [], toolsSeen = [];
  let reproduced = false, edited = false, observedLocation, observationAvailable = false, preview = false;
  function decide(messages, tools, requestNo) {
    const call = (name, args) => {
      toolsSeen.push(name);
      if (name === "read_file") selectedReads.push(args.path);
      return { role: "assistant", content: null, tool_calls: [{ index: 0, type: "function",
        id: "step_" + requestNo, function: { name, arguments: JSON.stringify(args) } }] };
    };
    if (!reproduced) {
      reproduced = true;
      observationAvailable = tools?.some(tool =>
        tool.function?.name === "exec" && tool.function.parameters?.properties?.includeNodeTestFailures) ?? false;
      return call("exec", { command: "node", args: ["--test", "--test-reporter=tap"],
        ...(observationAvailable ? { includeNodeTestFailures: true } : {}) });
    }
    if (edited) return { role: "assistant", content: "Applied the fix; formal verification pending." };
    const toolMessages = messages.filter(message => message.role === "tool");
    const last = toolMessages.at(-1)?.content ?? "";
    if (selectedReads.length === 0) {
      observedLocation = locationHint(last);
      preview = last.includes("output head") || last.includes("artifact:");
      // Explicit user request to inspect both overrides narrower evidence.
      const manual = messages.some(message => message.role === "user" && message.content.includes("Inspect both tests"));
      const target = !manual && observedLocation && ["a.test.cjs", "z.test.cjs"].includes(observedLocation)
        ? observedLocation : "a.test.cjs";
      return call("read_file", { path: target, versioned: true });
    }
    if (selectedReads.at(-1) === "a.test.cjs") return call("read_file", { path: "z.test.cjs", versioned: true });
    if (selectedReads.at(-1) === "z.test.cjs") {
      const { content } = JSON.parse(last);
      assert.match(content, /billing multiplier/u);
      return call("read_file", { path: "billing.cjs", versioned: true });
    }
    const body = JSON.parse(last);
    const test = toolMessages.map(message => message.content).find(value => {
      try { return JSON.parse(value).path?.endsWith("z.test.cjs"); } catch { return false; }
    });
    const expected = /\.total\((\d+)\),(\d+)\)/u.exec(JSON.parse(test).content);
    assert.ok(expected);
    const multiplier = Number(expected[2]) / Number(expected[1]);
    assert.equal(multiplier, 12);
    edited = true;
    return call("edit_file", { path: "billing.cjs", oldText: "qty * 1",
      newText: "qty * " + (mode === "wrong" ? multiplier - 1 : multiplier), expectedSha256: body.sha256 });
  }
  const peer = createServer(async (req, res) => {
    try {
      let body = "";
      for await (const chunk of req) body += chunk;
      const { messages, tools } = JSON.parse(body);
      requests.push(messages);
      const delta = decide(messages, tools, requests.length);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end("data: " + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }] }) + "\n\ndata: [DONE]\n\n");
    } catch (error) {
      res.writeHead(500);
      res.end(String(error));
    }
  });
  try {
    await writeFile(join(cwd, "billing.cjs"), original);
    await writeFile(join(cwd, "a.test.cjs"), a);
    await writeFile(join(cwd, "z.test.cjs"), z);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(path|systemroot|windir|comspec|pathext|temp|tmp|tmpdir)$/i.test(key)));
    // Verify actual failure and output shape independently from the model.
    const first = spawnSync(process.execPath, ["--test", "--test-reporter=tap"], { cwd, env, encoding: "utf8", timeout: 20000 });
    assert.equal(first.status, 1);
    assert.match(first.stdout, /not ok \d+ - billing multiplier/u);
    const rawBytes = Buffer.byteLength(first.stdout);
    if (mode !== "small") assert.ok(rawBytes > 64 * 1024 && rawBytes <= 512 * 1024, String(rawBytes));
    peer.listen(0, "127.0.0.1");
    await once(peer, "listening");
    const prompt = "Reproduce the failing billing test and repair billing.cjs. Preserve a.test.cjs and z.test.cjs."
      + (mode === "manual" ? " Inspect both tests in lexical order before editing." : "");
    const child = spawn(process.execPath, [entry, "run", cwd, prompt, "--verify", "node --test", "--data-dir", join(cwd, "data")],
      { cwd, windowsHide: true, timeout: 60000, env: {
        ...env, HARNESS_AGENT_PROMPT: "coding-v2", OPENAI_BASE_URL: "http://127.0.0.1:" + peer.address().port + "/v1",
        OPENAI_MODEL: "offline", OPENAI_API_KEY: "offline-fixture", OPENAI_MAX_PROVIDER_RETRIES: "0",
      } });
    let log = "";
    child.stdout.on("data", data => log += data);
    child.stderr.on("data", data => log += data);
    child.stdin.end(mode === "deny" ? "allow\nallow\ndeny\ndeny\ndeny\n" : "allow\n".repeat(8));
    const [code] = await once(child, "close");
    const approvals = (log.match(/allowed for this call/g) ?? []).length;
    const independent = spawnSync(process.execPath, ["--test"], { cwd, env, timeout: 20000 });
    const verified = log.includes("grade: verified_complete");
    const expectedLocation = arm === "candidate" || mode === "small";
    console.log(JSON.stringify({ mode, arm, code, requests: requests.length, approvals, tools: toolsSeen,
      selectedReads, observationAvailable, observedLocation, preview, rawBytes, independent: independent.status, verified }));
    if (mode === "deny" || mode === "wrong") {
      assert.equal(code, 1, log);
      assert.equal(verified, false);
      assert.equal(independent.status, mode === "wrong" ? 1 : 0);
    } else {
      assert.equal(code, 0, log);
      assert.equal(independent.status, 0);
      assert.equal(verified, true);
      assert.equal(approvals, 3);
      assert.equal(requests.length, mode === "manual" || !expectedLocation ? 6 : 5);
    }
    assert.equal(observationAvailable, arm === "candidate");
    assert.equal(observedLocation, expectedLocation ? "z.test.cjs" : undefined);
    if (mode === "manual" || !expectedLocation) assert.deepEqual(selectedReads, ["a.test.cjs", "z.test.cjs", "billing.cjs"]);
    else assert.deepEqual(selectedReads, ["z.test.cjs", "billing.cjs"]);
    assert.equal(await readFile(join(cwd, "billing.cjs"), "utf8"), mode === "wrong" ? updated.replace("12", "11") : updated);
    assert.equal(await readFile(join(cwd, "a.test.cjs"), "utf8"), a);
    assert.equal(await readFile(join(cwd, "z.test.cjs"), "utf8"), z);
  } finally {
    peer.close();
    await rm(cwd, { recursive: true, force: true, maxRetries: 5 });
  }
}
for (const mode of ["large", "small", "manual"]) {
  await replay(mode, baselineCli, "baseline");
  await replay(mode, candidateCli, "candidate");
}
for (const mode of ["wrong", "deny"]) await replay(mode, candidateCli, "candidate");

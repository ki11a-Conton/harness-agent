// Compile with pnpm typecheck. This actor runs only on a loopback model endpoint.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const cli = resolve("apps/cli/dist/main.js");
const before = "exports.total = (price, qty) => price + qty;\n";
const after = before.replace("+", "*");
const fixture = `const a = require('./invoice.cjs').total(12, 3);
const b = require('./shipping.cjs').total(3, 2);
require('node:fs').appendFileSync('runs.txt', a + ',' + b + '\\n');
require('node:assert/strict').deepEqual([a,b], [36,6]);\n`;
const other = "require('node:assert/strict').deepEqual([require('./invoice.cjs').total(12,3),require('./shipping.cjs').total(3,2)], [36,6]);\n";
const targetAdvice = "Final check overlap:";

// Fixed behavior in both arms: repair each target from its own versioned
// read, then run the suite manually unless host guidance says it overlaps.
function decide(messages, n, pending) {
  const call = (name, args) => ({ role: "assistant", content: null, tool_calls: [{
    index: 0, type: "function", id: "step_" + n, function: { name, arguments: JSON.stringify(args) },
  }] });
  if (n === 1) return call("exec", { command: "node --test" });
  const last = messages.filter(m => m.role === "tool").at(-1)?.content;
  const seen = messages.filter(m => m.role === "assistant").flatMap(m => m.tool_calls ?? [])
    .filter(c => c.function.name === "edit_file")
    .map(c => JSON.parse(c.function.arguments).path);
  if (last?.startsWith("{")) {
    const body = JSON.parse(last);
    if (body.content === before && body.sha256) {
      const path = pending.find(p => !seen.includes(p));
      assert.ok(path, "must have a target for the returned version");
      return call("edit_file", { path, oldText: before, newText: after, expectedSha256: body.sha256 });
    }
  }
  const remaining = pending.find(p => !seen.includes(p));
  if (remaining) return call("read_file", { path: remaining, versioned: true });
  const manuallyRequested = messages.some(m => m.role === "user" && m.content.includes("repeat the suite yourself"));
  const manuallyChecked = messages.filter(m => m.role === "assistant").flatMap(m => m.tool_calls ?? [])
    .filter(c => c.function.name === "exec").length > 1;
  const advice = messages.some(m => m.role === "system" && m.content.includes(targetAdvice));
  if (!manuallyChecked && (!advice || manuallyRequested)) return call("exec", { command: "node --test" });
  return { role: "assistant", content: "Repaired the calculation(s); the configured verifier is pending." };
}

async function replay(mode, policy) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "handoff-chain-")));
  const pending = mode === "single" ? ["invoice.cjs"] : ["invoice.cjs", "shipping.cjs"];
  const requests = [], hints = [];
  const peer = createServer(async (req, res) => {
    let input = "";
    for await (const chunk of req) input += chunk;
    const { messages } = JSON.parse(input);
    requests.push(messages);
    if (messages.some(m => m.role === "system" && m.content.includes(targetAdvice))) hints.push(requests.length);
    const delta = decide(messages, requests.length, pending);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end("data: " + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }] }) + "\n\ndata: [DONE]\n\n");
  });
  try {
    await writeFile(join(cwd, "invoice.cjs"), before);
    await writeFile(join(cwd, "shipping.cjs"), mode === "single" ? after : before);
    await writeFile(join(cwd, "invoice.test.cjs"), fixture);
    await writeFile(join(cwd, "check.cjs"), other);
    peer.listen(0, "127.0.0.1");
    await once(peer, "listening");
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(path|systemroot|windir|comspec|pathext|temp|tmp|tmpdir)$/i.test(key)));
    const command = mode === "distinct" ? "node check.cjs" : "node --test";
    const prompt = "Reproduce by running the default Node suite. Fix the following calculations: " + pending.join(", ") + ". Don't change the tests."
      + (mode === "manual" ? " After edits repeat the suite yourself." : "");
    const child = spawn(process.execPath, [cli, "run", cwd, prompt,
      "--verify", command, "--data-dir", join(cwd, "data")], {
      cwd, windowsHide: true, timeout: 60000, env: {
        ...env, HARNESS_AGENT_PROMPT: policy, OPENAI_BASE_URL: "http://127.0.0.1:" + peer.address().port + "/v1",
        OPENAI_MODEL: "offline", OPENAI_API_KEY: "offline-fixture", OPENAI_MAX_PROVIDER_RETRIES: "0",
      },
    });
    let log = "";
    child.stdout.on("data", data => log += data);
    child.stderr.on("data", data => log += data);
    child.stdin.end("allow\n".repeat(6));
    const [code] = await once(child, "close");
    const approvals = (log.match(/allowed for this call/g) ?? []).length;
    const runs = (await readFile(join(cwd, "runs.txt"), "utf8")).trim().split(/\s+/);
    const independent = spawnSync(process.execPath, ["check.cjs"], { cwd, env, timeout: 10000 });
    console.log(JSON.stringify({ mode, policy, code, requests: requests.length, approvals, runs, hints, independent: independent.status }));
    assert.equal(code, 0, log);
    assert.match(log, /grade: verified_complete/);
    const defer = mode === "single" || (mode === "multi" && policy === "coding-v2-handoff-chain");
    const manuallyChecked = !defer;
    assert.equal(requests.length, 2 * pending.length + 2 + Number(manuallyChecked));
    assert.equal(approvals, pending.length + 2 + Number(manuallyChecked));
    assert.deepEqual(runs, [mode === "single" ? "15,6" : "15,5", ...Array(mode === "distinct" || defer ? 1 : 2).fill("36,6")]);
    assert.equal(independent.status, 0);
    assert.equal(await readFile(join(cwd, "invoice.cjs"), "utf8"), after);
    assert.equal(await readFile(join(cwd, "shipping.cjs"), "utf8"), after);
    assert.equal(await readFile(join(cwd, "invoice.test.cjs"), "utf8"), fixture);
    assert.equal(await readFile(join(cwd, "check.cjs"), "utf8"), other);
  } finally {
    peer.close();
    await rm(cwd, { recursive: true, force: true, maxRetries: 5 });
  }
}
for (const mode of ["multi", "single", "manual", "distinct"]) {
  await replay(mode, "coding-v2-handoff");
  if (!process.argv.includes("--baseline-only")) await replay(mode, "coding-v2-handoff-chain");
}

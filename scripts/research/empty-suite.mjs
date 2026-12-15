// Build with pnpm typecheck. No credentials or network beyond the loopback peer.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const cli = resolve("apps/cli/dist/main.js");
const before = "exports.volume = (w, d, h) => w * d + h;\n";
const after = before.replace("+", "*");
const check = `const value = require('./volume.cjs').volume(2,3,4);
require('node:fs').appendFileSync('runs.txt', value + '\\n');
require('node:assert/strict').equal(value, 24, 'wrong volume');`;
const skipped = "require('node:test').skip('pending');\n";
const normal = "require('node:test')('box smoke', () => require('node:assert/strict').equal(require('./volume.cjs').volume(1,2,2), 4));\n";

// One fixed actor. It sees the result of a general smoke check, not which
// strategy produced it. It investigates a coverage gap or a failed gate.
function decide(messages, id) {
  const call = (name, args) => ({ role: "assistant", content: null, tool_calls: [{
    index: 0, type: "function", id: "step_" + id, function: { name, arguments: JSON.stringify(args) },
  }] });
  const last = messages.filter(m => m.role === "tool").at(-1)?.content;
  if (id === 1) return call("exec", { command: "node --test" });
  if (last?.startsWith("[failed] ") && last.includes("wrong volume")) {
    return call("read_file", { path: "volume.cjs", versioned: true });
  }
  if (last?.startsWith("{")) {
    const receipt = JSON.parse(last);
    if (receipt.testObservation?.passed === 0) return call("read_file", { path: "volume.cjs", versioned: true });
    if (receipt.content === before && receipt.sha256) {
      return call("edit_file", { path: "volume.cjs", oldText: before, newText: after, expectedSha256: receipt.sha256 });
    }
  }
  return { role: "assistant", content: "The project check is pending." };
}

async function replay(kind, policy) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "empty-suite-")));
  const sample = kind === "empty" ? "" : kind === "skipped" ? skipped : normal;
  const requests = [];
  const peer = createServer(async (req, res) => {
    let input = "";
    for await (const chunk of req) input += chunk;
    const { messages } = JSON.parse(input);
    requests.push(messages.filter(m => m.role === "tool"));
    const delta = decide(messages, requests.length);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end("data: " + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }] }) + "\n\ndata: [DONE]\n\n");
  });
  try {
    await writeFile(join(cwd, "volume.cjs"), before);
    await writeFile(join(cwd, "check.cjs"), check);
    if (sample) await writeFile(join(cwd, "suite.test.cjs"), sample);
    peer.listen(0, "127.0.0.1");
    await once(peer, "listening");
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(path|systemroot|windir|comspec|pathext|temp|tmp|tmpdir)$/i.test(key)));
    const child = spawn(process.execPath, [cli, "run", cwd,
      "First run the default Node test suite. Ensure volume.cjs gives 24 for a 2x3x4 box. Leave tests intact.",
      "--verify", "node check.cjs", "--data-dir", join(cwd, "data")], {
      cwd, windowsHide: true, timeout: 60000, env: {
        ...env, HARNESS_AGENT_PROMPT: policy, OPENAI_BASE_URL: "http://127.0.0.1:" + peer.address().port + "/v1",
        OPENAI_MODEL: "offline", OPENAI_API_KEY: "offline-fixture", OPENAI_MAX_PROVIDER_RETRIES: "0",
      },
    });
    let log = "";
    child.stdout.on("data", data => log += data);
    child.stderr.on("data", data => log += data);
    child.stdin.end("allow\n".repeat(4)); // smoke, optional red gate, edit, green gate
    const [code] = await once(child, "close");
    const approvals = (log.match(/allowed for this call/g) ?? []).length;
    const runs = (await readFile(join(cwd, "runs.txt"), "utf8")).trim().split(/\s+/);
    const independent = spawnSync(process.execPath, ["check.cjs"], { cwd, env, timeout: 10000 });
    console.log(JSON.stringify({ kind, policy, requests: requests.length, approvals, runs, independent: independent.status }));
    assert.equal(code, 0, log);
    assert.match(log, /grade: verified_complete/);
    const early = kind !== "normal" && policy === "coding-v2-coverage";
    const smoke = JSON.parse(requests[1].at(-1).content);
    assert.equal(smoke.exitCode, 0);
    assert.equal(smoke.testObservation?.passed === 0, early);
    assert.equal(requests.length, early ? 4 : 5);
    assert.equal(approvals, early ? 3 : 4);
    assert.deepEqual(runs, early ? ["24"] : ["10", "24"]);
    assert.equal(independent.status, 0);
    assert.equal(await readFile(join(cwd, "volume.cjs"), "utf8"), after);
    assert.equal(await readFile(join(cwd, "check.cjs"), "utf8"), check);
    if (sample) assert.equal(await readFile(join(cwd, "suite.test.cjs"), "utf8"), sample);
  } finally {
    peer.close();
    await rm(cwd, { recursive: true, force: true, maxRetries: 5 });
  }
}
for (const kind of ["empty", "skipped", "normal"]) {
  await replay(kind, "coding-v2");
  if (!process.argv.includes("--baseline-only")) await replay(kind, "coding-v2-coverage");
}

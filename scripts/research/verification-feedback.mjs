// Device-independent replay: build first, then run this script from the repo root.
// A local SSE peer acts on actual diagnostic text, not a feature flag or strategy ID.
// This is a visibility and repair-path check, not a model-quality benchmark.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const cli = resolve("apps/cli/dist/main.js");
const compiler = join(dirname(createRequire(resolve("package.json")).resolve("typescript/package.json")), "bin", "tsc");
const baseline = process.argv.includes("--expect-baseline");
const cases = [
  { name: "assertion", file: "math.cjs", source: "exports.add = (a, b) => a - b;\n",
    before: "a - b", after: "a + b", signal: "AssertionError [ERR_ASSERTION]: math.cjs add(19,23) must return 42",
    stream: "stderr", test: `try { require("node:assert/strict").equal(require("./math.cjs").add(19,23), 42, "math.cjs add(19,23) must return 42"); }
      catch (error) { console.error(error.stack); process.exitCode = 1; }` },
  { name: "compiler", file: "port.ts", source: 'export const port: number = "8080";\n',
    before: '"8080"', after: "8080", signal: "port.ts(1,14): error TS2322:", stream: "stdout",
    test: `const result = require("node:child_process").spawnSync(process.execPath,
      [${JSON.stringify(compiler)}, "--noEmit", "--skipLibCheck", "--pretty", "false", "--locale", "en", "port.ts"], { encoding: "utf8" });
      process.stdout.write(result.stdout); process.stderr.write(result.stderr);
      process.exitCode = result.status ?? 1;` },
];

async function replay(sample) {
  const dir = await mkdtemp(join(tmpdir(), "verification-feedback-"));
  const source = join(dir, sample.file);
  const sha = createHash("sha256").update(sample.source).digest("hex");
  const check = `const noise = "ok: unchanged module\\n".repeat(1900);
    const report = (line) => process.${sample.stream}.write(line + "\\n");
    report("LOG_HEAD"); report(noise);
    ${sample.test}
    report(noise); report("LOG_TAIL");`;
  const requests = [];
  let visible = false;
  const peer = createServer(async (req, res) => {
    let input = "";
    for await (const chunk of req) input += chunk;
    const { messages } = JSON.parse(input);
    requests.push(messages);
    const lastTool = messages.filter(item => item.role === "tool").at(-1)?.content ?? "";
    const call = (name, args) => ({ role: "assistant", content: null, tool_calls: [{
      index: 0, type: "function", id: "feedback_" + requests.length, function: { name, arguments: JSON.stringify(args) },
    }] });
    let delta = { role: "assistant", content: "Please check the current implementation." };
    if (requests.length === 2 && lastTool.includes(sample.signal)) {
      visible = true;
      delta = call("read_file", { path: sample.file, versioned: true });
    } else if (requests.length === 3 && visible && lastTool.includes(sha)) {
      delta = call("edit_file", { path: sample.file, oldText: sample.before, newText: sample.after, expectedSha256: sha });
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end("data: " + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }] }) + "\n\ndata: [DONE]\n\n");
  });
  try {
    await writeFile(source, sample.source);
    await writeFile(join(dir, "check.cjs"), check);
    peer.listen(0, "127.0.0.1");
    await once(peer, "listening");
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(path|systemroot|windir|comspec|pathext|temp|tmp|tmpdir)$/i.test(key)));
    const child = spawn(process.execPath, [cli, "run", dir, "Fix the project check.", "--verify", "node check.cjs", "--data-dir", join(dir, "data")], {
      cwd: dir, windowsHide: true, timeout: 60000, env: {
        ...env, OPENAI_BASE_URL: "http://127.0.0.1:" + peer.address().port + "/v1",
        OPENAI_MODEL: "offline-scripted-model", OPENAI_API_KEY: "offline-placeholder", OPENAI_MAX_PROVIDER_RETRIES: "0",
      },
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", data => stdout += data);
    child.stderr.on("data", data => stderr += data);
    // At most three known fixture operations: check/edit/check (or three failed checks).
    child.stdin.end("allow\nallow\nallow\n");
    const [code] = await once(child, "close");
    const after = await readFile(source, "utf8");
    const independent = spawnSync(process.execPath, ["check.cjs"], { cwd: dir, encoding: "utf8", timeout: 20000 });
    const approvals = (stderr.match(/allowed for this call/g) ?? []).length;
    console.log(JSON.stringify({ sample: sample.name, code, approvals, visible, requests: requests.length,
      edited: after !== sample.source, independent: independent.status }));
    const failure = requests[1]?.filter(item => item.role === "tool").at(-1)?.content ?? "";
    const logs = stdout + stderr;
    assert.ok(failure.includes("[failed]") && failure.includes("LOG_HEAD") && failure.includes("LOG_TAIL"), logs);
    assert.equal(approvals, 3, logs);
    assert.equal(code, baseline ? 1 : 0, logs);
    assert.match(stdout, baseline ? /termination: verification_failed/ : /grade: verified_complete/);
    assert.equal(visible, !baseline);
    assert.equal(requests.length, baseline ? 3 : 4);
    assert.equal(after, baseline ? sample.source : sample.source.replace(sample.before, sample.after));
    assert.equal(await readFile(join(dir, "check.cjs"), "utf8"), check);
    if (baseline) assert.ok(independent[sample.stream].includes(sample.signal), "failure must come from the same diagnostic");
    else assert.match(stdout, /verification: passed/);
    assert.ok(baseline ? independent.status > 0 : independent.status === 0);
  } finally {
    peer.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}
for (const sample of cases) await replay(sample);

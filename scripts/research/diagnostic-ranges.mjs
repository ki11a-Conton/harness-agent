// Offline paired replay. The same first-error solver can consume a group of
// numeric locations; it never inspects the policy name. Run after pnpm typecheck.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const cli = resolve("apps/cli/dist/main.js");
const compiler = join(dirname(createRequire(resolve("package.json")).resolve("typescript/package.json")), "bin", "tsc");
const check = "process.argv = [process.execPath, " + JSON.stringify(compiler) +
  ", '--noEmit', '--skipLibCheck', '--locale', 'en', '--pretty', 'false', 'rates.ts']; require(process.argv[1]);";

async function run(policy, count) {
  const dir = await mkdtemp(join(tmpdir(), "rates-"));
  const source = Array.from({ length: count }, (_, i) =>
    'export const rate' + i + ': number = "' + (i + 10) + '";').join("\n" + "// unchanged\n".repeat(60)) + "\n";
  let requests = 0, hints = 0;
  const reads = [], edits = [];
  const peer = createServer(async (req, res) => {
    let input = "";
    for await (const chunk of req) input += chunk;
    const { messages } = JSON.parse(input);
    requests++;
    const tool = (name, args) => ({ role: "assistant", content: null, tool_calls: [{
      index: 0, type: "function", id: "batch_" + requests, function: { name, arguments: JSON.stringify(args) },
    }] });
    const last = messages.filter(m => m.role === "tool").at(-1)?.content ?? "";
    const hint = messages.filter(m => m.role === "system").flatMap(m => m.content.split("\n\n---\n\n"))
      .find(block => block.startsWith('[context trust=untrusted source=tool]\n{"diagnosticRanges":'));
    if (hint) hints++;
    let delta = { role: "assistant", content: "Pending verification." };
    if (last.startsWith("[failed] ")) {
      const output = JSON.parse(last.slice(9)).output;
      const first = /^rates\.ts\((\d+),\d+\): error TS2322:/u.exec(output.stdout);
      assert.ok(first, last);
      const line = Number(first[1]);
      const ranges = hint ? JSON.parse(hint.split("\n")[1]).diagnosticRanges : [{ startLine: line, endLine: line }];
      reads.push(ranges.length);
      delta = tool("read_file", { path: "rates.ts", versioned: true, ranges });
    } else if (last) {
      const receipt = JSON.parse(last);
      if (receipt.ranges) {
        const replacements = receipt.ranges.map(({ content, endLine }) => {
          const oldText = content.split("\n").at(-1);
          assert.match(oldText, /^export const rate\d+: number = "\d+";$/u);
          return { oldText, newText: oldText.replaceAll('"', ''), startLine: endLine };
        });
        edits.push(replacements.length);
        delta = tool("edit_file", { path: "rates.ts", expectedSha256: receipt.sha256, edits: replacements });
      }
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end("data: " + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }] }) + "\n\ndata: [DONE]\n\n");
  });
  try {
    await writeFile(join(dir, "rates.ts"), source);
    await writeFile(join(dir, "check.cjs"), check);
    peer.listen(0, "127.0.0.1");
    await once(peer, "listening");
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(path|systemroot|windir|comspec|pathext|temp|tmp|tmpdir)$/i.test(key)));
    const child = spawn(process.execPath, [cli, "run", dir, "Fix all type errors in rates.ts. Preserve numeric values.",
      "--verify", "node check.cjs", "--data-dir", join(dir, "data")], {
      cwd: dir, windowsHide: true, timeout: 90000, env: {
        ...env, OPENAI_BASE_URL: "http://127.0.0.1:" + peer.address().port + "/v1",
        OPENAI_MODEL: "offline-scripted-model", OPENAI_API_KEY: "offline-placeholder",
        OPENAI_MAX_PROVIDER_RETRIES: "0", HARNESS_AGENT_PROMPT: policy,
      },
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", bytes => stdout += bytes);
    child.stderr.on("data", bytes => stderr += bytes);
    child.stdin.end("allow\n".repeat(5));
    const [code] = await once(child, "close");
    const logs = stdout + stderr;
    const actual = await readFile(join(dir, "rates.ts"), "utf8");
    assert.equal(await readFile(join(dir, "check.cjs"), "utf8"), check);
    const independent = spawnSync(process.execPath, [compiler, "--noEmit", "--skipLibCheck", "--pretty", "false", "rates.ts"],
      { cwd: dir, env, timeout: 30000, encoding: "utf8" });
    const approvals = (stderr.match(/allowed for this call/g) ?? []).length;
    console.log(JSON.stringify({ policy, count, requests, hints, reads, edits, approvals, code, independent: independent.status }));
    const grouped = policy === "coding-v2-ranges" && count > 1;
    const passes = grouped || count <= 2;
    assert.equal(code, passes ? 0 : 1, logs);
    assert.match(stdout, passes ? /grade: verified_complete/ : /termination: verification_failed/);
    assert.equal(hints, Number(grouped));
    assert.deepEqual(reads, grouped ? [count] : Array(Math.min(count, 2)).fill(1));
    assert.deepEqual(edits, reads);
    assert.equal(requests, 1 + 3 * reads.length);
    assert.equal(approvals, 1 + 2 * reads.length);
    assert.equal(actual, passes ? source.replaceAll('"', '') : source.replaceAll('"', '').replace("= 12;", '= "12";'));
    if (passes) assert.equal(independent.status, 0);
    else assert.match(independent.stdout, /rates\.ts\(123,\d+\): error TS2322:/u);
  } finally {
    peer.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 8 });
  }
}

for (const count of [1, 2, 3]) {
  await run("coding-v2", count);
  if (!process.argv.includes("--baseline-only")) await run("coding-v2-ranges", count);
}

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
const typecheck = "process.argv = [process.execPath, " + JSON.stringify(compiler) +
  ", '--noEmit', '--skipLibCheck', '--locale', 'en', '--pretty', 'false', 'rates.ts']; require(process.argv[1]);";

// --mixed: shipping example where a smoke suite can miss a broken quote,
// then the project gate checks both behavior and types. Same solver in all arms.
const quote = "exports.quote = (rate, units) => rate + units;\n";
const fixed = quote.replace("+", "*");
const contract = "require('node:assert/strict').equal(require('./quote.cjs').quote(10,3), 30, 'wrong quote');\n";
const smoke = {
  skipped: "require('node:test').skip('freight');\n",
  normal: "require('node:test')('smoke', () => require('node:assert/strict').equal(require('./quote.cjs').quote(2,2), 4));\n",
};
async function run(policy, count, suite) {
  const check = (suite ? contract : "") + typecheck;
  const goal = (suite ? "First run node --test. Make quote.cjs calculate rate times units. Keep tests intact. " : "")
    + "Fix all type errors in rates.ts. Preserve numeric values.";
  const dir = await mkdtemp(join(tmpdir(), "rates-"));
  const source = Array.from({ length: count }, (_, i) =>
    'export const rate' + i + ': number = "' + (i + 10) + '";').join("\n" + "// unchanged\n".repeat(60)) + "\n";
  let requests = 0, hints = 0, gaps = 0;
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
    if (suite && requests === 1) {
      delta = tool("exec", { command: "node --test" });
    } else if (last.startsWith("[failed] ") && last.includes("wrong quote")) {
      delta = tool("read_file", { path: "quote.cjs", versioned: true });
    } else if (last.startsWith("[failed] ")) {
      const output = JSON.parse(last.slice(9)).output;
      const first = /^rates\.ts\((\d+),\d+\): error TS2322:/u.exec(output.stdout);
      assert.ok(first, last);
      const line = Number(first[1]);
      const ranges = hint ? JSON.parse(hint.split("\n")[1]).diagnosticRanges : [{ startLine: line, endLine: line }];
      reads.push(ranges.length);
      delta = tool("read_file", { path: "rates.ts", versioned: true, ranges });
    } else if (last) {
      const receipt = JSON.parse(last);
      if (receipt.testObservation?.passed === 0) {
        gaps++;
        delta = tool("read_file", { path: "quote.cjs", versioned: true });
      } else if (receipt.content === quote) {
        delta = tool("edit_file", { path: "quote.cjs", expectedSha256: receipt.sha256, oldText: quote, newText: fixed });
      } else if (receipt.ranges) {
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
    if (suite) {
      await writeFile(join(dir, "quote.cjs"), quote);
      await writeFile(join(dir, "shipping.test.cjs"), smoke[suite]);
    }
    peer.listen(0, "127.0.0.1");
    await once(peer, "listening");
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(path|systemroot|windir|comspec|pathext|temp|tmp|tmpdir)$/i.test(key)));
    const child = spawn(process.execPath, [cli, "run", dir, goal,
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
    child.stdin.end("allow\n".repeat(suite ? 7 : 5));
    const [code] = await once(child, "close");
    const logs = stdout + stderr;
    const actual = await readFile(join(dir, "rates.ts"), "utf8");
    assert.equal(await readFile(join(dir, "check.cjs"), "utf8"), check);
    if (suite) {
      assert.equal(await readFile(join(dir, "shipping.test.cjs"), "utf8"), smoke[suite]);
      assert.equal(await readFile(join(dir, "quote.cjs"), "utf8"), fixed, logs);
      assert.equal(spawnSync(process.execPath, ["-e", contract], { cwd: dir, env, timeout: 10000 }).status, 0);
    }
    const independent = spawnSync(process.execPath, [compiler, "--noEmit", "--skipLibCheck", "--pretty", "false", "rates.ts"],
      { cwd: dir, env, timeout: 30000, encoding: "utf8" });
    const approvals = (stderr.match(/allowed for this call/g) ?? []).length;
    console.log(JSON.stringify({ policy, count, ...(suite ? { suite, gaps } : {}), requests, hints, reads, edits, approvals, code, independent: independent.status }));
    const grouped = ["coding-v2-ranges", "coding-v2-evidence"].includes(policy) && count > 1;
    const early = suite === "skipped" && ["coding-v2-coverage", "coding-v2-evidence"].includes(policy);
    const missed = Number(!!suite && !early); // One gate attempt spent on the quote.
    const passes = grouped || count <= 2 - missed;
    assert.equal(gaps, Number(early));
    assert.equal(code, passes ? 0 : 1, logs);
    assert.match(stdout, passes ? /grade: verified_complete/ : /termination: verification_failed/);
    assert.equal(hints, Number(grouped));
    assert.deepEqual(reads, grouped ? [count] : Array(Math.min(count, 2 - missed)).fill(1));
    assert.deepEqual(edits, reads);
    assert.equal(requests, 1 + 3 * reads.length + (suite ? 3 + missed : 0));
    assert.equal(approvals, 1 + 2 * reads.length + (suite ? 2 + missed : 0));
    const repaired = edits.reduce((sum, size) => sum + size, 0);
    assert.equal(actual, source.replace(/"(\d+)"/gu, (match, value) => Number(value) < 10 + repaired ? value : match));
    if (passes) assert.equal(independent.status, 0);
    else {
      assert.notEqual(independent.status, 0);
      assert.ok(independent.stdout.startsWith("rates.ts(" + (1 + 61 * repaired) + ","));
      assert.match(independent.stdout, /^rates\.ts\(\d+,\d+\): error TS2322:/u);
    }
  } finally {
    peer.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 8 });
  }
}

if (process.argv.includes("--mixed")) {
  const policies = process.argv.includes("--candidate-only") ? [] : ["coding-v2", "coding-v2-coverage", "coding-v2-ranges"];
  if (!process.argv.includes("--baseline-only")) policies.push("coding-v2-evidence");
  for (const [suite, count] of [["skipped", 2], ["normal", 1], ["skipped", 1], ["normal", 2]]) {
    for (const policy of policies) await run(policy, count, suite);
  }
} else {
  for (const count of [1, 2, 3]) {
    await run("coding-v2", count);
    if (!process.argv.includes("--baseline-only")) await run("coding-v2-ranges", count);
  }
}

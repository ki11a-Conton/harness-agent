// Run in a compiled checkout. --expect-baseline changes assertions only.
// The same loopback peer uses numbers from a tool receipt or a literal grep.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const cli = resolve("apps/cli/dist/main.js");
const baseline = process.argv.includes("--expect-baseline");
const anchor = "  return amount + 3;";
const paths = ["pickup.cjs", "delivery.cjs"];
const gap = "// unrelated shipping rule\n".repeat(3400);
const section = (kind, line = anchor) => `exports.${kind} = amount => {\n${line}\n};`;
const source = (path, edited) => {
  const member = section("member", edited ? "  return amount;" : anchor);
  const guest = section("guest");
  const parts = path === paths[0] ? [guest, member] : [member, guest];
  return parts.join("\n" + gap) + "\n";
};
const check = `for (const name of ['pickup','delivery']) {
  const fee = require('./' + name + '.cjs');
  require('node:assert/strict').equal(fee.guest(10), 13);
  require('node:assert/strict').equal(fee.member(10), 10, name + ' member fee');
}`;

async function replay(limit, deny = false) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "ambiguous-")));
  let step = 0, requests = 0, hints = 0, greps = 0;
  const peer = createServer(async (req, res) => {
    let input = "";
    for await (const chunk of req) input += chunk;
    const { messages } = JSON.parse(input);
    const last = messages.filter(m => m.role === "tool").at(-1)?.content ?? "";
    requests++;
    const call = (name, args) => ({ role: "assistant", content: null, tool_calls: [{
      index: 0, type: "function", id: "step_" + requests, function: { name, arguments: JSON.stringify(args) },
    }] });
    let delta = { role: "assistant", content: "Project verification pending." };
    if (last.includes("Anchor is ambiguous")) {
      const ranges = /ranges=(\[.+?\])/u.exec(last.replaceAll('\\"', '"'))?.[1];
      if (ranges) {
        hints++;
        delta = call("read_file", { path: paths[step], versioned: true, ranges: JSON.parse(ranges) });
      } else {
        greps++;
        delta = call("grep_search", { path: paths[step], literal: true, pattern: anchor, includeSummary: true });
      }
    } else if (!last || last.startsWith("{")) {
      const receipt = last && JSON.parse(last);
      if (receipt?.hits) {
        const ranges = receipt.hits.map(hit => ({ startLine: hit.line - 1, endLine: hit.line + 1 }));
        delta = call("read_file", { path: paths[step], versioned: true, ranges });
      } else if (receipt?.ranges) {
        const target = receipt.ranges.find(r => r.content === section("member"));
        if (target && receipt.sha256) delta = call("edit_file", {
          path: paths[step], expectedSha256: receipt.sha256, oldText: target.content,
          newText: target.content.replace(anchor, "  return amount;"), profile: "strict",
        });
      } else {
        if (receipt?.diff) step++;
        if (step < paths.length) delta = call("read_file", { path: paths[step], versioned: true, anchor });
      }
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end("data: " + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }] }) + "\n\ndata: [DONE]\n\n");
  });
  try {
    for (const path of paths) await writeFile(join(cwd, path), source(path, false));
    await writeFile(join(cwd, "check.cjs"), check);
    peer.listen(0, "127.0.0.1");
    await once(peer, "listening");
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(path|systemroot|windir|comspec|pathext|temp|tmp|tmpdir)$/i.test(key)));
    const child = spawn(process.execPath, [cli, "run", cwd,
      "Remove the member fee in pickup.cjs and delivery.cjs. Both currently use '  return amount + 3;'. Keep guest fees and tests intact.",
      "--verify", "node check.cjs", "--data-dir", join(cwd, "data")], {
      cwd, windowsHide: true, timeout: 60000, env: {
        ...env, HARNESS_MAX_ITERATIONS_PER_TURN: String(limit), OPENAI_BASE_URL: "http://127.0.0.1:" + peer.address().port + "/v1",
        OPENAI_MODEL: "offline", OPENAI_API_KEY: "offline-fixture", OPENAI_MAX_PROVIDER_RETRIES: "0",
      },
    });
    let log = "";
    child.stdout.on("data", data => log += data);
    child.stderr.on("data", data => log += data);
    child.stdin.end(deny ? "allow\nallow\ndeny\ndeny\ndeny\n" : "allow\n".repeat(3));
    const [code] = await once(child, "close");
    const approvals = (log.match(/allowed for this call/g) ?? []).length;
    const independent = spawnSync(process.execPath, ["check.cjs"], { cwd, env, timeout: 10000 });
    const tight = baseline && limit === 7;
    const verified = log.includes("grade: verified_complete");
    console.log(JSON.stringify({ limit, deny, requests, hints, greps, approvals, code, verified, independent: independent.status }));
    assert.equal(verified, !(tight || deny), log);
    assert.equal(code, tight || deny ? 1 : 0, log);
    assert.equal(independent.status, tight ? 1 : 0, log);
    assert.equal(approvals, tight ? 1 : deny ? 2 : 3, log);
    if (!deny) assert.equal(requests, baseline ? Math.min(limit, 9) : 7);
    assert.equal(hints, baseline ? 0 : 2);
    assert.equal(greps, baseline ? 2 : 0);
    for (const path of paths) {
      assert.equal(await readFile(join(cwd, path), "utf8"), source(path, !tight || path === paths[0]));
    }
    assert.equal(await readFile(join(cwd, "check.cjs"), "utf8"), check);
  } finally {
    peer.close();
    await rm(cwd, { recursive: true, force: true, maxRetries: 5 });
  }
}
await replay(10);
await replay(7);
await replay(12, true);

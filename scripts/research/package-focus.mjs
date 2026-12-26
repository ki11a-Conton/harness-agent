// Actual CLI loopback with deterministic monorepo dependency and verification fixtures.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createAuditWorkspace } from "./source-audit-20261007/process-owner.mjs";
import { dirname, join, resolve } from "node:path";
const roots = process.argv.slice(2); assert.equal(roots.length, 2);
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(path|systemroot|windir|comspec|pathext|temp|tmp|tmpdir)$/i.test(k)));
const hash = text => createHash("sha256").update(text).digest("hex");
const target = "@app/math", path = "packages/math/src/index.cjs";
const original = "exports.total = n => n * 10;\n";
const manifest = (name, dependencies = {}) => JSON.stringify({ name, main: "src/index.cjs", scripts: { test: "node verify.cjs" }, dependencies });
const verifier = amount => "const assert = require('node:assert/strict');\nconst { total } = require('../math/src/index.cjs');\nassert.equal(total(" + amount + "), " + (amount * 20) + ");\n";
async function replay(root, arm, mode) {
  const dir = await realpath(await createAuditWorkspace({ prefix: "package-focus-" }));
  const cwd = join(dir, "project");
  const dense = mode !== "small";
  const fixtures = {
    "package.json": JSON.stringify({ name: "root", workspaces: ["packages/*"] }),
    "packages/math/package.json": manifest(target),
    "packages/cart/package.json": manifest("@app/cart", { [target]: "workspace:*" }),
    "packages/shipping/package.json": manifest("@app/shipping", { [target]: "^1.0.0" }),
    "packages/site/package.json": manifest("@app/site", { "@app/cart": "workspace:*" }),
    "packages/cart/verify.cjs": verifier(3),
    "packages/shipping/verify.cjs": verifier(7),
    "verify.cjs": "require('./packages/cart/verify.cjs');\nrequire('./packages/shipping/verify.cjs');\n",
    [path]: original,
    ...(dense ? Object.fromEntries(Array.from({ length: 24 }, (_, i) => ["packages/unrelated-" + i + "/package.json", manifest("@app/noise-" + i)])) : {}),
    ...(dense ? Object.fromEntries(Array.from({ length: 60 }, (_, i) => ["archive/inactive-file-" + i + ".txt", "unrelated archive\n"])) : {}),
  };
  const final = original.replace("10", mode === "wrong" ? "11" : "20");
  let requests = 0, supports, errors, phase = "map", receiptBytes = 0, approvals, sha;
  const toolsSeen = [], selectedDirs = [];
  const peer = createServer(async (req, res) => {
    try {
      let body = ""; for await (const chunk of req) body += chunk;
      const { messages, tools } = JSON.parse(body); requests++;
      supports ??= !!tools.find(t => t.function.name === "repo_map").function.parameters.properties.packageName;
      const focused = supports && mode !== "broad";
      const last = messages.filter(m => m.role === "tool").at(-1)?.content ?? "";
      const call = (name, args) => {
        toolsSeen.push(name); return { role: "assistant", content: null, tool_calls: [{ index: 0, type: "function", id: "pkg" + requests, function: { name, arguments: JSON.stringify(args) } }] };
      };
      let delta = { role: "assistant", content: "Target implementation updated; verify both dependent packages." };
      if (requests === 1) delta = call("repo_map", focused ? { packageName: target } : {});
      else if (phase === "map") {
        receiptBytes = Buffer.byteLength(last);
        const map = JSON.parse(last);
        let focus;
        if (focused) {
          assert.equal(map.overviewOmitted, true);
          focus = map.packageFocus; assert.equal(focus.selection, "unique"); assert.equal(focus.exhaustive, false);
          assert.equal(focus.matchedDirectDependents, 2); assert.equal(focus.omittedDirectDependents, 0);
        } else {
          const targetPkg = map.packages.find(p => p.name === target);
          const directDependents = map.packages.filter((p, i) => map.dependencyGraph[i].internalDeps.includes(target));
          focus = { target: targetPkg, directDependents };
        }
        assert.equal(focus.target.dir + "/" + focus.target.entrypoints[0], path);
        for (const dep of focus.directDependents) {
          assert.deepEqual(dep.testCommands, ["test: node verify.cjs"]);
          selectedDirs.push(dep.dir);
        }
        selectedDirs.sort(); assert.deepEqual(selectedDirs, ["packages/cart", "packages/shipping"]);
        phase = "cart"; delta = call("read_file", { path: selectedDirs[0] + "/verify.cjs", versioned: true });
      } else if (phase === "cart") {
        assert.equal(JSON.parse(last).content, fixtures["packages/cart/verify.cjs"]);
        phase = "shipping"; delta = call("read_file", { path: selectedDirs[1] + "/verify.cjs", versioned: true });
      } else if (phase === "shipping") {
        assert.equal(JSON.parse(last).content, fixtures["packages/shipping/verify.cjs"]);
        phase = "source"; delta = call("read_file", { path, versioned: true });
      } else if (phase === "source") {
        const row = JSON.parse(last); assert.equal(row.content, original); assert.equal(row.sha256, hash(original));
        phase = "done"; delta = call("edit_file", { path, profile: "strict", expectedSha256: row.sha256, oldText: "n * 10", newText: mode === "wrong" ? "n * 11" : "n * 20" });
      } else if (last.startsWith("{")) {
        const row = JSON.parse(last); if (row.sha256) sha = row.sha256;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end("data: " + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }] }) + "\n\ndata: [DONE]\n\n");
    } catch (e) { errors = e; res.writeHead(500).end(); }
  });
  try {
    for (const [name, data] of Object.entries(fixtures)) {
      const full = join(cwd, name); await mkdir(dirname(full), { recursive: true }); await writeFile(full, data);
    }
    peer.listen(0, "127.0.0.1"); await once(peer, "listening");
    const prompt = "Locate @app/math and its direct manifest-dependent packages. Inspect their test scripts and adjust the math multiplier to pass both; do not change tests or unrelated files."
      + (mode === "broad" ? " Inspect the complete broad repository inventory first." : "");
    const child = spawn(process.execPath, [resolve(root, "apps/cli/dist/main.js"), "run", cwd, prompt, "--verify", "node verify.cjs", "--data-dir", join(dir, "data")], {
      cwd, windowsHide: true, timeout: 60000, env: { ...env, OPENAI_BASE_URL: "http://127.0.0.1:" + peer.address().port + "/v1", OPENAI_MODEL: "offline", OPENAI_API_KEY: "offline-fixture", OPENAI_MAX_PROVIDER_RETRIES: "0", HARNESS_MEMORY: "0" },
    });
    let log = ""; child.stdout.on("data", d => log += d); child.stderr.on("data", d => log += d);
    child.stdin.end(mode === "deny" ? "allow\ndeny\ndeny\ndeny\n" : "allow\n".repeat(8));
    const [code] = await once(child, "close"); if (errors) throw errors;
    approvals = (log.match(/allowed for this call/g) ?? []).length;
    const independent = spawnSync(process.execPath, ["verify.cjs"], { cwd, env, timeout: 10000 }).status;
    const verified = log.includes("grade: verified_complete");
    console.log(JSON.stringify({ arm, mode, requests, tools: toolsSeen, approvals, receiptBytes, code, verified, independent, sha }));
    const fail = mode === "wrong" || mode === "deny";
    assert.equal(code, fail ? 1 : 0, log); assert.equal(verified, !fail, log);
    assert.equal(independent, mode === "wrong" ? 1 : 0);
    assert.equal(approvals, mode === "wrong" ? 4 : mode === "deny" ? 1 : 2);
    assert.equal(supports, arm === "candidate");
    assert.equal(await readFile(join(cwd, path), "utf8"), final);
    for (const [name, data] of Object.entries(fixtures)) if (name !== path) assert.equal(await readFile(join(cwd, name), "utf8"), data);
    if (!fail) assert.equal(requests, 6);
    return { receiptBytes, requests, approvals, toolsSeen };
  } finally { peer.closeAllConnections(); await new Promise(ok => peer.close(ok)); await rm(dir, { recursive: true, force: true, maxRetries: 8 }); }
}
for (const mode of ["dense", "small", "broad", "wrong", "deny"]) {
  const a = await replay(roots[0], "baseline", mode);
  const b = await replay(roots[1], "candidate", mode);
  assert.deepEqual(a.toolsSeen, b.toolsSeen);
  assert.equal(a.requests, b.requests); assert.equal(a.approvals, b.approvals);
  if (mode === "broad") assert.equal(a.receiptBytes, b.receiptBytes);
  else assert(a.receiptBytes > b.receiptBytes);
}

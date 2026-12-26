// Real CLI loopback: select a package test runner from a known deep source file.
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
const before = "exports.rate = n => n * 1;\n";
const rootManifest = JSON.stringify({ name: "root", packageManager: "npm@11.0.0", workspaces: ["packages/*"], scripts: { test: "node wrong.cjs" } });
const packageManifest = JSON.stringify({ name: "web", packageManager: "npm@11.0.0", scripts: { test: "node verify.cjs" } });
function nearestManifest(source, hits) {
  // Fallback uses actual ordinary search results, not an assumed path.
  const parts = source.split("/").slice(0, -1);
  for (let n = parts.length; n >= 0; n--) {
    const candidate = [...parts.slice(0, n), "package.json"].join("/");
    if (hits.includes(candidate)) return candidate;
  }
}
async function replay(root, arm, mode) {
  const dir = await realpath(await createAuditWorkspace({ prefix: "source-package-focus-" }));
  const cwd = join(dir, "project"), dense = mode !== "small";
  const packageDir = dense ? "packages/web" : ".";
  const source = (dense ? packageDir + "/" : "") + "src/deep/module/rate.cjs";
  const packageFile = (dense ? packageDir + "/" : "") + "package.json";
  const verifyPath = (dense ? packageDir + "/" : "") + "verify.cjs";
  const verifier = "const assert = require('node:assert/strict');\nconst { rate } = require('./src/deep/module/rate.cjs');\nassert.equal(rate(3), 6); assert.equal(rate(7), 14);\n";
  const fixtures = {
    ...(dense ? { "package.json": rootManifest } : {}),
    [packageFile]: packageManifest, [verifyPath]: verifier, [source]: before,
    ...(dense ? Object.fromEntries(Array.from({ length: 40 }, (_, i) => ["packages/archived-" + i + "/package.json", JSON.stringify({ name: "archive-" + i, scripts: { test: "node unrelated.cjs" } })])) : {}),
  };
  const final = before.replace("* 1", mode === "wrong" ? "* 3" : "* 2");
  let requests = 0, errors, phase = "initial", receiptBytes = 0, sha, supports;
  const toolsSeen = [];
  const peer = createServer(async (req, res) => {
    try {
      let body = ""; for await (const chunk of req) body += chunk;
      const { messages, tools } = JSON.parse(body); requests++;
      supports ??= !!tools.find(tool => tool.function.name === "discover_commands").function.parameters.properties.forSourceFile;
      const last = messages.filter(m => m.role === "tool").at(-1)?.content ?? "";
      const call = (name, args) => {
        toolsSeen.push(name); return { role: "assistant", content: null, tool_calls: [{ index: 0, type: "function", id: "source" + requests, function: { name, arguments: JSON.stringify(args) } }] };
      };
      let delta = { role: "assistant", content: "Changed the source, ready for the package test." };
      if (requests === 1) {
        if (mode === "explicit") { phase = "discover"; delta = call("discover_commands", { packageFile, scriptName: "test", includeInvocations: true }); }
        else if (supports) { phase = "discover"; delta = call("discover_commands", { forSourceFile: source, includeInvocations: true }); }
        else { phase = "search"; delta = call("search_files", { pattern: "package.json", includeSummary: true }); }
      } else if (phase === "search") {
        receiptBytes += Buffer.byteLength(last);
        const result = JSON.parse(last); assert.equal(result.summary.complete, true);
        const nearest = nearestManifest(source, result.hits); assert.equal(nearest, packageFile);
        phase = "discover"; delta = call("discover_commands", { packageFile: nearest, includeInvocations: true });
      } else if (phase === "discover") {
        receiptBytes += Buffer.byteLength(last);
        const result = JSON.parse(last); assert.equal(result.packageSelection.resolved, true);
        assert.equal(result.packageSelection.file, packageFile);
        if (supports && mode !== "explicit") assert.deepEqual(result.sourceSelection, { file: source, resolved: true, packageFile });
        else assert.equal(result.sourceSelection, undefined);
        assert.equal(result.discovered.length, 1);
        const row = result.discovered[0];
        assert.equal(row.kind, "test"); assert.equal(row.command, "node verify.cjs"); assert.equal(row.file, packageFile);
        assert.deepEqual(row.invocation, { command: "npm", args: ["run", "test"], cwd: resolve(cwd, packageDir) });
        phase = "verify"; delta = call("read_file", { path: verifyPath, versioned: true });
      } else if (phase === "verify") {
        const row = JSON.parse(last); assert.equal(row.content, verifier); assert.equal(row.sha256, hash(verifier));
        phase = "source"; delta = call("read_file", { path: source, versioned: true });
      } else if (phase === "source") {
        const row = JSON.parse(last); assert.equal(row.content, before); assert.equal(row.sha256, hash(before));
        phase = "done"; delta = call("edit_file", { path: source, profile: "strict", expectedSha256: row.sha256, oldText: "* 1", newText: mode === "wrong" ? "* 3" : "* 2" });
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
    const prompt = "Find the nearest package verification script for " + source + ", inspect its actual assertions and fix the source. Do not modify verification scripts or any other files."
      + (mode === "explicit" ? " Explicitly use the manifest " + packageFile + " and exact script test." : "");
    const argv = ["--prefix", packageDir, "run", "test"];
    const child = spawn(process.execPath, [resolve(root, "apps/cli/dist/main.js"), "run", cwd, prompt, "--verify", "npm " + argv.join(" "), "--data-dir", join(dir, "data")], {
      cwd, windowsHide: true, timeout: 60000, env: { ...env, OPENAI_BASE_URL: "http://127.0.0.1:" + peer.address().port + "/v1", OPENAI_MODEL: "offline", OPENAI_API_KEY: "offline-fixture", OPENAI_MAX_PROVIDER_RETRIES: "0", HARNESS_MEMORY: "0" },
    });
    let log = ""; child.stdout.on("data", d => log += d); child.stderr.on("data", d => log += d);
    child.stdin.end(mode === "deny" ? "allow\ndeny\ndeny\ndeny\n" : "allow\n".repeat(8));
    const [code] = await once(child, "close"); if (errors) throw errors;
    const approvals = (log.match(/allowed for this call/g) ?? []).length;
    const independent = spawnSync(process.platform === "win32" ? "npm.cmd" : "npm", argv, { cwd, env, timeout: 10000, shell: process.platform === "win32" }).status;
    const verified = log.includes("grade: verified_complete");
    console.log(JSON.stringify({ arm, mode, requests, tools: toolsSeen, approvals, receiptBytes, code, verified, independent, sha }));
    const fail = mode === "wrong" || mode === "deny";
    assert.equal(code, fail ? 1 : 0, log); assert.equal(verified, !fail, log);
    assert.equal(independent, mode === "wrong" ? 1 : 0);
    assert.equal(approvals, mode === "wrong" ? 4 : mode === "deny" ? 1 : 2);
    assert.equal(supports, arm === "candidate");
    assert.equal(await readFile(join(cwd, source), "utf8"), final); assert.equal(sha, hash(final));
    for (const [name, data] of Object.entries(fixtures)) if (name !== source) assert.equal(await readFile(join(cwd, name), "utf8"), data);
    return { receiptBytes, requests, approvals, tools: toolsSeen.length };
  } finally { peer.closeAllConnections(); await new Promise(ok => peer.close(ok)); await rm(dir, { recursive: true, force: true, maxRetries: 8 }); }
}
for (const mode of ["dense", "small", "explicit", "wrong", "deny"]) {
  const a = await replay(roots[0], "baseline", mode);
  const b = await replay(roots[1], "candidate", mode);
  assert.equal(a.approvals, b.approvals);
  if (mode === "explicit") { assert.equal(a.requests, b.requests); assert.equal(a.tools, b.tools); assert.equal(a.receiptBytes, b.receiptBytes); }
  else { assert.equal(a.requests - b.requests, 1); assert.equal(a.tools - b.tools, 1); if (mode !== "small") assert(a.receiptBytes > b.receiptBytes); }
}

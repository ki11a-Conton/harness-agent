import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createAuditWorkspace } from "./source-audit-20261007/process-owner.mjs";
import { join } from "node:path";

export const hash = text => createHash("sha256").update(text).digest("hex");

// Exercise the compiled CLI, including approvals and an independent verifier,
// against a local scripted provider. No inherited provider credentials.
export async function syntaxProbe(root, { file, source, expected, goal, verify, decide, run }) {
  const { deny } = run;
  run.tools = [];
  run.requests = 0;
  const dir = await realpath(await createAuditWorkspace({ prefix: "syntax-outline-" }));
  const project = join(dir, "project");
  let failure;
  const server = createServer(async (request, response) => {
    try {
      assert.equal(request.url, "/v1/chat/completions");
      let raw = "";
      for await (const chunk of request) raw += chunk;
      const [name, args] = decide(run, JSON.parse(raw));
      if (name) run.tools.push(name);
      run.requests++;
      const delta = name ? { role: "assistant", content: null, tool_calls: [{
        index: 0, id: "lookup_" + run.requests, type: "function", function: { name, arguments: JSON.stringify(args) },
      }] } : { role: "assistant", content: "Updated the function. Ready for verification." };
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end("data: " + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: name ? "tool_calls" : "stop" }] }) + "\n\ndata: [DONE]\n\n");
    } catch (error) {
      failure = error;
      response.writeHead(500).end();
    }
  });
  try {
    const files = {
      [file]: source,
      "src/readme.txt": "orientation",
      "verify.cjs": verify,
    };
    await mkdir(project, { recursive: true });
    for (const [path, text] of Object.entries(files)) {
      await mkdir(join(project, path, ".."), { recursive: true });
      await writeFile(join(project, path), text);
    }
    await new Promise((ok, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", ok); });
    const env = {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, OPENAI_MODEL: "local-fixture", OPENAI_API_KEY: "offline",
      OPENAI_BASE_URL: "http://127.0.0.1:" + server.address().port + "/v1", OPENAI_MAX_PROVIDER_RETRIES: "0",
      HARNESS_AGENT_PROMPT: "coding-v2", HARNESS_MEMORY: "0",
    };
    const args = [join(root, "apps/cli/dist/main.js"), "--data-dir", join(dir, "data"), "run", project, goal, "--verify", "node verify.cjs"];
    await new Promise((ok, reject) => {
      const child = execFile(process.execPath, args, { cwd: dir, env, timeout: 60000 }, (err, stdout, stderr) => {
        if (failure) return reject(failure);
        if (deny) {
          if (!err || err.code !== 1 || stdout.includes("grade: verified_complete")) return reject(new Error(stdout + stderr));
        } else if (err || !stdout.includes("grade: verified_complete")) return reject(err ?? new Error(stdout + stderr));
        run.approvals = (stderr.match(/allowed for this call/g) ?? []).length;
        ok();
      });
      child.stdin.end((deny ? "deny\n" : "allow\n").repeat(8));
    });
    assert.equal(run.phase, "done");
    if (deny) {
      assert.equal(run.approvals, 0);
      await assert.rejects(readFile(join(project, "passed.txt"), "utf8"), {code: "ENOENT"});
    } else {
      assert(run.approvals >= 2);
      assert.equal(await readFile(join(project, "passed.txt"), "utf8"), "ok\n");
    }
    for (const [path, text] of Object.entries(files)) {
      const actual = await readFile(join(project, path), "utf8");
      assert.equal(actual, path === file && !deny ? expected : text);
      if (path === file) {
        assert.equal(run.before, hash(source));
        if (!deny) assert.equal(run.after, hash(actual));
      }
    }
    return run;
  } finally {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
    await rm(dir, { recursive: true, force: true, maxRetries: 8 });
  }
}

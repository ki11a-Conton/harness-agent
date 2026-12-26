import { spawn } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

// Exercise the built CLI and real SSE parser; fixture requests never leave localhost.
const cli = join(import.meta.dirname, "../dist/main.js");
const chunk = (delta: object, finish_reason: string | null) =>
  "data: " + JSON.stringify({ choices: [{ delta, finish_reason }] }) + "\n\n";
const answer = (content: string) => chunk({ content }, "stop");
const cap = (content?: string) => chunk(content === undefined ? {} : { content }, "length");

async function fixture(responses: string[], test: (run: (args: string[], stdin?: string, managed?: boolean) =>
  Promise<{ code: number | null; stdout: string; stderr: string }>, cwd: string, requests: string[]) => Promise<void>) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "cli-required-check-")));
  const newJournal = async () => realpath(await mkdtemp(join(tmpdir(), "cli-required-check-journal-")));
  let dataDir = await newJournal();
  const requests: string[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", part => { body += part; });
    req.on("end", () => {
      requests.push(body);
      const reply = responses.shift();
      if (req.url !== "/v1/chat/completions" || reply === undefined) { res.writeHead(400); res.end("unexpected fixture request"); return; }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(reply + "data: [DONE]\n\n");
    });
  });
  const launch = (args: string[], stdin = "", managed = false) => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^OPENAI_|^HARNESS_/u.test(k)));
    const child = spawn(process.execPath, [cli, ...args, "--data-dir", dataDir], {
      cwd, env: { ...env, OPENAI_API_KEY: "local-fixture", OPENAI_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
        OPENAI_MODEL: "fixture-model", OPENAI_MAX_RETRIES: "0", HARNESS_AGENT_PROMPT: "coding-v1", NO_PROXY: "127.0.0.1,localhost", ...(managed ? { HARNESS_MANAGED_COMMANDS: "1", HARNESS_VERIFY_COMMAND: "node check.cjs 0" } : {}) },
      stdio: "pipe",
    });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", part => { stdout += part; });
    child.stderr.setEncoding("utf8").on("data", part => { stderr += part; });
    const timer = setTimeout(() => { child.kill(); reject(new Error("CLI fixture timed out")); }, 30_000);
    child.once("error", error => { clearTimeout(timer); reject(error); });
    child.once("close", code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
    child.stdin.end(stdin);
  });
  // A fresh directory can hash to an occupied lease port. Only replace a
  // never-used fixture after an explicit pre-admission refusal from the CLI.
  let firstLaunch = true;
  const run = async (...args: Parameters<typeof launch>) => {
    const fresh = firstLaunch;
    firstLaunch = false;
    for (let attempt = 1; ; attempt++) {
      const result = await launch(...args);
      // Node 22 may print its SQLite warning before main reports a refused lease.
      const lastLine = result.stderr.trimEnd().split("\n").at(-1);
      if (!fresh || requests.length || result.stdout || result.code !== 1 ||
          !lastLine?.startsWith(`HARNESS_DATA_DIR_IN_USE: ${JSON.stringify(dataDir)}:`)) return result;
      if (attempt >= 16) throw new Error(result.stderr);
      await rm(dataDir, { recursive: true, force: true, maxRetries: 8 });
      dataDir = await newJournal();
    }
  };
  try {
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    await test(run, cwd, requests);
  } finally {
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    await Promise.all([cwd, dataDir].map(path => rm(path, { recursive: true, force: true, maxRetries: 8 })));
  }
}


async function prepare(cwd: string) {
  await writeFile(join(cwd, "check.cjs"), "require('node:fs').appendFileSync('checks.txt','ran\\n'); process.exit(Number(process.argv[2]));");
}
const checks = async (cwd: string) => {
  try { return (await readFile(join(cwd, "checks.txt"), "utf8")).trim().split("\n"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
};

it.each([false, true])("a required check not run cannot turn a capped reply into success (managed=%s)", async managed => {
  await fixture([cap("check passed")], async (run, cwd, requests) => {
    await prepare(cwd);
    const result = await run(["run", cwd, "task", ...(managed ? [] : ["--verify", "node check.cjs 0"])], "", managed);
    expect(requests).toHaveLength(1);
    expect(await checks(cwd)).toEqual([]);
    expect(result.stdout).toContain("status: completed");
    expect(result.stdout).toContain("termination: context_limit");
    expect(result.stdout).toContain("verification: not run");
    expect.soft(result.code).toBe(1);
    expect.soft(result.stdout).toContain("remaining issues: required verification did not pass");
  });
});

it("a textless cap after a failed real check still exits nonzero", async () => {
  await fixture([answer("first"), cap()], async (run, cwd, requests) => {
    await prepare(cwd);
    const result = await run(["run", cwd, "task", "--verify", "node check.cjs 1"], "allow\n");
    expect(requests, result.stderr).toHaveLength(2);
    expect(await checks(cwd)).toEqual(["ran"]);
    expect(result.stdout).toContain("status: completed");
    expect(result.stdout).toContain("termination: context_limit");
    expect(result.stdout).toContain("summary: (no assistant text)");
    expect(result.stdout).toMatch(/verification: failed:/u);
    expect.soft(result.code).toBe(1);
    expect.soft(result.stdout).toContain("remaining issues: required verification did not pass");
  });
});

it("the last capped chat turn cannot inherit the previous passing check", async () => {
  await fixture([answer("first"), cap("second")], async (run, cwd, requests) => {
    await prepare(cwd);
    const result = await run(["chat", cwd, "--verify", "node check.cjs 0"], "first task\nallow\nnext task\n/quit\n");
    expect(requests, result.stderr).toHaveLength(2);
    expect(await checks(cwd)).toEqual(["ran"]);
    expect(result.stdout.match(/^verification: .*$/gmu)).toEqual(["verification: passed", "verification: not run"]);
    expect.soft(result.code).toBe(1);
    expect.soft(result.stdout.match(/^remaining issues: .*$/gmu)).toEqual(["remaining issues: (none)", "remaining issues: required verification did not pass"]);
  });
});

it("an ungated cap retains the existing success exit and a real passing gate still exits zero", async () => {
  await fixture([cap("partial"), answer("done")], async (run, cwd, requests) => {
    await prepare(cwd);
    const ungated = await run(["run", cwd, "task"]);
    expect(ungated.code).toBe(0);
    expect(ungated.stdout).toContain("verification: no verification gate configured");
    expect(ungated.stdout).toContain("summary: partial");
    expect(await checks(cwd)).toEqual([]);
    const gated = await run(["run", cwd, "task", "--verify", "node check.cjs 0"], "allow\n");
    expect(gated.code, gated.stdout + gated.stderr).toBe(0);
    expect(gated.stdout).toContain("grade: verified_complete");
    expect(gated.stdout).toContain("verification: passed");
    expect(await checks(cwd)).toEqual(["ran"]);
    expect(requests).toHaveLength(2);
  });
});

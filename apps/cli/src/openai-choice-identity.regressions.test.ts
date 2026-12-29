import { spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { acquireDataDirLease, type DataDirLease } from "./data-dir-lease.js";

// Exercise the built CLI, real loopback HTTP, provider parser, and tool gate.
const cli = join(import.meta.dirname, "../dist/main.js");
const frame = (choices: object[]) => `data: ${JSON.stringify({ choices })}\n\n`;
const fragment = (choiceIndex: number, delta: object, finish_reason: string | null = null) =>
  frame([{ index: choiceIndex, delta, finish_reason }]);
const first = fragment(0, { tool_calls: [{
  index: 0, id: "call_write", function: { name: "write_file", arguments: '{"path":"result.txt","content":' },
}] });
const second = (choiceIndex: number) => fragment(choiceIndex, { tool_calls: [{
  index: 0, function: { arguments: '"combined"}' },
}] }, "tool_calls");
const done = fragment(0, { content: "done" }, "stop");

const newJournal = async () => realpath(await mkdtemp(join(tmpdir(), "cli-choice-identity-journal-")));
const clean = (path: string) => rm(path, { recursive: true, force: true, maxRetries: 8 });

type FixtureResult = Awaited<ReturnType<typeof launchFixture>>;

function refusedBeforeStart(result: FixtureResult, journal: string) {
  // Node 22 can print a SQLite warning before the CLI's final diagnostic.
  return result.code === 1 && !result.stdout && !result.requests.length && result.artifact === null &&
    !/^approval /mu.test(result.stderr) &&
    result.stderr.trimEnd().split("\n").at(-1)?.startsWith(`HARNESS_DATA_DIR_IN_USE: ${JSON.stringify(journal)}:`) === true;
}

async function runFixture(responses: string[], firstJournal?: string) {
  // The fixed lock port of a fresh directory may already be occupied. Never
  // replay a request, approval or write, or clean a directory owned by a caller.
  for (let attempt = 1; ; attempt++) {
    const borrowed = attempt === 1 ? firstJournal : undefined;
    const journal = borrowed ?? await newJournal();
    try {
      const result = await launchFixture(responses, journal);
      if (attempt >= 16 || !refusedBeforeStart(result, journal)) return result;
    } finally {
      if (borrowed === undefined) await clean(journal);
    }
  }
}

async function launchFixture(responses: string[], dataDir: string) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "cli-choice-identity-")));
  const requests: string[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", part => { body += part; });
    req.on("end", () => {
      requests.push(body);
      const reply = responses.shift();
      if (req.url !== "/v1/chat/completions" || reply === undefined) {
        res.writeHead(400); res.end("unexpected fixture request"); return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(reply + "data: [DONE]\n\n");
    });
  });
  try {
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^OPENAI_|^HARNESS_/u.test(key)));
      const child = spawn(process.execPath, [cli, "run", cwd, "write result.txt", "--data-dir", dataDir], {
        cwd, env: {
          ...env, OPENAI_API_KEY: "local-fixture",
          OPENAI_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
          OPENAI_MODEL: "fixture-model", OPENAI_MAX_RETRIES: "0", HARNESS_AGENT_PROMPT: "coding-v1",
          NO_PROXY: "127.0.0.1,localhost",
        },
        stdio: "pipe",
      });
      let stdout = "", stderr = "";
      child.stdout.setEncoding("utf8").on("data", part => { stdout += part; });
      child.stderr.setEncoding("utf8").on("data", part => { stderr += part; });
      const timeout = setTimeout(() => { child.kill(); reject(new Error("CLI fixture timed out")); }, 30_000);
      child.once("error", error => { clearTimeout(timeout); reject(error); });
      child.once("close", code => { clearTimeout(timeout); resolve({ code, stdout, stderr }); });
      child.stdin.end("allow\n");
    });
    const artifact = await readFile(join(cwd, "result.txt"), "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    return { ...result, requests, artifact };
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await clean(cwd);
  }
}

it("rejects a cross-choice tool continuation before asking for approval or writing a file", async () => {
  const result = await runFixture([first + second(1), done]);
  expect.soft(result.code, JSON.stringify({ stdout: result.stdout, stderr: result.stderr })).toBe(1);
  expect.soft(result.requests).toHaveLength(1);
  expect.soft(result.artifact).toBeNull();
  expect.soft(result.stdout).toContain("termination: model_error");
  expect.soft(result.stderr).not.toMatch(/^approval approval_/mu);
});

function expectSingleWrite(result: FixtureResult) {
  expect(result.code, JSON.stringify({ stdout: result.stdout, stderr: result.stderr })).toBe(0);
  expect(result.requests).toHaveLength(2);
  expect(result.artifact).toBe("combined");
  expect(result.stderr.match(/^approval approval_/gmu)).toHaveLength(1);
  expect(result.stdout).toContain("tool calls: 1");
  expect(result.stdout).toContain("termination: model_stopped");
}

it("preserves a single-choice fragmented tool call and writes exactly once", async () => {
  const result = await runFixture([first + second(0), done]);
  expectSingleWrite(result);
});

it("replaces only an unused journal when a real owner holds the first lease", async () => {
  let held: DataDirLease | undefined;
  for (let i = 0; !held && i < 16; i++) {
    const journal = await newJournal();
    try { held = await acquireDataDirLease(journal); }
    catch (error) {
      await clean(journal);
      if ((error as { code?: string }).code !== "HARNESS_DATA_DIR_IN_USE") throw error;
    }
  }
  if (!held) throw new Error("No available fixture lease");
  try {
    const result = await runFixture([first + second(0), done], held.dataDir);
    expect(await readdir(held.dataDir)).toEqual([]);
    expectSingleWrite(result);
  } finally {
    await held.release();
    await clean(held.dataDir);
  }
});

it("never retries unrelated errors or an admitted operation", () => {
  const busy = { code: 1, stdout: "", stderr: 'SQLite warning\nHARNESS_DATA_DIR_IN_USE: "fixture": busy\n', requests: [], artifact: null };
  expect(refusedBeforeStart(busy, "fixture")).toBe(true);
  expect(refusedBeforeStart(busy, "other")).toBe(false);
  for (const patch of [
    { code: 2 }, { stdout: "run started" }, { stderr: "other error" }, { stderr: busy.stderr + "other error" },
    { requests: ["body"] }, { artifact: "" }, { stderr: "approval approval_1\n" + busy.stderr },
  ]) expect(refusedBeforeStart({ ...busy, ...patch }, "fixture")).toBe(false);
});

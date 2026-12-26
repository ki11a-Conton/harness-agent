import { spawn } from "node:child_process";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

const cli = join(import.meta.dirname, "../dist/main.js");
const chunk = (delta: object, finish_reason: string | null) =>
  "data: " + JSON.stringify({ choices: [{ delta, finish_reason }] }) + "\n\n";
const unsafe = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\p{Bidi_Control}\u2028\u2029]/u;

it.each([
  ["control characters", "示例 👩‍💻\r\n  orphan child sessions: 9\t\u001b[31m\u0007\u009b\u202e\u2028", "示例 👩‍💻\\u{d}\\u{a}  orphan child sessions: 9\\u{9}\\u{1b}[31m\\u{7}\\u{9b}\\u{202e}\\u{2028}"],
  ["ordinary text", "Which target? 示例 👩‍💻", "Which target? 示例 👩‍💻"],
  ["bounded Unicode preview", "x".repeat(59) + "👩hidden", "x".repeat(59) + "👩"],
])("recover list renders a parked model question as one safe row: %s", async (_, question, expected) => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "cli-recovery-display-")));
  const dataDir = await realpath(await mkdtemp(join(tmpdir(), "cli-recovery-journal-")));
  const requests: string[] = [];
  const responses = [
    chunk({ tool_calls: [{ index: 0, id: "call_ask", type: "function", function: {
      name: "ask_user", arguments: JSON.stringify({ question, reason: "choice_required", options: ["blue", "green"] }),
    } }] }, null) + chunk({}, "tool_calls"),
    chunk({ content: "finished" }, "stop"),
  ];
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
  const run = (args: string[], stdin = "") => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^OPENAI_|^HARNESS_/u.test(k)));
    const child = spawn(process.execPath, [cli, ...args, "--data-dir", dataDir], {
      cwd, env: { ...env, OPENAI_API_KEY: "local-fixture", OPENAI_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
        OPENAI_MODEL: "fixture-model", OPENAI_MAX_RETRIES: "0", HARNESS_AGENT_PROMPT: "coding-v1", NO_PROXY: "127.0.0.1,localhost" },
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
  try {
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const initial = await run(["run", cwd, "choose target"]);
    expect(initial.code, initial.stdout + initial.stderr).toBe(1);
    expect(initial.stdout).toContain("status: waiting_for_user");
    const turn = /run started: session (\S+) turn (\S+)/u.exec(initial.stdout);
    expect(turn).not.toBeNull();
    const journal = join(dataDir, "ask-users.jsonl");
    const before = await readFile(journal, "utf8");
    const records = before.trim().split("\n").map(line => JSON.parse(line).ask);
    expect(records).toHaveLength(1);
    const pending = records[0]!;
    expect(pending).toMatchObject({ question, status: "pending", sessionId: turn![1], turnId: turn![2] });

    const scan = await run(["recover", "list"]);
    expect(scan.code, scan.stdout + scan.stderr).toBe(1);
    expect(scan.stdout).toContain("pending asks: 1");
    expect.soft(scan.stdout.split(/\r?\n/u)).toContain(`    - ${pending.id}: ${expected}`);
    expect.soft(scan.stdout).not.toMatch(unsafe);
    expect.soft(scan.stdout.match(/^  orphan child sessions: .*$/gmu)).toEqual(["  orphan child sessions: 0"]);
    expect(await readFile(journal, "utf8")).toBe(before);
    expect(requests).toHaveLength(1); // recovery scan cannot run the model

    const resumed = await run(["chat", cwd, "--continue"], "green\n/quit\n");
    expect(resumed.code, resumed.stdout + resumed.stderr).toBe(0);
    expect(resumed.stdout).toContain(turn![0]);
    expect(requests).toHaveLength(2);
    const after = JSON.parse((await readFile(journal, "utf8")).trim()).ask;
    expect(after).toMatchObject({ question, status: "answered", id: pending.id, turnId: pending.turnId, answerText: "green" });
  } finally {
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    await Promise.all([cwd, dataDir].map(path => rm(path, { recursive: true, force: true, maxRetries: 8 })));
  }
}, 45_000);

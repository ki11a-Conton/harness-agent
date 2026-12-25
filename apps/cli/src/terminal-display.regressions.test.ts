import { spawn } from "node:child_process";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

// Exercise the built CLI and real SSE parser; fixture requests never leave localhost.
const text = "示例 👩‍💻\r\n\tline 2\n\u001b[31mtext\u0007\r\u009b\u202e";
const visible = "示例 👩‍💻\n\tline 2\n\\u{1b}[31mtext\\u{7}\\u{d}\\u{9b}\\u{202e}";
const unsafe = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\p{Bidi_Control}\u2028\u2029]/u;
const cli = join(import.meta.dirname, "../dist/main.js");
const chunk = (delta: object, finish_reason: string | null) =>
  "data: " + JSON.stringify({ choices: [{ delta, finish_reason }] }) + "\n\n";
const answer = (content: string) => chunk({ content }, "stop");
const question = "Which target? \u001b[31mchoice\u0007\u202e";
const option = "blue\u009b\u202e";
const ask = chunk({ tool_calls: [{ index: 0, id: "call_ask", type: "function", function: {
  name: "ask_user", arguments: JSON.stringify({ question, reason: "choice_required", options: [option, "green"] }),
} }] }, null) + chunk({}, "tool_calls");

async function fixture(responses: string[], test: (run: (args: string[], stdin?: string) =>
  Promise<{ code: number | null; stdout: string; stderr: string }>, cwd: string, requests: string[], dataDir: string) => Promise<void>) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "cli-terminal-display-")));
  const dataDir = await realpath(await mkdtemp(join(tmpdir(), "cli-terminal-journal-")));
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
    await test(run, cwd, requests, dataDir);
  } finally {
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    await Promise.all([cwd, dataDir].map(path => rm(path, { recursive: true, force: true, maxRetries: 8 })));
  }
}

it("renders model text safely in run and after restart without modifying the saved message", async () => {
  await fixture([answer(text), answer("continuation")], async (run, cwd, requests) => {
    const first = await run(["run", cwd, "first task"]);
    expect(first.code, first.stderr).toBe(0);
    const second = await run(["chat", cwd, "--continue"], "/reply\nnext task\n/quit\n");
    expect(second.code, second.stdout + second.stderr).toBe(0);
    expect(requests).toHaveLength(2);
    // Raw content is still supplied to the model on continuation; display-only.
    expect(JSON.parse(requests[1]!).messages.some((message: { content?: string }) => message.content === text)).toBe(true);
    expect.soft(first.stdout).toContain("summary: " + visible);
    expect.soft(second.stdout).toContain("agent: " + visible);
    expect.soft(second.stdout).toContain("reply:\n" + visible);
    expect.soft(first.stdout + first.stderr + second.stdout + second.stderr).not.toMatch(unsafe);
  });
});

it("renders live and parked questions safely in both terminal hosts and resumes the exact turn", async () => {
  await fixture([ask, answer("finished")], async (run, cwd, requests) => {
    const first = await run(["run", cwd, "choose target"]);
    expect(first.code, first.stdout + first.stderr).toBe(1);
    expect(first.stdout).toContain("status: waiting_for_user");
    const second = await run(["chat", cwd, "--continue"], "green\n/quit\n");
    expect(second.code, second.stdout + second.stderr).toBe(0);
    expect(requests).toHaveLength(2);
    const originalTurn = /run started: session (\S+) turn (\S+)/u.exec(first.stdout);
    expect(originalTurn).not.toBeNull();
    expect(second.stdout).toContain(originalTurn![0]);
    expect(JSON.stringify(JSON.parse(requests[1]!).messages)).toContain("green");
    for (const stream of [first.stdout, first.stderr, second.stderr]) {
      expect.soft(stream).toContain("Which target? \\u{1b}[31mchoice\\u{7}\\u{202e}");
    }
    for (const stream of [first.stderr, second.stderr]) expect.soft(stream).toContain('blue\\u{9b}\\u{202e}');
    expect.soft(first.stdout + first.stderr + second.stdout + second.stderr).not.toMatch(unsafe);
  });
});

// JSON.stringify alone leaves C1 controls, bidi metacharacters and Unicode
// line separators intact. These characters are valid filename bytes, and a
// model can choose them even when the user ultimately denies the write.
const untrustedPath = "report\u009b31m\u202e\u2028.txt";
const displayPath = "report\\u{9b}31m\\u{202e}\\u{2028}.txt";
const ordinaryPath = "ordinary-普通-👩‍💻.txt";
const writeFile = (path: string) => chunk({ tool_calls: [{ index: 0, id: "call_write", type: "function", function: {
  name: "write_file", arguments: JSON.stringify({ path, content: "actual content\n" }),
} }] }, null) + chunk({}, "tool_calls");

it.each(["run", "chat"])("safely renders model-chosen approval targets and changed paths in %s", async command => {
  await fixture([writeFile(untrustedPath), answer("denied"), writeFile(untrustedPath), answer("allowed"),
    writeFile(ordinaryPath), answer("ordinary write")], async (run, cwd, requests, dataDir) => {
    const invoke = (decision: "allow" | "deny") => command === "run" ?
      run(["run", cwd, "write file"], decision + "\n") : run(["chat", cwd], "write file\n" + decision + "\n/quit\n");
    const denied = await invoke("deny");
    expect(denied.code, denied.stdout + denied.stderr).toBe(0);
    await expect(readFile(join(cwd, untrustedPath), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    expect(denied.stdout).toContain("files changed: (none)");
    expect.soft(denied.stderr).toContain(' "edit" "' + displayPath + '"');
    expect.soft(denied.stdout + denied.stderr).not.toMatch(unsafe);

    const allowed = await invoke("allow");
    expect(allowed.code, allowed.stdout + allowed.stderr).toBe(0);
    expect(await readFile(join(cwd, untrustedPath), "utf8")).toBe("actual content\n");
    expect.soft(allowed.stderr).toContain(' "edit" "' + displayPath + '"');
    expect.soft(allowed.stdout).toContain("files changed: " + displayPath);
    expect.soft(allowed.stdout + allowed.stderr).not.toMatch(unsafe);

    const control = await invoke("allow");
    expect(control.code, control.stdout + control.stderr).toBe(0);
    expect(await readFile(join(cwd, ordinaryPath), "utf8")).toBe("actual content\n");
    expect(control.stderr).toContain(' "edit" "' + ordinaryPath + '"');
    expect(control.stdout).toContain("files changed: " + ordinaryPath);
    expect(control.stdout + control.stderr).not.toMatch(unsafe);
    expect(requests).toHaveLength(6);

    // Display-only escaping must not modify tool-call arguments, tool output,
    // or the one-call approval targets durably audited by the host.
    expect(JSON.parse(requests[3]!).messages.some((message: { role: string; content?: string }) =>
      message.role === "tool" && message.content?.includes(untrustedPath))).toBe(true);
    const audited = JSON.parse(await readFile(join(dataDir, "approval-store.json"), "utf8"));
    expect(audited.pending).toEqual([]);
    expect(audited.decisions.map(({ target, action, value, scope }: { target: string; action: string; value: string; scope: string }) =>
      ({ target, action, value, scope }))).toEqual([
      { target: untrustedPath, action: "edit", value: "deny", scope: "one_call" },
      { target: untrustedPath, action: "edit", value: "allow", scope: "one_call" },
      { target: ordinaryPath, action: "edit", value: "allow", scope: "one_call" },
    ]);
  });
});

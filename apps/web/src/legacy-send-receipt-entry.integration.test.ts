import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { acquireDataDirLease } from "@ar/cli";
import { allocateAvailableLeaseFixture } from "./deepseek/test-support/lease-fixture.js";

it("checks a lost legacy response after restarting the shipped Web entry, without a second turn", async () => {
  // Only the fresh fixture can be replaced. Both Web starts must use the
  // very same journal, including all receipts from the first process.
  const cleanup: Array<() => Promise<void>> = [];
  const cwd = await allocateAvailableLeaseFixture(async () => {
    const root = await mkdtemp(join(tmpdir(), "legacy-send-entry-"));
    cleanup.push(() => rm(root, { recursive: true, force: true, maxRetries: 8 }));
    const lease = await acquireDataDirLease(join(root, "data"));
    await lease!.release();
    return root;
  }, cleanup);
  let requests = 0;
  const provider = createServer(async (req, res) => {
    for await (const _chunk of req) { /* consume request */ }
    requests++;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end('data: {"choices":[{"index":0,"delta":{"content":"Fixture answer"},"finish_reason":null}]}\n\ndata: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  let stop: (() => Promise<void>) | undefined;
  const start = async () => {
    const child = spawn(process.execPath, [fileURLToPath(new URL("../dist/main.js", import.meta.url))], {
      cwd, stdio: ["ignore", "pipe", "pipe"], env: {
        PATH: process.env.PATH, ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot, TEMP: tmpdir() } : {}),
        HARNESS_DATA_DIR: join(cwd, "data"), HARNESS_WEB_HOST: "127.0.0.1", HARNESS_WEB_PORT: "0",
        OPENAI_API_KEY: "fixture-only", OPENAI_BASE_URL: "http://127.0.0.1:" + (provider.address() as { port: number }).port + "/v1",
        OPENAI_MODEL: "receipt-fixture",
      }
    });
    const closed = once(child, "close");
    stop = async () => {
      child.kill("SIGTERM");
      const timeout = setTimeout(() => child.kill("SIGKILL"), 3000);
      try { await closed; } finally { clearTimeout(timeout); }
    };
    let output = "", errors = "";
    child.stderr.on("data", chunk => { errors += String(chunk); });
    return await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Web entry did not listen: " + errors)), 12000);
      child.once("close", code => { clearTimeout(timer); reject(new Error("Web entry closed: " + code + " " + errors)); });
      child.stdout.on("data", chunk => {
        output += String(chunk);
        const url = /listening on (http:\/\/127\.0\.0\.1:\d+)/u.exec(output)?.[1];
        if (url) { clearTimeout(timer); resolve(url); }
      });
    });
  };
  try {
    provider.listen(0, "127.0.0.1"); await once(provider, "listening");
    let base = await start();
    const from = "legacy-receipt-probe", text = "Read this fixture only.", requestId = String(Date.now()) + "." + randomUUID();
    const send = () => fetch(base + "/api/messages", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ from, text, requestId }),
    });
    const history = async () => ((await (await fetch(base + "/api/history?from=" + from)).json()) as { messages: Array<{ role: string }> }).messages;
    const lost = await send();
    expect(lost.status).toBe(200);
    await lost.body?.cancel(); // The client never consumes the acknowledgement.
    await expect.poll(async () => (await history()).map(m => m.role), { timeout: 5000 }).toContain("assistant");
    await stop!(); stop = undefined;
    base = await start();
    const receipt = await fetch(base + "/api/message-receipt?" + new URLSearchParams({ from, requestId }));
    expect(await receipt.json()).toEqual({ status: "accepted" });
    expect(await (await send()).json()).toEqual({ ok: true, status: "accepted" });
    expect((await history()).filter(m => m.role === "user")).toHaveLength(1);
    expect(requests).toBe(1);
  } finally {
    await stop?.();
    await new Promise<void>(resolve => provider.close(() => resolve()));
    for (const close of cleanup.reverse()) await close();
  }
}, 35000);

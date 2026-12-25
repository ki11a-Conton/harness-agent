import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { assertToolProtocol } from "@ar/contracts";
import { OpenAICompatibleProvider } from "@ar/model";
import { createHarness } from "./create-harness.js";

const frame = (delta: unknown, finish_reason: string | null = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
const call = (index: number | undefined, id: string, path: string, content: string) => ({
  index, id, type: "function", function: { name: "write_file", arguments: JSON.stringify({ path, content }) },
});
const first = call(0, "call_first", "first.txt", "first payload");
const invalidId = "PRIVATE_OTHER_TOOL_ID";
async function fixture(chunks: unknown[][]) {
  const cwd = await mkdtemp(join(tmpdir(), "stream-tool-identity-"));
  let requests = 0;
  const server = createServer(async (req, res) => {
    for await (const _bytes of req) { /* Drain actual provider POST. */ }
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (++requests === 1) {
      res.write(frame({ content: "Staging edits" }));
      for (const tool_calls of chunks) res.write(frame({ tool_calls }));
      res.end(frame({}, "tool_calls") + "data: [DONE]\n\n");
    } else res.end(frame({ content: "Workspace changes complete" }, "stop") + "data: [DONE]\n\n");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const provider = new OpenAICompatibleProvider({ apiKey: "offline-loopback-only", baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, modelId: "fixture",
    requestPolicy: { maxProviderRetries: 2, retryDelayMs: 0, requestTimeoutMs: 10000 } });
  const harness = await createHarness({ cwd, profile: "test", modelProvider: provider, model: { providerId: "openai", modelId: "fixture" },
    maxIterationsPerTurn: 4, limits: { maxToolCalls: 4, maxDurationMs: 30000 } });
  try {
    const session = await harness.runtime.createSession({ agent: harness.agents[0]!, cwd });
    const turn = await harness.runtime.startTurn(session.id, "Write first.txt and second.txt with their respective payloads.");
    const outcome = await harness.runtime.runTurn(session.id, turn.id, new AbortController().signal);
    const events = await harness.events.list(session.id);
    const messages = await harness.store.listMessages(session.id);
    const files = await Promise.all(["first.txt", "second.txt"].map(async name => {
      try { return await readFile(join(cwd, name), "utf8"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; return null; }
    }));
    return { outcome, events, messages, files, requests };
  } finally {
    await harness.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(cwd, { recursive: true, force: true });
  }
}

it.each([
  { name: "unindexed sibling", chunks: [[first, call(undefined, invalidId, "second.txt", "second payload")]] },
  { name: "unindexed continuation", chunks: [[first], [{ index: 1, id: "call_second", function: { name: "write_file", arguments: '{"path":"second.txt",' } }], [{ function: { arguments: '"content":"second payload"}' } }]] },
  { name: "changed identity across frames", chunks: [[first], [{ index: 0, id: invalidId }]] },
  { name: "changed identity within one frame", chunks: [[first, { index: 0, id: invalidId }]] },
])("refuses the whole malformed tool batch ($name), including the otherwise valid sibling", async ({ chunks }) => {
  const result = await fixture(chunks);
  expect({ status: result.outcome.status, requests: result.requests, files: result.files,
    toolRequests: result.events.filter(event => event.type === "tool.requested").map(event => event.payload.toolCallId),
    retries: result.events.filter(event => event.type === "model.retry").length,
  }).toEqual({ status: "failed", requests: 1, files: [null, null], toolRequests: [], retries: 0 });
  expect(result.outcome.terminationReason).toBe("model_error");
  expect(result.outcome.error).toMatchObject({ code: "MODEL_ERROR", retryable: false, safeToRetry: false, provider: { kind: "protocol" } });
  expect(JSON.stringify(result.outcome.error)).not.toContain(invalidId);
  expect(result.messages.every(message => !message.toolCalls?.length && message.role !== "tool")).toBe(true);
});

it("keeps indexed out-of-order fragments with omitted and repeated identical IDs executable", async () => {
  const result = await fixture([
    [{ index: 1, id: "call_second", function: { name: "write_", arguments: '{"path":"second.txt",' } }],
    [first],
    [{ index: 1, id: "call_second", function: { name: "file" } }],
    [{ index: 1, function: { arguments: '"content":"second payload"}' } }],
  ]);
  expect(result.outcome.status).toBe("completed");
  expect(result.files).toEqual(["first payload", "second payload"]);
  expect(result.requests).toBe(2);
  expect(result.events.filter(event => event.type === "tool.requested").map(event => event.payload.toolCallId)).toEqual(["call_first", "call_second"]);
  assertToolProtocol(result.messages);
});

import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertToolProtocol, type ModelProvider, type ModelRequest } from "@ar/contracts";
import { ScriptedModelProvider } from "@ar/model";
import { expect, it } from "vitest";
import { createHarness } from "./create-harness.js";

it.each([false, true])("real long TAP failure reaches the next model request (include locations = %s)", async include => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "tap-location-feedback-")));
  const source = [
    "const {test}=require('node:test');const assert=require('node:assert/strict');",
    "for(let i=0;i<400;i++)test('stable before '+i,()=>assert.equal(1,1));",
    "test('billing failure',()=>assert.equal(3,6));",
    "for(let i=0;i<400;i++)test('stable after '+i,()=>assert.equal(1,1));",
    "",
  ].join("\n");
  await writeFile(join(cwd, "billing.test.cjs"), source);
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "tap-fixture",
    listModels: async () => [{ id: "offline", capabilities: { contextWindowTokens: 128000 } }],
    createClient: () => ({ async *generate(request) {
      assertToolProtocol(request.messages);
      requests.push(structuredClone(request));
      yield* requests.length === 1
        ? ScriptedModelProvider.toolCall("exec", { command: "node", args: ["--test", "--test-reporter=tap"], includeNodeTestFailures: include })
        : ScriptedModelProvider.text("The actual test command failed.");
    } }),
  };
  const h = await createHarness({ cwd, dataDir: join(cwd, "data"), profile: "test", modelProvider: provider,
    model: { providerId: provider.id, modelId: "offline" },
    featureFlags: { skills: false, mcp: false, memory: false, delegation: false, learning: false },
    sandboxPolicy: { filesystem: { mode: "workspace-write", allowedPaths: [cwd] }, network: { mode: "deny" },
      process: { timeoutMs: 20000, maxOutputBytes: 512 * 1024 } } });
  try {
    const session = await h.runtime.createSession({ agent: h.agents[0]!, cwd });
    const turn = await h.runtime.startTurn(session.id, "Inspect the actual failing suite.");
    await h.runtime.runTurn(session.id, turn.id, new AbortController().signal);
    expect(requests).toHaveLength(2);
    const receipt = requests[1]!.messages.filter(message => message.role === "tool").map(message => message.content).join("\n");
    expect(receipt).toContain("output head");
    expect(receipt).not.toContain("not ok 401 - billing failure");
    expect(receipt.includes('"nodeTestFailures":')).toBe(include);
    if (include) expect(receipt).toContain('"path":"billing.test.cjs","line":3,"column":1');
    const records = await h.events.list(session.id);
    expect(records.some(event => event.type === "tool.completed" && event.payload.status === "failed")).toBe(true);
    expect(await readFile(join(cwd, "billing.test.cjs"), "utf8")).toBe(source);
  } finally { await h.close(); await rm(cwd, { recursive: true, force: true, maxRetries: 8 }); }
}, 30000);

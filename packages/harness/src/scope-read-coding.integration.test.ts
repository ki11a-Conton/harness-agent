import { createHash } from "node:crypto";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertToolProtocol, type ModelProvider } from "@ar/contracts";
import { ScriptedModelProvider } from "@ar/model";
import { expect, it } from "vitest";
import { createHarness } from "./create-harness.js";

it.each(["grep", "symbol"])("uses %s to read and conditionally edit only the requested method", async mode => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "ar-scope-edit-")));
  const path = "rates.cjs";
  const method = "  quote(amount) {\r\n    return amount * 2; // standard\r\n  }";
  const source = ["class Rates {", "  express(amount) { return amount * 2; }", method, "}",
    "class Legacy { quote(amount) { return amount * 2; } }", "module.exports = new Rates();", ""].join("\r\n");
  await writeFile(join(cwd, path), source);
  await writeFile(join(cwd, "check.cjs"), "const rates = require('./rates.cjs'); if (rates.quote(4) !== 4 || rates.express(4) !== 8) process.exit(1);");
  let step = 0;
  const provider: ModelProvider = {
    id: "scope-read-replay",
    listModels: async () => [{ id: "offline", capabilities: { contextWindowTokens: 128000 } }],
    createClient: () => ({ async *generate(request) {
      assertToolProtocol(request.messages);
      const last = request.messages.filter(message => message.role === "tool").at(-1)?.content ?? "";
      if (++step === 1 && mode === "symbol") {
        expect(request.tools?.find(t => t.name === "read_file")?.inputSchema.properties).toHaveProperty("scopeSymbol");
        yield* ScriptedModelProvider.toolCall("read_file", { path, scopeSymbol: "Rates.quote", versioned: true });
        return;
      }
      switch (mode === "symbol" ? step + 1 : step) {
        case 1:
          expect(request.tools?.find(t => t.name === "read_file")?.inputSchema.properties).toHaveProperty("scopeLine");
          yield* ScriptedModelProvider.toolCall("grep_search", { path, pattern: "// standard", literal: true });
          return;
        case 2: {
          const [hit] = JSON.parse(last);
          expect(hit).toMatchObject({ file: path, line: 4 });
          yield* ScriptedModelProvider.toolCall("read_file", { path: hit.file, scopeLine: hit.line, versioned: true });
          return;
        }
        case 3: {
          const result = JSON.parse(last);
          expect(result).toMatchObject({ scope: { name: "quote" }, parents: [{ name: "Rates" }],
            content: method, truncated: false, sha256: createHash("sha256").update(source).digest("hex") });
          expect(last).not.toMatch(/express|Legacy/);
          yield* ScriptedModelProvider.toolCall("edit_file", { path, profile: "strict", expectedSha256: result.sha256,
            oldText: result.content, newText: result.content.replace("amount * 2", "amount") });
          return;
        }
        default:
          yield* ScriptedModelProvider.text("Check the standard and express rates.");
      }
    } }),
  };
  const harness = await createHarness({
    cwd, dataDir: join(cwd, ".state"), profile: "test", modelProvider: provider,
    model: { providerId: provider.id, modelId: "offline" },
    featureFlags: { skills: false, mcp: false, memory: false, delegation: false, learning: false },
    task: { id: "scope-read", goal: "Correct the standard rate", completionPolicy: { requiresVerification: true, requiresChangedFile: true },
      verification: [{ kind: "artifact", path, mustChange: true }, { kind: "command", command: process.execPath, args: ["check.cjs"] }] },
  });
  try {
    const session = await harness.runtime.createSession({ agent: harness.agents[0]!, cwd });
    const prompt = mode === "symbol" ? "In rates.cjs charge the original amount in Rates.quote. Preserve Legacy and express rates."
      : "Charge the original amount on the line marked // standard. Preserve express rates.";
    const turn = await harness.runtime.startTurn(session.id, prompt);
    const result = await harness.runtime.runTurn(session.id, turn.id, new AbortController().signal);
    expect(result.status, result.error?.message).toBe("completed");
    expect(result.grade).toBe("verified_complete");
    expect(await readFile(join(cwd, path), "utf8")).toBe(source.replace(method, method.replace("amount * 2", "amount")));
    const events = await harness.events.list(session.id);
    expect(events.filter(e => e.type === "tool.requested").map(e => e.payload.name)).toEqual(
      mode === "symbol" ? ["read_file", "edit_file"] : ["grep_search", "read_file", "edit_file"]);
    expect(events.some(e => e.type === "verification.step_completed" && e.payload.passed === true)).toBe(true);
  } finally {
    await harness.close();
    await rm(cwd, { recursive: true, force: true, maxRetries: 8 });
  }
}, 30000);

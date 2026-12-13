import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertToolProtocol, type ModelProvider } from "@ar/contracts";
import { ScriptedModelProvider } from "@ar/model";
import { expect, it } from "vitest";
import { createHarness } from "./create-harness.js";

it("uses a ranked search to choose one versioned read and verify an edit after more than 5000 matching lines", async () => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "grep-ranked-edit-")));
  const small = "exports.mode = 0;\n" + "// routeKey\n".repeat(110);
  const large = "exports.mode = 0;\r\n" + "// routeKey routeKey PRIVATE_LINE\n".repeat(5100);
  await writeFile(join(cwd, "a.cjs"), small);
  await writeFile(join(cwd, "z.cjs"), large);
  await writeFile(join(cwd, "check.js"), "if (require('./a.cjs').mode !== 0 || require('./z.cjs').mode !== 1) process.exit(1)");
  let step = 0, selected = "";
  const provider: ModelProvider = {
    id: "ranked-search-replay",
    listModels: async () => [{ id: "offline", capabilities: { contextWindowTokens: 128000 } }],
    createClient: () => ({ async *generate(request) {
      assertToolProtocol(request.messages);
      const last = request.messages.filter(message => message.role === "tool").at(-1)?.content ?? "";
      switch (++step) {
        case 1: {
          const schema = request.tools?.find(tool => tool.name === "grep_search")?.inputSchema;
          expect(schema?.properties).toMatchObject({ outputMode: { enum: expect.arrayContaining(["count"]) } });
          yield* ScriptedModelProvider.toolCall("grep_search", {
            pattern: "routeKey", literal: true, fileGlob: "*.cjs", maxResults: 1, outputMode: "count",
          });
          return;
        }
        case 2: {
          const { summary, counts } = JSON.parse(last);
          expect(summary).toMatchObject({ complete: false, scanComplete: true, matchingFiles: 2, matchingLines: 5210 });
          expect(counts).toEqual([{ file: "z.cjs", matchingLines: 5100 }]);
          expect(last).not.toContain("PRIVATE_LINE");
          selected = counts[0].file;
          yield* ScriptedModelProvider.toolCall("read_file", { path: selected, versioned: true, offset: 1, limit: 1 });
          return;
        }
        case 3: {
          const { sha256, content } = JSON.parse(last);
          expect(content).toBe("exports.mode = 0;");
          expect(sha256).toMatch(/^[a-f0-9]{64}$/);
          yield* ScriptedModelProvider.toolCall("edit_file", {
            path: selected, oldText: content, newText: "exports.mode = 1;", expectedSha256: sha256,
          });
          return;
        }
        default:
          yield* ScriptedModelProvider.text("Run the project check.");
      }
    } }),
  };
  const h = await createHarness({
    cwd, dataDir: join(cwd, ".state"), profile: "test", modelProvider: provider,
    model: { providerId: provider.id, modelId: "offline" },
    featureFlags: { skills: false, mcp: false, memory: false, delegation: false, learning: false },
    task: { id: "ranked-search", goal: "Change mode in the file with the most routeKey lines",
      completionPolicy: { requiresVerification: true },
      verification: [{ kind: "command", command: process.execPath, args: ["check.js"] }] },
  });
  try {
    const session = await h.runtime.createSession({ agent: h.agents[0]!, cwd });
    const turn = await h.runtime.startTurn(session.id, "Set mode to 1 only in the CJS file with the most routeKey lines.");
    const result = await h.runtime.runTurn(session.id, turn.id, new AbortController().signal);
    expect(result.status, result.error?.message).toBe("completed");
    expect(result.grade).toBe("verified_complete");
    expect(await readFile(join(cwd, "a.cjs"), "utf8")).toBe(small);
    expect(await readFile(join(cwd, "z.cjs"), "utf8")).toBe(large.replace("mode = 0", "mode = 1"));
    const events = await h.events.list(session.id);
    expect(events.filter(e => e.type === "tool.requested").map(e => e.payload.name)).toEqual(["grep_search", "read_file", "edit_file"]);
    expect(events.some(e => e.type === "verification.step_completed" && e.payload.passed === true)).toBe(true);
  } finally {
    await h.close();
    await rm(cwd, { recursive: true, force: true, maxRetries: 8 });
  }
}, 30000);

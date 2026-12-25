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

it.each([
  { mode: "edits", changed: false }, { mode: "edits", changed: true },
  { mode: "lineEdits", changed: false }, { mode: "lineEdits", changed: true },
])("reads and edits two methods at one version with $mode, concurrent change=$changed", async ({ mode, changed }) => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "ar-scopes-edit-")));
  const path = "rates.cjs", file = join(cwd, path);
  const methods = ["  local() { return 500; }", "  express() { return 1200; }"];
  const source = ["class Rates {", methods[0], "  untouched() { return 9000; }", methods[1], "}",
    "module.exports = new Rates();", ""].join("\r\n");
  const external = source.replace("9000", "9001");
  await writeFile(file, source);
  await writeFile(join(cwd, "check.cjs"), "const r = require('./rates.cjs'); if (r.local() !== 0 || r.express() !== 700 || r.untouched() !== "
    + (changed ? "9001" : "9000") + ") process.exit(1);");
  let step = 0;
  const read = () => ScriptedModelProvider.toolCall("read_file", {
    path, scopeSymbols: ["Rates.express", "Rates.local"], versioned: true,
  });
  const provider: ModelProvider = {
    id: "multi-scope-replay",
    listModels: async () => [{ id: "offline", capabilities: { contextWindowTokens: 128000 } }],
    createClient: () => ({ async *generate(request) {
      assertToolProtocol(request.messages);
      const last = request.messages.filter(message => message.role === "tool").at(-1)?.content ?? "";
      step++;
      if (step === 1) {
        expect(request.tools?.find(t => t.name === "read_file")?.inputSchema.properties).toHaveProperty("scopeSymbols");
        yield* read();
      } else if (step === 2 || (changed && step === 4)) {
        const result = JSON.parse(last);
        expect(result.sha256).toBe(createHash("sha256").update(step === 2 ? source : external).digest("hex"));
        expect(result.ranges.map((r: { content: string }) => r.content)).toEqual(methods);
        expect(last).not.toContain("untouched");
        if (changed && step === 2) await writeFile(file, external);
        yield* ScriptedModelProvider.toolCall("edit_file", { path, profile: "strict", expectedSha256: result.sha256,
          [mode]: result.ranges.map(({ content, startLine, endLine }: { content: string; startLine: number; endLine: number }) => {
            const replacement = content.replace(/\d+/, value => String(Number(value) - 500));
            return mode === "lineEdits" ? { startLine, endLine, replacement } : { oldText: content, newText: replacement };
          }) });
      } else if (changed && step === 3) {
        expect(last).toContain("version changed");
        expect(await readFile(file, "utf8")).toBe(external);
        yield* read();
      } else {
        expect(JSON.parse(last)[mode === "lineEdits" ? "replacedLines" : "replacements"]).toBe(2);
        yield* ScriptedModelProvider.text("Check the discount on both rates.");
      }
    } }),
  };
  const harness = await createHarness({
    cwd, dataDir: join(cwd, ".state"), profile: "test", modelProvider: provider,
    model: { providerId: provider.id, modelId: "offline" },
    featureFlags: { skills: false, mcp: false, memory: false, delegation: false, learning: false },
    task: { id: "two-rates", goal: "Reduce both rates", completionPolicy: { requiresVerification: true, requiresChangedFile: true },
      verification: [{ kind: "artifact", path, mustChange: true }, { kind: "command", command: process.execPath, args: ["check.cjs"] }] },
  });
  try {
    const session = await harness.runtime.createSession({ agent: harness.agents[0]!, cwd });
    const turn = await harness.runtime.startTurn(session.id, "In rates.cjs subtract 500 from Rates.local and Rates.express. Preserve all other changes.");
    const result = await harness.runtime.runTurn(session.id, turn.id, new AbortController().signal);
    expect(result.status, result.error?.message).toBe("completed");
    expect(result.grade).toBe("verified_complete");
    expect(await readFile(file, "utf8")).toBe((changed ? external : source).replace("500", "0").replace("1200", "700"));
    const events = await harness.events.list(session.id);
    const pair = ["read_file", "edit_file"];
    expect(events.filter(e => e.type === "tool.requested").map(e => e.payload.name)).toEqual(changed ? [...pair, ...pair] : pair);
    expect(events.some(e => e.type === "verification.step_completed" && e.payload.passed === true)).toBe(true);
  } finally {
    await harness.close();
    await rm(cwd, { recursive: true, force: true, maxRetries: 8 });
  }
}, 30000);

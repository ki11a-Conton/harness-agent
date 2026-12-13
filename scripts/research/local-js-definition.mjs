// pnpm build && node scripts/research/local-js-definition.mjs
// Offline navigation experiment, not an evaluation of a model's edit policy.
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertToolProtocol } from "../../packages/contracts/dist/index.js";
import { createHarness } from "../../packages/harness/dist/create-harness.js";
import { ScriptedModelProvider as Script } from "../../packages/model/dist/index.js";

const implementation = "export function resolveConfig() { return 0; }\n";
const example = implementation + "// resolveConfig\n".repeat(31);
const twins = { "a.js": example, "z.js": implementation };
const cases = [
  { id: "control", from: "./live.ts", files: { "live.ts": implementation }, target: "live.ts" },
  // Identical definitions, opposite imports. A fixed file ordering cannot win both.
  { id: "popular", from: "./a.js", files: twins, target: "a.js" },
  { id: "quiet", from: "./z.js", files: twins, target: "z.js" },
  { id: "rename", from: "./live", files: { "example.ts": example, "live.ts": implementation },
    binding: "resolveConfig as getConfig", symbol: "getConfig", target: "live.ts" },
  { id: "barrel", from: "./public.js", files: { ...twins, "public.js": 'export { resolveConfig as load } from "./z.js";\n' },
    binding: "load as active", symbol: "active", target: "z.js" },
  { id: "missing", from: "./absent.ts", files: { "example.ts": example }, status: "unresolved" },
  { id: "wrong-export", from: "./live.ts", files: { "live.ts": implementation.replace("resolveConfig", "other"),
    "example.ts": example }, status: "unresolved" },
  { id: "two-extensions", from: "./live", files: { "live.ts": implementation, "live.js": example }, status: "ambiguous" },
];

// The script sees the call position and actual model-facing tool messages, not the gold path.
function replay(site, enabled, record) {
  let step = 0;
  return {
    id: "offline",
    listModels: async () => [{ id: "local", capabilities: { contextWindowTokens: 128000 } }],
    createClient: () => ({ async *generate({ messages, tools }) {
      assertToolProtocol(messages);
      const last = () => JSON.parse(messages.filter(m => m.role === "tool").at(-1).content);
      if (++step === 1) {
        const schema = tools.find(tool => tool.name === "symbol_search").inputSchema;
        assert.equal(schema.properties.mode.enum.includes("definition"), enabled);
        // Give the name-only baseline the original export, even across renames.
        if (enabled) yield* Script.toolCall("symbol_search", { mode: "definition", ...site });
        else yield* Script.toolCall("repo_map", { query: "`resolveConfig`" });
        return;
      }
      if (step === 2) {
        const result = last();
        if (!enabled) {
          assert.equal(result.relevantCode.complete, true);
          record.first = result.relevantCode.files.find(f => f.symbols.some(s => s.name === "resolveConfig"))?.path;
        } else {
          assert.equal(result.semantic, false);
          record.status = result.status;
          record.definition = result.definition;
          if (result.status === "unique") {
            yield* Script.toolCall("read_file", { path: result.definition.file, offset: result.definition.line,
              limit: 1, versioned: true });
            return;
          }
        }
      } else if (step === 3) {
        const { content, sha256 } = last();
        assert.match(sha256, /^[a-f0-9]{64}$/);
        assert.equal(sha256, record.definition.sha256);
        assert.equal(content, implementation.trimEnd());
        yield* Script.toolCall("edit_file", { path: record.definition.file, oldText: content,
          newText: content.replace("return 0", "return 1"), expectedSha256: sha256 });
        return;
      }
      yield* Script.text("Check the fixture.");
    } }),
  };
}

async function run(test, enabled) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "definition-pair-")));
  const { binding = "resolveConfig", symbol = "resolveConfig", from } = test;
  const path = from.endsWith(".js") ? "caller.js" : "caller.ts";
  const files = { ...test.files, [path]: `import { ${binding} } from "${from}";\n${symbol}();\n` };
  const expectedPaths = enabled && test.target ? [test.target] : [];
  const record = {};
  let h;
  try {
    for (const [file, text] of Object.entries(files)) await writeFile(join(cwd, file), text);
    const goal = enabled ? "Update only the uniquely bound implementation. Otherwise abstain." : "Rank exact declarations only.";
    h = await createHarness({
      cwd, profile: "test", ...(enabled ? { localJsDefinition: true } : {}),
      modelProvider: replay({ path, line: 2, column: 1, symbol }, enabled, record),
      model: { providerId: "offline", modelId: "local" },
      featureFlags: { skills: false, memory: false, mcp: false, delegation: false, learning: false },
      task: { id: "definition-pair", goal, completionPolicy: { requiresVerification: true },
        verification: [{ kind: "diff", expectedPaths, maxFiles: expectedPaths.length }] },
    });
    const session = await h.runtime.createSession({ agent: h.agents[0], cwd });
    const turn = await h.runtime.startTurn(session.id, goal);
    const result = await h.runtime.runTurn(session.id, turn.id, new AbortController().signal);
    assert.equal(result.status, "completed", `${test.id}: ${result.error?.message ?? result.status}`);
    assert.equal(result.grade, "verified_complete");
    const calls = (await h.events.list(session.id)).filter(e => e.type === "tool.requested").map(e => e.payload.name);
    const expectedCalls = enabled ? ["symbol_search"] : ["repo_map"];
    if (expectedPaths.length) expectedCalls.push("read_file", "edit_file");
    assert.deepEqual(calls, expectedCalls);
    if (enabled) {
      assert.equal(record.status, test.status ?? "unique");
      if (test.target) {
        const { file, name, line, column } = record.definition;
        assert.deepEqual({ file, name, line, column }, { file: test.target, name: "resolveConfig", line: 1, column: 17 });
      } else assert.equal(record.definition, undefined);
    }
    // Independent of the tool receipts: verify the entire flat fixture, not only the selected file.
    assert.deepEqual((await readdir(cwd)).sort(), Object.keys(files).sort());
    for (const [file, text] of Object.entries(files)) {
      const expected = expectedPaths.includes(file)
        ? "export function resolveConfig() { return 1; }\n" + text.slice(implementation.length) : text;
      assert.deepEqual(await readFile(join(cwd, file)), Buffer.from(expected), `${test.id}: ${file}`);
    }
    return record;
  } finally {
    try { await h?.close(); }
    finally { await rm(cwd, { recursive: true, force: true, maxRetries: 5 }); }
  }
}

const rows = [];
for (const test of cases) {
  const baseline = await run(test, false);
  const candidate = await run(test, true);
  rows.push({ id: test.id, target: test.target ?? null, mapFirst: baseline.first ?? null,
    status: candidate.status, selected: candidate.definition?.file ?? null });
}
const positives = rows.filter(row => row.target !== null);
console.log(JSON.stringify({
  positiveCases: positives.length, mapFirstCorrect: positives.filter(r => r.mapFirst === r.target).length,
  verifiedTargetEdits: positives.filter(r => r.selected === r.target).length,
  verifiedAbstentions: rows.filter(r => r.target === null && r.selected === null).length,
  rows,
}, null, 2));

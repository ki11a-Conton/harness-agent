// pnpm typecheck in both trees, then node scripts/research/repo-map-coverage.mjs <baseline-checkout>
// One offline policy, two compiled harnesses. The policy only knows names, not the fixture's paths.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assertToolProtocol } from "../../packages/contracts/dist/index.js";
import { ScriptedModelProvider as Script } from "../../packages/model/dist/index.js";

if (!process.argv[2]) throw new Error("Pass the baseline checkout directory");
const roots = [resolve(process.argv[2]), fileURLToPath(new URL("../../", import.meta.url))];
const arms = await Promise.all(roots.map(async root => ({
  ...(await import(pathToFileURL(join(root, "packages/harness/dist/create-harness.js")).href)),
  ...(await import(pathToFileURL(join(root, "packages/tools/dist/relevant-code-map.js")).href)),
})));
const query = names => names.map(name => "`" + name + "`").join(" ");
const definitions = (map, name) => map.files.flatMap(f =>
  f.symbols.filter(s => s.name === name).map(s => ({ path: f.path, line: s.line, sha256: f.sha256 })));

// Real source: same input files for both arms, independent of local build output.
for (const path of ["packages/tools/src", "packages/core/src/runtime", "packages/harness/src", "packages/context/src"]) {
  const dir = join(roots[0], path);
  const names = [];
  for (const file of (await readdir(dir)).sort()) {
    if (!file.endsWith(".ts") || file.endsWith(".test.ts")) continue;
    const name = (await readFile(join(dir, file), "utf8")).match(/^export (?:async )?(?:function|class) ([\w$]+)/m)?.[1];
    if (name && /[a-z][A-Z]/.test(name)) names.push(name);
    if (names.length === 6) break;
  }
  for (const maxTokens of [512, 1600]) {
    const pair = [];
    let snapshot;
    for (const arm of arms) {
      const map = await arm.buildRelevantCodeMap({ root: roots[0], path, query: query(names), maxTokens });
      snapshot ??= map.fingerprint;
      assert.equal(map.fingerprint, snapshot, "Different indexed files in paired measurement");
      const bytes = Buffer.byteLength(JSON.stringify(map));
      assert(bytes <= 4 * maxTokens);
      pair.push({ found: names.filter(name => definitions(map, name).length).length, edges: map.edges.length, bytes });
    }
    console.log(JSON.stringify({ path, maxTokens, names, pair }));
  }
}

function* policy(names, maxCodeTokens, row) {
  const overview = yield ["repo_map", names.length ? { query: query(names), queryPath: "lib", maxCodeTokens } : {}];
  const { root, builtAt, fingerprint, ...stable } = overview;
  row.digest = createHash("sha256").update(JSON.stringify(stable)).digest("hex");
  const map = overview.relevantCode;
  if (!names.length) {
    assert.equal(map, undefined);
    row.files = overview.files.map(file => file.path).sort();
    return;
  }
  row.found = names.filter(name => definitions(map, name).length).length;
  row.bytes = Buffer.byteLength(JSON.stringify(map));
  assert(row.bytes <= (maxCodeTokens ?? 1600) * 4);
  let sum = 0;
  for (const name of names) {
    let hits = definitions(map, name);
    if (!hits.length) {
      const search = yield ["symbol_search", { symbol: name, path: "lib", mode: "syntax" }];
      hits = search.hits.filter(h => h.role === "definition").map(h => ({ ...h, path: h.file }));
    }
    assert.equal(hits.length, 1);
    const [{ path, line, sha256 }] = hits;
    const page = yield ["read_file", { path, offset: line, limit: 1, versioned: true }];
    assert.equal(page.sha256, sha256);
    if (name === "orderTotal") {
      assert.match(page.content, /function orderTotal\(\).+ \+ 0; }$/);
      yield ["edit_file", { path, oldText: page.content, newText: page.content.replace(" + 0;", " + " + (42 - sum) + ";"),
        expectedSha256: page.sha256 }];
    } else {
      sum += Number(page.content.match(/return (\d+);/)[1]);
    }
  }
}

async function run(arm, names, maxCodeTokens) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "map-coverage-")));
  const row = {};
  const steps = policy(names, maxCodeTokens, row);
  const modelProvider = {
    id: "map-replay",
    listModels: async () => [{ id: "offline", capabilities: { contextWindowTokens: 128000 } }],
    createClient: () => ({ async *generate({ messages }) {
      assertToolProtocol(messages);
      const last = messages.filter(m => m.role === "tool").at(-1);
      const next = steps.next(last && JSON.parse(last.content));
      if (next.done) yield* Script.text("Verify the fixture.");
      else yield* Script.toolCall(...next.value);
    } }),
  };
  const files = {};
  const noise = Array.from({ length: 9 }, (_, i) => `const filler${i} = "${"x".repeat(180)}";\n`).join("");
  const parts = names.slice(0, -1);
  const prices = [17, 2, 3];
  const terms = parts.map((name, i) => {
    files[i + ".cjs"] = noise + `function ${name}() { return ${prices[i]}; }\nmodule.exports = { ${name} };\n`;
    return `require('./${i}.cjs').${name}()`;
  });
  files["total.cjs"] = noise + `function orderTotal() { return ${terms.join(" + ") || "0"} + 0; }\nmodule.exports = { orderTotal };\n`;
  const goal = names.length ? "Inspect " + query(names) + " and adjust only the orderTotal offset to reach 42." : "List project files.";
  let h;
  try {
    await mkdir(join(cwd, "lib"));
    for (const [file, text] of Object.entries(files)) await writeFile(join(cwd, "lib", file), text);
    const check = `require('node:assert/strict').equal(require('./lib/total.cjs').orderTotal(), ${names.length ? 42 : 0});\n`;
    await writeFile(join(cwd, "check.cjs"), check);
    h = await arm.createHarness({
      cwd, profile: "test", modelProvider, model: { providerId: modelProvider.id, modelId: "offline" },
      featureFlags: { skills: false, mcp: false, memory: false, delegation: false, learning: false },
      task: { id: "repo-map-coverage", goal, completionPolicy: { requiresVerification: true },
        verification: [{ kind: "command", command: process.execPath, args: ["check.cjs"] }] },
    });
    const session = await h.runtime.createSession({ agent: h.agents[0], cwd });
    const turn = await h.runtime.startTurn(session.id, goal);
    const result = await h.runtime.runTurn(session.id, turn.id, new AbortController().signal);
    assert.equal(result.status, "completed", result.error?.message);
    assert.equal(result.grade, "verified_complete", result.error?.message);
    const events = await h.events.list(session.id);
    assert(events.some(e => e.type === "verification.step_completed" && e.payload.passed === true));
    row.calls = events.filter(e => e.type === "tool.requested").map(e => e.payload.name);
    const expected = ["repo_map", ...names.map(() => "read_file")];
    if (names.length) expected.push("edit_file");
    assert.deepEqual(row.calls.filter(c => c !== "symbol_search"), expected);
    assert.equal(row.calls.length - expected.length, names.length - (row.found ?? 0));
    assert.deepEqual((await readdir(cwd)).sort(), ["check.cjs", "lib"]);
    assert.deepEqual((await readdir(join(cwd, "lib"))).sort(), Object.keys(files).sort());
    assert.equal(await readFile(join(cwd, "check.cjs"), "utf8"), check);
    if (names.length) {
      const offset = 42 - prices.slice(0, parts.length).reduce((a, b) => a + b, 0);
      files["total.cjs"] = files["total.cjs"].replace(" + 0;", " + " + offset + ";");
    }
    for (const [file, text] of Object.entries(files)) assert.equal(await readFile(join(cwd, "lib", file), "utf8"), text);
    return row;
  } finally {
    try { await h?.close(); }
    finally { await rm(cwd, { recursive: true, force: true, maxRetries: 5 }); }
  }
}

const items = ["unitPrice", "serviceFee", "deliveryCost", "orderTotal"];
for (const [id, names, ceiling] of [["overview", []], ["single", items.slice(-1), 256], ["pair", items.slice(-2), 256],
  ["default", items], ["roomy", items, 4000]]) {
  const before = await run(arms[0], names, ceiling);
  const after = await run(arms[1], names, ceiling);
  console.log(JSON.stringify({ id, before, after }));
  if (id === "pair" || id === "default") {
    assert.equal(after.found, names.length);
    assert(before.found < after.found);
    assert.deepEqual(before.calls.filter(call => call !== "symbol_search"), after.calls);
  } else assert.deepEqual(after, before);
}

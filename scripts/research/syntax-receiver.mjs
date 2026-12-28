// Offline comparison with an outline-capable baseline that lacks owner hints.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { hash, syntaxProbe } from "./syntax-cli-probe.mjs";

function probe(root, language, single, deny) {
  const go = language === "go";
  const file = "src/price." + language;
  const name = go ? "Quote" : "quote";
  const owners = single ? ["Retail"] : ["Basic", "Export", "Member", "Retail", "Domestic", "Wholesale"];
  const source = (go ? "package price\n" : "trait Pricing { fn quote(&self) -> i32; }\n")
    + owners.map((owner, i) => {
      const value = owner === "Retail" ? 41 : i;
      return go ? `type ${owner}[T any] struct { Item T }
func (r *${owner}[T]) Quote() int {
  return ${value}
}
` : `struct ${owner}<T>(T);
impl<T> Pricing for ${owner}<T> {
  fn quote(&self) -> i32 {
    return ${value};
  }
}
`;
    }).join("\n");
  const expected = source.replace("return 41", "return 42");
  const goal = "Change only Retail." + name + " in " + file + " to return 42. Check the structure outline, read the versioned method and verify.";
  const read = selector => ["read_file", { path: file, versioned: true, ...selector }];
  let hits;
  function decide(run, body) {
    if (run.phase === "done") return [];
    const last = body.messages.filter(m => m.role === "tool").at(-1)?.content;
    if (!last) {
      const tool = body.tools.find(t => t.function.name === "symbol_search").function;
      run.schemaBytes = Buffer.byteLength(JSON.stringify(tool));
      return ["symbol_search", { path: file, mode: "outline", outlineScope: "structure", outlineQuery: name }];
    }
    if (run.phase === "receipt" && deny) { run.phase = "done"; return []; }
    const result = JSON.parse(last);
    if (run.phase === "receipt") {
      assert.equal(result.replacements, 1);
      run.after = result.sha256;
      run.phase = "done";
      return [];
    }
    assert.equal(result.sha256, hash(source));
    run.lookupBytes += Buffer.byteLength(last);
    if (run.phase === "outline") {
      assert.equal(result.complete, true);
      hits = result.hits;
      assert.equal(hits.length, owners.length);
      assert(hits.every(h => h.name === name && h.declarationRange && !("text" in h)));
      run.phase = "read";
      if (hits.length === 1) return read({ scopeSymbol: name });
      if (hits.some(h => h.owner)) {
        assert.deepEqual(hits.map(h => h.owner), owners);
        const hit = hits.find(h => h.owner === "Retail");
        run.qualified = hit.owner + "." + hit.name;
        return read({ scopeSymbol: run.qualified });
      }
      // One versioned batch of headers suffices to identify the right range.
      // In this fixture the Rust impl header is immediately above its method.
      run.phase = "headers";
      return read({ ranges: hits.map(h => {
        const line = h.line - (go ? 0 : 1);
        return { startLine: line, endLine: line };
      }) });
    }
    if (run.phase === "headers") {
      const matches = result.ranges.flatMap((r, i) => /\bRetail\b/.test(r.content) ? [hits[i]] : []);
      assert.equal(matches.length, 1);
      run.phase = "read";
      return read({ ranges: [matches[0].declarationRange] });
    }
    assert.equal(run.phase, "read");
    const range = hits[owners.indexOf("Retail")].declarationRange;
    const content = source.split("\n").slice(range.startLine - 1, range.endLine).join("\n");
    assert.match(content, /return 41/);
    assert.equal(result.content ?? result.ranges[0].content, content);
    run.before = result.sha256;
    run.phase = "receipt";
    return ["edit_file", { path: file, profile: "strict", expectedSha256: result.sha256, oldText: "return 41", newText: "return 42" }];
  }
  return syntaxProbe(root, {
    file, source, expected, goal, decide, run: { language, single, deny, phase: "outline", lookupBytes: 0 },
    verify: `const fs = require("node:fs");
require("node:assert/strict").equal(fs.readFileSync("${file}", "utf8"), ${JSON.stringify(expected)});
fs.appendFileSync("passed.txt", "ok\\n");`,
  });
}

assert(process.argv[2], "Supply the compiled baseline directory.");
for (const args of [["go", false, false], ["rs", false, false], ["go", true, false], ["rs", false, true]]) {
  const baseline = await probe(resolve(process.argv[2]), ...args);
  const candidate = await probe(fileURLToPath(new URL("../../", import.meta.url)), ...args);
  for (const key of ["before", "after", "approvals"]) assert.equal(candidate[key], baseline[key]);
  assert.deepEqual(candidate.tools, ["symbol_search", "read_file", "edit_file"]);
  assert.deepEqual(baseline.tools, candidate.single ? candidate.tools : ["symbol_search", "read_file", "read_file", "edit_file"]);
  assert.equal(baseline.requests - candidate.requests, candidate.single ? 0 : 1);
  if (!candidate.single) {
    assert(candidate.qualified && !baseline.qualified);
    assert(candidate.lookupBytes < baseline.lookupBytes);
  }
  console.log(JSON.stringify({ baseline, candidate }));
}

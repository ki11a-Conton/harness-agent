import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ModelProvider, VerificationSpec } from "@ar/contracts";
import { buildVerificationPlan, planToVerificationSpecs } from "../../tools/src/verification/plan-builder.js";
import { discoverCommands, summarize, type DiscoveredCommand } from "../../tools/src/command-discovery.js";
import { createHarness } from "./create-harness.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

async function fixture(scripts: Record<string, string>, files: Record<string, string> = {}): Promise<string> {
  const cwd = await mkdtemp(join(tmpdir(), "ar-verification-trust-"));
  roots.push(cwd);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(cwd, path)), { recursive: true });
    await writeFile(join(cwd, path), content);
  }
  await writeFile(join(cwd, "package.json"), JSON.stringify({ name: "verification-fixture", scripts }));
  return cwd;
}

async function run(cwd: string, verification?: VerificationSpec[], planner?: () => VerificationSpec[]) {
  let requests = 0;
  const provider: ModelProvider = {
    id: "verification-fixture",
    async listModels() { return [{ id: "stop", name: "stop", capabilities: { contextWindowTokens: 128_000 } }]; },
    createClient() { return { async *generate() {
      requests++;
      yield { type: "completed" as const, timestamp: 0, result: { finishReason: "stop" as const, text: "done" } };
    } }; },
  };
  const harness = await createHarness({
    cwd, dataDir: join(cwd, ".sessions"), profile: "test", modelProvider: provider,
    model: { providerId: provider.id, modelId: "stop" },
    task: { id: "verify", goal: "finish", ...(verification !== undefined ? { verification } : {}) },
    ...(planner !== undefined ? { verification: { planner } } : {}),
  });
  try {
    const session = await harness.runtime.createSession({ agent: harness.agents[0]!, cwd });
    const turn = await harness.runtime.startTurn(session.id, "finish");
    const outcome = await harness.runtime.runTurn(session.id, turn.id, new AbortController().signal);
    return { outcome, events: await harness.events.list(session.id), requests };
  } finally { await harness.close(); }
}

describe("T1: automatic verification preserves project command semantics", () => {
  it.each([7, 0])("executes a quoted expression rather than evaluating its source as a string (exit %i)", async code => {
    const cwd = await fixture({ test: `node -e "process.exit(${code})"` });
    const result = await run(cwd);
    expect(result.outcome.terminationReason).toBe(code === 0 ? "verified_complete" : "verification_failed");
    expect(result.events.some(event => code === 0
      ? event.type === "verification.completed" && event.payload.passed === true
      : event.type === "verification.failed")).toBe(true);
    expect(result.events.some(event => event.type === "verification.step_completed" && event.payload.passed === (code === 0))).toBe(true);
  });

  it("runs the required command after && and blocks completion when it fails", async () => {
    const cwd = await fixture({ test: "node pass.cjs && node required-fail.cjs" }, {
      "pass.cjs": "console.log('FIRST');\n", "required-fail.cjs": "process.exit(9);\n",
    });
    const result = await run(cwd);
    expect(result.outcome.terminationReason).toBe("verification_failed");
    expect(result.events.some(event => event.type === "verification.failed")).toBe(true);
    expect(result.events.some(event => event.type === "verification.step_completed" && event.payload.passed === false)).toBe(true);
  });

  it("executes a valid quoted space path and retains its independent marker", async () => {
    const cwd = await fixture({ test: 'node "test suite/check.cjs"' }, {
      "test suite/check.cjs": "require('node:fs').writeFileSync('checker-ran.txt','actual checker ran');\n",
    });
    const result = await run(cwd);
    expect(result.outcome.terminationReason).toBe("verified_complete");
    await expect(access(join(cwd, "checker-ran.txt"))).resolves.toBeUndefined();
  });

  it("never inserts changed test paths or guesses package cwd for an unknown recipe", () => {
    const command = 'node -e "process.exit(0)"';
    const plan = buildVerificationPlan({ root: "/repo", filesChanged: ["src/a.test.ts;node marker.cjs;tail.test.ts", "src/space name.test.ts", 'src/quoted"name.test.ts'], commands: { test: command } });
    expect(plan.steps).toEqual([{ kind: "command", command, required: true }]);
    expect(planToVerificationSpecs(plan)).toEqual([{ kind: "command", command, description: `planned: ${command}` }]);
  });

  it("cannot execute a marker embedded in a changed-path recipe interpolation", async () => {
    const cwd = await fixture({}, { "pass.cjs": "console.log('PASS');\n", "marker.cjs": "require('node:fs').writeFileSync('injected.txt','bad');\n" });
    const specs = planToVerificationSpecs(buildVerificationPlan({ root: cwd, filesChanged: ["src/a.test.ts;node marker.cjs;tail.test.ts"], commands: { test: "node pass.cjs" } }));
    const result = await run(cwd, undefined, () => specs);
    expect(result.outcome.terminationReason).toBe("verified_complete");
    await expect(access(join(cwd, "injected.txt"))).rejects.toThrow();
  });

  it("keeps explicit program+argv failure authoritative over passing discovered scripts", async () => {
    const cwd = await fixture({ test: 'node -e "process.exit(0)"' });
    const result = await run(cwd, [{ kind: "command", command: process.execPath, args: ["-e", "process.exit(7)"] }]);
    expect(result.outcome.terminationReason).toBe("verification_failed");
  });

  it("transports explicit argv shell characters literally without another process", async () => {
    const value = 'a&node marker.cjs|; $literal "quoted"';
    const cwd = await fixture({}, {
      "check.cjs": `if(process.argv[2]!==${JSON.stringify(value)})process.exit(12);\n`,
      "marker.cjs": "require('node:fs').writeFileSync('injected.txt','bad');\n",
    });
    const result = await run(cwd, [{ kind: "command", command: process.execPath, args: ["check.cjs", value] }]);
    expect(result.outcome.terminationReason).toBe("verified_complete");
    await expect(access(join(cwd, "injected.txt"))).rejects.toThrow();
  });

  it.each([0, 7])("uses the root package lifecycle in automatic verification (pretest exit %i)", async code => {
    const cwd = await fixture({ pretest: "node pretest.cjs", test: "node actual.cjs" }, {
      "pretest.cjs": `require("node:fs").writeFileSync("pretest-ran", "hook"); process.exit(${code});`,
      "actual.cjs": 'require("node:fs").writeFileSync("test-ran", "body");',
    });
    const manifest = join(cwd, "package.json");
    const data = JSON.parse(await readFile(manifest, "utf8"));
    await writeFile(manifest, JSON.stringify({ ...data, packageManager: "npm@10.0.0" }));
    const result = await run(cwd);
    expect(result.outcome.terminationReason).toBe(code === 0 ? "verified_complete" : "verification_failed");
    expect(await readFile(join(cwd, "pretest-ran"), "utf8")).toBe("hook");
    const body = readFile(join(cwd, "test-ran"), "utf8");
    if (code === 0) await expect(body).resolves.toBe("body");
    else await expect(body).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reports distinct verification steps when multiple root scripts use the same package manager", async () => {
    const cwd = await fixture({ test: "node test.cjs", typecheck: "node typecheck.cjs" }, {
      "test.cjs": "process.exit(0);",
      "typecheck.cjs": "process.exit(9);",
      "package-lock.json": JSON.stringify({ lockfileVersion: 3 }),
    });
    const result = await run(cwd);
    expect(result.outcome.terminationReason).toBe("verification_failed");
    const steps = result.events.filter(event => event.type === "verification.step_completed");
    // A failed turn can have several verification attempts.
    const latest = steps.slice(-2);
    expect(new Set(latest.map(event => event.payload.ref)).size).toBe(2);
    expect(latest.map(event => [event.payload.description, event.payload.passed])).toEqual(
      expect.arrayContaining([["planned: npm run test", true], ["planned: npm run typecheck", false]]),
    );
  });

  it("does not count a root file executed by a child package's relative recipe as verification", async () => {
    const cwd = await fixture({}, {
      "check.cjs": 'require("node:fs").writeFileSync("wrong-test-ran", "root");',
      "packages/app/package.json": JSON.stringify({ scripts: { test: "node check.cjs" } }),
      "packages/app/check.cjs": "process.exit(7);",
    });
    const result = await run(cwd);
    expect(result.outcome.terminationReason).toBe("verification_failed");
    await expect(readFile(join(cwd, "wrong-test-ran"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.skipIf(process.platform === "win32")("runs the full Makefile target before grading verification", async () => {
    const cwd = await fixture({}, {
      Makefile: "test: prepare\n\tnode first.cjs\n\tnode fail.cjs\nprepare:\n\tnode prepare.cjs\n",
      "prepare.cjs": 'require("node:fs").writeFileSync("make-prepared", "dependency");',
      "first.cjs": "process.exit(0);",
      "fail.cjs": "process.exit(9);",
    });
    const result = await run(cwd);
    expect(result.outcome.terminationReason).toBe("verification_failed");
    expect(await readFile(join(cwd, "make-prepared"), "utf8")).toBe("dependency");
  });

  it.each([
    ["working directory", "      - working-directory: packages/app\n        run: node test.cjs\n"],
    ["multi-command step", "      - run: node test.cjs && node fail.cjs\n"],
  ])("keeps CI %s commands as hints without executing fragments as verification", async (_name, step) => {
    const cwd = await fixture({}, {
      ".github/workflows/ci.yml": "jobs:\n  check:\n    steps:\n" + step,
      "test.cjs": 'require("node:fs").writeFileSync("unexpected-marker", "root");',
      "fail.cjs": "process.exit(7);",
      "packages/app/test.cjs": "process.exit(9);",
    });
    expect((await discoverCommands(cwd)).discovered).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: "CI", command: "node test.cjs" }),
    ]));
    const result = await run(cwd);
    expect(result.outcome.terminationReason).toBe("verification_failed");
    await expect(access(join(cwd, "unexpected-marker"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps example commands in repo guidance available to the agent without autonomous verification", async () => {
    const cwd = await fixture({}, {
      "AGENTS.md": "Run `npm run test:smoke --prefix fixtures` when working on the smoke fixture.\n",
      "fixtures/package.json": JSON.stringify({ scripts: { "test:smoke": "node smoke.cjs" } }),
      "fixtures/smoke.cjs": 'require("node:fs").writeFileSync("example-ran", "example");',
    });
    expect((await discoverCommands(cwd)).discovered.some(row => row.source === "AGENTS.md")).toBe(true);
    const result = await run(cwd);
    expect(result.outcome.terminationReason).toBe("verification_failed");
    await expect(access(join(cwd, "fixtures", "example-ran"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps empty auto verification fail-closed", async () => {
    expect((await run(await fixture({}))).outcome.terminationReason).toBe("verification_failed");
  });
});

describe("T1: root command discovery survives bounded monorepo discovery", () => {
  async function monorepo(reverse: boolean) {
    const files: Record<string, string> = { "required-fail.cjs": "process.exit(11);\n", "smoke.cjs": "console.log('SMOKE');\n" };
    const ids = Array.from({ length: 61 }, (_, index) => index);
    for (const index of reverse ? ids.reverse() : ids) files[`packages/p${String(index).padStart(2, "0")}/package.json`] = JSON.stringify({ name: `p${index}`, scripts: { test: "node smoke.cjs", build: "node smoke.cjs" } });
    return fixture({ "test:watch": "node smoke.cjs", test: "node required-fail.cjs", typecheck: "node smoke.cjs", build: "node required-fail.cjs", "test:coverage": "node smoke.cjs" }, files);
  }

  it("retains canonical root test/typecheck/build under the 60-command cap", async () => {
    const cwd = await monorepo(false);
    const discovered = await discoverCommands(cwd);
    expect(discovered.discovered).toHaveLength(60);
    expect(summarize(discovered.discovered)).toMatchObject({ test: "node required-fail.cjs", typecheck: "node smoke.cjs", build: "node required-fail.cjs" });
    for (const name of ["test", "typecheck", "build"]) expect(discovered.discovered.some(command => command.file === "package.json" && command.scriptName === name)).toBe(true);
  });

  it("keeps discovery and summaries stable across creation and input order", async () => {
    const left = await discoverCommands(await monorepo(false));
    const right = await discoverCommands(await monorepo(true));
    expect(left.discovered).toEqual(right.discovered);
    expect(summarize([...left.discovered].reverse())).toEqual(summarize(left.discovered));
  });

  it("blocks completion on the failed root test even when all child smoke tests pass", async () => {
    const result = await run(await monorepo(false));
    expect(result.outcome.terminationReason).toBe("verification_failed");
    expect(result.events.some(event => event.type === "verification.failed")).toBe(true);
    expect(result.events.some(event => event.type === "verification.step_completed" && event.payload.passed === false)).toBe(true);
  });

  it("selects high-confidence package sources deterministically with canonical script provenance", () => {
    const commands: DiscoveredCommand[] = [
      { kind: "test", command: "low", source: "AGENTS.md", file: "AGENTS.md", confidence: "low" },
      { kind: "test", command: "child", source: "package.json", file: "packages/a/package.json", confidence: "high" },
      { kind: "test", command: "cargo test", source: "Cargo.toml", file: "Cargo.toml", confidence: "high" },
      { kind: "test", command: "variant", source: "package.json", file: "package.json", confidence: "high", scriptName: "test:watch" },
      { kind: "test", command: "canonical", source: "package.json", file: "package.json", confidence: "high", scriptName: "test" },
    ];
    expect(summarize(commands).test).toBe("canonical");
    expect(summarize([...commands].reverse()).test).toBe("canonical");
  });
});

describe("final filesystem evidence after authorized verification commands", () => {
  it("does not complete on an artifact removed during a successful command", async () => {
    const cwd = await fixture({}, {
      "report.txt": "stale",
      "cleanup.cjs": "require('node:fs').rmSync('report.txt', { force: true });",
    });
    const result = await run(cwd, [
      { kind: "artifact", path: "report.txt" },
      { kind: "command", command: process.execPath, args: ["cleanup.cjs"] },
      { kind: "diff", forbidDeletions: ["report.txt"] },
    ]);
    await expect(access(join(cwd, "report.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(result.outcome.terminationReason).toBe("verification_failed");
    const checks = result.events.filter(event => event.type === "verification.step_completed");
    for (const kind of ["artifact", "diff"]) {
      const observed = checks.filter(event => event.payload.kind === kind);
      expect(observed.length).toBeGreaterThan(0);
      expect(observed.every(event => event.payload.passed === false)).toBe(true);
    }
    expect(checks.some(event => event.payload.kind === "command" && event.payload.passed === true)).toBe(true);
  });

  it("recognizes a generated artifact on the first attempt without repeating the command", async () => {
    const cwd = await fixture({}, { "build.cjs": "require('node:fs').appendFileSync('report.txt', 'run');" });
    const result = await run(cwd, [
      { kind: "command", command: process.execPath, args: ["build.cjs"] },
      { kind: "artifact", path: "report.txt" },
    ]);
    expect(result.outcome.terminationReason).toBe("verified_complete");
    expect(await readFile(join(cwd, "report.txt"), "utf8")).toBe("run");
    expect(result.requests).toBe(1);
  });
});

it.skipIf(process.platform === "win32")("does not grade a passing Make build as verified when an adjacent test fails", async () => {
  const cwd = await fixture({}, {
    Makefile: "all:\ntest:\n\tnode required.cjs\nbuild:\n\tnode build.cjs\n",
    "required.cjs": 'require("node:fs").writeFileSync("test-ran", "yes"); process.exit(7);',
    "build.cjs": "process.exit(0);",
  });
  const result = await run(cwd);
  expect(result.outcome.terminationReason).toBe("verification_failed");
  expect(await readFile(join(cwd, "test-ran"), "utf8")).toBe("yes");
  expect(result.events.some(event => event.type === "verification.failed")).toBe(true);
  expect(result.events.some(event => event.type === "verification.completed")).toBe(false);
});

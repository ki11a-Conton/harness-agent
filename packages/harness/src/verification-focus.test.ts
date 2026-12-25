import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newAgentId, newSessionId, newToolCallId, type ToolExecutionContext } from "@ar/contracts";
import { createProductionTools, ToolOrchestrator, ToolRegistry } from "@ar/tools";
import { afterEach, expect, it } from "vitest";
import { resolveAgentPromptPolicy } from "./coding-prompt-policy.js";
import { FOCUS_GUIDANCE, FOCUS_POLICY, singleTestTarget } from "./verification-focus.js";

const command = (command: string, args?: string[]) => ({ kind: "command" as const, command, args });
it("limits the matcher to literal, single-file Node or pytest invocations", () => {
  expect(singleTestTarget([command("node --test ./tests/format.test.cjs")])).toBe("tests/format.test.cjs");
  expect(singleTestTarget([command("node", ["--test", "unit/a.spec.ts"])])).toBe("unit/a.spec.ts");
  expect(singleTestTarget([command("pytest tests/test_one.py")])).toBe("tests/test_one.py");
  expect(singleTestTarget([command("python3", ["-m", "pytest", "one_test.py"])])).toBe("one_test.py");
  expect(singleTestTarget([command("python -m pytest test_one.py")])).toBe("test_one.py");
  expect(singleTestTarget()).toBeUndefined();
  expect(singleTestTarget([{ kind: "artifact", path: "a.test.js" }])).toBeUndefined();
  expect(singleTestTarget([command("pytest test_one.py"), command("pytest test_two.py")])).toBeUndefined();
  for (const spec of [
    command("npm test"), command("node --test *.test.js"), command("pytest test_a.py::test_x"),
    command("node --test t.test.js --token=private"), command("node --test t.test.js && echo extra"),
    command("TOKEN=private pytest test_a.py"), command("node --test t.test.js\nnext"),
    command("node --test t.test.js", []), command("node --test", ["a.test.js"]),
    command("node", ["--test", "a.test.js b.test.js"]), command("pytest", ["$DIR/test_user.py"]),
    command("node --test .git/demo.test.js"), command("node --test node_modules/d.test.cjs"),
    command("node --test ../hidden.test.js"), command("node --test /tmp/file.test.js"),
    command("node --test C:\\file.test.js"), command("node --test --option.test.js"),
    command("node --test " + "a".repeat(260) + ".test.js"),
  ]) expect(singleTestTarget([spec])).toBeUndefined();
});

it("freezes static advice separately from the unchanged worker policies", () => {
  const base = resolveAgentPromptPolicy("coding-v2")!;
  const focus = resolveAgentPromptPolicy(FOCUS_POLICY)!;
  expect(Object.isFrozen(focus)).toBe(true);
  expect(focus).toMatchObject({ version: FOCUS_POLICY, readonlyWorker: base.readonlyWorker, writeWorker: base.writeWorker });
  expect(focus.primary).toContain(FOCUS_GUIDANCE);
  expect(base.primary).not.toContain(FOCUS_GUIDANCE);
});

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true, maxRetries: 8 })));
});

function search(cwd: string, verificationTarget?: string, allow = true, root = cwd) {
  const registry = new ToolRegistry();
  for (const tool of createProductionTools({
    networkMode: "deny", availableTools: () => registry.names(), workspaceRoot: () => root, verificationTarget,
  })) registry.register(tool);
  const orchestrator = new ToolOrchestrator({ registry, workspaceRoot: cwd });
  const context: ToolExecutionContext = {
    cwd, sessionId: newSessionId(), agentId: newAgentId(), signal: new AbortController().signal,
    permissions: { rules: [{ action: "read", resource: "file", effect: allow ? "allow" : "deny" }] },
    sandboxPolicy: { filesystem: { mode: "workspace-write" }, network: { mode: "deny" },
      process: { timeoutMs: 2000, maxOutputBytes: 100000 } },
  };
  return (args: Record<string, unknown>) => {
    const id = newToolCallId();
    return orchestrator.execute({ id, sessionId: context.sessionId, agentId: context.agentId, call: { id, name: "search_files", args } }, context);
  };
}

it("only adds an index to a complete, permitted, in-scope result and leaves legacy arrays alone", async () => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "focus-boundary-")));
  roots.push(cwd);
  await mkdir(join(cwd, "tests"));
  await writeFile(join(cwd, "tests/test_a.py"), "");
  await writeFile(join(cwd, "test_b.py"), "");
  const query = { path: "tests", pattern: "*.py", includeSummary: true };
  const target = "tests/test_a.py";
  const baseline = search(cwd), focus = search(cwd, target);
  const expected = { hits: [target], summary: { complete: true, limitReached: false } };
  expect((await baseline(query)).output).toEqual(expected);
  expect((await focus(query)).output).toEqual({ ...expected, summary: { ...expected.summary, verificationTargetIndex: 0 } });
  expect((await search(cwd, target, true, join(cwd, "other"))(query)).output).toEqual(expected);
  expect((await search(cwd, "elsewhere/test_a.py")(query)).output).toEqual(expected);
  expect((await focus({ ...query, includeSummary: false })).output).toEqual([target]);
  expect((await focus({ ...query, mode: "similar", pattern: "test_a.py" })).output).not.toHaveProperty("summary.verificationTargetIndex");
  expect((await focus({ ...query, mode: "fuzzy", pattern: "test_a.py" })).output).not.toHaveProperty("summary.verificationTargetIndex");
  const capped = { pattern: "*.py", includeSummary: true, maxResults: 1 };
  const partial = (await baseline(capped)).output as { hits: string[] };
  expect((await search(cwd, partial.hits[0]!)(capped)).output).toEqual(partial);
  const denied = await search(cwd, target, false)(query);
  expect(denied.status).not.toBe("success");
  expect(denied.output).toBeUndefined();
});

import { newToolCallId } from "@ar/contracts";
import type { ContextPipelineBuildOptions } from "@ar/context";
import { expect, it } from "vitest";
import { createCodingPromptPolicy } from "./coding-prompt-policy.js";
import { READ_CYCLE_FEEDBACK, startsReadCycle } from "./read-cycle-feedback.js";
import { WorkspaceContextPipeline, withWorkspaceContext } from "./workspace-context.js";

type Message = NonNullable<ContextPipelineBuildOptions["messages"]>[number];

function actions(sequence: string, tool = "read_file"): Message[] {
  return [...sequence].flatMap((path, i) => {
    const id = newToolCallId();
    // Correlation IDs can change between rounds, and key order is immaterial.
    const args = i % 2 ? { path, offset: 1 } : { offset: 1, path };
    return [
      { role: "assistant", content: "", toolCalls: [{ id, name: tool, args }] },
      { role: "tool", toolCallId: id, content: JSON.stringify({ content: "fixture:" + path }) },
    ];
  });
}

it.each(["ABC", "ABCD", "ABCDE"])("detects %s twice only at the start of an unchanged cycle", sequence => {
  const history = actions("Z" + sequence.repeat(3));
  const end = 2 + 4 * sequence.length;
  expect(startsReadCycle(history.slice(0, end - 2))).toBe(false);
  expect(startsReadCycle(history.slice(0, end))).toBe(true);
  for (let n = end + 2; n <= history.length; n += 2) {
    expect(startsReadCycle(history.slice(0, n))).toBe(false);
  }
});

it("does not confuse new evidence, changed ranges or unrelated decisions with a stalled scan", () => {
  expect(startsReadCycle(actions("ABCABD"))).toBe(false);
  expect(startsReadCycle(actions("AAAAAAAAAA"))).toBe(false);
  expect(startsReadCycle(actions("ABABABAB"))).toBe(false);
  const history = actions("ABCABC");
  const call = history[10]!.toolCalls![0]!;
  for (const toolCalls of [
    [{ ...call, args: { ...call.args, offset: 2 } }], [{ ...call, name: "grep_search" }], [call, call],
  ]) {
    expect(startsReadCycle([...history.slice(0, 10), { ...history[10]!, toolCalls }, history[11]!])).toBe(false);
  }
  for (const role of ["user", "system"]) {
    expect(startsReadCycle([...history.slice(0, 6), { role, content: "continue" }, ...history.slice(6)])).toBe(false);
  }
  history[11]!.content += "changed";
  expect(startsReadCycle(history)).toBe(false);
  history[11]!.content = history[5]!.content;
  history[11]!.toolCallId = newToolCallId();
  expect(startsReadCycle(history)).toBe(false);
});

it("excludes operations with effects, command polls and unavailable or unbounded results", () => {
  for (const tool of ["exec", "edit_file", "poll_command", "update_plan", "plugin_search"]) {
    expect(startsReadCycle(actions("ABCABC", tool))).toBe(false);
  }
  for (const status of ["", "[failed] disk", "[denied] blocked", "[tool output blocked: injection]", "[artifact: ...]", "x".repeat(32_769)]) {
    const history = actions("ABCABC");
    history[1]!.content = history[7]!.content = status;
    expect(startsReadCycle(history)).toBe(false);
  }
});

it("keeps the v2 baseline stable, isolates simultaneous builds and admits only fixed, priced text with headroom", async () => {
  const base = createCodingPromptPolicy("coding-v2");
  const policy = createCodingPromptPolicy("coding-v2-progress");
  expect(policy).toEqual({ ...base, primary: "[coding-v2-progress] " + base.primary, version: "coding-v2-progress", readCycleFeedback: READ_CYCLE_FEEDBACK });
  const discovery = { async discover() { return []; } };
  const plain = new WorkspaceContextPipeline({ discovery });
  const candidate = new WorkspaceContextPipeline({ discovery, readCycleFeedback: policy.readCycleFeedback });
  const messages = actions("ABCABC");
  messages[1]!.content = messages[7]!.content = "PRIVATE_TOOL_TEXT";
  const budget = { maxTokens: 32_000, reserved: { system: 1500, task: 2000, output: 2000 }, dynamic: 0 };
  const opts = { cwd: "/test", systemPrompt: policy.primary, budget, messages, priorBlocks: [] };
  const [baseline, hinted, normal, tight] = await Promise.all([
    plain.build(opts), candidate.build(opts), candidate.build({ ...opts, messages: actions("ABCDEF") }),
    candidate.build({ ...opts, budget: { ...budget, maxTokens: 6000 } }),
  ]);
  const original = withWorkspaceContext(policy.primary, opts.cwd);
  const oldSession = await candidate.build({ ...opts, systemPrompt: base.primary });
  expect(oldSession.blocks[0]!.content).toBe(withWorkspaceContext(base.primary, opts.cwd));
  expect(baseline.blocks[0]!.content).toBe(original);
  expect(normal.blocks).toEqual(baseline.blocks);
  expect(tight.blocks).toEqual(baseline.blocks);
  expect(hinted.blocks[0]!.content).toBe(original + "\n\n" + READ_CYCLE_FEEDBACK);
  expect(hinted.report.used).toBe(candidate.estimateTextTokens(hinted.blocks[0]!.content));
  expect(hinted.report.used).toBeGreaterThan(baseline.report.used);
  expect(messages).toHaveLength(12);
});

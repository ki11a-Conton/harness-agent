import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { ProcessExecutor } from "./executor.js";

// Drive the two independent ChildProcess handles in either order on every OS.
// The native PID/tree assertions live in windows-cancellation.regressions.test.ts.
const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async original => ({
  ...await original<typeof import("node:child_process")>(), spawn,
}));
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  vi.useRealTimers();
  spawn.mockReset();
});

async function forced(mode: "cancelled" | "timeout") {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  Object.defineProperty(process, "platform", { value: "win32" });
  const target = Object.assign(new EventEmitter(), {
    pid: 1234, stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: null, signalCode: null, kill: vi.fn(),
  });
  const helper = new EventEmitter();
  spawn.mockReturnValueOnce(target).mockReturnValueOnce(helper);
  const abort = new AbortController();
  const events: string[] = [];
  const options = {
    cwd: process.cwd(), timeoutMs: 25, signal: abort.signal,
    onOutput: ({ text }: { text: string }) => events.push(text),
  };
  const executor = new ProcessExecutor();
  const pending = (mode === "cancelled"
    ? executor.runArgv({ ...options, file: process.execPath })
    : executor.run({ ...options, command: "echo test" })
  ).then(result => { events.push(result.status); return result; });
  if (mode === "cancelled") abort.abort();
  else await vi.advanceTimersByTimeAsync(25);
  expect(spawn.mock.calls[1]?.[0]).toBe("taskkill");
  return { target, helper, pending, events };
}

it.each(["cancelled", "timeout"] as const)("Windows %s drains the target after taskkill finishes first", async mode => {
  const { target, helper, pending, events } = await forced(mode);
  const bytes = Buffer.from("尾");
  target.stdout.write(bytes.subarray(0, 1));
  helper.emit("close", 0, null);
  await vi.advanceTimersByTimeAsync(0);
  expect(events).toEqual([]);
  target.emit("exit", 1, null);
  target.stdout.end(bytes.subarray(1));
  target.stderr.end("err");
  await vi.advanceTimersByTimeAsync(0);
  expect(events).toEqual(["尾", "err"]);
  target.emit("close", 1, null);
  await expect(pending).resolves.toMatchObject({ status: mode, exitCode: null, stdout: "尾", stderr: "err" });
  expect(events).toEqual(["尾", "err", mode]);
  expect(vi.getTimerCount()).toBe(0);
});

it("still waits for taskkill when the Windows target closes first", async () => {
  const { target, helper, pending, events } = await forced("cancelled");
  target.emit("close", 1, null);
  await vi.advanceTimersByTimeAsync(0);
  expect(events).toEqual([]);
  helper.emit("close", 0, null);
  await expect(pending).resolves.toMatchObject({ status: "cancelled", exitCode: null });
  expect(vi.getTimerCount()).toBe(0);
});

it("fails closed within the drain bound if taskkill returns but the target never closes", async () => {
  const { target, helper, pending, events } = await forced("cancelled");
  helper.emit("close", 0, null);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(events).toEqual(["error"]);
  await expect(pending).resolves.toMatchObject({ status: "error", cleanupFailed: true, exitCode: null, error: expect.stringContaining("termination") });
  expect(target.stdout.destroyed && target.stderr.destroyed).toBe(true);
  target.emit("close", 1, null);
  expect(events).toEqual(["error"]);
  expect(vi.getTimerCount()).toBe(0);
});

it("does not acknowledge cancellation if the target errors during the drain", async () => {
  const { target, helper, pending, events } = await forced("cancelled");
  helper.emit("close", 0, null);
  await vi.advanceTimersByTimeAsync(0);
  target.emit("error", new Error("target error"));
  await vi.advanceTimersByTimeAsync(0);
  expect(events).toEqual([]);
  target.emit("close", 1, null);
  await expect(pending).resolves.toMatchObject({ status: "error", cleanupFailed: true, error: expect.stringContaining("termination") });
});

it("preserves taskkill failure and the existing direct-child fallback", async () => {
  const { target, helper, pending } = await forced("cancelled");
  helper.emit("close", 1, null);
  expect(target.kill).toHaveBeenCalledWith("SIGKILL");
  target.emit("close", 1, null);
  await expect(pending).resolves.toMatchObject({ status: "error", cleanupFailed: true, error: expect.stringContaining("taskkill exited with code 1") });
});

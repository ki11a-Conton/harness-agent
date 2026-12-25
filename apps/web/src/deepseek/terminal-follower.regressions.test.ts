import { expect, it } from "vitest";
import { TerminalFollower } from "./terminal.js";

it("terminal teardown preserves overflow after draining accepted frames", async () => {
  const follower = new TerminalFollower();
  const accepted = { type: "output", sequence: 1, data: "ready" } as const;
  follower.push(accepted);
  follower.push({ type: "output", sequence: 2, data: "x".repeat(2 * 1024 * 1024) });
  follower.close();
  const frames = follower.read(new AbortController().signal)[Symbol.asyncIterator]();
  expect((await frames.next()).value).toEqual(accepted);
  await expect(frames.next()).rejects.toMatchObject({ code: "terminal/unavailable", message: expect.stringContaining("buffer") });
});

it("terminal teardown wakes a waiting reader once and drops late frames", async () => {
  const follower = new TerminalFollower();
  const frames = follower.read(new AbortController().signal)[Symbol.asyncIterator]();
  const pending = frames.next();
  follower.close();
  follower.push({ type: "output", sequence: 1, data: "late" });
  follower.close();
  expect((await pending).done).toBe(true);
  expect((await frames.next()).done).toBe(true);
});

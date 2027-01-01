import { afterEach, describe, expect, it, vi } from "vitest";
import { ManualTimer, RealTimer, sleep } from "./timer.js";

const maxDelay = 2_147_483_647;
afterEach(() => { vi.useRealTimers(); });

describe("timer deadlines", () => {
  it("uses each callback's own timestamp and reorders newly scheduled work", () => {
    const timer = new ManualTimer();
    const seen: string[] = [];
    const mark = (tag: string) => seen.push(tag + "/" + timer.now());
    timer.schedule(() => {
      mark("first");
      timer.schedule(() => mark("middle"), 4);
    }, 1);
    timer.schedule(() => mark("last"), 10);
    timer.advance(20);
    expect(seen).toEqual(["first/1", "middle/5", "last/10"]);
    expect(timer.now()).toBe(20);
  });

  it("honors a cancellation scheduled between two existing deadlines", () => {
    const timer = new ManualTimer();
    const later = vi.fn(), handle = timer.schedule(later, 15);
    timer.schedule(() => timer.schedule(() => handle.cancel(), 3), 7);
    timer.advance(16);
    expect(later).not.toHaveBeenCalled();
    expect(timer.pendingCount()).toBe(0);
  });

  it("does not rewind time after a nested advance", () => {
    const timer = new ManualTimer();
    timer.schedule(() => timer.advance(20), 3);
    timer.advance(5);
    expect(timer.now()).toBe(23);
  });

  it("does not reduce a long delay to a one millisecond timeout", async () => {
    vi.useFakeTimers();
    const timer = new RealTimer(), fired = vi.fn();
    timer.schedule(fired, maxDelay + 37);
    await vi.advanceTimersByTimeAsync(maxDelay + 36);
    expect(fired).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fired).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels the current timer chunk after rollover", async () => {
    vi.useFakeTimers();
    const abort = new AbortController(), fired = vi.fn();
    const done = sleep(new RealTimer(), maxDelay + 100, abort.signal).then(fired);
    await vi.advanceTimersByTimeAsync(maxDelay + 1);
    expect(fired).not.toHaveBeenCalled();
    abort.abort();
    await done;
    expect(fired).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});

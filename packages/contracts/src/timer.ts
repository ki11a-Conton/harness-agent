/**
 * Q-7 — testable timer / sleeper abstraction.
 *
 * Every timeout/backoff in the runtime goes through the `Timer` interface
 * instead of `setTimeout` / `Date` directly, so tests can inject a `ManualTimer`
 * that drives a *virtual* clock — no real wall-clock waiting, no flaky sleeps.
 *
 * Two implementations share the same interface:
 *   - `RealTimer`   : thin adapter over `setTimeout`/`clearTimeout`, with an
 *                     injectable `now()` so production backoff shares the same
 *                     injected clock the runtime already uses for `deps.now`.
 *   - `ManualTimer` : deterministic virtual clock for tests. `advance(ms)` moves
 *                     time and fires every due callback in scheduling order;
 *                     `tick()` fires callbacks due at the current instant; a
 *                     `sleep()` only resolves once the clock is advanced past it.
 *
 * The async `sleep(timer, ms, signal)` helper is the single sleep primitive:
 * it races the timer against cancellation and never leaks a listener.
 */

/** Opaque handle returned by {@link Timer.schedule}; cancels a pending callback. */
export interface TimerHandle {
  cancel(): void;
}

/** Abstraction over "run this later" — the unit every timeout/backoff uses. */
export interface Timer {
  /** Current time in ms since an arbitrary epoch (matches the injected clock). */
  now(): number;
  /** Run `fn` after `delayMs`. Returns a handle that cancels it before it fires. */
  schedule(fn: () => void, delayMs: number): TimerHandle;
}

/** Production adapter over `setTimeout`/`clearTimeout`. */
export class RealTimer implements Timer {
  private readonly nowFn: () => number;

  constructor(now: () => number = Date.now) {
    this.nowFn = now;
  }

  now(): number {
    return this.nowFn();
  }

  schedule(fn: () => void, delayMs: number): TimerHandle {
    // Node converts delays above the signed 32-bit limit to 1ms. Keep
    // the active chunk cancellable, even after one or more rollovers.
    const maxDelay = 2_147_483_647;
    let remaining = Math.max(0, delayMs);
    let id: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      const chunk = Math.min(maxDelay, remaining);
      remaining -= chunk;
      id = setTimeout(() => {
        id = undefined;
        if (remaining > 0) arm();
        else fn();
      }, chunk);
    };
    arm();
    return { cancel() {
      if (id !== undefined) clearTimeout(id);
      id = undefined;
    } };
  }
}

interface ScheduledCallback {
  id: number;
  at: number;
  fn: () => void;
}

/**
 * Deterministic virtual-clock timer for tests. Nothing fires until you call
 * {@link advance} / {@link tick}; this replaces `await new Promise((r) =>
 * setTimeout(r, X))` with instant, reproducible progress regardless of machine
 * load.
 */
export class ManualTimer implements Timer {
  private clock = 0;
  private nextId = 1;
  private readonly pending = new Map<number, ScheduledCallback>();

  now(): number {
    return this.clock;
  }

  schedule(fn: () => void, delayMs: number): TimerHandle {
    const entry: ScheduledCallback = {
      id: this.nextId++,
      at: this.clock + Math.max(0, delayMs),
      fn,
    };
    this.pending.set(entry.id, entry);
    return {
      cancel: () => {
        this.pending.delete(entry.id);
      },
    };
  }

  /**
   * Advance the clock by `ms` and fire every callback whose deadline lands
   * within `[oldNow, oldNow + ms]`, in deterministic scheduling order
   * (deadline, then schedule id). Callbacks scheduled by a firing callback are
   * also processed when they fall inside the same window.
   */
  advance(ms: number): void {
    const target = this.clock + Math.max(0, ms);
    for (;;) {
      // Re-select after every callback. It may cancel a future deadline
      // or schedule another callback between two already pending entries.
      // Map iteration preserves insertion order when deadlines are tied.
      let next: ScheduledCallback | undefined;
      for (const entry of this.pending.values()) {
        if (entry.at <= target && (!next || entry.at < next.at)) next = entry;
      }
      if (!next) break;
      this.pending.delete(next.id);
      this.clock = Math.max(this.clock, next.at);
      next.fn();
    }
    this.clock = Math.max(this.clock, target);
  }

  /** Fire callbacks due at the current instant (a zero-duration advance). */
  tick(): void {
    this.advance(0);
  }

  /** Number of still-pending, non-cancelled callbacks (for leak assertions). */
  pendingCount(): number {
    return this.pending.size;
  }
}

/**
 * The single sleep primitive. Resolves after `delayMs` on the injected timer,
 * or immediately when the signal is already cached, or as soon as it aborts.
 * Never keeps the process alive on its own and always detaches the abort
 * listener when the timer wins the race.
 */
export async function sleep(
  timer: Timer,
  delayMs: number,
  signal?: AbortSignal,
): Promise<void> {
  if (delayMs <= 0 || signal?.aborted) return;
  let timerHandle: TimerHandle | undefined;
  let removeAbort: (() => void) | undefined;
  try {
    await new Promise<void>((resolve) => {
      timerHandle = timer.schedule(resolve, delayMs);
      if (signal !== undefined) {
        const onAbort = () => {
          timerHandle?.cancel();
          resolve();
        };
        signal.addEventListener("abort", onAbort, { once: true });
        removeAbort = () => signal.removeEventListener("abort", onAbort);
      }
    });
  } finally {
    removeAbort?.();
  }
}
/**
 * Waits for a test that moves a fake clock (`jest.useFakeTimers()`). Bun's
 * fake timers also fake `Date`, `performance.now()` and `Bun.nanoseconds()`.
 *
 * A real clock moves while a request waits; a fake one moves only when the
 * test moves it. A request can wait on a short timer that a real clock fires
 * at once: postgres.js opens a pool connection from a `setTimeout` (0 ms, or
 * its 5–10 ms backoff after a close), and an idle connection closes when the
 * test moves the clock past its idle timeout. The request then never reaches
 * the call the test waits for, and the test hangs until its own timeout.
 *
 * So a wait moves the clock 1 ms every {@link TURNS_PER_MS} turns of the event
 * loop, at most {@link MAX_MOVE_MS} in one wait: well below the seconds that
 * these tests measure (a deadline of 25 s, call timeouts of 20 s and more).
 */
import { jest } from 'bun:test';

/** Turns of the event loop per millisecond the clock moves. */
const TURNS_PER_MS = 64;
/** The most one wait moves the clock. */
const MAX_MOVE_MS = 1_000;

/** Yields an immediate at a time until `done()` holds; the fake clock moves as described above. */
export async function untilOnFakeClock(done: () => boolean): Promise<void> {
  for (let turn = 1, moved = 0; !done(); turn++) {
    if (turn % TURNS_PER_MS === 0 && moved < MAX_MOVE_MS) {
      jest.advanceTimersByTime(1);
      moved++;
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** `promise` once it settled, waited for as {@link untilOnFakeClock} waits. */
export async function settledOnFakeClock<T>(promise: Promise<T>): Promise<T> {
  let settled = false;
  const mark = () => {
    settled = true;
  };
  promise.then(mark, mark);
  await untilOnFakeClock(() => settled);
  return promise;
}

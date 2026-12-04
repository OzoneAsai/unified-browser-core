import assert from "node:assert/strict";
import {
  WorkspaceContinuityScheduler, type ContinuityClock, DEFAULT_CONTINUITY_POLICY,
} from "../src/core/workspace-continuity-scheduler";

class FakeClock implements ContinuityClock {
  nowMs = 0;
  nextId = 0;
  timers = new Map<number, { due: number; period?: number; fn: () => void }>();
  now() { return this.nowMs; }
  setTimeout(fn: () => void, delay: number) {
    const id = ++this.nextId;
    this.timers.set(id, { due: this.nowMs + delay, fn });
    return id;
  }
  setInterval(fn: () => void, period: number) {
    const id = ++this.nextId;
    this.timers.set(id, { due: this.nowMs + period, period, fn });
    return id;
  }
  clearTimeout(id: number) { this.timers.delete(id); }
  clearInterval(id: number) { this.timers.delete(id); }
  advance(ms: number) {
    const until = this.nowMs + ms;
    let steps = 0;
    while (true) {
      const pending = [...this.timers.entries()]
        .filter(([, timer]) => timer.due <= until)
        .sort((a, b) => a[1].due - b[1].due || a[0] - b[0])[0];
      if (!pending) break;
      if (++steps > 10_000) throw Error("Infinite timer loop");
      const [id, timer] = pending;
      this.nowMs = timer.due;
      if (timer.period) {
        this.timers.set(id, { ...timer, due: timer.due + timer.period });
      } else this.timers.delete(id);
      timer.fn();
    }
    this.nowMs = until;
  }
}
const flushMicrotasks = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};
const clock = new FakeClock();
const captures: number[] = [];
const saver = new WorkspaceContinuityScheduler(clock,
  async () => { captures.push(clock.now()); });
saver.start();
saver.start();
clock.advance(5_999);
await flushMicrotasks();
assert.deepEqual(captures, []);
clock.advance(1);
await flushMicrotasks();
assert.deepEqual(captures, [6_000], "First safety snapshot should be silent");
saver.changed();
clock.advance(7_999);
await flushMicrotasks();
assert.equal(captures.length, 1);
clock.advance(1);
await flushMicrotasks();
assert.equal(captures.length, 2);
clock.advance(45_000);
await flushMicrotasks();
assert.ok(captures.length >= 3, "Heartbeat captures fields without workspace events");
saver.stop();
const previous = captures.length;
clock.advance(3600_000);
assert.equal(captures.length, previous, "Stop cancels heartbeat and delayed work");
assert.equal(clock.timers.size, 0);

const continuous = new FakeClock();
const continuouslyCapturing: number[] = [];
const continuousSaver = new WorkspaceContinuityScheduler(continuous,
  async () => { continuouslyCapturing.push(continuous.now()); });
continuousSaver.start();
continuous.advance(DEFAULT_CONTINUITY_POLICY.initialDelayMs);
await flushMicrotasks();
continuouslyCapturing.length = 0;
for (let i = 0; i < 33; i++) {
  continuousSaver.changed();
  continuous.advance(1_000);
  await flushMicrotasks();
}
assert.deepEqual(continuouslyCapturing, [36_000],
  "Autosave has 30-second hard deadline even while the user continuously types");
continuousSaver.stop();

const inFlight = new FakeClock();
let finishCapture: (() => void) | undefined;
let runs = 0;
const inFlightSaver = new WorkspaceContinuityScheduler(inFlight,
  async () => {
    runs++;
    await new Promise<void>((resolve) => { finishCapture = resolve; });
  }, { debounceMs: 5, maximumDelayMs: 12, watchdogMs: 50, initialDelayMs: 1 });
inFlightSaver.start();
inFlight.advance(1);
assert.equal(runs, 1);
inFlightSaver.changed();
inFlight.advance(6);
assert.equal(runs, 1, "Only one writer is active at a time");
finishCapture!();
await flushMicrotasks();
inFlight.advance(5);
assert.equal(runs, 2, "A mutation during a write is never lost");
inFlightSaver.stop();
finishCapture!();
await flushMicrotasks();

const errors: string[] = [];
const failedClock = new FakeClock();
let calls = 0;
const retryable = new WorkspaceContinuityScheduler(
  failedClock, async () => {
    if (++calls === 1) throw Error("Temporary disk failure");
  }, { debounceMs: 4, maximumDelayMs: 15, watchdogMs: 25, initialDelayMs: 2 },
  (error) => { errors.push((error as Error).message); },
);
retryable.start();
failedClock.advance(2);
await flushMicrotasks();
assert.deepEqual(errors, ["Temporary disk failure"]);
failedClock.advance(25);
await flushMicrotasks();
assert.equal(calls, 2, "Saving recovers silently on the next watchdog");
retryable.stop();
console.log("Silent workspace continuity: debounce, no-starvation, watchdog, retry and single-flight passed");

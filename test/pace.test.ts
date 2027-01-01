// The button for restless fingers: every press is welcome, but only few of them reach the cloud.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { Pace } from "../src/plugin/pace.ts";

(globalThis as any).window = globalThis;

function setUp(c: TestContext) {
  c.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_800_000_000_000 });
  const start = Date.now();
  const runs: number[] = [];
  const pace = new Pace(() => runs.push((Date.now() - start) / 1000));
  /** Presses ten times a second. */
  const hammer = (seconds: number) => {
    for (let i = 0; i < seconds * 10; i++) {
      pace.press();
      c.mock.timers.tick(100);
    }
  };
  // In small steps: within a single one, the stand-in clock already shows its end.
  const pass = (seconds: number) => {
    for (let i = 0; i < seconds * 10; i++) c.mock.timers.tick(100);
  };
  return { pace, runs, hammer, pass };
}

test("one press counts at once", (c) => {
  const { pace, runs } = setUp(c);
  assert.equal(pace.press(), true);
  assert.deepEqual(runs, [0]);
});

test("600 presses in a minute make 5 syncs, with doubling pauses", (c) => {
  const { runs, hammer } = setUp(c);
  hammer(60);
  assert.deepEqual(runs, [0, 2, 6, 14, 30]);
});

test("36,000 presses in an hour make one sync a minute, like the automatic one", (c) => {
  const { runs, hammer } = setUp(c);
  hammer(3600);
  assert.deepEqual(runs.slice(0, 8), [0, 2, 6, 14, 30, 62, 122, 182]);
  assert.ok(runs.length <= 65, String(runs.length));
});

test("the last press is not lost, and after it there is silence", (c) => {
  const { pace, runs, pass } = setUp(c);
  pace.press();
  pass(1);
  assert.equal(pace.press(), false);
  pass(600);
  assert.deepEqual(runs, [0, 2]);
});

test("after a quiet minute it starts from the beginning", (c) => {
  const { pace, runs, hammer, pass } = setUp(c);
  hammer(60);
  pass(65);
  const before = runs.length;
  assert.equal(pace.press(), true);
  pass(2);
  assert.equal(pace.press(), true, "the pause is two seconds again");
  assert.equal(runs.length, before + 2);
});

test("something new does not have to wait", (c) => {
  const { pace, runs, hammer } = setUp(c);
  hammer(20);
  assert.deepEqual(runs, [0, 2, 6, 14]);
  pace.reset(); // a press was waiting
  assert.deepEqual(runs, [0, 2, 6, 14, 20]);
  pace.reset(); // none was
  assert.equal(runs.length, 5);
  assert.equal(pace.press(), true);
});

test("a clock that was set back does not block the button", (c) => {
  const { pace, runs, pass } = setUp(c);
  pace.press();
  c.mock.timers.setTime(Date.now() - 24 * 3600_000);
  pace.press();
  pass(2);
  assert.equal(runs.length, 2);
});

test("nothing happens any more after it was stopped", (c) => {
  const { pace, runs, pass } = setUp(c);
  pace.press();
  pace.press();
  pace.stop();
  pass(600);
  assert.deepEqual(runs, [0]);
});

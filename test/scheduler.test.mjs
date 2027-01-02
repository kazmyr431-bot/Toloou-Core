import test from "node:test";
import assert from "node:assert/strict";
import { TaskScheduler } from "../src/scheduler.mjs";

test("runs one-shot tasks only when due and completes them", async () => {
  let now = 100;
  let calls = 0;
  const scheduler = new TaskScheduler({ now: () => now });
  scheduler.scheduleOnce({ id: "later", runAt: 200, run: () => { calls += 1; } });
  assert.deepEqual(await scheduler.tick(), []);
  now = 200;
  const result = await scheduler.tick();
  assert.equal(calls, 1);
  assert.equal(result[0].state, "completed");
  await scheduler.tick();
  assert.equal(calls, 1);
});

test("supports interval tasks, pause, resume and cancel", async () => {
  let now = 10;
  let calls = 0;
  const scheduler = new TaskScheduler({ now: () => now });
  scheduler.scheduleInterval({ id: "pulse", intervalMs: 10, startAt: 10, run: () => { calls += 1; } });
  assert.equal(scheduler.pause("pulse"), true);
  assert.deepEqual(await scheduler.tick(), []);
  assert.equal(scheduler.resume("pulse"), true);
  await scheduler.tick();
  now = 20;
  await scheduler.tick();
  assert.equal(calls, 2);
  assert.equal(scheduler.cancel("pulse"), true);
  now = 100;
  await scheduler.tick();
  assert.equal(calls, 2);
});

test("records task failures without stopping other due tasks", async () => {
  const scheduler = new TaskScheduler({ now: () => 50 });
  scheduler.scheduleOnce({ id: "bad", runAt: 50, run: () => { throw new Error("boom"); } });
  scheduler.scheduleOnce({ id: "good", runAt: 50, run: () => {} });
  const results = await scheduler.tick();
  assert.deepEqual(results.map(item => item.state), ["failed", "completed"]);
  assert.equal(scheduler.getStatus("bad").lastError, "boom");
});

test("rejects invalid and duplicate task registrations", () => {
  const scheduler = new TaskScheduler();
  assert.throws(() => scheduler.scheduleInterval({ id: "x", intervalMs: 0, run() {} }), /intervalMs/);
  scheduler.scheduleOnce({ id: "x", runAt: 1, run() {} });
  assert.throws(() => scheduler.scheduleOnce({ id: "x", runAt: 2, run() {} }), /already exists/);
});

test("starts and stops its background tick loop idempotently", () => {
  const scheduler = new TaskScheduler();
  assert.equal(scheduler.isRunning, false);
  assert.equal(scheduler.start({ intervalMs: 25 }), true);
  assert.equal(scheduler.isRunning, true);
  assert.equal(scheduler.start({ intervalMs: 25 }), false);
  assert.equal(scheduler.stop(), true);
  assert.equal(scheduler.isRunning, false);
  assert.equal(scheduler.stop(), false);
});

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TaskScheduler } from "../src/scheduler.mjs";
import { PersistentTaskStore } from "../src/scheduler-store.mjs";

test("runs one-shot tasks only when due and completes them", async () => {
  let now = 100;
  let calls = 0;
  const scheduler = new TaskScheduler({ now: () => now });
  await scheduler.scheduleOnce({ id: "later", runAt: 200, run: () => { calls += 1; } });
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
  await scheduler.scheduleInterval({ id: "pulse", intervalMs: 10, startAt: 10, run: () => { calls += 1; } });
  assert.equal(await scheduler.pause("pulse"), true);
  assert.deepEqual(await scheduler.tick(), []);
  assert.equal(await scheduler.resume("pulse"), true);
  await scheduler.tick();
  now = 20;
  await scheduler.tick();
  assert.equal(calls, 2);
  assert.equal(await scheduler.cancel("pulse"), true);
  now = 100;
  await scheduler.tick();
  assert.equal(calls, 2);
});

test("records task failures without stopping other due tasks", async () => {
  const scheduler = new TaskScheduler({ now: () => 50 });
  await scheduler.scheduleOnce({ id: "bad", runAt: 50, run: () => { throw new Error("boom"); } });
  await scheduler.scheduleOnce({ id: "good", runAt: 50, run: () => {} });
  const results = await scheduler.tick();
  assert.deepEqual(results.map(item => item.state), ["failed", "completed"]);
  assert.equal(scheduler.getStatus("bad").lastError, "boom");
});

test("rejects invalid and duplicate task registrations", async () => {
  const scheduler = new TaskScheduler();
  await assert.rejects(() => scheduler.scheduleInterval({ id: "x", intervalMs: 0, run() {} }), /intervalMs/);
  await scheduler.scheduleOnce({ id: "x", runAt: 1, run() {} });
  await assert.rejects(() => scheduler.scheduleOnce({ id: "x", runAt: 2, run() {} }), /already exists/);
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

test("restores persistent named tasks after constructing a new scheduler", async () => {
  const directory = await mkdtemp(join(tmpdir(), "toloou-scheduler-"));
  try {
    const store = new PersistentTaskStore(join(directory, "schedules.json"));
    let now = 100;
    let calls = 0;
    const first = new TaskScheduler({ now: () => now, store });
    first.registerHandler("send-notice", async ({ payload }) => { calls += payload.count; });
    await first.initialize();
    await first.scheduleOnce({ id: "notice", runAt: 200, handler: "send-notice", payload: { count: 3 } });

    const second = new TaskScheduler({ now: () => now, store: new PersistentTaskStore(join(directory, "schedules.json")) });
    second.registerHandler("send-notice", async ({ payload }) => { calls += payload.count; });
    await second.initialize();
    assert.equal(second.getStatus("notice").state, "scheduled");
    now = 200;
    const result = await second.tick();
    assert.equal(calls, 3);
    assert.equal(result[0].state, "completed");

    const third = new TaskScheduler({ store: new PersistentTaskStore(join(directory, "schedules.json")) });
    third.registerHandler("send-notice", () => {});
    await third.initialize();
    assert.equal(third.getStatus("notice").state, "completed");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("restores an interrupted running task as scheduled", async () => {
  const directory = await mkdtemp(join(tmpdir(), "toloou-scheduler-"));
  try {
    const store = new PersistentTaskStore(join(directory, "schedules.json"));
    await store.save([{ id: "interrupted", dueAt: 1, intervalMs: null, handler: "work", payload: null, state: "running" }]);
    const scheduler = new TaskScheduler({ store });
    scheduler.registerHandler("work", () => {});
    await scheduler.initialize();
    assert.equal(scheduler.getStatus("interrupted").state, "scheduled");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("persistent tasks require a registered handler", async () => {
  const scheduler = new TaskScheduler({ store: { load: async () => [], save: async () => {} } });
  await scheduler.initialize();
  await assert.rejects(() => scheduler.scheduleOnce({ id: "missing", runAt: 1, handler: "absent" }), /Unknown task handler/);
});

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TaskScheduler } from "../src/scheduler.mjs";
import { PersistentTaskStore } from "../src/scheduler-store.mjs";

test("runs due tasks with a bounded worker pool", async () => {
  const scheduler = new TaskScheduler({ now: () => 100, maxConcurrentTasks: 2 });
  let active = 0;
  let peak = 0;
  let completed = 0;
  const run = async () => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise(resolve => setTimeout(resolve, 10));
    active -= 1;
    completed += 1;
  };
  for (let index = 0; index < 5; index += 1) {
    await scheduler.scheduleOnce({ id: `worker-${index}`, runAt: 100, run });
  }
  const results = await scheduler.tick();
  assert.equal(results.length, 5);
  assert.equal(completed, 5);
  assert.equal(peak, 2);
  assert.ok(results.every(item => item.state === "completed"));
});

test("rejects an invalid worker pool size", () => {
  assert.throws(() => new TaskScheduler({ maxConcurrentTasks: 0 }), /maxConcurrentTasks/);
  assert.throws(() => new TaskScheduler({ maxConcurrentTasks: 1.5 }), /maxConcurrentTasks/);
});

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
  assert.deepEqual(results.map(item => item.state), ["dead-letter", "completed"]);
  assert.equal(scheduler.getStatus("bad").lastError, "boom");
});

test("rejects invalid and duplicate task registrations", async () => {
  const scheduler = new TaskScheduler();
  await assert.rejects(() => scheduler.scheduleInterval({ id: "x", intervalMs: 0, run() {} }), /intervalMs/);
  await scheduler.scheduleOnce({ id: "x", runAt: 1, run() {} });
  await assert.rejects(() => scheduler.scheduleOnce({ id: "x", runAt: 2, run() {} }), /already exists/);
});

test("pauses and resumes all scheduled tasks while preserving due times", async () => {
  let now = 100;
  const scheduler = new TaskScheduler({ now: () => now });
  let calls = 0;
  await scheduler.scheduleOnce({ id: "bulk-a", runAt: 100, run: () => { calls += 1; } });
  await scheduler.scheduleOnce({ id: "bulk-b", runAt: 200, run: () => { calls += 1; } });
  await scheduler.scheduleOnce({ id: "bulk-c", runAt: 300, run: () => { calls += 1; } });
  assert.equal(await scheduler.pause("bulk-c"), true);
  assert.equal(await scheduler.pauseAll(), 2);
  assert.equal(await scheduler.pauseAll(), 0);
  assert.deepEqual(await scheduler.tick(), []);
  assert.equal(await scheduler.resumeAll(), 3);
  assert.equal(await scheduler.resumeAll(), 0);
  assert.equal(scheduler.getStatus("bulk-a").dueAt, 100);
  assert.equal(scheduler.getStatus("bulk-b").dueAt, 200);
  assert.equal(scheduler.getStatus("bulk-c").dueAt, 300);
  await scheduler.tick();
  assert.equal(calls, 1);
  now = 200;
  await scheduler.tick();
  assert.equal(calls, 2);
});

test("persists bulk pause and resume state for named tasks", async () => {
  const directory = await mkdtemp(join(tmpdir(), "toloou-scheduler-"));
  try {
    const path = join(directory, "schedules.json");
    const first = new TaskScheduler({ store: new PersistentTaskStore(path) });
    first.registerHandler("work", () => {});
    await first.initialize();
    await first.scheduleOnce({ id: "bulk-persist", runAt: Date.now() + 60_000, handler: "work" });
    assert.equal(await first.pauseAll(), 1);
    const second = new TaskScheduler({ store: new PersistentTaskStore(path) });
    second.registerHandler("work", () => {});
    await second.initialize();
    assert.equal(second.getStatus("bulk-persist").state, "paused");
    assert.equal(await second.resumeAll(), 1);
    const third = new TaskScheduler({ store: new PersistentTaskStore(path) });
    third.registerHandler("work", () => {});
    await third.initialize();
    assert.equal(third.getStatus("bulk-persist").state, "scheduled");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("scheduler-wide pause blocks new tasks and survives restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "toloou-scheduler-"));
  try {
    const path = join(directory, "schedules.json");
    const first = new TaskScheduler({ now: () => 100, store: new PersistentTaskStore(path) });
    first.registerHandler("work", () => {});
    await first.initialize();
    assert.equal(await first.pauseAll(), 0);
    assert.equal(first.isPaused, true);
    await first.scheduleOnce({ id: "created-during-pause", runAt: 100, handler: "work" });
    assert.equal(first.getStatus("created-during-pause").state, "paused");
    assert.deepEqual(await first.tick(), []);

    const second = new TaskScheduler({ now: () => 100, store: new PersistentTaskStore(path) });
    second.registerHandler("work", () => {});
    await second.initialize();
    assert.equal(second.isPaused, true);
    assert.equal(second.getStatus("created-during-pause").state, "paused");
    assert.deepEqual(await second.tick(), []);
    assert.equal(await second.resumeAll(), 1);
    assert.equal(second.isPaused, false);
    assert.equal((await second.tick())[0].state, "completed");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("cancels a running task through its AbortSignal without retrying it", async () => {
  const scheduler = new TaskScheduler({ now: () => 100 });
  let started;
  const didStart = new Promise(resolve => { started = resolve; });
  await scheduler.scheduleOnce({
    id: "cancel-running",
    run: ({ signal }) => new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      started();
    }),
    runAt: 100,
    maxRetries: 3
  });
  const tick = scheduler.tick();
  await didStart;
  assert.equal(await scheduler.cancel("cancel-running"), true);
  const [result] = await tick;
  assert.equal(result.state, "cancelled");
  assert.equal(result.attempts, 1);
  assert.equal(await scheduler.cancel("cancel-running"), false);
});

test("recovers a persisted cancellation request as cancelled", async () => {
  const directory = await mkdtemp(join(tmpdir(), "toloou-scheduler-"));
  try {
    const store = new PersistentTaskStore(join(directory, "schedules.json"));
    await store.save([{ id: "cancel-on-restart", dueAt: 1, intervalMs: null, handler: "work",
      payload: null, state: "cancelling", attempts: 1, maxRetries: 2 }]);
    const scheduler = new TaskScheduler({ store });
    scheduler.registerHandler("work", () => { throw new Error("must not run"); });
    await scheduler.initialize();
    assert.equal(scheduler.getStatus("cancel-on-restart").state, "cancelled");
    assert.deepEqual(await scheduler.tick(), []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("graceful shutdown stops the loop and drains the active tick", async () => {
  const scheduler = new TaskScheduler({ now: () => 100 });
  let finish;
  let completed = false;
  await scheduler.scheduleOnce({
    id: "in-flight",
    runAt: 100,
    run: () => new Promise(resolve => { finish = () => { completed = true; resolve(); }; })
  });
  const tick = scheduler.tick();
  await new Promise(resolve => setImmediate(resolve));
  let shutdownFinished = false;
  const shutdown = scheduler.shutdown().then(() => { shutdownFinished = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(shutdownFinished, false);
  assert.equal(scheduler.isRunning, false);
  finish();
  await Promise.all([tick, shutdown]);
  assert.equal(completed, true);
  await assert.rejects(() => scheduler.tick(), /shut down/);
  assert.throws(() => scheduler.start(), /shut down/);
  assert.equal(await scheduler.shutdown(), true);
});

test("shutdown without draining does not wait for active handlers", async () => {
  const scheduler = new TaskScheduler({ now: () => 100 });
  let finish;
  await scheduler.scheduleOnce({
    id: "background",
    runAt: 100,
    run: () => new Promise(resolve => { finish = resolve; })
  });
  const tick = scheduler.tick();
  await new Promise(resolve => setImmediate(resolve));
  await scheduler.shutdown({ drain: false });
  assert.equal(scheduler.isRunning, false);
  finish();
  await tick;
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

test("recovers interrupted executions with bounded retry and durable attempt accounting", async () => {
  const directory = await mkdtemp(join(tmpdir(), "toloou-scheduler-"));
  try {
    const path = join(directory, "schedules.json");
    const store = new PersistentTaskStore(path);
    await store.save([
      { id: "retry-interrupted", dueAt: 1, intervalMs: null, handler: "work", payload: null,
        state: "running", attempts: 1, maxRetries: 1, retryDelayMs: 20, backoffMultiplier: 2, maxRetryDelayMs: 60 },
      { id: "exhausted-interrupted", dueAt: 1, intervalMs: null, handler: "work", payload: null,
        state: "running", attempts: 2, maxRetries: 1, retryDelayMs: 20, backoffMultiplier: 2, maxRetryDelayMs: 60 }
    ]);
    let now = 500;
    const scheduler = new TaskScheduler({ now: () => now, store });
    scheduler.registerHandler("work", () => {});
    await scheduler.initialize();
    const retrying = scheduler.getStatus("retry-interrupted");
    assert.equal(retrying.state, "scheduled");
    assert.equal(retrying.attempts, 1);
    assert.equal(retrying.dueAt, 520);
    assert.match(retrying.lastError, /interrupted execution/);
    const exhausted = scheduler.getStatus("exhausted-interrupted");
    assert.equal(exhausted.state, "dead-letter");
    assert.equal(exhausted.attempts, 2);
    assert.match(exhausted.lastError, /interrupted execution/);
    const persisted = await store.load();
    assert.equal(persisted.find(item => item.id === "retry-interrupted").state, "scheduled");
    assert.equal(persisted.find(item => item.id === "exhausted-interrupted").state, "dead-letter");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("persistent tasks require a registered handler", async () => {
  const scheduler = new TaskScheduler({ store: { load: async () => [], save: async () => {} } });
  await scheduler.initialize();
  await assert.rejects(() => scheduler.scheduleOnce({ id: "missing", runAt: 1, handler: "absent" }), /Unknown task handler/);
});


test("retries failed tasks with exponential backoff and then completes", async () => {
  let now = 100;
  let calls = 0;
  const scheduler = new TaskScheduler({ now: () => now });
  await scheduler.scheduleOnce({ id: "retry", runAt: 100, maxRetries: 2, retryDelayMs: 10, backoffMultiplier: 2, maxRetryDelayMs: 15,
    run: () => { calls += 1; if (calls < 3) throw new Error("temporary"); } });
  let [status] = await scheduler.tick();
  assert.equal(status.state, "scheduled");
  assert.equal(status.dueAt, 110);
  assert.equal(status.attempts, 1);
  now = 110;
  [status] = await scheduler.tick();
  assert.equal(status.dueAt, 125);
  assert.equal(status.attempts, 2);
  now = 125;
  [status] = await scheduler.tick();
  assert.equal(status.state, "completed");
  assert.equal(status.attempts, 3);
});

test("moves exhausted tasks to dead-letter and supports manual retry", async () => {
  let now = 10;
  let calls = 0;
  const scheduler = new TaskScheduler({ now: () => now });
  await scheduler.scheduleOnce({ id: "poison", runAt: 10, maxRetries: 1, retryDelayMs: 5, run: () => { calls += 1; throw new Error("still broken"); } });
  let [status] = await scheduler.tick();
  assert.equal(status.state, "scheduled");
  now = 15;
  [status] = await scheduler.tick();
  assert.equal(status.state, "dead-letter");
  assert.equal(scheduler.getDeadLetters().length, 1);
  assert.equal(await scheduler.retry("poison"), true);
  assert.equal(scheduler.getStatus("poison").state, "scheduled");
  assert.equal(scheduler.getStatus("poison").attempts, 0);
  now = 15;
  [status] = await scheduler.tick();
  assert.equal(status.state, "scheduled");
  assert.equal(calls, 3);
});

test("persists retry policy, attempts and dead-letter state across restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "toloou-scheduler-"));
  try {
    const path = join(directory, "schedules.json");
    let now = 20;
    const first = new TaskScheduler({ now: () => now, store: new PersistentTaskStore(path) });
    first.registerHandler("flaky", () => { throw new Error("offline"); });
    await first.initialize();
    await first.scheduleOnce({ id: "durable-retry", runAt: 20, handler: "flaky", maxRetries: 0, retryDelayMs: 7 });
    await first.tick();
    const second = new TaskScheduler({ now: () => now, store: new PersistentTaskStore(path) });
    second.registerHandler("flaky", () => {});
    await second.initialize();
    const restored = second.getStatus("durable-retry");
    assert.equal(restored.state, "dead-letter");
    assert.equal(restored.attempts, 1);
    assert.equal(restored.retryDelayMs, 7);
    assert.equal(restored.lastError, "offline");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("rejects malformed retry policy", async () => {
  const scheduler = new TaskScheduler();
  await assert.rejects(() => scheduler.scheduleOnce({ runAt: 1, run() {}, maxRetries: -1 }), /maxRetries/);
  await assert.rejects(() => scheduler.scheduleOnce({ runAt: 1, run() {}, retryDelayMs: -1 }), /retryDelayMs/);
  await assert.rejects(() => scheduler.scheduleOnce({ runAt: 1, run() {}, backoffMultiplier: 0.5 }), /backoffMultiplier/);
  await assert.rejects(() => scheduler.scheduleOnce({ runAt: 1, run() {}, retryDelayMs: 20, maxRetryDelayMs: 10 }), /maxRetryDelayMs/);
});


test("times out a hung task, aborts its signal and continues the tick", async () => {
  const scheduler = new TaskScheduler({ now: () => 75 });
  let signal;
  await scheduler.scheduleOnce({
    id: "hung", runAt: 75, executionTimeoutMs: 10, maxRetries: 0,
    run: ({ signal: taskSignal }) => {
      signal = taskSignal;
      return new Promise(() => {});
    }
  });
  await scheduler.scheduleOnce({ id: "after-hung", runAt: 75, run: () => {} });
  const results = await scheduler.tick();
  assert.equal(signal.aborted, true);
  assert.match(signal.reason.message, /timed out/);
  assert.equal(results.find(item => item.id === "hung").state, "dead-letter");
  assert.match(results.find(item => item.id === "hung").lastError, /timed out after 10 ms/);
  assert.equal(results.find(item => item.id === "after-hung").state, "completed");
});

test("persists execution timeout settings and rejects invalid timeout values", async () => {
  const directory = await mkdtemp(join(tmpdir(), "toloou-scheduler-"));
  try {
    const path = join(directory, "schedules.json");
    const first = new TaskScheduler({ store: new PersistentTaskStore(path) });
    first.registerHandler("bounded", () => {});
    await first.initialize();
    await first.scheduleOnce({ id: "bounded-task", runAt: Date.now() + 60_000, handler: "bounded", executionTimeoutMs: 250 });
    const second = new TaskScheduler({ store: new PersistentTaskStore(path) });
    second.registerHandler("bounded", () => {});
    await second.initialize();
    assert.equal(second.getStatus("bounded-task").executionTimeoutMs, 250);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
  const scheduler = new TaskScheduler();
  await assert.rejects(() => scheduler.scheduleOnce({ runAt: 1, run() {}, executionTimeoutMs: -1 }), /executionTimeoutMs/);
});

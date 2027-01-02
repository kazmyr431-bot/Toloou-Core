import test from "node:test";
import assert from "node:assert/strict";
import { ComponentWatchdog } from "../src/watchdog.mjs";

test("registers components and reports fresh heartbeats as healthy", () => {
  let now = 1_800_000_000_000;
  const watchdog = new ComponentWatchdog({ timeoutMs: 1_000, now: () => now });
  watchdog.register("worker-a");
  assert.deepEqual(watchdog.inspect().map(({ id, state, ageMs }) => ({ id, state, ageMs })), [
    { id: "worker-a", state: "healthy", ageMs: 0 }
  ]);
  now += 1_000;
  assert.equal(watchdog.inspect()[0].state, "healthy");
});

test("marks a component stale after its heartbeat deadline", () => {
  let now = 10_000;
  const watchdog = new ComponentWatchdog({ timeoutMs: 500, now: () => now });
  watchdog.register("worker-a");
  now += 501;
  assert.equal(watchdog.inspect()[0].state, "stale");
});

test("a heartbeat restores a stale component to healthy", () => {
  let now = 10_000;
  const watchdog = new ComponentWatchdog({ timeoutMs: 500, now: () => now });
  watchdog.register("worker-a");
  now += 501;
  assert.equal(watchdog.inspect()[0].state, "stale");
  assert.equal(watchdog.heartbeat("worker-a"), true);
  assert.equal(watchdog.inspect()[0].state, "healthy");
});

test("handles unknown ids and unregistering", () => {
  const watchdog = new ComponentWatchdog();
  assert.equal(watchdog.heartbeat("missing"), false);
  assert.equal(watchdog.unregister("missing"), false);
  watchdog.register("worker-a");
  assert.equal(watchdog.unregister("worker-a"), true);
  assert.deepEqual(watchdog.inspect(), []);
});

test("rejects invalid configuration and duplicate or empty ids", () => {
  assert.throws(() => new ComponentWatchdog({ timeoutMs: 0 }), /timeoutMs/);
  const watchdog = new ComponentWatchdog();
  assert.throws(() => watchdog.register(""), /non-empty/);
  watchdog.register("worker-a");
  assert.throws(() => watchdog.register("worker-a"), /already registered/);
});

test("reports watchdog subsystem diagnostics without conflating stale workers", () => {
  let now = 10_000;
  const watchdog = new ComponentWatchdog({ timeoutMs: 500, now: () => now });
  watchdog.register("worker-a");
  watchdog.register("worker-b");
  now += 501;
  const status = watchdog.getStatus();
  assert.deepEqual(status, {
    id: "component-watchdog",
    status: "healthy",
    score: 100,
    timeoutMs: 500,
    componentCount: 2,
    staleCount: 2,
    checkedAt: new Date(now).toISOString()
  });
});

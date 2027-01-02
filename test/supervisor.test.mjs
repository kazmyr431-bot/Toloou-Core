import test from "node:test";
import assert from "node:assert/strict";
import { ComponentSupervisor } from "../src/supervisor.mjs";

function component(overrides = {}) {
  const calls = [];
  return {
    calls,
    spec: {
      id: "worker",
      start: async () => { calls.push("start"); },
      stop: async () => { calls.push("stop"); },
      healthCheck: async () => true,
      ...overrides
    }
  };
}

test("registers, starts and stops a component", async () => {
  const item = component();
  const supervisor = new ComponentSupervisor();
  supervisor.register(item.spec);
  assert.equal((await supervisor.start("worker")).state, "running");
  assert.equal((await supervisor.stop("worker")).state, "stopped");
  assert.deepEqual(item.calls, ["start", "stop"]);
});

test("serializes concurrent start requests", async () => {
  const item = component();
  const supervisor = new ComponentSupervisor();
  supervisor.register(item.spec);
  await Promise.all([supervisor.start("worker"), supervisor.start("worker")]);
  assert.deepEqual(item.calls, ["start"]);
});

test("records start failures", async () => {
  const supervisor = new ComponentSupervisor();
  supervisor.register({ id: "broken", start: async () => { throw new Error("boom"); }, stop: async () => {} });
  await assert.rejects(supervisor.start("broken"), /boom/);
  assert.equal(supervisor.getStatus("broken").state, "failed");
  assert.equal(supervisor.getStatus("broken").lastError, "boom");
});

test("restarts an unhealthy component within its configured limit", async () => {
  const item = component({ healthCheck: async () => false, restartOnFailure: true, maxRestarts: 1 });
  const supervisor = new ComponentSupervisor();
  supervisor.register(item.spec);
  await supervisor.start("worker");
  const result = await supervisor.checkHealth();
  assert.deepEqual(result, [{ id: "worker", state: "running", action: "restarted" }]);
  assert.equal(supervisor.getStatus("worker").restartCount, 1);
  assert.deepEqual(item.calls, ["start", "stop", "start"]);
});

test("does not exceed restart limit", async () => {
  const item = component({ healthCheck: async () => false, restartOnFailure: true, maxRestarts: 0 });
  const supervisor = new ComponentSupervisor();
  supervisor.register(item.spec);
  await supervisor.start("worker");
  const result = await supervisor.checkHealth();
  assert.equal(result[0].action, "none");
  assert.equal(item.calls.length, 1);
});

test("startAll and stopAll continue across components", async () => {
  const supervisor = new ComponentSupervisor();
  supervisor.register(component().spec);
  supervisor.register(component({ id: "second" }).spec);
  assert.deepEqual((await supervisor.startAll()).map(x => x.state), ["running", "running"]);
  assert.deepEqual((await supervisor.stopAll()).map(x => x.state), ["stopped", "stopped"]);
});

test("validates registrations and unknown ids", () => {
  const supervisor = new ComponentSupervisor();
  assert.throws(() => supervisor.register({ id: "", start() {}, stop() {} }), /id/);
  assert.throws(() => supervisor.register({ id: "x", start() {}, stop() {}, maxRestarts: -1 }), /maxRestarts/);
  assert.throws(() => supervisor.getStatus("missing"), /Unknown component/);
});

test("recovers a component whose watchdog heartbeat becomes stale", async () => {
  let now = 20_000;
  const { ComponentWatchdog } = await import("../src/watchdog.mjs");
  const watchdog = new ComponentWatchdog({ timeoutMs: 1_000, now: () => now });
  const item = component({ healthCheck: undefined, restartOnFailure: true, maxRestarts: 1 });
  const supervisor = new ComponentSupervisor({ watchdog, now: () => now });
  supervisor.register(item.spec);
  await supervisor.start("worker");
  now += 1_001;
  const result = await supervisor.checkHealth();
  assert.deepEqual(result, [{ id: "worker", state: "running", action: "restarted" }]);
  assert.deepEqual(item.calls, ["start", "stop", "start"]);
  assert.equal(watchdog.inspect()[0].state, "healthy");
});

test("leaves stale components degraded when automatic recovery is disabled", async () => {
  let now = 20_000;
  const { ComponentWatchdog } = await import("../src/watchdog.mjs");
  const watchdog = new ComponentWatchdog({ timeoutMs: 1_000, now: () => now });
  const item = component({ healthCheck: undefined });
  const supervisor = new ComponentSupervisor({ watchdog, now: () => now });
  supervisor.register(item.spec);
  await supervisor.start("worker");
  now += 1_001;
  const result = await supervisor.checkHealth();
  assert.deepEqual(result, [{ id: "worker", state: "degraded", action: "none" }]);
  assert.equal(supervisor.getStatus("worker").lastError, "Heartbeat became stale");
  assert.deepEqual(item.calls, ["start"]);
});

test("starts and stops periodic health monitoring idempotently", () => {
  const supervisor = new ComponentSupervisor();
  assert.equal(supervisor.startMonitoring({ intervalMs: 100 }), true);
  assert.equal(supervisor.startMonitoring({ intervalMs: 100 }), false);
  assert.equal(supervisor.stopMonitoring(), true);
  assert.equal(supervisor.stopMonitoring(), false);
});

test("validates monitoring interval and error handler", () => {
  const supervisor = new ComponentSupervisor();
  assert.throws(() => supervisor.startMonitoring({ intervalMs: 0 }), /intervalMs/);
  assert.throws(() => supervisor.startMonitoring({ onError: true }), /onError/);
});


test("does not mask an externally required stale heartbeat with an internal refresh", async () => {
  let now = 30_000;
  const { ComponentWatchdog } = await import("../src/watchdog.mjs");
  const watchdog = new ComponentWatchdog({ timeoutMs: 1_000, now: () => now });
  const item = component({ heartbeatRequired: true, restartOnFailure: true, maxRestarts: 1 });
  const supervisor = new ComponentSupervisor({ watchdog, now: () => now });
  supervisor.register(item.spec);
  await supervisor.start("worker");
  now += 1_001;
  const result = await supervisor.checkHealth();
  assert.deepEqual(result, [{ id: "worker", state: "running", action: "restarted" }]);
  assert.deepEqual(item.calls, ["start", "stop", "start"]);
  assert.equal(watchdog.inspect()[0].state, "healthy");
});

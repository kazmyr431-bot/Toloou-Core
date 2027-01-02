import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonStateStore } from "../src/state-store.mjs";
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
  assert.equal(supervisor.getStatus("broken").lastFailure.kind, "start_failed");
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

test("retries a failed restart after cooldown while budget remains", async () => {
  let now = 40_000;
  let starts = 0;
  const calls = [];
  const supervisor = new ComponentSupervisor({ now: () => now });
  supervisor.register({
    id: "recovering",
    start: async () => {
      starts += 1;
      calls.push("start");
      if (starts === 2) throw new Error("temporary restart failure");
    },
    stop: async () => { calls.push("stop"); },
    healthCheck: async () => false,
    restartOnFailure: true,
    maxRestarts: 2,
    restartDelayMs: 100
  });
  await supervisor.start("recovering");
  const failed = await supervisor.checkHealth();
  assert.equal(failed[0].action, "restart_failed");
  assert.equal(supervisor.getStatus("recovering").state, "failed");
  assert.equal(supervisor.getStatus("recovering").restartCount, 1);
  assert.equal(supervisor.getStatus("recovering").lastError, "temporary restart failure");
  assert.equal(supervisor.getStatus("recovering").lastFailure.kind, "restart_failed");

  const deferred = await supervisor.checkHealth();
  assert.equal(deferred[0].action, "restart_deferred");
  now += 100;
  const recovered = await supervisor.checkHealth();
  assert.equal(recovered[0].action, "restarted");
  assert.equal(supervisor.getStatus("recovering").state, "running");
  assert.equal(supervisor.getStatus("recovering").restartCount, 2);
  assert.deepEqual(calls, ["start", "stop", "start", "stop", "start"]);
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
  assert.equal(supervisor.getStatus("worker").lastFailure.kind, "heartbeat_stale");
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


test("backs off repeated automatic restarts and exposes the next retry time", async () => {
  let now = 50_000;
  const item = component({
    healthCheck: async () => false,
    restartOnFailure: true,
    maxRestarts: 3,
    restartDelayMs: 100,
    restartBackoffMultiplier: 2,
    maxRestartDelayMs: 250
  });
  const supervisor = new ComponentSupervisor({ now: () => now });
  supervisor.register(item.spec);
  await supervisor.start("worker");

  const first = await supervisor.checkHealth();
  assert.equal(first[0].action, "restarted");
  assert.equal(supervisor.getStatus("worker").nextRestartAt, new Date(50_100).toISOString());

  const deferred = await supervisor.checkHealth();
  assert.equal(deferred[0].action, "restart_deferred");
  assert.equal(deferred[0].nextRestartAt, new Date(50_100).toISOString());
  assert.equal(supervisor.getStatus("worker").restartCount, 1);

  now += 100;
  const second = await supervisor.checkHealth();
  assert.equal(second[0].action, "restarted");
  assert.equal(supervisor.getStatus("worker").nextRestartAt, new Date(50_300).toISOString());

  now += 200;
  const third = await supervisor.checkHealth();
  assert.equal(third[0].action, "restarted");
  assert.equal(supervisor.getStatus("worker").nextRestartAt, new Date(50_550).toISOString());
  assert.deepEqual(item.calls, ["start", "stop", "start", "stop", "start", "stop", "start"]);
});

test("validates automatic restart backoff configuration", () => {
  const supervisor = new ComponentSupervisor();
  const base = { id: "worker", start() {}, stop() {} };
  assert.throws(() => supervisor.register({ ...base, restartDelayMs: -1 }), /restartDelayMs/);
  assert.throws(() => supervisor.register({ ...base, restartBackoffMultiplier: 0.5 }), /restartBackoffMultiplier/);
  assert.throws(() => supervisor.register({ ...base, restartDelayMs: 100, maxRestartDelayMs: 50 }), /maxRestartDelayMs/);
});

test("persists restart budget and cooldown across supervisor instances", async () => {
  const directory = await mkdtemp(join(tmpdir(), "toloou-supervisor-"));
  const store = new JsonStateStore(join(directory, "supervisor.json"));
  let now = 80_000;
  const firstItem = component({ healthCheck: async () => false, restartOnFailure: true, maxRestarts: 2, restartDelayMs: 500 });
  const first = new ComponentSupervisor({ store, now: () => now });
  first.register(firstItem.spec);
  await first.initialize();
  await first.start("worker");
  await first.checkHealth();
  assert.equal(first.getStatus("worker").restartCount, 1);

  now += 100;
  const secondItem = component({ healthCheck: async () => false, restartOnFailure: true, maxRestarts: 2, restartDelayMs: 500 });
  const second = new ComponentSupervisor({ store, now: () => now });
  second.register(secondItem.spec);
  await second.initialize();
  assert.equal(second.getStatus("worker").restartCount, 1);
  assert.equal(second.getStatus("worker").nextRestartAt, new Date(80_500).toISOString());
  await second.start("worker");
  const deferred = await second.checkHealth();
  assert.equal(deferred[0].action, "restart_deferred");
  assert.equal(second.getStatus("worker").restartCount, 1);
  await rm(directory, { recursive: true, force: true });
});


test("persists the last failure diagnosis across supervisor instances", async () => {
  const directory = await mkdtemp(join(tmpdir(), "toloou-supervisor-diagnostics-"));
  const store = new JsonStateStore(join(directory, "supervisor.json"));
  let starts = 0;
  const first = new ComponentSupervisor({ store, now: () => 90_000 });
  first.register({
    id: "unstable",
    start: async () => { starts += 1; if (starts === 2) throw new Error("restart adapter unavailable"); },
    stop: async () => {},
    healthCheck: async () => false,
    restartOnFailure: true,
    maxRestarts: 1,
    restartDelayMs: 100
  });
  await first.initialize();
  await first.start("unstable");
  const result = await first.checkHealth();
  assert.equal(result[0].action, "restart_failed");
  assert.equal(first.getStatus("unstable").lastFailure.kind, "restart_failed");

  const second = new ComponentSupervisor({ store, now: () => 90_100 });
  second.register({ id: "unstable", start: async () => {}, stop: async () => {} });
  await second.initialize();
  assert.deepEqual(second.getStatus("unstable").lastFailure, {
    kind: "restart_failed",
    message: "restart adapter unavailable",
    detectedAt: new Date(90_000).toISOString()
  });
  await rm(directory, { recursive: true, force: true });
});

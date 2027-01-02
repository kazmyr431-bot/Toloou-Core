import test from "node:test";
import assert from "node:assert/strict";
import { buildHealthReport } from "../src/health.mjs";

test("health report exposes independent component status and timestamp", () => {
  const report = buildHealthReport({
    now: () => new Date("2027-01-01T12:00:00.000Z")
  });

  assert.equal(report.status, "healthy");
  assert.equal(report.score, 100);
  assert.equal(report.checkedAt, "2027-01-01T12:00:00.000Z");
  assert.equal(report.components.length, 1);
  assert.deepEqual(report.components[0], {
    id: "core",
    status: "healthy",
    score: 100,
    checks: [{ id: "process", status: "passed" }]
  });
});

test("health report does not share mutable component state", () => {
  const first = buildHealthReport();
  first.components[0].status = "broken";

  const second = buildHealthReport();
  assert.equal(second.components[0].status, "healthy");
});

test("health report includes live supervised component state", () => {
  const report = buildHealthReport({
    now: () => new Date("2027-01-02T00:00:00.000Z"),
    supervisor: {
      getStatuses: () => [{
        id: "task-scheduler", state: "running", restartCount: 0, lastError: null
      }]
    },
    watchdog: {
      inspect: () => [{
        id: "task-scheduler", state: "healthy", ageMs: 20, timeoutMs: 30_000
      }]
    }
  });
  assert.equal(report.status, "healthy");
  assert.equal(report.score, 100);
  assert.equal(report.components[1].id, "task-scheduler");
  assert.equal(report.components[1].heartbeat.state, "healthy");
});

test("health report degrades when a supervised component is not running", () => {
  const report = buildHealthReport({
    supervisor: {
      getStatuses: () => [{
        id: "task-scheduler", state: "degraded", restartCount: 2,
        lastError: "health check failed"
      }]
    }
  });
  assert.equal(report.status, "degraded");
  assert.equal(report.score, 50);
  assert.equal(report.components[1].status, "degraded");
  assert.equal(report.components[1].lastError, "health check failed");
});

test("health report remains compatible without runtime dependencies", () => {
  const report = buildHealthReport();
  assert.equal(report.status, "healthy");
  assert.deepEqual(report.components.map(component => component.id), ["core"]);
});

test("health report exposes watchdog subsystem diagnostics separately", () => {
  const report = buildHealthReport({
    watchdog: {
      getStatus: () => ({
        id: "component-watchdog",
        status: "healthy",
        score: 100,
        timeoutMs: 5_000,
        componentCount: 3,
        staleCount: 1,
        checkedAt: "2027-01-02T00:00:00.000Z"
      }),
      inspect: () => []
    }
  });
  const watchdog = report.components.find(component => component.id === "component-watchdog");
  assert.equal(watchdog.status, "healthy");
  assert.equal(watchdog.componentCount, 3);
  assert.equal(watchdog.staleCount, 1);
  assert.equal(watchdog.checks[0].status, "passed");
});

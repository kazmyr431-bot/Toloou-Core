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

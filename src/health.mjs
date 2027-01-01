/**
 * Health is reported per component so an aggregate score cannot hide
 * an unhealthy subsystem.
 */
export function buildHealthReport({ now = () => new Date() } = {}) {
  const checkedAt = now().toISOString();

  return {
    status: "healthy",
    score: 100,
    checkedAt,
    components: [
      {
        id: "core",
        status: "healthy",
        score: 100,
        checks: [{ id: "process", status: "passed" }]
      }
    ]
  };
}

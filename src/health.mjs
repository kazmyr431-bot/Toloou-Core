/**
 * Health is reported per component so an aggregate score cannot hide
 * an unhealthy subsystem.
 */
export function buildHealthReport({ now = () => new Date(), supervisor, watchdog } = {}) {
  const checkedAt = now().toISOString();
  const supervised = supervisor?.getStatuses?.() ?? [];
  const heartbeats = new Map((watchdog?.inspect?.() ?? []).map(item => [item.id, item]));
  const watchdogStatus = watchdog?.getStatus?.();
  const components = [
    {
      id: "core",
      status: "healthy",
      score: 100,
      checks: [{ id: "process", status: "passed" }]
    },
    ...(watchdogStatus ? [{
      ...watchdogStatus,
      checks: [{
        id: "watchdog-diagnostics",
        status: watchdogStatus.status === "healthy" ? "passed" : "failed"
      }]
    }] : []),
    ...supervised.map(component => {
      const heartbeat = heartbeats.get(component.id);
      const healthy = component.state === "running" &&
        (!heartbeat || heartbeat.state === "healthy");
      return {
        id: component.id,
        status: healthy ? "healthy" : "degraded",
        score: healthy ? 100 : 0,
        state: component.state,
        restartCount: component.restartCount,
        lastError: component.lastError,
        heartbeat: heartbeat ? {
          state: heartbeat.state,
          ageMs: heartbeat.ageMs,
          timeoutMs: heartbeat.timeoutMs
        } : null,
        checks: [{
          id: "supervisor",
          status: healthy ? "passed" : "failed"
        }]
      };
    })
  ];
  const healthyCount = components.filter(component => component.status === "healthy").length;
  const status = healthyCount === components.length ? "healthy" : "degraded";
  return {
    status,
    score: Math.round((healthyCount / components.length) * 100),
    checkedAt,
    components
  };
}

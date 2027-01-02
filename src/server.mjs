import { createServer } from "node:http";
import { JsonStateStore } from "./state-store.mjs";
import { PersistentTaskStore } from "./scheduler-store.mjs";
import { buildHealthReport } from "./health.mjs";
import { isAuthConfigured, isAuthorized } from "./auth.mjs";
import { ComponentWatchdog } from "./watchdog.mjs";
import { ComponentSupervisor } from "./supervisor.mjs";
import { TaskScheduler } from "./scheduler.mjs";

const host = process.env.TOLOOU_HOST ?? "127.0.0.1";
const port = Number.parseInt(process.env.PORT ?? "3000", 10);
const store = new JsonStateStore(
  process.env.TOLOOU_STATE_FILE ?? "./data/state.json"
);
const apiToken = process.env.TOLOOU_API_TOKEN;
const watchdog = new ComponentWatchdog({
  timeoutMs: Number.parseInt(process.env.TOLOOU_HEARTBEAT_TIMEOUT_MS ?? "30000", 10)
});
const supervisor = new ComponentSupervisor({
  watchdog,
  store: new JsonStateStore(process.env.TOLOOU_SUPERVISOR_STATE_FILE ?? "./data/supervisor-state.json")
});
const scheduler = new TaskScheduler({
  store: new PersistentTaskStore(
    process.env.TOLOOU_SCHEDULE_FILE ?? "./data/schedules.json"
  )
});
scheduler.registerHandler("system.health-report", async () => buildHealthReport());

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("PORT must be an integer between 1 and 65535");
}

function sendJson(response, status, body) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

async function readJsonBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 1_048_576) {
      const error = new Error("Request body exceeds 1 MiB");
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    const error = new Error("Request body must contain valid JSON");
    error.statusCode = 400;
    throw error;
  }
}

const server = createServer(async (request, response) => {
  try {
    if (request.method === "GET" && request.url === "/health") {
      sendJson(response, 200, buildHealthReport({ supervisor, watchdog }));
      return;
    }

    if (["GET", "POST"].includes(request.method) &&
        ["/scheduler", "/scheduler/pause", "/scheduler/resume", "/components"].includes(request.url) ||
        (request.method === "POST" && request.url === "/components/heartbeat")) {
      if (!isAuthConfigured(apiToken)) {
        sendJson(response, 503, { error: "auth_not_configured" });
        return;
      }
      if (!isAuthorized(request.headers.authorization, apiToken)) {
        sendJson(response, 401, { error: "unauthorized" });
        return;
      }

      if (request.method === "GET" && request.url === "/scheduler") {
        sendJson(response, 200, {
          paused: scheduler.isPaused,
          tasks: scheduler.getStatuses()
        });
        return;
      }
      if (request.method === "POST" && request.url === "/components/heartbeat") {
        const body = await readJsonBody(request);
        if (!body || typeof body.componentId !== "string" || !body.componentId.trim()) {
          sendJson(response, 400, { error: "invalid_component_id" });
          return;
        }
        if (!watchdog.heartbeat(body.componentId)) {
          sendJson(response, 404, { error: "unknown_component" });
          return;
        }
        sendJson(response, 200, { componentId: body.componentId, accepted: true });
        return;
      }
      if (request.method === "GET" && request.url === "/components") {
        sendJson(response, 200, {
          components: supervisor.getStatuses(),
          heartbeats: watchdog.inspect()
        });
        return;
      }
      if (request.method === "POST" && request.url === "/scheduler/pause") {
        const changed = await scheduler.pauseAll();
        sendJson(response, 200, { paused: scheduler.isPaused, changed });
        return;
      }
      if (request.method === "POST" && request.url === "/scheduler/resume") {
        const changed = await scheduler.resumeAll();
        sendJson(response, 200, { paused: scheduler.isPaused, changed });
        return;
      }
      sendJson(response, 404, { error: "not_found" });
      return;
    }

    if ((request.method === "GET" || request.method === "PUT") &&
        request.url === "/state") {
      if (!isAuthConfigured(apiToken)) {
        sendJson(response, 503, {
          error: "auth_not_configured",
          message: "Set TOLOOU_API_TOKEN to a random secret of at least 32 bytes"
        });
        return;
      }
      if (!isAuthorized(request.headers.authorization, apiToken)) {
        sendJson(response, 401, { error: "unauthorized" });
        return;
      }

      if (request.method === "GET") {
        sendJson(response, 200, await store.read());
        return;
      }

      const body = await readJsonBody(request);
      if (!body || typeof body !== "object" || Array.isArray(body) ||
          !body.data || typeof body.data !== "object" || Array.isArray(body.data)) {
        sendJson(response, 400, { error: "invalid_state", message: "Expected an object with an object-valued data field" });
        return;
      }
      sendJson(response, 200, await store.write(body.data));
      return;
    }

    sendJson(response, 404, { error: "not_found" });
  } catch (error) {
    console.error("Request failed:", error);
    sendJson(response, error.statusCode ?? 500, {
      error: error.statusCode ? "invalid_request" : "internal_error",
      message: error.statusCode ? error.message : "The request could not be completed"
    });
  }
});

supervisor.register({
  id: "http-api",
  start: async () => {},
  stop: async () => {},
  healthCheck: () => server.listening,
  restartOnFailure: false
});

supervisor.register({
  id: "task-scheduler",
  start: async () => scheduler.start({
    intervalMs: Number.parseInt(process.env.TOLOOU_SCHEDULER_INTERVAL_MS ?? "1000", 10),
    onError: error => console.error("Scheduler tick failed:", error)
  }),
  stop: async () => { scheduler.stop(); },
  healthCheck: () => scheduler.isRunning,
  restartOnFailure: true,
  maxRestarts: 2
});

server.listen(port, host, async () => {
  try {
    await supervisor.initialize();
    await scheduler.initialize();
    await supervisor.startAll();
    supervisor.startMonitoring({
      intervalMs: Number.parseInt(process.env.TOLOOU_MONITOR_INTERVAL_MS ?? "5000", 10),
      onError: error => console.error("Supervisor monitoring error:", error)
    });
    console.log(`Toloou Core listening on http://${host}:${port}`);
  } catch (error) {
    console.error("Supervisor could not start runtime components:", error);
    supervisor.stopMonitoring();
    await supervisor.stopAll();
    server.close(() => { process.exitCode = 1; });
  }
});

async function shutdown(signal) {
  console.log(`Received ${signal}; shutting down.`);
  supervisor.stopMonitoring();
  await supervisor.stopAll();
  server.close((error) => {
    if (error) {
      console.error(error);
      process.exitCode = 1;
    }
  });
}

process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));

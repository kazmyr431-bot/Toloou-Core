# Toloou Core

The independent core runtime for **Toloou**. It provides a dependency-free
Node.js service, component health reporting, durable local JSON state,
bearer-token protection, component supervision, and a persistent in-process
task scheduler.

## Requirements

- Node.js 22 or newer
- npm (bundled with Node.js)

## Run

Create a strong API token (at least 32 random bytes) and configure it in the
environment. For example:

```sh
export TOLOOU_API_TOKEN="$(node -e 'console.log(require("node:crypto").randomBytes(32).toString("hex"))')"
npm start
```

The service listens on `http://127.0.0.1:3000` by default. Set `PORT` to
change the port, `TOLOOU_HOST` to change the bind address, or
`TOLOOU_STATE_FILE` to select the state file (default: `./data/state.json`).

## API

- `GET /health` — public component-oriented health report.
- `GET /state` — read persisted state; requires a bearer token.
- `GET /scheduler` — inspect scheduler-wide pause state and task snapshots; requires a bearer token.
- `GET /components` — inspect supervised component lifecycle states and heartbeat snapshots; requires a bearer token.
- `POST /components/heartbeat` — submit a component heartbeat using JSON `{ "componentId": "worker-id" }`; requires a bearer token and returns 404 for unknown components.
- `POST /scheduler/pause` — persistently pause scheduler dispatch; requires a bearer token.
- `POST /scheduler/resume` — resume scheduler dispatch; requires a bearer token.
- `PUT /state` — replace state using JSON shaped as
  `{"data":{"your":"values"}}`; requires a bearer token. Request bodies are
  limited to 1 MiB.

Send the credential using the `Authorization: Bearer <token>` header.
If `TOLOOU_API_TOKEN` is missing or shorter than 32 bytes, state endpoints
return `503 auth_not_configured`. Missing or invalid credentials return
`401 unauthorized`. The token is read only from the process environment and
must never be committed to the repository.

The state file is versioned and written using a temporary file followed by an
atomic rename. It is intended for the initial single-process core; concurrent
multi-process coordination and encrypted-at-rest storage are future work.
Keep the service bound to localhost unless a separately reviewed deployment
boundary is added.

## Component watchdog and supervisor

The `ComponentWatchdog` tracks registered components by heartbeat and marks
them stale after the configured timeout. Its `getStatus()` diagnostic snapshot
reports the watchdog subsystem identity, configured timeout, registered and
stale component counts, and check timestamp. A stale worker is reported as a
worker problem; it does not by itself mean the watchdog subsystem has failed.
The watchdog reports health only; it does not restart processes or execute
repair actions.

The public `GET /health` response includes the watchdog subsystem diagnostic
snapshot alongside the supervisor's live component states and heartbeat freshness. It reports each supervised component,
its restart count, last error, structured `lastFailure` diagnosis (failure kind,
message and detection time), and heartbeat age; the aggregate status becomes
`degraded` if any supervised component is not running or has a stale heartbeat.
This endpoint is intended for service health probes and does not expose secrets.

The `ComponentSupervisor` manages registered in-process components through
`start`, `stop`, `restart`, `startAll`, and `stopAll`. Lifecycle
operations are serialized and bounded by action timeouts. Health checks can
trigger controlled restarts, limited by `maxRestarts`. Configure `restartDelayMs`,
`restartBackoffMultiplier`, and `maxRestartDelayMs` per component to apply a
capped exponential cooldown between attempts. During the cooldown, the component
remains degraded (or failed after an unsuccessful restart) and the next eligible retry time is exposed as `nextRestartAt`; failed recovery attempts are retried after cooldown while the configured restart budget remains;
a healthy check clears the pending cooldown. Restart counts, pending cooldown timestamps, and last errors are persisted in a dedicated supervisor state file and restored during initialization; components are still started afresh after process startup. The runtime calls `supervisor.initialize()` after registering components and before `startAll()`, so the saved restart budget is restored before any component is started. Configure the file with `TOLOOU_SUPERVISOR_STATE_FILE` (default: `./data/supervisor-state.json`). Continuous monitoring
runs through `startMonitoring({ intervalMs })`; overlapping checks are
skipped. The HTTP server and task scheduler are registered as supervised
components. SIGINT and SIGTERM stop monitoring and supervised components
before closing the listener. This does not yet restart the Node.js process if
the entire runtime exits.

## Persistent task scheduler

`TaskScheduler` supports one-shot tasks (`scheduleOnce`) and repeating
tasks (`scheduleInterval`), pause, resume, cancel, status snapshots, and
failure recording. It can run manually with `tick()` or in the background
with `start({ intervalMs, onError })` and `stop()`. Configure
`maxConcurrentTasks` in the constructor to run due tasks through a bounded
worker pool (default: 1, preserving serial execution). Durable store writes
are serialized so concurrent workers cannot overwrite one another's snapshots.

For durable tasks, create a `PersistentTaskStore` and register named handlers
before calling `initialize()`. Task definitions, payloads, due times and
states are written atomically to a separate JSON file. On restart, tasks are
restored and named handlers are rebound from the current process. A task
recorded as running during a crash is recovered using its persisted attempt
count: it is rescheduled with the configured exponential backoff while
retries remain, or moved to `dead-letter` when the retry budget is exhausted.
The attempt count is persisted before the handler starts, preventing repeated
process crashes from resetting the retry budget. Handlers should be idempotent
because a crash can occur after an external side effect but before completion
is persisted.

Example:

```js
import { TaskScheduler } from "./src/scheduler.mjs";
import { PersistentTaskStore } from "./src/scheduler-store.mjs";

const scheduler = new TaskScheduler({
  store: new PersistentTaskStore("./data/schedules.json")
});
scheduler.registerHandler("send-notice", async ({ payload }) => {
  // Perform an idempotent action using payload.
});
await scheduler.initialize();
await scheduler.scheduleOnce({
  id: "welcome-notice",
  runAt: Date.now() + 60_000,
  handler: "send-notice",
  payload: { recipient: "user-1" }
});
scheduler.start({ intervalMs: 1_000 });
```

The server initializes persisted schedules before starting supervised
components. Configure the schedule file with `TOLOOU_SCHEDULE_FILE`
(default: `./data/schedules.json`) and the tick interval with
`TOLOOU_SCHEDULER_INTERVAL_MS` (default: 1000 ms). Handlers must be
registered in application code before scheduler initialization. The runtime
currently registers a built-in `system.health-report` handler.

Failed tasks support bounded retries with configurable exponential backoff. Set `maxRetries`, `retryDelayMs`, `backoffMultiplier`, and `maxRetryDelayMs` per task; defaults are 0, 1000 ms, 2, and 60000 ms. Exhausted tasks enter the `dead-letter` state and are exposed by `getDeadLetters()`. Call `retry(id)` to reset the attempt counter and schedule a dead-letter task immediately. Retry policy, attempt count, last error and dead-letter state are persisted across restarts. Repeating tasks reset their attempt counter after a successful run. Set `executionTimeoutMs` to a positive value to bound a handler's execution time (default: 0, disabled). Handlers receive an `AbortSignal` as `signal` in their context; timeout aborts that signal and records a normal task failure, so the retry/dead-letter policy applies. Handlers should observe the signal and stop their work promptly: JavaScript cannot forcibly terminate an arbitrary in-process promise, so side effects from a handler that ignores abort may continue after timeout.

Persistence is local and single-process; distributed locking and multi-node scheduling remain future work.

## Verify

```sh
npm test
npm run check
```

## Current scope

This is an executable foundation, not the complete product. External process
recovery, agent runtime, guard, distributed coordination and integrations
remain future capabilities.


The scheduler also supports `await scheduler.shutdown({ drain: true })` for graceful process shutdown. It stops the background tick loop, rejects future ticks/starts, and waits for the currently active tick to finish. Use `drain: false` to stop accepting new ticks without waiting for active handlers; this does not abort those handlers. The shutdown operation is idempotent.


The scheduler also provides `await scheduler.pauseAll()` and `await scheduler.resumeAll()` for a durable scheduler-wide pause. While paused, ticks do not dispatch work and newly scheduled tasks are created in the paused state. The global pause flag is persisted even when there are no tasks and restored after restart. `scheduler.isPaused` exposes the current gate state. Resuming restores paused tasks while preserving their due times. Both methods return the number of task states changed and persist the batch update. Original due times are preserved, so overdue tasks become eligible on the next tick after resumption. These bulk controls do not interrupt handlers that are already running; use cooperative cancellation for those tasks. Individual `pause(id)` and `resume(id)` remain available.

Running tasks can be cancelled with `await scheduler.cancel(id)`. The scheduler changes the task to `cancelling`, aborts the handler's `AbortSignal`, and finalizes it as `cancelled` without retrying. Handlers should observe `signal.aborted` or listen for the `abort` event and stop their work cooperatively. JavaScript handlers that ignore the signal cannot be forcibly terminated; they remain active until they settle. A persisted cancellation request is recovered as cancelled after restart.

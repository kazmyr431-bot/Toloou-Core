# Toloou Core

The independent core runtime for **Toloou**. It currently provides a small,
dependency-free Node.js service, component health reporting, durable local
JSON state storage, bearer-token protection, component supervision, and a
deterministic in-process task scheduler.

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
them stale after the configured timeout. It reports health only; it does not
restart processes or execute repair actions.

The `ComponentSupervisor` manages registered in-process components through
`start`, `stop`, `restart`, `startAll`, and `stopAll`. Lifecycle
operations are serialized and bounded by action timeouts. Health checks can
trigger controlled restarts, limited by `maxRestarts`. Continuous monitoring
runs through `startMonitoring({ intervalMs })`; overlapping ticks are
skipped. The HTTP server is registered as `http-api` and the supervisor is
started after the listener is ready. SIGINT and SIGTERM stop monitoring and
supervised components before closing the listener. This does not yet restart
the Node.js process if the entire runtime exits.

## Task scheduler

`TaskScheduler` in `src/scheduler.mjs` provides deterministic in-process
task execution. It supports one-shot tasks (`scheduleOnce`) and repeating
tasks (`scheduleInterval`), with pause, resume, cancel, status snapshots,
and failure recording. Inject a clock with `new TaskScheduler({ now })`
for deterministic tests. The host calls `await scheduler.tick()` to execute
tasks that are due; the scheduler intentionally does not create its own
background timer yet. Each tick awaits due tasks in order, so one scheduler
instance does not overlap its own task dispatch. Failed tasks are marked
failed and require an explicit new registration or future recovery policy.

Example:

```js
import { TaskScheduler } from "./src/scheduler.mjs";

const scheduler = new TaskScheduler();
scheduler.scheduleOnce({
  id: "daily-maintenance",
  runAt: Date.now() + 60_000,
  run: async () => { /* maintenance work */ }
});
await scheduler.tick();
```

## Verify

```sh
npm test
npm run check
```

## Current scope

This is an executable foundation, not the complete product. The scheduler is
currently an explicit-tick engine and is not yet wired into the server's
background lifecycle. Persistent schedules, distributed coordination,
retry/backoff policy, agent runtime, guard and external integrations remain
future capabilities.

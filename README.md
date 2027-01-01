# Toloou Core

The independent core runtime for **Toloou**. It currently provides a small,
dependency-free Node.js service, component health reporting, durable local
JSON state storage, and bearer-token protection for state endpoints.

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

## Component watchdog

The `ComponentWatchdog` module tracks registered components by heartbeat.
Components are healthy through the configured timeout (30 seconds by default)
and become stale after that deadline. A new heartbeat restores healthy status;
components can also be unregistered. The watchdog reports health only: it does
not restart processes or execute repair actions. Those recovery decisions
belong to a supervisor policy layer that will be added separately.

The module is available from `src/watchdog.mjs` and is covered by the test
suite. Consumers register a component, periodically call `heartbeat(id)`, and
inspect the returned snapshots with `inspect()`.

## Runtime integration

The HTTP server registers itself as the `http-api` component and starts the supervisor after the listener is ready. Continuous monitoring runs every 5 seconds by default and checks the server listener state. Configure `TOLOOU_MONITOR_INTERVAL_MS` and `TOLOOU_HEARTBEAT_TIMEOUT_MS` to tune monitoring. On SIGINT or SIGTERM, monitoring is stopped and supervised components are asked to stop before the HTTP server closes. This is an in-process lifecycle integration; it does not yet restart the Node.js process if the entire runtime exits.

## Component supervisor

The `ComponentSupervisor` module manages the lifecycle of registered
in-process components through `start`, `stop`, `restart`, `startAll`,
and `stopAll`. Each component exposes `start()` and `stop()`, with an
optional boolean `healthCheck()`. Lifecycle operations for a component are
serialized, and each action has a configurable timeout (10 seconds by default).

Health checks can trigger a controlled restart when `restartOnFailure` is
enabled. Components without a custom `healthCheck()` are also monitored through
the watchdog: a stale heartbeat marks the component degraded and can trigger a
bounded restart. Recovery is limited by `maxRestarts` (2 by default); the
supervisor does not enter an unbounded restart loop. Successful starts and
health checks refresh the optional watchdog heartbeat. Status snapshots expose each
component's state, restart count, last error, and update time.

Call `startMonitoring({ intervalMs })` to run health checks continuously. Overlapping ticks are skipped; `stopMonitoring()` ends the loop. The timer is unreferenced so it does not keep an otherwise idle Node.js process alive.

This first supervisor manages in-process adapters only. It does not launch
operating-system processes, run shell commands, or guarantee cancellation of
an underlying operation that ignores its timeout. External process isolation
and durable recovery policy remain separate future capabilities.

## Verify

```sh
npm test
npm run check
```

## Current scope

This is an early executable foundation, not the complete product. Storage,
agent runtime, scheduler, guard and integrations will be developed as
independent components with their own tests and health reporting.

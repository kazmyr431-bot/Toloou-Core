# Toloou Core

The independent core runtime for **Toloou**. It currently provides a small,
dependency-free Node.js service, component health reporting, and durable local
JSON state storage.

## Requirements

- Node.js 22 or newer
- npm (bundled with Node.js)

## Run

```sh
npm start
```

The service listens on `http://127.0.0.1:3000` by default. Set `PORT` to
change the port, `TOLOOU_HOST` to change the bind address, or
`TOLOOU_STATE_FILE` to select the state file (default: `./data/state.json`).

## API

- `GET /health` — component-oriented health report.
- `GET /state` — read persisted state.
- `PUT /state` — replace state using JSON shaped as
  `{"data":{"your":"values"}}`. Request bodies are limited to 1 MiB.

The state file is versioned and written using a temporary file followed by an
atomic rename. It is intended for the initial single-process core; concurrent
multi-process coordination and encrypted-at-rest storage are future work.
Keep the service bound to localhost unless an authenticated deployment
boundary is added.

## Verify

```sh
npm test
npm run check
```

## Current scope

This is an early executable foundation, not the complete product. Storage,
agent runtime, scheduler, guard and integrations will be developed as
independent components with their own tests and health reporting.

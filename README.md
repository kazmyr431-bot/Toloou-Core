# Toloou Core

The independent core runtime for **Toloou**. The project starts with a small,
dependency-free Node.js service so its behavior can be tested before additional
subsystems are introduced.

## Requirements

- Node.js 22 or newer
- npm (bundled with Node.js)

## Run

```sh
npm start
```

The service listens on `http://127.0.0.1:3000` by default.
Set `PORT` to change the port, or `TOLOOU_HOST` to change the bind address.

## Health endpoint

`GET /health` returns the core health report, including an independent status
and score for each registered component.

## Verify

```sh
npm test
npm run check
```

## Current scope

This is the first executable vertical slice, not the complete product. The
health model is intentionally component-oriented so future services (storage,
agent runtime, scheduler, guard and integrations) can report their own health
without being hidden by a single aggregate score.

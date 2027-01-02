import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

async function unusedPort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

test("scheduler control API requires auth and exposes durable pause and resume", async () => {
  const directory = await mkdtemp(join(tmpdir(), "toloou-server-"));
  const port = await unusedPort();
  const token = "test-token-that-is-at-least-32-bytes-long";
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ["src/server.mjs"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      TOLOOU_HOST: "127.0.0.1",
      TOLOOU_API_TOKEN: token,
      TOLOOU_STATE_FILE: join(directory, "state.json"),
      TOLOOU_SCHEDULE_FILE: join(directory, "schedules.json"),
      TOLOOU_MONITOR_INTERVAL_MS: "60000"
    },
    stdio: "ignore"
  });

  const request = (path, method = "GET", authenticated = true) =>
    fetch(`${base}${path}`, {
      method,
      headers: authenticated ? { authorization: `Bearer ${token}` } : {}
    });

  try {
    let ready = false;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      try {
        const response = await fetch(`${base}/health`);
        if (response.ok) { ready = true; break; }
      } catch {}
      if (child.exitCode !== null) break;
      await delay(50);
    }
    assert.equal(ready, true, "server should become ready");

    const unauthorized = await request("/scheduler", "GET", false);
    assert.equal(unauthorized.status, 401);

    const unauthorizedComponents = await request("/components", "GET", false);
    assert.equal(unauthorizedComponents.status, 401);

    const components = await request("/components");
    assert.equal(components.status, 200);
    const componentStatus = await components.json();
    assert.deepEqual(componentStatus.components.map(item => item.id), [
      "http-api", "task-scheduler"
    ]);
    assert.deepEqual(componentStatus.heartbeats.map(item => item.id), [
      "http-api", "task-scheduler"
    ]);

    const heartbeat = await fetch(`${base}/components/heartbeat`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ componentId: "http-api" })
    });
    assert.equal(heartbeat.status, 200);
    assert.deepEqual(await heartbeat.json(), { componentId: "http-api", accepted: true });

    const unknownHeartbeat = await fetch(`${base}/components/heartbeat`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ componentId: "missing" })
    });
    assert.equal(unknownHeartbeat.status, 404);

    const pause = await request("/scheduler/pause", "POST");
    assert.equal(pause.status, 200);
    assert.deepEqual(await pause.json(), { paused: true, changed: 0 });

    const status = await request("/scheduler");
    assert.equal(status.status, 200);
    assert.equal((await status.json()).paused, true);

    const resume = await request("/scheduler/resume", "POST");
    assert.equal(resume.status, 200);
    assert.deepEqual(await resume.json(), { paused: false, changed: 0 });
  } finally {
    child.kill("SIGTERM");
    await new Promise(resolve => {
      if (child.exitCode !== null) resolve();
      else {
        child.once("exit", resolve);
        setTimeout(resolve, 2_000).unref();
      }
    });
    await rm(directory, { recursive: true, force: true });
  }
});

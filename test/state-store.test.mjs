import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonStateStore } from "../src/state-store.mjs";

test("missing state starts with an empty versioned object", async () => {
  const directory = await mkdtemp(join(tmpdir(), "toloou-state-"));
  try {
    const store = new JsonStateStore(join(directory, "nested", "state.json"));
    assert.deepEqual(await store.read(), { schemaVersion: 1, data: {} });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("writes persist and can be read by a fresh store instance", async () => {
  const directory = await mkdtemp(join(tmpdir(), "toloou-state-"));
  try {
    const path = join(directory, "state.json");
    const first = new JsonStateStore(path);
    await first.write({ profile: { theme: "dark" }, ready: true });
    const second = new JsonStateStore(path);
    assert.deepEqual(await second.read(), {
      schemaVersion: 1,
      data: { profile: { theme: "dark" }, ready: true }
    });
    const raw = await readFile(path, "utf8");
    assert.equal(JSON.parse(raw).data.ready, true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("rejects invalid state values and corrupted files", async () => {
  const directory = await mkdtemp(join(tmpdir(), "toloou-state-"));
  try {
    const path = join(directory, "state.json");
    const store = new JsonStateStore(path);
    await assert.rejects(() => store.write([]), /JSON object/);
    await (await import("node:fs/promises")).writeFile(path, "{broken", "utf8");
    await assert.rejects(() => store.read(), /invalid JSON/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

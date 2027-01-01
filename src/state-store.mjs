import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

const SCHEMA_VERSION = 1;

export class JsonStateStore {
  constructor(filePath) {
    if (!filePath) throw new TypeError("A state file path is required");
    this.filePath = filePath;
  }

  async read() {
    let raw;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return { schemaVersion: SCHEMA_VERSION, data: {} };
      throw error;
    }

    let state;
    try {
      state = JSON.parse(raw);
    } catch {
      throw new Error("State file contains invalid JSON");
    }

    if (
      !state ||
      state.schemaVersion !== SCHEMA_VERSION ||
      !state.data ||
      typeof state.data !== "object" ||
      Array.isArray(state.data)
    ) {
      throw new Error("State file has an unsupported or invalid structure");
    }
    return state;
  }

  async write(data) {
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new TypeError("State data must be a JSON object");
    }

    const state = { schemaVersion: SCHEMA_VERSION, data };
    const directory = dirname(this.filePath);
    await mkdir(directory, { recursive: true });
    const temporaryPath = join(directory, `.toloou-state-${randomUUID()}.tmp`);

    try {
      await writeFile(temporaryPath, JSON.stringify(state, null, 2) + "\n", {
        encoding: "utf8",
        flag: "wx",
        mode: 0o600
      });
      await rename(temporaryPath, this.filePath);
    } catch (error) {
      const { unlink } = await import("node:fs/promises");
      await unlink(temporaryPath).catch(() => {});
      throw error;
    }
    return state;
  }
}

import { JsonStateStore } from "./state-store.mjs";

/** Stores serializable task definitions and scheduler-wide control state. */
export class PersistentTaskStore {
  #store;

  constructor(filePath) {
    this.#store = new JsonStateStore(filePath);
  }

  async load() {
    return (await this.loadState()).tasks;
  }

  async loadState() {
    const state = await this.#store.read();
    const tasks = state.data.tasks ?? [];
    if (!Array.isArray(tasks)) throw new Error("Persisted scheduler tasks must be an array");
    const paused = state.data.schedulerPaused ?? false;
    if (typeof paused !== "boolean") throw new Error("Persisted scheduler pause state must be a boolean");
    return { tasks, paused };
  }

  async save(tasks, { paused = false } = {}) {
    if (!Array.isArray(tasks)) throw new TypeError("tasks must be an array");
    if (typeof paused !== "boolean") throw new TypeError("paused must be a boolean");
    return this.#store.write({ tasks, schedulerPaused: paused });
  }
}

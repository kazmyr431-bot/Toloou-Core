import { JsonStateStore } from "./state-store.mjs";

/** Stores serializable task definitions and scheduling state outside process memory. */
export class PersistentTaskStore {
  #store;

  constructor(filePath) {
    this.#store = new JsonStateStore(filePath);
  }

  async load() {
    const state = await this.#store.read();
    const tasks = state.data.tasks ?? [];
    if (!Array.isArray(tasks)) throw new Error("Persisted scheduler tasks must be an array");
    return tasks;
  }

  async save(tasks) {
    if (!Array.isArray(tasks)) throw new TypeError("tasks must be an array");
    return this.#store.write({ tasks });
  }
}

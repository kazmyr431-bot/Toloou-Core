/**
 * In-process scheduler with optional durable task definitions.
 * Persistent tasks reference named handlers; JavaScript callbacks are never serialized.
 */
export class TaskScheduler {
  #tasks = new Map();
  #handlers = new Map();
  #now;
  #nextId = 0;
  #timer = null;
  #tickInFlight = null;
  #store;
  #initialized = false;

  constructor({ now = () => Date.now(), store } = {}) {
    if (typeof now !== "function") throw new TypeError("now must be a function");
    if (store && (typeof store.load !== "function" || typeof store.save !== "function")) {
      throw new TypeError("store must provide load() and save()");
    }
    this.#now = now;
    this.#store = store;
    this.#initialized = !store;
  }

  registerHandler(name, handler) {
    if (typeof name !== "string" || !name.trim()) throw new TypeError("handler name must be non-empty");
    if (typeof handler !== "function") throw new TypeError("handler must be a function");
    if (this.#handlers.has(name)) throw new Error(`Handler already registered: ${name}`);
    this.#handlers.set(name, handler);
    return this;
  }

  async initialize() {
    if (this.#initialized) return false;
    const records = await this.#store.load();
    for (const record of records) {
      if (!record || typeof record.id !== "string" || this.#tasks.has(record.id) ||
          typeof record.handler !== "string" || !Number.isFinite(record.dueAt) ||
          !(record.intervalMs === null || (Number.isFinite(record.intervalMs) && record.intervalMs > 0))) {
        throw new Error("Persistent scheduler store contains an invalid task record");
      }
      const handler = this.#handlers.get(record.handler);
      if (!handler) throw new Error(`No handler registered for persisted task: ${record.handler}`);
      const state = record.state === "running" ? "scheduled" : record.state;
      if (!["scheduled", "paused", "completed", "failed", "cancelled"].includes(state)) {
        throw new Error(`Invalid persisted state for task: ${record.id}`);
      }
      this.#tasks.set(record.id, {
        id: record.id, dueAt: record.dueAt, intervalMs: record.intervalMs,
        handlerName: record.handler, payload: record.payload, run: handler,
        state, lastError: record.lastError ?? null, updatedAt: this.#now()
      });
    }
    this.#initialized = true;
    await this.#persist();
    return true;
  }

  async scheduleOnce({ id, runAt, handler, payload, run }) {
    const task = this.#add({ id, dueAt: runAt, intervalMs: null, handler, payload, run });
    await this.#persist();
    return this.#snapshot(task);
  }

  async scheduleInterval({ id, intervalMs, handler, payload, run, startAt = this.#now() + intervalMs }) {
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
      throw new RangeError("intervalMs must be a positive finite number");
    }
    const task = this.#add({ id, dueAt: startAt, intervalMs, handler, payload, run });
    await this.#persist();
    return this.#snapshot(task);
  }

  tick() {
    if (this.#tickInFlight) return this.#tickInFlight;
    const operation = this.#runDueTasks();
    this.#tickInFlight = operation.finally(() => { this.#tickInFlight = null; });
    return this.#tickInFlight;
  }

  start({ intervalMs = 1_000, onError = () => {} } = {}) {
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
      throw new RangeError("intervalMs must be a positive finite number");
    }
    if (typeof onError !== "function") throw new TypeError("onError must be a function");
    if (this.#timer) return false;
    this.#timer = setInterval(() => {
      this.tick().catch(error => {
        try { onError(error); } catch { /* Keep the scheduler loop alive. */ }
      });
    }, intervalMs);
    this.#timer.unref?.();
    return true;
  }

  stop() {
    if (!this.#timer) return false;
    clearInterval(this.#timer);
    this.#timer = null;
    return true;
  }

  get isRunning() { return this.#timer !== null; }

  async pause(id) {
    const task = this.#get(id);
    if (task.state !== "scheduled") return false;
    task.state = "paused";
    task.updatedAt = this.#now();
    await this.#persist();
    return true;
  }

  async resume(id) {
    const task = this.#get(id);
    if (task.state !== "paused") return false;
    task.state = "scheduled";
    task.updatedAt = this.#now();
    await this.#persist();
    return true;
  }

  async cancel(id) {
    const task = this.#get(id);
    if (task.state === "running" || task.state === "cancelled") return false;
    task.state = "cancelled";
    task.updatedAt = this.#now();
    await this.#persist();
    return true;
  }

  getStatus(id) { return this.#snapshot(this.#get(id)); }
  getStatuses() { return [...this.#tasks.values()].map(task => this.#snapshot(task)); }

  async #runDueTasks() {
    const now = this.#now();
    const due = [...this.#tasks.values()]
      .filter(task => task.state === "scheduled" && task.dueAt <= now)
      .sort((a, b) => a.dueAt - b.dueAt || a.id.localeCompare(b.id));
    const results = [];
    for (const task of due) {
      if (task.state !== "scheduled") continue;
      task.state = "running";
      task.updatedAt = this.#now();
      await this.#persist();
      try {
        await task.run({ id: task.id, scheduledAt: task.dueAt, now: this.#now(), payload: task.payload });
        task.lastError = null;
        if (task.intervalMs === null) {
          task.state = "completed";
        } else {
          task.dueAt = Math.max(task.dueAt + task.intervalMs, this.#now());
          task.state = "scheduled";
        }
      } catch (error) {
        task.state = "failed";
        task.lastError = error instanceof Error ? error.message : String(error);
      }
      task.updatedAt = this.#now();
      await this.#persist();
      results.push(this.#snapshot(task));
    }
    return results;
  }

  #add({ id, dueAt, intervalMs, handler, payload, run }) {
    const taskId = id ?? `task-${++this.#nextId}`;
    if (typeof taskId !== "string" || !taskId.trim()) throw new TypeError("id must be a non-empty string");
    if (this.#tasks.has(taskId)) throw new Error(`Task already exists: ${taskId}`);
    if (!Number.isFinite(dueAt)) throw new TypeError("runAt/startAt must be a finite timestamp");
    let callback = run;
    if (handler !== undefined) {
      if (typeof handler !== "string" || !this.#handlers.has(handler)) {
        throw new Error(`Unknown task handler: ${handler}`);
      }
      if (run !== undefined) throw new Error("Specify handler or run, not both");
      callback = this.#handlers.get(handler);
    }
    if (typeof callback !== "function") throw new TypeError("run or a registered handler is required");
    const task = {
      id: taskId, dueAt, intervalMs, handlerName: handler ?? null, payload,
      run: callback, state: "scheduled", lastError: null, updatedAt: this.#now()
    };
    this.#tasks.set(taskId, task);
    return task;
  }

  async #persist() {
    if (!this.#store) return;
    if (!this.#initialized) throw new Error("Call initialize() before using a persistent scheduler");
    const records = [...this.#tasks.values()]
      .filter(task => task.handlerName !== null)
      .map(task => ({
        id: task.id, dueAt: task.dueAt, intervalMs: task.intervalMs,
        handler: task.handlerName, payload: task.payload, state: task.state,
        lastError: task.lastError
      }));
    await this.#store.save(records);
  }

  #get(id) {
    const task = this.#tasks.get(id);
    if (!task) throw new Error(`Unknown task: ${id}`);
    return task;
  }

  #snapshot(task) {
    return { id: task.id, state: task.state, dueAt: task.dueAt, intervalMs: task.intervalMs, handler: task.handlerName, payload: task.payload, lastError: task.lastError, updatedAt: new Date(task.updatedAt).toISOString() };
  }
}

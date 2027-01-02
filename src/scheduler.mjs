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
  #persistTail = Promise.resolve();
  #maxConcurrentTasks;
  #store;
  #initialized = false;
  #shutdown = false;
  #paused = false;

  constructor({ now = () => Date.now(), store, maxConcurrentTasks = 1 } = {}) {
    if (typeof now !== "function") throw new TypeError("now must be a function");
    if (!Number.isInteger(maxConcurrentTasks) || maxConcurrentTasks < 1) throw new RangeError("maxConcurrentTasks must be a positive integer");
    if (store && (typeof store.load !== "function" || typeof store.save !== "function")) throw new TypeError("store must provide load() and save()");
    this.#now = now;
    this.#maxConcurrentTasks = maxConcurrentTasks;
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
    const persisted = typeof this.#store.loadState === "function"
      ? await this.#store.loadState()
      : { tasks: await this.#store.load(), paused: false };
    if (!persisted || !Array.isArray(persisted.tasks) || typeof persisted.paused !== "boolean") {
      throw new Error("Persistent scheduler state is invalid");
    }
    this.#paused = persisted.paused;
    const records = persisted.tasks;
    for (const record of records) {
      if (!record || typeof record.id !== "string" || this.#tasks.has(record.id) ||
          typeof record.handler !== "string" || !Number.isFinite(record.dueAt) ||
          !(record.intervalMs === null || (Number.isFinite(record.intervalMs) && record.intervalMs > 0))) {
        throw new Error("Persistent scheduler store contains an invalid task record");
      }
      const handler = this.#handlers.get(record.handler);
      if (!handler) throw new Error(`No handler registered for persisted task: ${record.handler}`);
      const policy = this.#validateRetryPolicy(record);
      const attempts = record.attempts ?? 0;
      if (!Number.isInteger(attempts) || attempts < 0) throw new Error("Invalid persisted attempts");
      const interrupted = record.state === "running";
      let state = record.state === "cancelling" ? "cancelled" : (interrupted ? "scheduled" : record.state);
      let dueAt = record.dueAt;
      let lastError = record.lastError ?? null;
      if (interrupted) {
        lastError = "Recovered interrupted execution after process restart";
        if (attempts > policy.maxRetries) state = "dead-letter";
        else {
          const delay = Math.min(policy.retryDelayMs * (policy.backoffMultiplier ** Math.max(0, attempts - 1)), policy.maxRetryDelayMs);
          dueAt = this.#now() + delay;
        }
      }
      if (!["scheduled", "paused", "completed", "failed", "dead-letter", "cancelled"].includes(state)) {
        throw new Error(`Invalid persisted state for task: ${record.id}`);
      }
      this.#tasks.set(record.id, {
        id: record.id, dueAt, intervalMs: record.intervalMs,
        handlerName: record.handler, payload: record.payload, run: handler,
        state, lastError, updatedAt: this.#now(),
        ...policy, attempts, cancelRequested: false, abortController: null
      });
    }
    this.#initialized = true;
    await this.#persist();
    return true;
  }

  async scheduleOnce({ id, runAt, handler, payload, run, maxRetries = 0, retryDelayMs = 1_000, backoffMultiplier = 2, maxRetryDelayMs = 60_000, executionTimeoutMs = 0 }) {
    const task = this.#add({ id, dueAt: runAt, intervalMs: null, handler, payload, run, maxRetries, retryDelayMs, backoffMultiplier, maxRetryDelayMs, executionTimeoutMs });
    await this.#persist();
    return this.#snapshot(task);
  }

  async scheduleInterval({ id, intervalMs, handler, payload, run, startAt = this.#now() + intervalMs, maxRetries = 0, retryDelayMs = 1_000, backoffMultiplier = 2, maxRetryDelayMs = 60_000, executionTimeoutMs = 0 }) {
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) throw new RangeError("intervalMs must be a positive finite number");
    const task = this.#add({ id, dueAt: startAt, intervalMs, handler, payload, run, maxRetries, retryDelayMs, backoffMultiplier, maxRetryDelayMs, executionTimeoutMs });
    await this.#persist();
    return this.#snapshot(task);
  }

  tick() {
    if (this.#shutdown) return Promise.reject(new Error("Scheduler has been shut down"));
    if (this.#tickInFlight) return this.#tickInFlight;
    const operation = this.#runDueTasks();
    this.#tickInFlight = operation.finally(() => { this.#tickInFlight = null; });
    return this.#tickInFlight;
  }

  start({ intervalMs = 1_000, onError = () => {} } = {}) {
    if (this.#shutdown) throw new Error("Scheduler has been shut down");
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) throw new RangeError("intervalMs must be a positive finite number");
    if (typeof onError !== "function") throw new TypeError("onError must be a function");
    if (this.#timer) return false;
    this.#timer = setInterval(() => this.tick().catch(error => { try { onError(error); } catch { /* Keep loop alive. */ } }), intervalMs);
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

  /**
   * Stop accepting new ticks and optionally wait for the active tick to finish.
   * A non-draining shutdown does not abort handlers already executing.
   */
  async shutdown({ drain = true } = {}) {
    if (typeof drain !== "boolean") throw new TypeError("drain must be a boolean");
    this.stop();
    this.#shutdown = true;
    if (drain && this.#tickInFlight) await this.#tickInFlight;
    return true;
  }


  async pause(id) {
    const task = this.#get(id);
    if (task.state !== "scheduled") return false;
    task.state = "paused"; task.updatedAt = this.#now();
    await this.#persist(); return true;
  }

  async resume(id) {
    const task = this.#get(id);
    if (task.state !== "paused") return false;
    task.state = "scheduled"; task.updatedAt = this.#now();
    await this.#persist(); return true;
  }

  /**
   * Pause every task that is currently scheduled. Running handlers are not interrupted.
   * Returns the number of tasks whose state changed.
   */
  async pauseAll() {
    let changed = 0;
    const now = this.#now();
    this.#paused = true;
    for (const task of this.#tasks.values()) {
      if (task.state !== "scheduled") continue;
      task.state = "paused";
      task.updatedAt = now;
      changed += 1;
    }
    await this.#persist();
    return changed;
  }

  /**
   * Resume every paused task without changing its original due time.
   * Returns the number of tasks whose state changed.
   */
  async resumeAll() {
    let changed = 0;
    const now = this.#now();
    this.#paused = false;
    for (const task of this.#tasks.values()) {
      if (task.state !== "paused") continue;
      task.state = "scheduled";
      task.updatedAt = now;
      changed += 1;
    }
    await this.#persist();
    return changed;
  }

  get isPaused() { return this.#paused; }

  async cancel(id) {
    const task = this.#get(id);
    if (task.state === "cancelled" || task.state === "cancelling") return false;
    if (task.state === "running") {
      task.cancelRequested = true;
      task.state = "cancelling";
      task.updatedAt = this.#now();
      task.abortController?.abort(new Error("Task cancellation requested"));
      await this.#persist();
      return true;
    }
    task.state = "cancelled"; task.updatedAt = this.#now();
    await this.#persist(); return true;
  }

  async retry(id) {
    const task = this.#get(id);
    if (task.state !== "dead-letter" && task.state !== "failed") return false;
    task.attempts = 0;
    task.dueAt = this.#now();
    task.lastError = null;
    task.state = "scheduled";
    task.updatedAt = this.#now();
    await this.#persist();
    return true;
  }

  getDeadLetters() { return [...this.#tasks.values()].filter(task => task.state === "dead-letter").map(task => this.#snapshot(task)); }
  getStatus(id) { return this.#snapshot(this.#get(id)); }
  getStatuses() { return [...this.#tasks.values()].map(task => this.#snapshot(task)); }

  async #runDueTasks() {
    const now = this.#now();
    const due = this.#paused ? [] : [...this.#tasks.values()].filter(task => task.state === "scheduled" && task.dueAt <= now)
      .sort((a, b) => a.dueAt - b.dueAt || a.id.localeCompare(b.id));
    const results = [];
    let cursor = 0;
    const worker = async () => {
      while (cursor < due.length) {
        const task = due[cursor++];
        if (task.state !== "scheduled") continue;
        task.attempts += 1;
        task.state = "running"; task.updatedAt = this.#now();
        await this.#persist();
        try {
          await this.#execute(task);
          task.lastError = null;
          if (task.cancelRequested) task.state = "cancelled";
          else if (task.intervalMs === null) task.state = "completed";
          else { task.dueAt = Math.max(task.dueAt + task.intervalMs, this.#now()); task.state = "scheduled"; task.attempts = 0; }
        } catch (error) {
          task.lastError = error instanceof Error ? error.message : String(error);
          if (task.cancelRequested) task.state = "cancelled";
          else if (task.attempts <= task.maxRetries) {
            const delay = Math.min(task.retryDelayMs * (task.backoffMultiplier ** (task.attempts - 1)), task.maxRetryDelayMs);
            task.dueAt = this.#now() + delay;
            task.state = "scheduled";
          } else task.state = "dead-letter";
        } finally {
          task.abortController = null;
        }
        task.updatedAt = this.#now();
        await this.#persist();
        results.push(this.#snapshot(task));
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.#maxConcurrentTasks, due.length) }, () => worker()));
    return results;
  }

  async #execute(task) {
    const controller = new AbortController();
    task.abortController = controller;
    const context = { id: task.id, scheduledAt: task.dueAt, now: this.#now(), payload: task.payload, signal: controller.signal };
    if (task.executionTimeoutMs === 0) return task.run(context);
    let timer;
    const timeout = new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort(new Error("Task execution timed out"));
        reject(new Error(`Task execution timed out after ${task.executionTimeoutMs} ms`));
      }, task.executionTimeoutMs);
    });
    try { return await Promise.race([Promise.resolve().then(() => task.run(context)), timeout]); }
    finally { clearTimeout(timer); }
  }

  #validateRetryPolicy(options) {
    const { maxRetries = 0, retryDelayMs = 1_000, backoffMultiplier = 2, maxRetryDelayMs = 60_000, executionTimeoutMs = 0 } = options;
    if (!Number.isInteger(maxRetries) || maxRetries < 0) throw new RangeError("maxRetries must be a non-negative integer");
    if (!Number.isFinite(retryDelayMs) || retryDelayMs < 0) throw new RangeError("retryDelayMs must be a non-negative finite number");
    if (!Number.isFinite(backoffMultiplier) || backoffMultiplier < 1) throw new RangeError("backoffMultiplier must be a finite number >= 1");
    if (!Number.isFinite(maxRetryDelayMs) || maxRetryDelayMs < retryDelayMs) throw new RangeError("maxRetryDelayMs must be finite and >= retryDelayMs");
    if (!Number.isFinite(executionTimeoutMs) || executionTimeoutMs < 0) throw new RangeError("executionTimeoutMs must be a non-negative finite number");
    return { maxRetries, retryDelayMs, backoffMultiplier, maxRetryDelayMs, executionTimeoutMs };
  }

  #add({ id, dueAt, intervalMs, handler, payload, run, maxRetries, retryDelayMs, backoffMultiplier, maxRetryDelayMs, executionTimeoutMs }) {
    const taskId = id ?? `task-${++this.#nextId}`;
    if (typeof taskId !== "string" || !taskId.trim()) throw new TypeError("id must be a non-empty string");
    if (this.#tasks.has(taskId)) throw new Error(`Task already exists: ${taskId}`);
    if (!Number.isFinite(dueAt)) throw new TypeError("runAt/startAt must be a finite timestamp");
    let callback = run;
    if (handler !== undefined) {
      if (typeof handler !== "string" || !this.#handlers.has(handler)) throw new Error(`Unknown task handler: ${handler}`);
      if (run !== undefined) throw new Error("Specify handler or run, not both");
      callback = this.#handlers.get(handler);
    }
    if (typeof callback !== "function") throw new TypeError("run or a registered handler is required");
    const policy = this.#validateRetryPolicy({ maxRetries, retryDelayMs, backoffMultiplier, maxRetryDelayMs, executionTimeoutMs });
    const task = { id: taskId, dueAt, intervalMs, handlerName: handler ?? null, payload, run: callback,
      state: this.#paused ? "paused" : "scheduled", lastError: null, updatedAt: this.#now(), attempts: 0, cancelRequested: false, abortController: null, ...policy };
    this.#tasks.set(taskId, task);
    return task;
  }

  async #persist() {
    if (!this.#store) return;
    if (!this.#initialized) throw new Error("Call initialize() before using a persistent scheduler");
    const save = this.#persistTail.then(() => {
      const records = [...this.#tasks.values()].filter(task => task.handlerName !== null).map(task => ({
        id: task.id, dueAt: task.dueAt, intervalMs: task.intervalMs, handler: task.handlerName,
        payload: task.payload, state: task.state, lastError: task.lastError, attempts: task.attempts,
        maxRetries: task.maxRetries, retryDelayMs: task.retryDelayMs,
        backoffMultiplier: task.backoffMultiplier, maxRetryDelayMs: task.maxRetryDelayMs, executionTimeoutMs: task.executionTimeoutMs
      }));
      return this.#store.save(records, { paused: this.#paused });
    });
    this.#persistTail = save.catch(() => {});
    await save;
  }

  #get(id) {
    const task = this.#tasks.get(id);
    if (!task) throw new Error(`Unknown task: ${id}`);
    return task;
  }

  #snapshot(task) {
    return { id: task.id, state: task.state, dueAt: task.dueAt, intervalMs: task.intervalMs,
      handler: task.handlerName, payload: task.payload, lastError: task.lastError,
      attempts: task.attempts, maxRetries: task.maxRetries, retryDelayMs: task.retryDelayMs,
      backoffMultiplier: task.backoffMultiplier, maxRetryDelayMs: task.maxRetryDelayMs,
      executionTimeoutMs: task.executionTimeoutMs, updatedAt: new Date(task.updatedAt).toISOString() };
  }
}

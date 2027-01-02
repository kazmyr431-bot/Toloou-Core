/**
 * In-process scheduler for one-shot and repeating tasks.
 * The host may drive tick() manually or use start()/stop() for a timer loop.
 */
export class TaskScheduler {
  #tasks = new Map();
  #now;
  #nextId = 0;
  #timer = null;
  #tickInFlight = null;

  constructor({ now = () => Date.now() } = {}) {
    if (typeof now !== "function") throw new TypeError("now must be a function");
    this.#now = now;
  }

  scheduleOnce({ id, runAt, run }) {
    return this.#add({ id, dueAt: runAt, intervalMs: null, run });
  }

  scheduleInterval({ id, intervalMs, run, startAt = this.#now() + intervalMs }) {
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
      throw new RangeError("intervalMs must be a positive finite number");
    }
    return this.#add({ id, dueAt: startAt, intervalMs, run });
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

  pause(id) {
    const task = this.#get(id);
    if (task.state !== "scheduled") return false;
    task.state = "paused";
    task.updatedAt = this.#now();
    return true;
  }

  resume(id) {
    const task = this.#get(id);
    if (task.state !== "paused") return false;
    task.state = "scheduled";
    task.updatedAt = this.#now();
    return true;
  }

  cancel(id) {
    const task = this.#get(id);
    if (task.state === "running" || task.state === "cancelled") return false;
    task.state = "cancelled";
    task.updatedAt = this.#now();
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
      task.updatedAt = now;
      try {
        await task.run({ id: task.id, scheduledAt: task.dueAt, now });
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
      results.push(this.#snapshot(task));
    }
    return results;
  }

  #add({ id, dueAt, intervalMs, run }) {
    const taskId = id ?? `task-${++this.#nextId}`;
    if (typeof taskId !== "string" || !taskId.trim()) throw new TypeError("id must be a non-empty string");
    if (this.#tasks.has(taskId)) throw new Error(`Task already exists: ${taskId}`);
    if (!Number.isFinite(dueAt)) throw new TypeError("runAt/startAt must be a finite timestamp");
    if (typeof run !== "function") throw new TypeError("run must be a function");
    const task = { id: taskId, dueAt, intervalMs, run, state: "scheduled", lastError: null, updatedAt: this.#now() };
    this.#tasks.set(taskId, task);
    return this.#snapshot(task);
  }

  #get(id) {
    const task = this.#tasks.get(id);
    if (!task) throw new Error(`Unknown task: ${id}`);
    return task;
  }

  #snapshot(task) {
    return { id: task.id, state: task.state, dueAt: task.dueAt, intervalMs: task.intervalMs, lastError: task.lastError, updatedAt: new Date(task.updatedAt).toISOString() };
  }
}

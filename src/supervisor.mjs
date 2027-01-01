/**
 * Owns component lifecycle and bounded recovery. Components are in-process
 * adapters; this module does not spawn arbitrary commands or processes.
 */
export class ComponentSupervisor {
  #entries = new Map();
  #now;
  #watchdog;
  #actionTimeoutMs;

  constructor({ watchdog, now = () => Date.now(), actionTimeoutMs = 10_000 } = {}) {
    if (typeof now !== "function") throw new TypeError("now must be a function");
    if (!Number.isFinite(actionTimeoutMs) || actionTimeoutMs <= 0) {
      throw new RangeError("actionTimeoutMs must be a positive finite number");
    }
    this.#now = now;
    this.#watchdog = watchdog;
    this.#actionTimeoutMs = actionTimeoutMs;
  }

  register({ id, start, stop, healthCheck, restartOnFailure = false, maxRestarts = 2 }) {
    if (typeof id !== "string" || !id.trim()) throw new TypeError("id must be a non-empty string");
    if (this.#entries.has(id)) throw new Error(`Component already registered: ${id}`);
    if (typeof start !== "function" || typeof stop !== "function") {
      throw new TypeError("start and stop must be functions");
    }
    if (healthCheck !== undefined && typeof healthCheck !== "function") {
      throw new TypeError("healthCheck must be a function");
    }
    if (!Number.isInteger(maxRestarts) || maxRestarts < 0) {
      throw new RangeError("maxRestarts must be a non-negative integer");
    }
    const entry = {
      id, start, stop, healthCheck, restartOnFailure, maxRestarts,
      restartCount: 0, state: "stopped", operation: Promise.resolve(),
      lastError: null, updatedAt: this.#now()
    };
    this.#entries.set(id, entry);
    this.#watchdog?.register(id);
    return this.#snapshot(entry);
  }

  async start(id) {
    const entry = this.#get(id);
    return this.#serialize(entry, async () => {
      if (entry.state === "running") return this.#snapshot(entry);
      entry.state = "starting";
      entry.updatedAt = this.#now();
      try {
        await this.#withTimeout(entry.start(), `start ${id}`);
        entry.state = "running";
        entry.lastError = null;
        entry.updatedAt = this.#now();
        this.#watchdog?.heartbeat(id);
      } catch (error) {
        entry.state = "failed";
        entry.lastError = this.#message(error);
        entry.updatedAt = this.#now();
        throw error;
      }
      return this.#snapshot(entry);
    });
  }

  async stop(id) {
    const entry = this.#get(id);
    return this.#serialize(entry, async () => {
      if (entry.state === "stopped") return this.#snapshot(entry);
      entry.state = "stopping";
      entry.updatedAt = this.#now();
      try {
        await this.#withTimeout(entry.stop(), `stop ${id}`);
        entry.state = "stopped";
        entry.lastError = null;
      } catch (error) {
        entry.state = "failed";
        entry.lastError = this.#message(error);
        throw error;
      } finally {
        entry.updatedAt = this.#now();
      }
      return this.#snapshot(entry);
    });
  }

  async restart(id) {
    const entry = this.#get(id);
    return this.#serialize(entry, async () => {
      if (entry.state !== "stopped") {
        entry.state = "stopping";
        try {
          await this.#withTimeout(entry.stop(), `stop ${id}`);
        } catch (error) {
          entry.state = "failed";
          entry.lastError = this.#message(error);
          throw error;
        }
      }
      entry.state = "starting";
      try {
        await this.#withTimeout(entry.start(), `start ${id}`);
        entry.state = "running";
        entry.lastError = null;
        this.#watchdog?.heartbeat(id);
      } catch (error) {
        entry.state = "failed";
        entry.lastError = this.#message(error);
        throw error;
      } finally {
        entry.updatedAt = this.#now();
      }
      return this.#snapshot(entry);
    });
  }

  async startAll() {
    const results = [];
    for (const id of this.#entries.keys()) {
      try { results.push(await this.start(id)); }
      catch { results.push(this.getStatus(id)); }
    }
    return results;
  }

  async stopAll() {
    const results = [];
    for (const id of [...this.#entries.keys()].reverse()) {
      try { results.push(await this.stop(id)); }
      catch { results.push(this.getStatus(id)); }
    }
    return results;
  }

  async checkHealth() {
    const results = [];
    for (const entry of this.#entries.values()) {
      if (entry.state !== "running" || !entry.healthCheck) continue;
      let healthy = false;
      try {
        healthy = (await this.#withTimeout(entry.healthCheck(), `health check ${entry.id}`)) === true;
      } catch {
        healthy = false;
      }
      if (healthy) {
        this.#watchdog?.heartbeat(entry.id);
        results.push({ id: entry.id, state: "healthy", action: "none" });
      } else {
        entry.state = "degraded";
        entry.updatedAt = this.#now();
        entry.lastError = "Health check failed";
        if (entry.restartOnFailure && entry.restartCount < entry.maxRestarts) {
          entry.restartCount += 1;
          try {
            await this.restart(entry.id);
            results.push({ id: entry.id, state: "running", action: "restarted" });
          } catch {
            results.push({ id: entry.id, state: "failed", action: "restart_failed" });
          }
        } else {
          results.push({ id: entry.id, state: entry.state, action: "none" });
        }
      }
    }
    return results;
  }

  getStatus(id) {
    return this.#snapshot(this.#get(id));
  }

  getStatuses() {
    return [...this.#entries.values()].map(entry => this.#snapshot(entry));
  }

  #get(id) {
    const entry = this.#entries.get(id);
    if (!entry) throw new Error(`Unknown component: ${id}`);
    return entry;
  }

  #serialize(entry, action) {
    const result = entry.operation.then(action, action);
    entry.operation = result.catch(() => {});
    return result;
  }

  #withTimeout(value, label) {
    let timer;
    return Promise.race([
      Promise.resolve(value),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${this.#actionTimeoutMs}ms`)), this.#actionTimeoutMs);
      })
    ]).finally(() => clearTimeout(timer));
  }

  #message(error) {
    return error instanceof Error ? error.message : String(error);
  }

  #snapshot(entry) {
    return {
      id: entry.id,
      state: entry.state,
      restartCount: entry.restartCount,
      lastError: entry.lastError,
      updatedAt: new Date(entry.updatedAt).toISOString()
    };
  }
}

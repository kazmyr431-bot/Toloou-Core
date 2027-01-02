/**
 * Owns component lifecycle and bounded recovery. Components are in-process
 * adapters; this module does not spawn arbitrary commands or processes.
 */
export class ComponentSupervisor {
  #entries = new Map();
  #now;
  #watchdog;
  #store;
  #actionTimeoutMs;
  #monitorTimer = null;
  #monitorRunning = false;

  constructor({ watchdog, store, now = () => Date.now(), actionTimeoutMs = 10_000 } = {}) {
    if (typeof now !== "function") throw new TypeError("now must be a function");
    if (!Number.isFinite(actionTimeoutMs) || actionTimeoutMs <= 0) {
      throw new RangeError("actionTimeoutMs must be a positive finite number");
    }
    this.#now = now;
    this.#watchdog = watchdog;
    this.#store = store;
    this.#actionTimeoutMs = actionTimeoutMs;
  }

  async initialize() {
    if (!this.#store) return this.getStatuses();
    const state = await this.#store.read();
    const saved = state.data.components ?? {};
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) {
      throw new Error("Persisted supervisor state is invalid");
    }
    for (const entry of this.#entries.values()) {
      const previous = saved[entry.id];
      if (!previous) continue;
      if (!Number.isInteger(previous.restartCount) || previous.restartCount < 0 ||
          !Number.isFinite(previous.nextRestartAt ?? 0)) {
        throw new Error(`Persisted supervisor state is invalid for component: ${entry.id}`);
      }
      entry.restartCount = Math.min(previous.restartCount, entry.maxRestarts);
      entry.nextRestartAt = previous.nextRestartAt ?? 0;
      entry.lastError = typeof previous.lastError === "string" ? previous.lastError : null;
      entry.lastFailure = previous.lastFailure && typeof previous.lastFailure === "object" && typeof previous.lastFailure.kind === "string" ? previous.lastFailure : null;
      entry.state = "stopped";
    }
    return this.getStatuses();
  }

  async #persist() {
    if (!this.#store) return;
    const state = await this.#store.read();
    const components = {};
    for (const entry of this.#entries.values()) {
      components[entry.id] = {
        restartCount: entry.restartCount,
        nextRestartAt: entry.nextRestartAt,
        lastError: entry.lastError,
        lastFailure: entry.lastFailure
      };
    }
    await this.#store.write({ ...state.data, components });
  }

  register({ id, start, stop, healthCheck, restartOnFailure = false, maxRestarts = 2, heartbeatRequired = false, restartDelayMs = 1_000, restartBackoffMultiplier = 2, maxRestartDelayMs = 60_000 }) {
    if (typeof id !== "string" || !id.trim()) throw new TypeError("id must be a non-empty string");
    if (this.#entries.has(id)) throw new Error(`Component already registered: ${id}`);
    if (typeof start !== "function" || typeof stop !== "function") throw new TypeError("start and stop must be functions");
    if (healthCheck !== undefined && typeof healthCheck !== "function") throw new TypeError("healthCheck must be a function");
    if (!Number.isInteger(maxRestarts) || maxRestarts < 0) throw new RangeError("maxRestarts must be a non-negative integer");
    if (!Number.isFinite(restartDelayMs) || restartDelayMs < 0) throw new RangeError("restartDelayMs must be a non-negative finite number");
    if (!Number.isFinite(restartBackoffMultiplier) || restartBackoffMultiplier < 1) throw new RangeError("restartBackoffMultiplier must be a finite number of at least 1");
    if (!Number.isFinite(maxRestartDelayMs) || maxRestartDelayMs < restartDelayMs) throw new RangeError("maxRestartDelayMs must be finite and at least restartDelayMs");
    const entry = { id, start, stop, healthCheck, restartOnFailure, maxRestarts, heartbeatRequired, restartDelayMs, restartBackoffMultiplier, maxRestartDelayMs, nextRestartAt: 0, restartCount: 0, state: "stopped", operation: Promise.resolve(), lastError: null, lastFailure: null, updatedAt: this.#now() };
    this.#entries.set(id, entry);
    this.#watchdog?.register(id);
    return this.#snapshot(entry);
  }

  async start(id) {
    const entry = this.#get(id);
    return this.#serialize(entry, async () => {
      if (entry.state === "running") return this.#snapshot(entry);
      entry.state = "starting"; entry.updatedAt = this.#now();
      try {
        await this.#withTimeout(entry.start(), `start ${id}`);
        entry.state = "running"; entry.lastError = null; entry.lastFailure = null; entry.updatedAt = this.#now();
        this.#watchdog?.heartbeat(id);
      } catch (error) {
        entry.state = "failed"; entry.lastError = this.#message(error); entry.lastFailure = { kind: "start_failed", message: entry.lastError, detectedAt: new Date(this.#now()).toISOString() }; entry.updatedAt = this.#now();
        throw error;
      }
      return this.#snapshot(entry);
    });
  }

  async stop(id) {
    const entry = this.#get(id);
    return this.#serialize(entry, async () => {
      if (entry.state === "stopped") return this.#snapshot(entry);
      entry.state = "stopping"; entry.updatedAt = this.#now();
      try {
        await this.#withTimeout(entry.stop(), `stop ${id}`);
        entry.state = "stopped"; entry.lastError = null; entry.lastFailure = null;
      } catch (error) {
        entry.state = "failed"; entry.lastError = this.#message(error); entry.lastFailure = { kind: "stop_failed", message: entry.lastError, detectedAt: new Date(this.#now()).toISOString() }; throw error;
      } finally { entry.updatedAt = this.#now(); }
      return this.#snapshot(entry);
    });
  }

  async restart(id) {
    const entry = this.#get(id);
    return this.#serialize(entry, async () => {
      if (entry.state !== "stopped") {
        entry.state = "stopping";
        try { await this.#withTimeout(entry.stop(), `stop ${id}`); }
        catch (error) { entry.state = "failed"; entry.lastError = this.#message(error); entry.lastFailure = { kind: "restart_failed", message: entry.lastError, detectedAt: new Date(this.#now()).toISOString() }; throw error; }
      }
      entry.state = "starting";
      try {
        await this.#withTimeout(entry.start(), `start ${id}`);
        entry.state = "running"; entry.lastError = null; entry.lastFailure = null; this.#watchdog?.heartbeat(id);
      } catch (error) { entry.state = "failed"; entry.lastError = this.#message(error); entry.lastFailure = { kind: "restart_failed", message: entry.lastError, detectedAt: new Date(this.#now()).toISOString() }; throw error; }
      finally { entry.updatedAt = this.#now(); }
      return this.#snapshot(entry);
    });
  }

  async startAll() {
    const results = [];
    for (const id of this.#entries.keys()) { try { results.push(await this.start(id)); } catch { results.push(this.getStatus(id)); } }
    return results;
  }

  async stopAll() {
    const results = [];
    for (const id of [...this.#entries.keys()].reverse()) { try { results.push(await this.stop(id)); } catch { results.push(this.getStatus(id)); } }
    return results;
  }

  async checkHealth() {
    const results = [];
    const heartbeatStates = new Map((this.#watchdog?.inspect() ?? []).map(item => [item.id, item.state]));
    for (const entry of this.#entries.values()) {
      if (entry.state !== "running" && !(["degraded", "failed"].includes(entry.state) && entry.restartOnFailure && entry.restartCount < entry.maxRestarts)) continue;
      let healthy = true; let failure = null;
      if (entry.heartbeatRequired && heartbeatStates.get(entry.id) === "stale") { healthy = false; failure = "Heartbeat became stale"; }
      else if (entry.healthCheck) {
        try { healthy = (await this.#withTimeout(entry.healthCheck(), `health check ${entry.id}`)) === true; }
        catch (error) { healthy = false; failure = this.#message(error); }
      } else if (!entry.heartbeatRequired && !entry.healthCheck && this.#watchdog && heartbeatStates.get(entry.id) === "stale") { healthy = false; failure = "Heartbeat became stale"; }
      if (healthy) {
        entry.state = "running"; entry.lastError = null; entry.lastFailure = null; entry.nextRestartAt = 0;
        if (!entry.heartbeatRequired) this.#watchdog?.heartbeat(entry.id);
        results.push({ id: entry.id, state: "healthy", action: "none" }); continue;
      }
      entry.state = "degraded"; entry.updatedAt = this.#now(); entry.lastError = failure ?? "Health check failed";
      const failureKind = failure === "Heartbeat became stale" ? "heartbeat_stale" : failure ? "health_check_error" : "health_check_unhealthy";
      entry.lastFailure = { kind: failureKind, message: entry.lastError, detectedAt: new Date(this.#now()).toISOString() };
      if (entry.restartOnFailure && entry.restartCount < entry.maxRestarts) {
        if (this.#now() < entry.nextRestartAt) { results.push({ id: entry.id, state: "degraded", action: "restart_deferred", nextRestartAt: new Date(entry.nextRestartAt).toISOString() }); continue; }
        entry.restartCount += 1;
        await this.#persist();
        const delay = Math.min(entry.restartDelayMs * entry.restartBackoffMultiplier ** (entry.restartCount - 1), entry.maxRestartDelayMs);
        try { await this.restart(entry.id); entry.nextRestartAt = this.#now() + delay; results.push({ id: entry.id, state: "running", action: "restarted" }); }
        catch { entry.nextRestartAt = this.#now() + delay; results.push({ id: entry.id, state: "failed", action: "restart_failed" }); }
      } else results.push({ id: entry.id, state: entry.state, action: "none" });
    }
    await this.#persist();
    return results;
  }

  startMonitoring({ intervalMs = 5_000, onError = () => {} } = {}) {
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) throw new RangeError("intervalMs must be a positive finite number");
    if (typeof onError !== "function") throw new TypeError("onError must be a function");
    if (this.#monitorTimer) return false;
    this.#monitorTimer = setInterval(async () => {
      if (this.#monitorRunning) return;
      this.#monitorRunning = true;
      try { await this.checkHealth(); } catch (error) { try { onError(error); } catch { /* Keep the monitoring loop alive. */ } }
      finally { this.#monitorRunning = false; }
    }, intervalMs);
    this.#monitorTimer.unref?.(); return true;
  }

  stopMonitoring() { if (!this.#monitorTimer) return false; clearInterval(this.#monitorTimer); this.#monitorTimer = null; return true; }
  getStatus(id) { return this.#snapshot(this.#get(id)); }
  getStatuses() { return [...this.#entries.values()].map(entry => this.#snapshot(entry)); }
  #get(id) { const entry = this.#entries.get(id); if (!entry) throw new Error(`Unknown component: ${id}`); return entry; }
  #serialize(entry, action) { const result = entry.operation.then(action, action); entry.operation = result.catch(() => {}); return result; }
  #withTimeout(value, label) {
    let timer;
    return Promise.race([Promise.resolve(value), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timed out after ${this.#actionTimeoutMs}ms`)), this.#actionTimeoutMs); })]).finally(() => clearTimeout(timer));
  }
  #message(error) { return error instanceof Error ? error.message : String(error); }
  #snapshot(entry) { return { id: entry.id, state: entry.state, restartCount: entry.restartCount, nextRestartAt: entry.nextRestartAt ? new Date(entry.nextRestartAt).toISOString() : null, lastError: entry.lastError, lastFailure: entry.lastFailure, updatedAt: new Date(entry.updatedAt).toISOString() }; }
}

/**
 * Tracks component heartbeats and identifies stale components.
 * It reports failures; recovery policy is deliberately owned by the supervisor.
 */
export class ComponentWatchdog {
  #components = new Map();
  #timeoutMs;
  #now;

  constructor({ timeoutMs = 30_000, now = () => Date.now() } = {}) {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new RangeError("timeoutMs must be a positive finite number");
    }
    if (typeof now !== "function") {
      throw new TypeError("now must be a function");
    }
    this.#timeoutMs = timeoutMs;
    this.#now = now;
  }

  register(id) {
    this.#validateId(id);
    if (this.#components.has(id)) {
      throw new Error(`Component already registered: ${id}`);
    }
    const lastSeen = this.#now();
    this.#components.set(id, { lastSeen, state: "healthy" });
    return this.#view(id, this.#components.get(id), lastSeen);
  }

  heartbeat(id) {
    const component = this.#components.get(id);
    if (!component) return false;
    component.lastSeen = this.#now();
    component.state = "healthy";
    return true;
  }

  unregister(id) {
    return this.#components.delete(id);
  }

  inspect() {
    const now = this.#now();
    return [...this.#components.entries()].map(([id, component]) => {
      const ageMs = Math.max(0, now - component.lastSeen);
      const state = ageMs > this.#timeoutMs ? "stale" : "healthy";
      component.state = state;
      return {
        id,
        state,
        lastSeenAt: new Date(component.lastSeen).toISOString(),
        ageMs,
        timeoutMs: this.#timeoutMs
      };
    });
  }

  getStatus() {
    const components = this.inspect();
    return {
      id: "component-watchdog",
      status: "healthy",
      score: 100,
      timeoutMs: this.#timeoutMs,
      componentCount: components.length,
      staleCount: components.filter(component => component.state === "stale").length,
      checkedAt: new Date(this.#now()).toISOString()
    };
  }

  #view(id, component, now) {
    return {
      id,
      state: component.state,
      lastSeenAt: new Date(now).toISOString(),
      ageMs: 0,
      timeoutMs: this.#timeoutMs
    };
  }

  #validateId(id) {
    if (typeof id !== "string" || id.trim().length === 0) {
      throw new TypeError("Component id must be a non-empty string");
    }
  }
}

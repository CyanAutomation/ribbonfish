import { parseRetryAfterAt } from "./poll-policy.ts";
import type { ApiHostRequestStats } from "./model.ts";

const DEFAULT_MINIMUM_REQUEST_INTERVAL_MS = 250;
const HOST_RETRY_DELAYS_MS = [60_000, 180_000, 300_000] as const;

export class HostRequestPausedError extends Error {
  readonly retryAfterAt: string;

  constructor(retryAfterAt: string) {
    super("Status API host is cooling down after an upstream error.");
    this.name = "HostRequestPausedError";
    this.retryAfterAt = retryAfterAt;
  }
}

export interface HostRequestScheduler {
  registerHost(host: string | URL): void;
  recordCacheHits(host: string | URL, count: number): void;
  restoreCooldown(host: string | URL, retryAfterAt: string | undefined): void;
  run<T>(url: URL, operation: () => Promise<T>): Promise<T>;
  snapshot(): ApiHostRequestStats[];
}

export interface HostRequestSchedulerOptions {
  minimumRequestIntervalMs?: number;
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
}

type HostState = ApiHostRequestStats & {
  tail: Promise<void>;
  pending: number;
  active: number;
  lastStartedAt: number;
  consecutiveFailures: number;
  cooldownUntil: number;
};

function normalizedHost(value: string | URL): string {
  if (value instanceof URL) return value.host.toLowerCase();
  try { return new URL(value.includes("://") ? value : `https://${value}`).host.toLowerCase(); }
  catch { return value.trim().toLowerCase(); }
}

function retryableResponse(value: unknown): Response | undefined {
  if (!value || typeof value !== "object") return undefined;
  const result = value as { schedulerResponse?: unknown };
  const response = (result.schedulerResponse ?? value) as Response;
  return typeof response.status === "number" && response.headers && typeof response.headers.get === "function"
    ? response
    : undefined;
}

export function createHostRequestScheduler(options: HostRequestSchedulerOptions = {}): HostRequestScheduler {
  const minimumInterval = Math.max(0, options.minimumRequestIntervalMs ?? DEFAULT_MINIMUM_REQUEST_INTERVAL_MS);
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
  const hosts = new Map<string, HostState>();

  function stateFor(host: string | URL): HostState {
    const key = normalizedHost(host);
    let state = hosts.get(key);
    if (!state) {
      state = {
        host: key,
        requestCount: 0,
        cacheHitCount: 0,
        queuedRequestCount: 0,
        cooldownSkippedRequestCount: 0,
        queueWaitMs: 0,
        peakConcurrency: 0,
        tail: Promise.resolve(),
        pending: 0,
        active: 0,
        lastStartedAt: Number.NEGATIVE_INFINITY,
        consecutiveFailures: 0,
        cooldownUntil: 0,
      };
      hosts.set(key, state);
    }
    return state;
  }

  function applyCooldown(state: HostState, retryAfterHeader?: string | null): void {
    state.consecutiveFailures += 1;
    const delay = HOST_RETRY_DELAYS_MS[Math.min(state.consecutiveFailures - 1, HOST_RETRY_DELAYS_MS.length - 1)];
    const localUntil = now() + delay;
    const upstream = parseRetryAfterAt(retryAfterHeader, new Date(now()));
    state.cooldownUntil = Math.max(localUntil, upstream ? Date.parse(upstream) : 0);
  }

  return {
    registerHost(host) { stateFor(host); },
    recordCacheHits(host, count) {
      if (Number.isFinite(count) && count > 0) stateFor(host).cacheHitCount += Math.floor(count);
    },
    restoreCooldown(host, retryAfterAt) {
      const retryAt = retryAfterAt ? Date.parse(retryAfterAt) : Number.NaN;
      if (Number.isFinite(retryAt) && retryAt > now()) {
        const state = stateFor(host);
        state.cooldownUntil = Math.max(state.cooldownUntil, retryAt);
      }
    },
    async run<T>(url: URL, operation: () => Promise<T>): Promise<T> {
      const state = stateFor(url);
      const enteredAt = now();
      if (state.active > 0 || state.pending > 0) state.queuedRequestCount += 1;
      state.pending += 1;

      const predecessor = state.tail;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      state.tail = predecessor.then(() => gate);

      try {
        await predecessor;
        state.pending -= 1;

        if (state.cooldownUntil > now()) {
          state.cooldownSkippedRequestCount += 1;
          state.queueWaitMs += Math.max(0, now() - enteredAt);
          throw new HostRequestPausedError(new Date(state.cooldownUntil).toISOString());
        }

        const gap = state.lastStartedAt + minimumInterval - now();
        if (gap > 0) await sleep(gap);

        state.queueWaitMs += Math.max(0, now() - enteredAt);
        state.lastStartedAt = now();
        state.active += 1;
        state.peakConcurrency = Math.max(state.peakConcurrency, state.active);
        state.requestCount += 1;
        try {
          const result = await operation();
          const response = retryableResponse(result);
          if (response && [408, 425, 429].includes(response.status) || response && response.status >= 500) {
            applyCooldown(state, response.headers.get("Retry-After"));
          } else if (response && response.status < 400) {
            state.consecutiveFailures = 0;
            state.cooldownUntil = 0;
          }
          return result;
        } catch (error) {
          const details = error && typeof error === "object" ? error as { retryable?: unknown; retryAfterAt?: unknown } : {};
          if (details.retryable !== false) applyCooldown(state, typeof details.retryAfterAt === "string" ? details.retryAfterAt : undefined);
          throw error;
        } finally {
          state.active -= 1;
        }
      } finally {
        release();
      }
    },
    snapshot() {
      return [...hosts.values()].map(({ host, requestCount, cacheHitCount, queuedRequestCount, cooldownSkippedRequestCount, queueWaitMs, peakConcurrency }) => ({
        host, requestCount, cacheHitCount, queuedRequestCount, cooldownSkippedRequestCount, queueWaitMs, peakConcurrency,
      })).sort((a, b) => a.host.localeCompare(b.host));
    },
  };
}

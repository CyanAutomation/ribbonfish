import { fetchSource, type SourceConfig } from "./adapters.ts";
import type { ApiHostRequestStats, DashboardSource } from "./model.ts";
import { parseApiDashboardConfig, type ApiDashboardConfig } from "./config.ts";
import { sourcePollIntervalSeconds } from "./poll-policy.ts";
import { createHostRequestScheduler, type HostRequestScheduler } from "./host-request-scheduler.ts";

export { parseApiDashboardConfig } from "./config.ts";
export type { ApiDashboardConfig } from "./config.ts";
const MAX_API_DASHBOARD_COMPONENTS = 2_000;

export interface LoadDashboardSourcesOptions {
  captureIntervalSeconds?: number;
  requestScheduler?: HostRequestScheduler;
}

export async function loadDashboardSources(
  config: ApiDashboardConfig,
  allowedHosts: string,
  fetcher: typeof fetch = fetch,
  now = new Date(),
  previousSources: DashboardSource[] = [],
  options: LoadDashboardSourcesOptions = {},
): Promise<{ sources: DashboardSource[]; hostRequestStats: ApiHostRequestStats[] }> {
  const enabled = config.sources.filter((source) => source.enabled);
  const requestScheduler = options.requestScheduler ?? createHostRequestScheduler();
  for (const source of enabled) requestScheduler.registerHost(source.hostname);
  for (const source of previousSources) {
    if (source.hostname && source.retryAfterAt) requestScheduler.restoreCooldown(source.hostname, source.retryAfterAt);
  }
  const previous = new Map(previousSources.map((source) => [source.id, source]));
  const groups = new Map<string, SourceConfig[]>();
  for (const source of enabled) {
    const key = `${source.provider}|${source.hostname.toLowerCase()}|${source.provider === "uptime-kuma" ? source.slug ?? "" : ""}`;
    groups.set(key, [...(groups.get(key) ?? []), source]);
  }
  const uniqueSources = [...groups.values()].map((sources) => [...sources].sort((a, b) => sourcePollIntervalSeconds(a.poll_interval_seconds) - sourcePollIntervalSeconds(b.poll_interval_seconds)));
  const results = new Map<string, DashboardSource>();
  for (let offset = 0; offset < uniqueSources.length; offset += 4) {
    const polled = await Promise.all(uniqueSources.slice(offset, offset + 4).map(async (sources) => {
      const representative = sources[0];
      const previousCandidates = sources.map((source) => previous.get(source.id)).filter((source): source is DashboardSource => Boolean(source));
      const cached = previousCandidates.toSorted((a, b) => Date.parse(b.fetchedAt) - Date.parse(a.fetchedAt))[0];
      return { sources, result: await fetchSource(representative, allowedHosts, fetcher, now, cached, {
        requestScheduler, captureIntervalSeconds: options.captureIntervalSeconds,
      }) };
    }));
    for (const { sources, result } of polled) {
      sources.forEach((source, index) => results.set(source.id, index === 0
        ? { ...result, id: source.id, displayName: source.display_name }
        : { ...result, id: source.id, displayName: source.display_name,
          requestStats: { requestCount: 0, notModifiedCount: 0, cacheHitCount: 1, failedRequestCount: 0, responseBytes: 0, durationMs: 0 } }));
    }
  }
  const sources = enabled.map((source) => {
    const result = results.get(source.id);
    if (!result) throw new Error(`Dashboard source result is missing for ${source.id}.`);
    return result;
  });
  if (sources.reduce((sum, source) => sum + source.components.length, 0) > MAX_API_DASHBOARD_COMPONENTS) throw new Error("Dashboard exceeds the total component limit.");
  for (const source of sources) {
    if (source.hostname) requestScheduler.recordCacheHits(source.hostname, source.requestStats?.cacheHitCount ?? 0);
  }
  return { sources, hostRequestStats: requestScheduler.snapshot() };
}

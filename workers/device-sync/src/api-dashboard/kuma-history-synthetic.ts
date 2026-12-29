import { fetchSource } from "./adapters.ts";
import type { DashboardSource } from "./model.ts";

const allowedHosts = "status.example.org,status-page.example.net";
const baseTime = Date.parse("2026-01-02T00:00:00.000Z");
const beatsPerMonitor = 100;
const sampleIntervalMs = 60_000;

type SyntheticRegion = { count: number; id: string; displayName: string; hostname: string };

const regions: SyntheticRegion[] = [
  { count: 51, id: "synthetic-dense", displayName: "Dense synthetic region · 51 monitors", hostname: "status.example.org" },
  { count: 9, id: "synthetic-sparse", displayName: "Sparse synthetic region · 9 monitors", hostname: "status-page.example.net" },
];

function statusPage(region: SyntheticRegion, now: Date) {
  return {
    config: { slug: "synthetic-status", title: region.displayName, published: true },
    publicGroupList: [{ id: 1, name: "Synthetic services", weight: 1,
      monitorList: Array.from({ length: region.count }, (_, index) => ({ id: String(index + 1), name: `Synthetic service ${index + 1}` })) }],
    incidents: [{ id: `${region.id}-major`, name: "Synthetic API interruption", status: "investigating",
      impact: region.count === 51 ? "major" : "minor", updated_at: new Date(now.getTime() - 17 * 60_000).toISOString() }],
  };
}

function observedStatus(index: number, hour: number): number | string {
  if (hour >= 26 && index < 4) return 1;
  const state = (index + Math.floor(hour / 2)) % 17;
  if (state === 0) return 0;
  if (state === 1) return "degraded";
  if (state === 2) return 3;
  if (state === 3) return 2;
  if (state === 4) return 99;
  return 1;
}

function includeSyntheticMonitor(region: SyntheticRegion, index: number, hour: number, initial: boolean): boolean {
  if (initial) return region.count === 51 ? [0, 1, 5, 17, 25, 50].includes(index) : [0, 1, 5].includes(index);
  if (region.count === 51 && hour >= 11 && hour <= 16) return false;
  return region.count !== 9 || hour < 6 || hour > 9 || ![1, 4, 7].includes(index);
}

function syntheticMonitorHeartbeats(index: number, endAt: number, hour: number) {
  return Array.from({ length: beatsPerMonitor }, (_, sample) => ({
    status: observedStatus(index, hour),
    time: new Date(endAt - (beatsPerMonitor - 1 - sample) * sampleIntervalMs).toISOString(),
    ping: sample % 4 === 0 ? null : 35 + (index % 9) * 7 + (sample % 13),
  }));
}

function heartbeatMap(region: SyntheticRegion, endAt: number, hour: number, initial = false) {
  const records: Record<string, Array<{ status: number | string; time: string; ping: number | null }>> = {};
  for (let index = 0; index < region.count; index += 1) {
    if (includeSyntheticMonitor(region, index, hour, initial)) records[String(index + 1)] = syntheticMonitorHeartbeats(index, endAt, hour);
  }
  return records;
}

async function fetchSyntheticRegion(
  region: SyntheticRegion,
  now: Date,
  heartbeatList: Record<string, unknown>,
  previous?: DashboardSource,
): Promise<DashboardSource> {
  const page = statusPage(region, now);
  const fetcher: typeof fetch = async (input) => new Response(JSON.stringify(String(input).includes("/heartbeat/")
    ? { heartbeatList }
    : page), { headers: { "Content-Type": "application/json" } });
  return fetchSource({ id: region.id, provider: "uptime-kuma", display_name: region.displayName, enabled: true,
    hostname: region.hostname, slug: "synthetic-status", poll_interval_seconds: 60 }, allowedHosts, fetcher, now, previous);
}

function healthyHeartbeatMap(region: SyntheticRegion, endAt: number, hour: number) {
  const records: Record<string, Array<{ status: number | string; time: string; ping: number | null }>> = {};
  for (let index = 0; index < region.count; index += 1) {
    records[String(index + 1)] = Array.from({ length: beatsPerMonitor }, (_, sample) => ({
      status: sample === beatsPerMonitor - 1 ? 1 : observedStatus(index, hour),
      time: new Date(endAt - (beatsPerMonitor - 1 - sample) * sampleIntervalMs).toISOString(),
      ping: sample === beatsPerMonitor - 1 ? 45 + (index % 11) : null,
    }));
  }
  return records;
}

/** Synthetic adapter output that follows the same Worker raster endpoint used by API captures. */
export async function buildKumaHistoryCaptureSources(): Promise<{ warmup: DashboardSource[]; healthy: DashboardSource[]; populated: DashboardSource[]; unavailable: DashboardSource[] }> {
  const initialAt = baseTime + 99 * sampleIntervalMs;
  let current = await Promise.all(regions.map((region) => fetchSyntheticRegion(region, new Date(initialAt), heartbeatMap(region, initialAt, 0, true))));
  const warmup = structuredClone(current);
  let lastPollAt = initialAt;

  for (let hour = 1; hour <= 27; hour += 1) {
    const nowMs = initialAt + hour * 60 * 60_000;
    const previous = current;
    current = await Promise.all(regions.map((region, index) => fetchSyntheticRegion(region, new Date(nowMs), heartbeatMap(region, nowMs, hour), previous[index])));
    lastPollAt = nowMs;
  }

  const healthyAt = lastPollAt + sampleIntervalMs;
  const healthy = await Promise.all(regions.map((region, index) => fetchSyntheticRegion(region, new Date(healthyAt),
    healthyHeartbeatMap(region, healthyAt, 27), current[index])));

  const staleAt = new Date(lastPollAt + 20 * 60_000);
  const staleSparse = await fetchSource({ id: regions[1].id, provider: "uptime-kuma", display_name: regions[1].displayName, enabled: true,
    hostname: regions[1].hostname, slug: "synthetic-status", poll_interval_seconds: 60 }, allowedHosts,
  async () => { throw new Error("Synthetic stale feed"); }, staleAt, current[1]);
  const populated = [current[0], staleSparse];
  const unavailableAt = new Date(lastPollAt + 21 * 60_000);
  const unavailable = await fetchSource({ id: "synthetic-unavailable", provider: "uptime-kuma", display_name: "Unavailable synthetic region",
    hostname: regions[1].hostname, enabled: true, slug: "synthetic-status", poll_interval_seconds: 60 }, allowedHosts,
  async () => { throw new Error("Synthetic unavailable feed"); }, unavailableAt);
  return { warmup, healthy, populated, unavailable: [healthy[0]!, unavailable] };
}

export function kumaHistoryStorageMeasurement(sources: DashboardSource[]) {
  return sources.map((source) => ({
    monitorCount: source.components.filter((component) => !component.isGroup).length,
    bucketCount: source.components.reduce((sum, component) => sum + (component.historyBuckets?.buckets.length ?? 0), 0),
    componentJSONBytes: new TextEncoder().encode(JSON.stringify(source.components)).byteLength,
    inputHeartbeatRecordLimit: 8_000,
  }));
}

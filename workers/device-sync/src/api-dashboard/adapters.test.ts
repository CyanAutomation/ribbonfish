// @typecheck-node-test
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fetchSource } from "./adapters.ts";
import { kumaHealth, statuspageHealth } from "./model.ts";

const fixture = async (name: string) => JSON.parse(await readFile(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));
const kumaConfig = { id: "kuma-a", provider: "uptime-kuma" as const, display_name: "Sample Production", enabled: true, hostname: "status.example.org", slug: "sample-prod" };
const allowed = "status.example.org,status-page.example.net";
const fetchKumaMap = (config: unknown, heartbeatMap: Record<string, unknown>) => async (input: RequestInfo | URL) => new Response(JSON.stringify(
  String(input).includes("heartbeat") ? { heartbeatList: heartbeatMap } : config,
), { headers: { "Content-Type": "application/json" } });
const fetchKumaRecordsWithValidators = (config: unknown, records: unknown[]) => async (input: RequestInfo | URL) => {
  const heartbeat = String(input).includes("heartbeat");
  return new Response(JSON.stringify(heartbeat ? { heartbeatList: { "101": records } } : config), {
    headers: { "Content-Type": "application/json", ETag: heartbeat ? '"beats"' : '"config"' },
  });
};

test("Uptime Kuma accepts up to 8,000 heartbeat records and explains when the limit is exceeded", async () => {
  const config = await fixture("kuma-config.json");
  const makeFetcher = (recordCount: number): typeof fetch => async (input) => {
    const heartbeat = { heartbeatList: { unused: Array.from({ length: recordCount }, () => ({ status: 1, time: "2026-01-02T03:04:05Z" })) } };
    return new Response(JSON.stringify(String(input).includes("heartbeat") ? heartbeat : config), { headers: { "Content-Type": "application/json" } });
  };

  const atLimit = await fetchSource(kumaConfig, allowed, makeFetcher(8_000), new Date("2026-01-02T03:05:00Z"));
  assert.equal(atLimit.freshness, "fresh");

  const overLimit = await fetchSource(kumaConfig, allowed, makeFetcher(8_001), new Date("2026-01-02T03:05:00Z"));
  assert.equal(overLimit.freshness, "unavailable");
  assert.match(overLimit.error ?? "", /8,001 heartbeat records; dashboard limit is 8,000/i);
  assert.match(overLimit.error ?? "", /reduce monitor history or count/i);
});

test("Kuma 304 reuses bounded cached components without treating summaries as raw records", async () => {
  const config = await fixture("kuma-config.json");
  const records = Array.from({ length: 8_000 }, () => ({ status: 1, time: "2026-01-02T03:04:00Z", ping: 87 }));
  const first = await fetchSource(kumaConfig, allowed, fetchKumaRecordsWithValidators(config, records), new Date("2026-01-02T03:05:00Z"));
  const cached = await fetchSource(kumaConfig, allowed, async () => new Response(null, { status: 304 }), new Date("2026-01-02T03:06:00Z"), first);

  assert.equal(first.heartbeatSummary?.heartbeatCount, 8_000, "fresh raw payloads are counted against the 8,000-record limit");
  assert.equal(cached.freshness, "fresh", "a 304 has no raw records to re-count and does not turn the cached data unavailable");
  assert.equal(cached.heartbeatSummary?.heartbeatCount, 8_000, "the prior sanitized count is retained without expanding cached component objects");
  assert.equal(cached.components[0]?.history, undefined, "cached data does not reintroduce raw history records");
  assert.ok((cached.components[0]?.historyBuckets?.buckets.length ?? 0) <= 13, "the cached per-monitor history remains bounded");

  const legacyCache = structuredClone(first);
  Reflect.deleteProperty(legacyCache, "heartbeatSummary");
  const cachedWithoutSummary = await fetchSource(kumaConfig, allowed, async () => new Response(null, { status: 304 }), new Date("2026-01-02T03:06:00Z"), legacyCache);
  assert.equal(cachedWithoutSummary.heartbeatSummary, undefined, "304 with no saved summary does not manufacture a misleading zero count");
});

test("Kuma 304 drops an oversized cached history summary before reducing it", async () => {
  const config = await fixture("kuma-config.json");
  const previous = await fetchSource(kumaConfig, allowed, fetchKumaRecordsWithValidators(config, [
    { status: 1, time: "2026-01-02T03:04:00Z", ping: 87 },
  ]), new Date("2026-01-02T03:05:00Z"));
  const component = previous.components[0]!;
  component.historyBuckets = { version: 1, bucketMinutes: 120, buckets: Array.from({ length: 14 }, (_, index) => ({
    start: Date.parse("2026-01-01T00:00:00Z") + index * 2 * 60 * 60_000,
    status: "operational" as const,
  })) };

  const cached = await fetchSource(kumaConfig, allowed, async () => new Response(null, { status: 304 }), new Date("2026-01-02T03:06:00Z"), previous);

  assert.equal(cached.components[0]?.historyBuckets, undefined, "cache validation rejects rather than iterating an oversized bucket array");
  assert.equal(cached.components[0]?.history, undefined, "the 304 path keeps no raw heartbeat records");
});

test("Uptime Kuma maps latest heartbeat, group membership, latency, events and empty history", async () => {
  const [config, heartbeat] = await Promise.all([fixture("kuma-config.json"), fixture("kuma-heartbeat.json")]);
  const source = await fetchSource(kumaConfig, allowed, async (input) => new Response(JSON.stringify(String(input).includes("heartbeat") ? heartbeat : config), { headers: { "Content-Type": "application/json" } }), new Date("2026-01-02T03:05:00Z"));
  assert.equal(source.freshness, "fresh");
  assert.equal(source.hostname, kumaConfig.hostname);
  assert.equal(source.slug, kumaConfig.slug, "the configured public page slug is available to the renderer separately from its API route");
  assert.deepEqual(source.components.map(({ name, groupName, status, latencyMs }) => ({ name, groupName, status, latencyMs })), [
    { name: "Primary service", groupName: "First group", status: "operational", latencyMs: 87 },
    { name: "Secondary service", groupName: "First group", status: "unknown", latencyMs: undefined },
    { name: "Worker API", groupName: "Second group", status: "maintenance", latencyMs: 12 },
  ]);
  assert.equal(source.components[0].sampledAt, "2026-01-02T03:04:05.000Z");
  assert.equal(source.components[0].statusChangedAt, "2026-01-02T03:04:05.000Z");
  assert.deepEqual(source.components[0].historyBuckets?.buckets, [
    { start: Date.parse("2026-01-02T02:00:00.000Z"), status: "down" },
  ]);
  assert.equal(source.components[0].groupOrder, 0);
  assert.equal(source.components[0].componentOrder, 0);
  assert.equal(source.incidents.length, 1);
  assert.equal(source.maintenance.length, 1);
});

test("Kuma state-change time is the first heartbeat in the current consecutive state run", async () => {
  const [config, heartbeat] = await Promise.all([fixture("kuma-config.json"), fixture("kuma-heartbeat.json")]);
  heartbeat.heartbeatList["101"] = [
    { status: 0, time: "2026-01-02T03:01:00Z", ping: null },
    { status: 1, time: "2026-01-02T03:02:00Z", ping: 80 },
    { status: 0, time: "2026-01-02T03:03:00Z", ping: null },
    { status: 1, time: "2026-01-02T03:04:00Z", ping: 87 },
    { status: 1, time: "2026-01-02T03:04:30Z", ping: 89 },
  ];
  const source = await fetchSource(kumaConfig, allowed, async (input) => new Response(JSON.stringify(String(input).includes("heartbeat") ? heartbeat : config), { headers: { "Content-Type": "application/json" } }), new Date("2026-01-02T03:05:00Z"));
  assert.equal(source.components[0].sampledAt, "2026-01-02T03:04:30.000Z");
  assert.equal(source.components[0].statusChangedAt, "2026-01-02T03:04:00.000Z");
});

test("Kuma merges bounded, timestamp-deduplicated history and reports sanitized response coverage", async () => {
  const [config, heartbeat] = await Promise.all([fixture("kuma-config.json"), fixture("kuma-heartbeat.json")]);
  const fetchWith = (payload: any) => async (input: RequestInfo | URL) => new Response(JSON.stringify(String(input).includes("heartbeat") ? payload : config), { headers: { "Content-Type": "application/json" } });
  const initial = await fetchSource(kumaConfig, allowed, fetchWith({ heartbeatList: { "101": [
    { status: 1, time: "2026-01-02T01:00:00Z" }, { status: 0, time: "2026-01-02T01:00:00Z" },
    { status: 0, time: "2026-01-01T00:00:00Z" },
  ] } }) as typeof fetch, new Date("2026-01-02T03:05:00Z"));
  assert.equal(initial.heartbeatSummary?.heartbeatCount, 3);
  assert.equal(initial.heartbeatSummary?.oldestAgeMinutes, 1625);
  assert.equal(initial.heartbeatSummary?.windowsWithData, 1);
  const next = await fetchSource(kumaConfig, allowed, fetchWith({ heartbeatList: { "101": [
    { status: 1, time: "2026-01-02T03:04:00Z" }, { status: 1, time: "2026-01-02T01:00:00Z" },
  ] } }) as typeof fetch, new Date("2026-01-02T03:06:00Z"), initial);
  assert.deepEqual(next.components[0].historyBuckets?.buckets, [
    { start: Date.parse("2026-01-02T00:00:00.000Z"), status: "down" },
    { start: Date.parse("2026-01-02T02:00:00.000Z"), status: "operational" },
  ]);
  const repeated = await fetchSource(kumaConfig, allowed, fetchWith({ heartbeatList: { "101": [
    { status: 1, time: "2026-01-02T03:04:00Z" }, { status: 1, time: "2026-01-02T01:00:00Z" },
  ] } }) as typeof fetch, new Date("2026-01-02T03:06:00Z"), next);
  assert.equal(repeated.components[0].historyBuckets?.buckets.length, 2);
  assert.deepEqual(repeated.components[0].historyBuckets?.buckets, next.components[0].historyBuckets?.buckets);
});

test("Kuma older overlapping payloads update history without regressing the latest sample", async () => {
  const config = await fixture("kuma-config.json");
  const fetchWith = (records: unknown[]) => async (input: RequestInfo | URL) => new Response(JSON.stringify(
    String(input).includes("heartbeat") ? { heartbeatList: { "101": records } } : config,
  ), { headers: { "Content-Type": "application/json" } });
  const first = await fetchSource(kumaConfig, allowed, fetchWith([
    { status: 1, time: "2026-01-02T03:04:00Z", ping: 87 },
  ]), new Date("2026-01-02T03:05:00Z"));
  const older = await fetchSource(kumaConfig, allowed, fetchWith([
    { status: 0, time: "2026-01-02T03:03:00Z", ping: 2 },
  ]), new Date("2026-01-02T03:06:00Z"), first);

  assert.equal(older.components[0]?.status, "operational");
  assert.equal(older.components[0]?.sampledAt, "2026-01-02T03:04:00.000Z");
  assert.equal(older.components[0]?.latencyMs, 87);
  assert.equal(older.components[0]?.statusChangedAt, first.components[0]?.statusChangedAt);
  assert.equal(older.components[0]?.historyBuckets?.buckets[0]?.status, "down",
    "an older observation still contributes its real worst state to the bucket");
});

test("Kuma resolves conflicting duplicate timestamps conservatively and ignores future samples", async () => {
  const config = await fixture("kuma-config.json");
  const fetchWith = (records: unknown[]) => async (input: RequestInfo | URL) => new Response(JSON.stringify(
    String(input).includes("heartbeat") ? { heartbeatList: { "101": records } } : config,
  ), { headers: { "Content-Type": "application/json" } });
  const source = await fetchSource(kumaConfig, allowed, fetchWith([
    { status: 1, time: "2026-01-02T03:04:00Z", ping: 87 },
    { status: 0, time: "2026-01-02T03:04:00Z", ping: null },
    { status: 1, time: "2026-01-02T03:06:00Z", ping: 90 },
  ]), new Date("2026-01-02T03:05:00Z"));

  assert.equal(source.components[0]?.status, "down", "a same-time conflict keeps the worst actually observed status");
  assert.equal(source.components[0]?.sampledAt, "2026-01-02T03:04:00.000Z", "future heartbeats cannot become the current sample");
  assert.equal(source.components[0]?.latencyMs, undefined, "the conflict does not borrow latency from a future sample");
  assert.equal(source.components[0]?.historyBuckets?.buckets[0]?.status, "down");
});

test("Kuma stale 304 does not refresh the last observation time", async () => {
  const config = await fixture("kuma-config.json");
  const first = await fetchSource(kumaConfig, allowed, fetchKumaRecordsWithValidators(config, [
    { status: 1, time: "2026-01-02T03:04:00Z", ping: 87 },
  ]), new Date("2026-01-02T03:05:00Z"));
  const stale = await fetchSource(kumaConfig, allowed, fetchKumaRecordsWithValidators(config, []), new Date("2026-01-02T03:20:00Z"), first);
  assert.equal(stale.components[0]?.status, "stale");
  assert.equal(stale.components[0]?.sampledAt, first.components[0]?.sampledAt);
  const cached = await fetchSource(kumaConfig, allowed, async () => new Response(null, { status: 304 }),
    new Date("2026-01-02T03:30:00Z"), stale);
  assert.equal(cached.components[0]?.status, "stale");
  assert.equal(cached.components[0]?.sampledAt, first.components[0]?.sampledAt, "a cached validation cannot refresh observation age");
});

test("Kuma recovers stale source status on the first new heartbeat", async () => {
  const config = await fixture("kuma-config.json");
  const first = await fetchSource(kumaConfig, allowed, fetchKumaRecordsWithValidators(config, [
    { status: 1, time: "2026-01-02T03:04:00Z", ping: 87 },
  ]), new Date("2026-01-02T03:05:00Z"));
  const stale = await fetchSource(kumaConfig, allowed, fetchKumaRecordsWithValidators(config, []), new Date("2026-01-02T03:20:00Z"), first);
  const cached = await fetchSource(kumaConfig, allowed, async () => new Response(null, { status: 304 }),
    new Date("2026-01-02T03:30:00Z"), stale);
  const recovered = await fetchSource(kumaConfig, allowed, fetchKumaRecordsWithValidators(config, [
    { status: 0, time: "2026-01-02T03:31:00Z", ping: null },
  ]), new Date("2026-01-02T03:32:00Z"), cached);
  assert.equal(recovered.freshness, "fresh");
  assert.equal(recovered.components[0]?.status, "down");
  assert.equal(recovered.components[0]?.sampledAt, "2026-01-02T03:31:00.000Z");
  assert.equal(recovered.components[0]?.statusChangedAt, "2026-01-02T03:31:00.000Z");
});

test("Kuma cached definitions discard expired derived history and legacy raw beats", async () => {
  const config = await fixture("kuma-config.json");
  const first = await fetchSource(kumaConfig, allowed, async (input) => new Response(JSON.stringify(
    String(input).includes("heartbeat")
      ? { heartbeatList: { "101": [{ status: 1, time: "2026-01-02T03:04:00Z" }] } }
      : config,
  ), { headers: { "Content-Type": "application/json", ETag: String(input).includes("heartbeat") ? '"beats"' : '"config"' } }), new Date("2026-01-02T03:05:00Z"));
  const cached = structuredClone(first);
  cached.components[0]!.history = [{ at: "2026-01-02T03:04:00.000Z", status: "operational" }];
  const expired = await fetchSource(kumaConfig, allowed, async () => new Response(null, { status: 304 }),
    new Date("2026-01-04T03:05:00Z"), cached);

  assert.equal(expired.components[0]?.history, undefined, "the 304 path never carries legacy raw heartbeat arrays forward");
  assert.equal(expired.components[0]?.historyBuckets, undefined, "expired buckets are removed even when cached definitions are reused");
  assert.equal(expired.components[0]?.status, "stale", "expired data remains unconfirmed");
});

test("Kuma compact history preserves worst observed state without storing raw beats", async () => {
  const config = await fixture("kuma-config.json");
  const initial = await fetchSource(kumaConfig, allowed, fetchKumaMap(config, { "101": [
    { status: 0, time: "2026-01-02T02:00:00Z", ping: null },
    { status: 1, time: "2026-01-02T03:04:05Z", ping: 87 },
  ], "202": [{ status: 3, time: "2026-01-02T02:30:00Z" }] }), new Date("2026-01-02T03:05:00Z"));
  const primary = initial.components.find((component) => component.id === "101")!;
  assert.equal(primary.status, "operational", "the latest raw observation remains the current status");
  assert.equal(primary.sampledAt, "2026-01-02T03:04:05.000Z");
  assert.equal(primary.latencyMs, 87);
  assert.equal(primary.statusChangedAt, "2026-01-02T03:04:05.000Z");
  assert.deepEqual(primary.historyBuckets, {
    version: 1,
    bucketMinutes: 120,
    buckets: [{ start: Date.parse("2026-01-02T02:00:00.000Z"), status: "down" }],
  }, "a bucket retains the worst observed status and does not store raw samples");
  assert.equal(primary.history, undefined);
});

test("Kuma overlapping polls deduplicate samples and preserve missing monitor history", async () => {
  const config = await fixture("kuma-config.json");
  const initial = await fetchSource(kumaConfig, allowed, fetchKumaMap(config, { "101": [
    { status: 0, time: "2026-01-02T02:00:00Z", ping: null },
    { status: 1, time: "2026-01-02T03:04:05Z", ping: 87 },
  ], "202": [{ status: 3, time: "2026-01-02T02:30:00Z" }] }), new Date("2026-01-02T03:05:00Z"));
  const primary = initial.components.find((component) => component.id === "101")!;
  const repeated = await fetchSource(kumaConfig, allowed, fetchKumaMap(config, { "101": [
    { status: 1, time: "2026-01-02T03:04:05Z", ping: 87 },
    { status: 1, time: "2026-01-02T03:04:05Z", ping: 87 },
    { status: 1, time: "2026-01-02T03:05:00Z", ping: 90 },
  ] }), new Date("2026-01-02T03:06:00Z"), initial);
  const repeatedPrimary = repeated.components.find((component) => component.id === "101")!;
  assert.equal(repeatedPrimary.status, "operational");
  assert.equal(repeatedPrimary.latencyMs, 90);
  assert.equal(repeatedPrimary.statusChangedAt, primary.statusChangedAt, "overlapping polls keep the actual current-state transition time");
  assert.equal(repeatedPrimary.historyBuckets?.buckets.length, 1, "overlapping and duplicate timestamps cannot grow history");
  assert.equal(repeatedPrimary.historyBuckets?.buckets[0]?.status, "down");
  const changed = await fetchSource(kumaConfig, allowed, fetchKumaMap(config, { "101": [
    { status: 0, time: "2026-01-02T03:07:00Z", ping: null },
  ] }), new Date("2026-01-02T03:08:00Z"), repeated);
  assert.equal(changed.components.find((component) => component.id === "101")?.status, "down");
  assert.equal(changed.components.find((component) => component.id === "101")?.statusChangedAt, "2026-01-02T03:07:00.000Z");
  assert.equal(changed.components.find((component) => component.id === "202")?.historyBuckets?.buckets[0]?.status, "maintenance",
    "a monitor omitted from a later heartbeat response keeps its verified prior history");
});

test("Kuma upgrade preserves old normalized observations and ignores malformed legacy beats", async () => {
  const config = await fixture("kuma-config.json");
  const initial = await fetchSource(kumaConfig, allowed, fetchKumaMap(config, { "101": [
    { status: 0, time: "2026-01-02T02:00:00Z", ping: null },
    { status: 1, time: "2026-01-02T03:04:05Z", ping: 87 },
  ] }), new Date("2026-01-02T03:05:00Z"));
  const legacy = structuredClone(initial);
  legacy.components.find((component) => component.id === "101")!.history = [
    { at: "2026-01-02T00:30:00.000Z", status: "maintenance" },
    { at: "2026-01-02T01:30:00.000Z", status: "operational" },
    { at: "2026-01-02T02:30:00.000Z", status: "unknown" },
    { at: "not-a-time", status: "down" },
    { at: "2026-01-02T04:00:00.000Z", status: "down" },
  ];
  Reflect.deleteProperty(legacy.components.find((component) => component.id === "101")!, "historyBuckets");
  legacy.components.find((component) => component.id === "101")!.status = "stale";
  Reflect.deleteProperty(legacy.components.find((component) => component.id === "101")!, "lastObservedStatus");
  const upgraded = await fetchSource(kumaConfig, allowed, fetchKumaMap(config, { "101": [
    { status: "up", time: "2026-01-02T03:05:00Z", ping: 90 },
  ] }), new Date("2026-01-02T03:06:00Z"), legacy);
  assert.equal(upgraded.components.find((component) => component.id === "101")?.status, "operational",
    "a new heartbeat replaces stale cache status while retaining the latest verified legacy sample as the transition baseline");
  assert.equal(upgraded.components.find((component) => component.id === "101")?.statusChangedAt, "2026-01-02T03:05:00.000Z");
  assert.deepEqual(upgraded.components.find((component) => component.id === "101")?.historyBuckets?.buckets, [
    { start: Date.parse("2026-01-02T00:00:00.000Z"), status: "maintenance" },
    { start: Date.parse("2026-01-02T02:00:00.000Z"), status: "unknown" },
  ], "legacy normalized health is preserved; malformed and future samples are ignored");
});

test("Kuma history remains fair per monitor across repeated 100-heartbeat polls", async () => {
  const makeConfig = (count: number) => ({ config: { slug: "sample-prod", title: "Synthetic status", published: true },
    publicGroupList: [{ id: 1, name: "Synthetic region", weight: 1,
      monitorList: Array.from({ length: count }, (_, index) => ({ id: String(index + 1), name: `Synthetic service ${index + 1}` })) }] });
  const sampleMap = (count: number, start: number, wave: number) => Object.fromEntries(Array.from({ length: count }, (_, index) => [String(index + 1),
    Array.from({ length: 100 }, (_, sample) => ({
      status: wave === 1 && index === 0 ? 0 : wave === 2 && index === 1 ? 3 : wave === 3 && index === 2 ? 2 : 1,
      time: new Date(start + sample * 60_000).toISOString(),
      ping: sample === 99 ? 50 + index : null,
    }))]));
  const sourceConfig = { ...kumaConfig, id: "synthetic-many", display_name: "Synthetic many monitors" };
  const run = (count: number, start: number, previous?: Awaited<ReturnType<typeof fetchSource>>) => {
    const statusPage = makeConfig(count);
    const heartbeatMap = sampleMap(count, start, Math.round((start - Date.parse("2026-01-02T00:00:00Z")) / (11 * 60 * 60_000)) + 1);
    const now = new Date(start + 99 * 60_000);
    const fetchWith = async (input: RequestInfo | URL) => new Response(JSON.stringify(String(input).includes("heartbeat")
      ? { heartbeatList: heartbeatMap } : statusPage), { headers: { "Content-Type": "application/json" } });
    return fetchSource(sourceConfig, allowed, fetchWith, now, previous);
  };
  const epoch = Date.parse("2026-01-02T00:00:00Z");
  const dense = await run(51, epoch);
  const denseSecond = await run(51, epoch + 11 * 60 * 60_000, dense);
  const denseThird = await run(51, epoch + 22 * 60 * 60_000, denseSecond);
  assert.equal(denseThird.components.length, 51);
  assert.ok(denseThird.components.every((component) => component.historyBuckets?.buckets.length === 4),
    `every monitor keeps each crossed UTC bucket when the aggregate raw equivalent would exceed 8,000 records (${denseThird.components.map((component) => component.historyBuckets?.buckets.length ?? 0).join(",")})`);
  assert.equal(denseThird.components.find((component) => component.id === "1")?.historyBuckets?.buckets[0]?.status, "down");
  assert.equal(denseThird.components.find((component) => component.id === "2")?.historyBuckets?.buckets[1]?.status, "maintenance");
  assert.equal(denseThird.components.find((component) => component.id === "3")?.status, "pending");
  assert.equal(denseThird.components.find((component) => component.id === "3")?.sampledAt, new Date(epoch + 22 * 60 * 60_000 + 99 * 60_000).toISOString());
  assert.ok(JSON.stringify(denseThird.components).length < 40_000, "51 monitor summaries remain compact");

  const small = await run(9, epoch);
  const smallSecond = await run(9, epoch + 11 * 60 * 60_000, small);
  const smallThird = await run(9, epoch + 22 * 60 * 60_000, smallSecond);
  assert.ok(smallThird.components.every((component) => component.historyBuckets?.buckets.length === 4), "nine-monitor sources retain the same per-monitor coverage");
  assert.ok(JSON.stringify(smallThird.components).length < 8_000, "nine monitor summaries remain compact");
});

test("Kuma history expires on UTC bucket rollover and stays below the configured monitor cap", async () => {
  const config = { config: { slug: "sample-prod", title: "Synthetic status", published: true },
    publicGroupList: [{ id: 1, name: "Synthetic region", weight: 1,
      monitorList: Array.from({ length: 500 }, (_, index) => ({ id: String(index + 1), name: `Synthetic service ${index + 1}` })) }] };
  const heartbeatMap = Object.fromEntries(config.publicGroupList[0].monitorList.map((monitor) => [monitor.id, [
    { status: 1, time: "2026-01-02T01:59:00Z" },
  ]]));
  const fetchWith = async (input: RequestInfo | URL) => new Response(JSON.stringify(String(input).includes("heartbeat")
    ? { heartbeatList: heartbeatMap } : config), { headers: { "Content-Type": "application/json" } });
  const maximum = await fetchSource({ ...kumaConfig, id: "synthetic-maximum" }, allowed, fetchWith, new Date("2026-01-02T01:59:30Z"));
  const serialized = JSON.stringify(maximum.components);
  assert.ok(maximum.components.every((component) => component.historyBuckets?.buckets.length === 1));
  assert.ok(serialized.length < 220_000, `500-monitor component JSON remains bounded (${serialized.length} bytes)`);

  const fullHistory = structuredClone(maximum);
  const firstBucket = Date.parse("2026-01-01T00:00:00.000Z");
  for (const component of fullHistory.components) {
    component.historyBuckets = { version: 1, bucketMinutes: 120, buckets: Array.from({ length: 13 }, (_, index) => ({
      start: firstBucket + index * 2 * 60 * 60_000,
      status: index === 6 ? "unknown" : "operational",
    })) };
    Reflect.deleteProperty(component, "history");
  }
  const boundedMaximum = await fetchSource({ ...kumaConfig, id: "synthetic-maximum" }, allowed, async (input) => new Response(JSON.stringify(String(input).includes("heartbeat")
    ? { heartbeatList: {} } : config), { headers: { "Content-Type": "application/json" } }), new Date("2026-01-02T01:59:30Z"), fullHistory);
  assert.ok(boundedMaximum.components.every((component) => component.historyBuckets?.buckets.length === 13));
  const maxSerializedBytes = new TextEncoder().encode(JSON.stringify(boundedMaximum.components)).byteLength;
  assert.ok(maxSerializedBytes < 500_000, `500 monitors × 13 bucket summaries stay below 500 KB serialized (${maxSerializedBytes} bytes)`);

  const rollover = await fetchSource({ ...kumaConfig, id: "synthetic-maximum" }, allowed, async (input) => new Response(JSON.stringify(String(input).includes("heartbeat")
    ? { heartbeatList: Object.fromEntries(config.publicGroupList[0].monitorList.map((monitor) => [monitor.id, [{ status: 0, time: "2026-01-02T02:00:00Z" }]])) } : config), { headers: { "Content-Type": "application/json" } }), new Date("2026-01-02T02:00:30Z"), maximum);
  const rolloverFirst = rollover.components[0]!;
  assert.deepEqual(rolloverFirst.historyBuckets?.buckets, [
    { start: Date.parse("2026-01-02T00:00:00.000Z"), status: "operational" },
    { start: Date.parse("2026-01-02T02:00:00.000Z"), status: "down" },
  ]);
  const expired = await fetchSource({ ...kumaConfig, id: "synthetic-maximum" }, allowed, async (input) => new Response(JSON.stringify(String(input).includes("heartbeat")
    ? { heartbeatList: {} } : config), { headers: { "Content-Type": "application/json" } }), new Date("2026-01-03T05:00:30Z"), rollover);
  assert.equal(expired.components[0]?.historyBuckets, undefined, "old buckets expire even when no new heartbeat arrives");
  assert.equal(expired.components[0]?.status, "stale", "history expiry does not turn an old current sample operational");
});

test("Atlassian Statuspage preserves groups and children without double-counting group relationships", async () => {
  const summary = await fixture("statuspage-summary.json");
  const source = await fetchSource({ id: "status-b", provider: "atlassian-statuspage", display_name: "Sample Status", enabled: true, hostname: "status-page.example.net" }, allowed,
    async () => new Response(JSON.stringify(summary), { headers: { "Content-Type": "application/json" } }));
  assert.equal(source.freshness, "fresh");
  assert.equal(source.components[0].isGroup, true);
  assert.equal(source.components[1].groupName, "Platform");
  assert.equal(source.components[1].status, "operational");
  assert.equal(source.components[2].status, "degraded");
  assert.equal(source.components[3].status, "unknown");
  assert.equal(source.incidents[0].name, "Elevated error rate");
  assert.equal(source.maintenance[0].name, "Database maintenance");
  assert.equal(source.maintenance[0].updatedAt, "2026-01-02T03:00:00.000Z");
  assert.equal(source.maintenance[0].scheduledFor, "2026-01-02T05:00:00.000Z");
  assert.equal(source.maintenance[0].scheduledUntil, "2026-01-02T06:00:00.000Z");
  assert.deepEqual(source.maintenance[0].componentNames, ["Core API"]);
});

test("provider codes remain conservative for pending, unknown, and stale states", () => {
  assert.equal(kumaHealth(2), "pending");
  assert.equal(kumaHealth(0), "down");
  assert.equal(kumaHealth("operational"), "operational");
  assert.equal(kumaHealth("maintenance"), "maintenance");
  assert.equal(kumaHealth("unknown"), "unknown");
  assert.equal(kumaHealth(99), "unknown");
  assert.equal(statuspageHealth("operational"), "operational");
  assert.equal(statuspageHealth("major_outage"), "down");
  assert.equal(statuspageHealth("new_value"), "unknown");
});

test("disabled sources are identified without making an upstream request", async () => {
  let requests = 0;
  const source = await fetchSource({ ...kumaConfig, enabled: false }, allowed, async () => {
    requests += 1;
    throw new Error("disabled source must not be requested");
  });
  assert.equal(requests, 0);
  assert.equal(source.disabled, true);
  assert.equal(source.status, "unknown");
  assert.equal(source.requestStats?.requestCount, 0);
});

test("management Worker routes global fetches strictly over the public Internet", async () => {
  const config = await readFile(new URL("../../wrangler.management.toml", import.meta.url), "utf8");
  assert.match(config, /^compatibility_flags\s*=\s*\["global_fetch_strictly_public"\]\s*$/m);
});

test("an empty host allowlist permits any hostname that passes syntax checks", async () => {
  const [config, heartbeat] = await Promise.all([fixture("kuma-config.json"), fixture("kuma-heartbeat.json")]);
  const source = await fetchSource({ ...kumaConfig, hostname: "another-public.example.net" }, "", async (input) => new Response(JSON.stringify(String(input).includes("heartbeat") ? heartbeat : config), { headers: { "Content-Type": "application/json" } }), new Date("2026-01-02T03:05:00Z"));
  assert.equal(source.freshness, "fresh");
  assert.equal(source.components.length, 3);
});

test("a configured host allowlist restricts hosts and redirects are not followed", async () => {
  const blocked = await fetchSource(kumaConfig, "different-host.example.org", async () => { throw new Error("should not run"); });
  assert.equal(blocked.freshness, "unavailable");
  assert.match(blocked.error ?? "", /allowlist/);
  const redirected = await fetchSource(kumaConfig, allowed, async () => new Response(null, { status: 302, headers: { Location: "https://other.example" } }));
  assert.equal(redirected.freshness, "unavailable");
  assert.match(redirected.error ?? "", /redirect/);
});

test("Status API response failures retain safe messages and request health metrics", async () => {
  const config = { id: "status-errors", provider: "atlassian-statuspage" as const, display_name: "Status errors", enabled: true, hostname: "status-page.example.net" };
  const cases = [
    { response: new Response(null, { status: 503 }), message: /HTTP 503/, retryable: true },
    { response: new Response("html", { headers: { "Content-Type": "text/html" } }), message: /non-JSON/, retryable: false },
    { response: new Response("{", { headers: { "Content-Type": "application/json" } }), message: /malformed JSON/, retryable: false },
    { response: new Response(null, { headers: { "Content-Type": "application/json" } }), message: /empty response/, retryable: false },
    { response: new Response("", { headers: { "Content-Type": "application/json", "Content-Length": "1000001" } }), message: /too large/, retryable: false },
  ];

  for (const item of cases) {
    const source = await fetchSource(config, allowed, async () => item.response.clone());
    assert.equal(source.freshness, "unavailable");
    assert.match(source.error ?? "", item.message);
    assert.equal(source.retryableError ?? false, item.retryable);
    assert.equal(source.requestStats?.requestCount, 1);
    assert.equal(source.requestStats?.failedRequestCount, 1);
  }
});

test("Statuspage uses ETag validators and reuses cached normalized data on 304", async () => {
  const summary = await fixture("statuspage-summary.json");
  const config = { id: "status-c", provider: "atlassian-statuspage" as const, display_name: "Sample status", enabled: true, hostname: "status-page.example.net" };
  const first = await fetchSource(config, allowed, async () => new Response(JSON.stringify(summary), { headers: { "Content-Type": "application/json", ETag: '"sample-v1"' } }), new Date("2026-01-02T03:04:00Z"));
  assert.equal(first.etag, '"sample-v1"');
  let sentValidator = "";
  const second = await fetchSource(config, allowed, async (_input, init) => {
    sentValidator = new Headers(init?.headers).get("If-None-Match") ?? "";
    return new Response(null, { status: 304, headers: { ETag: '"sample-v1"' } });
  }, new Date("2026-01-02T03:05:00Z"), first);
  assert.equal(sentValidator, '"sample-v1"');
  assert.equal(second.components.length, first.components.length);
  assert.equal(second.fetchedAt, "2026-01-02T03:05:00.000Z");
});

test("a Statuspage 304 clears an earlier stale fetch error and restores the last known summary", async () => {
  const summary = await fixture("statuspage-summary.json");
  const config = { id: "status-c", provider: "atlassian-statuspage" as const, display_name: "Sample status", enabled: true, hostname: "status-page.example.net" };
  const first = await fetchSource(config, allowed, async () => new Response(JSON.stringify(summary), { headers: { "Content-Type": "application/json", ETag: '"sample-v1"' } }), new Date("2026-01-02T03:04:00Z"));
  const failed = await fetchSource(config, allowed, async () => new Response("unavailable", { status: 503, headers: { "Content-Type": "application/json" } }), new Date("2026-01-02T03:05:00Z"), first);
  assert.equal(failed.freshness, "stale");
  assert.equal(failed.status, "stale");
  assert.equal(failed.error, "Status API returned HTTP 503.");
  assert.equal(failed.components[0].status, first.components[0].status);
  const recovered = await fetchSource(config, allowed, async (_input, init) => {
    assert.equal(new Headers(init?.headers).get("If-None-Match"), '"sample-v1"');
    return new Response(null, { status: 304, headers: { ETag: '"sample-v1"' } });
  }, new Date("2026-01-02T03:06:00Z"), failed);
  assert.equal(recovered.freshness, "fresh");
  assert.equal(recovered.status, first.status);
  assert.equal(recovered.error, undefined);
  assert.equal(recovered.components[0].status, first.components[0].status);
});

test("a Statuspage 304 does not restore the local stale sentinel as provider health", async () => {
  const summary = await fixture("statuspage-summary.json");
  const config = { id: "status-c", provider: "atlassian-statuspage" as const, display_name: "Sample status", enabled: true, hostname: "status-page.example.net" };
  const first = await fetchSource(config, allowed, async () => new Response(JSON.stringify(summary), { headers: { "Content-Type": "application/json", ETag: '"sample-v1"' } }), new Date("2026-01-02T03:04:00Z"));
  const legacyStale = {
    ...first,
    freshness: "stale" as const,
    status: "stale" as const,
    statusDescription: "Cached status data is older than 15 minutes",
    lastKnownStatus: "stale" as const,
    lastKnownStatusDescription: "Showing last successful status data",
  };
  const recovered = await fetchSource(config, allowed, async () => new Response(null, { status: 304, headers: { ETag: '"sample-v1"' } }), new Date("2026-01-02T03:06:00Z"), legacyStale);
  assert.equal(recovered.freshness, "fresh");
  assert.equal(recovered.status, "unknown");
  assert.equal(recovered.statusDescription, "Status API summary");
});

test("Uptime Kuma validators are independent for configuration and heartbeats", async () => {
  const [config, heartbeat] = await Promise.all([fixture("kuma-config.json"), fixture("kuma-heartbeat.json")]);
  const first = await fetchSource(kumaConfig, allowed, async (input) => new Response(JSON.stringify(String(input).includes("heartbeat") ? heartbeat : config), {
    headers: { "Content-Type": "application/json", ETag: String(input).includes("heartbeat") ? '"beat-v1"' : '"config-v1"' },
  }), new Date("2026-01-02T03:05:00Z"));
  let configValidator = "";
  let heartbeatValidator = "";
  const second = await fetchSource(kumaConfig, allowed, async (input, init) => {
    const url = String(input);
    const validator = new Headers(init?.headers).get("If-None-Match") ?? "";
    if (url.includes("/heartbeat/")) {
      heartbeatValidator = validator;
      return new Response(null, { status: 304, headers: { ETag: '"beat-v1"' } });
    }
    configValidator = validator;
    return new Response(null, { status: 304, headers: { ETag: '"config-v1"' } });
  }, new Date("2026-01-02T03:20:00Z"), first);
  assert.equal(configValidator, '"config-v1"');
  assert.equal(heartbeatValidator, '"beat-v1"');
  assert.equal(second.components[0].sampledAt, first.components[0].sampledAt, "304 keeps original monitor sample time");
  assert.equal(second.components[0].status, "stale", "revalidation never refreshes monitor health timestamps");
  assert.deepEqual(second.components[0].historyBuckets, first.components[0].historyBuckets, "304 keeps the prior heartbeat summaries without fabricating a new bucket");
  assert.equal(second.components[0].lastObservedStatus, "operational", "304 retains the actual last observed status separately from freshness");
  assert.equal(second.freshness, "stale");
  assert.equal(second.fetchedAt, "2026-01-02T03:20:00.000Z");
  const thirdCalls: string[] = [];
  await fetchSource(kumaConfig, allowed, async (input) => {
    thirdCalls.push(String(input));
    return new Response(JSON.stringify({ heartbeatList: {} }), { headers: { "Content-Type": "application/json" } });
  }, new Date("2026-01-02T03:21:00Z"), second);
  assert.equal(thirdCalls.length, 1);
  assert.match(thirdCalls[0], /heartbeat/);
});

test("source polling interval accepts only supported API values", async () => {
  const source = await fetchSource({ ...kumaConfig, poll_interval_seconds: 120 }, allowed, async () => {
    throw new Error("invalid poll configuration must not issue a request");
  });
  assert.equal(source.freshness, "unavailable");
  assert.match(source.error ?? "", /polling interval of 60 or 300 seconds/i);
  const valid = await fetchSource({ ...kumaConfig, poll_interval_seconds: 300 }, allowed, async (input) => new Response(JSON.stringify(String(input).includes("heartbeat")
    ? { heartbeatList: {} } : await fixture("kuma-config.json")), { headers: { "Content-Type": "application/json" } }));
  assert.equal(valid.freshness, "fresh");
});

test("Kuma source changes invalidate both endpoint validators", async () => {
  const [config, heartbeat] = await Promise.all([fixture("kuma-config.json"), fixture("kuma-heartbeat.json")]);
  const first = await fetchSource(kumaConfig, allowed, async (input) => new Response(JSON.stringify(String(input).includes("heartbeat") ? heartbeat : config), {
    headers: { "Content-Type": "application/json", ETag: '"v1"' },
  }), new Date("2026-01-02T03:05:00Z"));
  const validators: string[] = [];
  await fetchSource({ ...kumaConfig, slug: "other-page" }, allowed, async (input, init) => {
    validators.push(new Headers(init?.headers).get("If-None-Match") ?? "");
    return new Response(JSON.stringify(String(input).includes("heartbeat") ? heartbeat : config), { headers: { "Content-Type": "application/json" } });
  }, new Date("2026-01-02T03:06:00Z"), first);
  assert.deepEqual(validators, ["", ""]);
});

test("Kuma records request counts, response sizes, and independent cache metadata", async () => {
  const [config, heartbeat] = await Promise.all([fixture("kuma-config.json"), fixture("kuma-heartbeat.json")]);
  const source = await fetchSource(kumaConfig, allowed, async (input) => new Response(JSON.stringify(String(input).includes("heartbeat") ? heartbeat : config), {
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "public, max-age=0, must-revalidate",
      ...(String(input).includes("heartbeat") ? { "Last-Modified": "Fri, 02 Jan 2026 03:04:00 GMT" } : { ETag: '"config-v1"' }),
    },
  }), new Date("2026-01-02T03:05:00Z"));
  assert.deepEqual(source.requestStats && {
    requestCount: source.requestStats.requestCount,
    notModifiedCount: source.requestStats.notModifiedCount,
    failedRequestCount: source.requestStats.failedRequestCount,
  }, { requestCount: 2, notModifiedCount: 0, failedRequestCount: 0 });
  assert.ok((source.requestStats?.responseBytes ?? 0) > 0);
  assert.equal(source.cache?.statusPage?.etag, '"config-v1"');
  assert.equal(source.cache?.heartbeat?.lastModified, "Fri, 02 Jan 2026 03:04:00 GMT");
  assert.equal(source.cache?.statusPage?.cacheControl, "public, max-age=0, must-revalidate");
});

test("Kuma poll duration includes serialized request gaps without double-counting durations", async () => {
  const config = await fixture("kuma-config.json");
  const started = performance.now();
  const source = await fetchSource(kumaConfig, allowed, async (input) => {
    await new Promise((resolve) => setTimeout(resolve, 60));
    return new Response(JSON.stringify(String(input).includes("heartbeat") ? { heartbeatList: {} } : config), { headers: { "Content-Type": "application/json" } });
  });
  const elapsed = performance.now() - started;
  assert.equal(source.requestStats?.requestCount, 2);
  assert.ok(source.requestStats!.durationMs <= elapsed + 2);
  assert.ok(source.requestStats!.durationMs < elapsed * 1.5, "overlapping request times must not be summed");
});

test("Kuma uses Last-Modified independently when ETag is absent", async () => {
  const [config, heartbeat] = await Promise.all([fixture("kuma-config.json"), fixture("kuma-heartbeat.json")]);
  const first = await fetchSource(kumaConfig, allowed, async (input) => new Response(JSON.stringify(String(input).includes("heartbeat") ? heartbeat : config), {
    headers: { "Content-Type": "application/json", ...(String(input).includes("heartbeat") ? { ETag: '"beat-v1"' } : { "Last-Modified": "Fri, 02 Jan 2026 03:04:00 GMT" }) },
  }), new Date("2026-01-02T03:05:00Z"));
  const sent: string[] = [];
  const second = await fetchSource(kumaConfig, allowed, async (input, init) => {
    const headers = new Headers(init?.headers);
    sent.push(`${headers.get("If-None-Match") ?? ""}|${headers.get("If-Modified-Since") ?? ""}`);
    const url = String(input);
    if (url.includes("heartbeat")) return new Response(null, { status: 304, headers: { ETag: '"beat-v1"' } });
    return new Response(null, { status: 304, headers: { "Last-Modified": "Fri, 02 Jan 2026 03:04:00 GMT" } });
  }, new Date("2026-01-02T03:06:00Z"), first);
  assert.deepEqual(sent, ['"beat-v1"|']);
  assert.equal(second.requestStats?.notModifiedCount, 1);
  assert.equal(second.requestStats?.cacheHitCount, 1);
  assert.equal(second.freshness, "fresh");
});

test("Kuma does not cache no-store responses or trust unsolicited 304 responses", async () => {
  const [config, heartbeat] = await Promise.all([fixture("kuma-config.json"), fixture("kuma-heartbeat.json")]);
  const first = await fetchSource(kumaConfig, allowed, async (input) => new Response(JSON.stringify(String(input).includes("heartbeat") ? heartbeat : config), {
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ETag: '"must-not-reuse"' },
  }), new Date("2026-01-02T03:05:00Z"));
  const sent: string[] = [];
  await fetchSource(kumaConfig, allowed, async (_input, init) => {
    sent.push(new Headers(init?.headers).get("If-None-Match") ?? "");
    return new Response(JSON.stringify(config), { headers: { "Content-Type": "application/json" } });
  }, new Date("2026-01-02T03:20:00Z"), first);
  assert.deepEqual(sent, ["", ""]);
  const unsolicited = await fetchSource(kumaConfig, allowed, async () => new Response(null, { status: 304 }), new Date("2026-01-02T03:07:00Z"));
  assert.equal(unsolicited.freshness, "unavailable");
  assert.match(unsolicited.error ?? "", /304 without cached/);
});

test("Kuma skips status-page requests until config refresh is due", async () => {
  const config = await fixture("kuma-config.json");
  const first = await fetchSource(kumaConfig, allowed, async (input) => new Response(JSON.stringify(String(input).includes("heartbeat")
    ? { heartbeatList: { "101": [{ status: 1, time: "2026-01-02T03:04:05Z" }] } } : config), { headers: { "Content-Type": "application/json" } }), new Date("2026-01-02T03:05:00Z"));
  let calls = 0;
  const second = await fetchSource(kumaConfig, allowed, async (input) => {
    calls += 1;
    assert.match(String(input), /heartbeat/);
    return new Response(JSON.stringify({ heartbeatList: { "101": [{ status: 1, time: "2026-01-02T03:06:00Z" }] } }), { headers: { "Content-Type": "application/json" } });
  }, new Date("2026-01-02T03:06:00Z"), first);
  assert.equal(calls, 1);
  assert.equal(second.requestStats?.requestCount, 1);
  assert.equal(second.requestStats?.cacheHitCount, 1);
  assert.equal(second.components[0].sampledAt, "2026-01-02T03:06:00.000Z");
});

test("no-store directives disable both definition caching and source poll throttling", async () => {
  const config = await fixture("kuma-config.json");
  const sourceConfig = { ...kumaConfig, poll_interval_seconds: 300 };
  const first = await fetchSource(sourceConfig, allowed, async (input) => new Response(JSON.stringify(String(input).includes("heartbeat")
    ? { heartbeatList: { "101": [{ status: 1, time: "2026-01-02T03:04:05Z" }] } } : config), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } }), new Date("2026-01-02T03:05:00Z"));
  let calls = 0;
  await fetchSource(sourceConfig, allowed, async (input) => {
    calls += 1;
    return new Response(JSON.stringify(String(input).includes("heartbeat") ? { heartbeatList: {} } : config), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
  }, new Date("2026-01-02T03:06:00Z"), first);
  assert.equal(calls, 2);
});

test("configured source poll interval skips requests without inventing a history check", async () => {
  const config = await fixture("kuma-config.json");
  const sourceConfig = { ...kumaConfig, poll_interval_seconds: 300 };
  const first = await fetchSource(sourceConfig, allowed, async (input) => new Response(JSON.stringify(String(input).includes("heartbeat")
    ? { heartbeatList: { "101": [{ status: 1, time: "2026-01-02T03:04:05Z" }] } } : config), { headers: { "Content-Type": "application/json" } }), new Date("2026-01-02T03:05:00Z"));
  let calls = 0;
  const throttled = await fetchSource(sourceConfig, allowed, async () => { calls += 1; throw new Error("unexpected fetch"); }, new Date("2026-01-02T03:06:00Z"), first);
  assert.equal(calls, 0);
  assert.equal(throttled.requestStats?.requestCount, 0);
  assert.equal(throttled.requestStats?.cacheHitCount, 1);
  assert.equal(throttled.components.length, first.components.length);
  assert.deepEqual(throttled.components[0]?.historyBuckets, first.components[0]?.historyBuckets, "skipped polls do not invent a history observation");
});

test("a host failure retains stale Kuma history without retrying sibling endpoints", async () => {
  const config = await fixture("kuma-config.json");
  const first = await fetchSource(kumaConfig, allowed, fetchKumaMap(config, { "101": [
    { status: 1, time: "2026-01-02T03:04:05Z" },
  ] }), new Date("2026-01-02T03:05:00Z"));
  const failed = await fetchSource(kumaConfig, allowed, async () => { throw new Error("network down"); }, new Date("2026-01-02T03:21:00Z"), first);
  assert.equal(failed.freshness, "stale");
  assert.equal(failed.status, "stale");
  assert.equal(failed.components.length, first.components.length);
  assert.deepEqual(failed.components.map((component) => component.status), first.components.map((component) => component.status));
  assert.deepEqual(failed.components[0]?.historyBuckets, first.components[0]?.historyBuckets, "a failed fetch keeps the last observed history summary");
  assert.equal(failed.requestStats?.failedRequestCount, 1);
  assert.ok(Date.parse(failed.retryAfterAt ?? "") > Date.parse(failed.lastAttemptAt ?? ""));
});

test("source failure cooldown skips another request until retryAfterAt", async () => {
  const config = await fixture("kuma-config.json");
  const first = await fetchSource(kumaConfig, allowed, async (input) => new Response(JSON.stringify(String(input).includes("heartbeat")
    ? { heartbeatList: { "101": [{ status: 1, time: "2026-01-02T03:04:05Z" }] } } : config), { headers: { "Content-Type": "application/json" } }), new Date("2026-01-02T03:05:00Z"));
  const failed = await fetchSource(kumaConfig, allowed, async () => { throw new Error("network down"); }, new Date("2026-01-02T03:21:00Z"), first);
  let calls = 0;
  const cooled = await fetchSource(kumaConfig, allowed, async () => { calls += 1; throw new Error("unexpected retry"); }, new Date("2026-01-02T03:21:30Z"), failed);
  assert.equal(calls, 0);
  assert.equal(cooled.freshness, "stale");
  assert.equal(cooled.requestStats?.requestCount, 0);
  assert.equal(cooled.requestStats?.cacheHitCount, 1);
});

test("old Kuma heartbeat samples are marked stale without becoming operational", async () => {
  const [config, heartbeat] = await Promise.all([fixture("kuma-config.json"), fixture("kuma-heartbeat.json")]);
  const source = await fetchSource(kumaConfig, allowed, async (input) => new Response(JSON.stringify(String(input).includes("heartbeat") ? heartbeat : config), { headers: { "Content-Type": "application/json" } }), new Date("2026-01-03T00:00:00Z"));
  assert.equal(source.freshness, "stale");
  assert.equal(source.status, "stale");
  assert.equal(source.components[0].status, "stale");
});

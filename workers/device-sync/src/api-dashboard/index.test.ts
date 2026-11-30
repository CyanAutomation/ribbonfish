import assert from "node:assert/strict";
import { test } from "node:test";
import { loadDashboardSources } from "./index.ts";
import { parseApiDashboardConfig } from "./config.ts";

const baseSource = { provider: "uptime-kuma" as const, hostname: "status.example.org", slug: "page", enabled: true };

test("duplicate source endpoints share one poll and do not double-count upstream requests", async () => {
  const config = parseApiDashboardConfig({ sources: [
    { ...baseSource, id: "east", display_name: "East" },
    { ...baseSource, id: "west", display_name: "West" },
  ] });
  let calls = 0;
  const result = await loadDashboardSources(config, "status.example.org", async (input) => {
    calls += 1;
    return new Response(JSON.stringify(String(input).includes("heartbeat") ? { heartbeatList: { "101": [{ status: 1, time: "2026-01-02T03:04:05Z" }] } } : {
      config: { published: true }, publicGroupList: [{ id: "group", name: "Services", monitorList: [{ id: "101", name: "API" }] }],
    }), { headers: { "Content-Type": "application/json" } });
  }, new Date("2026-01-02T03:05:00Z"));
  const { sources } = result;
  assert.equal(calls, 2);
  assert.equal(sources[0].id, "east");
  assert.equal(sources[1].id, "west");
  assert.equal(sources[0].requestStats?.requestCount, 2);
  assert.equal(sources[1].requestStats?.requestCount, 0);
  assert.equal(sources[1].requestStats?.cacheHitCount, 1);
  assert.deepEqual(sources[0].components, sources[1].components);
  assert.equal(result.hostRequestStats[0].requestCount, 2);
  assert.equal(result.hostRequestStats[0].cacheHitCount, 1);
});

test("different Kuma pages on one host are serialized and report limiter pressure", async () => {
  const config = parseApiDashboardConfig({ sources: [
    { ...baseSource, id: "east", display_name: "East", slug: "east" },
    { ...baseSource, id: "west", display_name: "West", slug: "west" },
  ] });
  let calls = 0;
  let active = 0;
  let peak = 0;
  const result = await loadDashboardSources(config, "status.example.org", async (input) => {
    calls += 1;
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setTimeout(resolve, 1));
    active -= 1;
    const url = String(input);
    return new Response(JSON.stringify(url.includes("heartbeat") ? { heartbeatList: {} } : {
      config: { published: true }, publicGroupList: [{ id: url.endsWith("/east") ? "east-group" : "west-group", name: "Services", monitorList: [{ id: "101", name: "API" }] }],
    }), { headers: { "Content-Type": "application/json" } });
  }, new Date("2026-01-02T03:05:00Z"));

  assert.equal(calls, 4);
  assert.equal(peak, 1);
  assert.equal(result.sources.length, 2);
  assert.equal(result.hostRequestStats.length, 1);
  assert.equal(result.hostRequestStats[0].host, "status.example.org");
  assert.equal(result.hostRequestStats[0].requestCount, 4);
  assert.equal(result.hostRequestStats[0].peakConcurrency, 1);
  assert.equal(result.hostRequestStats[0].queuedRequestCount, 3);
  assert.ok(result.hostRequestStats[0].queueWaitMs >= 750);
});

test("a host 429 defers sibling sources and persists the shared cooldown", async () => {
  const config = parseApiDashboardConfig({ sources: [
    { ...baseSource, id: "east", display_name: "East", slug: "east" },
    { ...baseSource, id: "west", display_name: "West", slug: "west" },
  ] });
  let calls = 0;
  const failed = await loadDashboardSources(config, "status.example.org", async () => {
    calls += 1;
    return new Response(null, { status: 429, headers: { "Retry-After": "120" } });
  }, new Date());
  assert.equal(calls, 1);
  assert.equal(failed.hostRequestStats[0].cooldownSkippedRequestCount, 3);
  assert.ok(failed.sources.every((source) => Date.parse(source.retryAfterAt ?? "") > Date.now()));

  const duringCooldown = await loadDashboardSources(config, "status.example.org", async () => {
    calls += 1;
    return new Response(null, { status: 200 });
  }, new Date(), failed.sources);
  assert.equal(calls, 1);
  assert.equal(duringCooldown.hostRequestStats[0].requestCount, 0);
});

test("persisted host cooldown also protects a newly configured sibling source", async () => {
  const config = parseApiDashboardConfig({ sources: [
    { ...baseSource, id: "east", display_name: "East", slug: "east" },
    { ...baseSource, id: "west", display_name: "West", slug: "west" },
  ] });
  let calls = 0;
  const failed = await loadDashboardSources(config, "status.example.org", async () => {
    calls += 1;
    return new Response(null, { status: 429, headers: { "Retry-After": "120" } });
  }, new Date());

  const expanded = parseApiDashboardConfig({ sources: [
    ...config.sources,
    { ...baseSource, id: "new", display_name: "New page", slug: "new" },
  ] });
  const duringCooldown = await loadDashboardSources(expanded, "status.example.org", async () => {
    calls += 1;
    return new Response(JSON.stringify({ config: { published: true }, publicGroupList: [] }), { headers: { "Content-Type": "application/json" } });
  }, new Date(), failed.sources);
  assert.equal(calls, 1);
  assert.equal(duringCooldown.hostRequestStats[0].requestCount, 0);
  assert.equal(duringCooldown.hostRequestStats[0].cooldownSkippedRequestCount, 2);
  assert.ok(Date.parse(duringCooldown.sources.find((source) => source.id === "new")?.retryAfterAt ?? "") > Date.now());
});

test("same-host responses are fully read before the next request starts", async () => {
  const config = parseApiDashboardConfig({ sources: [
    { ...baseSource, id: "east", display_name: "East", slug: "east" },
    { ...baseSource, id: "west", display_name: "West", slug: "west" },
  ] });
  let activeBodies = 0;
  let peakBodies = 0;
  const encoder = new TextEncoder();
  await loadDashboardSources(config, "status.example.org", async (input) => {
    const url = String(input);
    const body = JSON.stringify(url.includes("heartbeat") ? { heartbeatList: {} } : {
      config: { published: true }, publicGroupList: [{ id: url.endsWith("/east") ? "east" : "west", name: "Services", monitorList: [] }],
    });
    let read = false;
    return new Response(new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (read) return;
        read = true;
        activeBodies += 1;
        peakBodies = Math.max(peakBodies, activeBodies);
        await new Promise((resolve) => setTimeout(resolve, 5));
        controller.enqueue(encoder.encode(body));
        controller.close();
        activeBodies -= 1;
      },
    }), { headers: { "Content-Type": "application/json" } });
  }, new Date("2026-01-02T03:05:00Z"));

  assert.equal(peakBodies, 1);
});

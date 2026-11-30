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
  const sources = await loadDashboardSources(config, "status.example.org", async (input) => {
    calls += 1;
    return new Response(JSON.stringify(String(input).includes("heartbeat") ? { heartbeatList: { "101": [{ status: 1, time: "2026-01-02T03:04:05Z" }] } } : {
      config: { published: true }, publicGroupList: [{ id: "group", name: "Services", monitorList: [{ id: "101", name: "API" }] }],
    }), { headers: { "Content-Type": "application/json" } });
  }, new Date("2026-01-02T03:05:00Z"));
  assert.equal(calls, 2);
  assert.equal(sources[0].id, "east");
  assert.equal(sources[1].id, "west");
  assert.equal(sources[0].requestStats?.requestCount, 2);
  assert.equal(sources[1].requestStats?.requestCount, 0);
  assert.equal(sources[1].requestStats?.cacheHitCount, 1);
  assert.deepEqual(sources[0].components, sources[1].components);
});

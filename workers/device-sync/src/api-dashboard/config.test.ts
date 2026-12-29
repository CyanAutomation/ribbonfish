import assert from "node:assert/strict";
import { test } from "node:test";
import { parseApiDashboardConfig } from "./config.ts";

const sources = [
  { id: "west", provider: "atlassian-statuspage", display_name: "Western services", enabled: true, hostname: "west.example.org" },
  { id: "north", provider: "uptime-kuma", display_name: "Northern services", enabled: true, hostname: "north.example.org", slug: "public" },
] as const;

test("legacy dashboard configuration defaults to cards without changing its sources", () => {
  const config = parseApiDashboardConfig({ sources, width: 1920, height: 1080 });
  assert.equal(config.layout, "cards");
  assert.equal(config.comparison, undefined);
  assert.equal(config.sources[0].id, "west");
});

test("comparison layout validates and keeps explicit source-to-component identity mappings", () => {
  const comparison = {
    groups: [{
      id: "core",
      name: "Core services",
      rows: [
        { id: "api", label: "Public API", component_ids: { west: "status-api-7", north: "42" } },
        { id: "search", label: "Search", component_ids: { west: "status-search" } },
      ],
    }],
  };
  const config = parseApiDashboardConfig({ sources, layout: "comparison", comparison });
  assert.equal(config.layout, "comparison");
  assert.deepEqual(config.comparison, comparison);
});

test("comparison mappings reject empty or unknown mappings and duplicate component identity", () => {
  assert.throws(() => parseApiDashboardConfig({ sources, layout: "comparison", comparison: {
    groups: [{ id: "core", name: "Core", rows: [
      { id: "one", label: "One", component_ids: {} },
    ] }],
  } }), /at least one source mapping/i);
  const comparison = {
    groups: [{ id: "core", name: "Core", rows: [
      { id: "one", label: "One", component_ids: { west: "same", rogue: "other" } },
    ] }],
  };
  assert.throws(() => parseApiDashboardConfig({ sources, layout: "comparison", comparison }), /unknown source/i);
  assert.throws(() => parseApiDashboardConfig({ sources, layout: "comparison", comparison: {
    groups: [{ id: "core", name: "Core", rows: [
      { id: "one", label: "One", component_ids: { west: "same" } },
      { id: "two", label: "Two", component_ids: { west: "same" } },
    ] }],
  } }), /mapped more than once/i);
  assert.throws(() => parseApiDashboardConfig({ sources, layout: "comparison", comparison: {
    groups: [{ id: "core", name: "Core", rows: [
      { id: "one", label: "One", component_ids: { west: "invalid\ncomponent" } },
    ] }],
  } }), /one line/i);
});

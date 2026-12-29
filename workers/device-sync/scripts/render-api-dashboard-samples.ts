import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { renderDashboardPNG } from "../src/api-dashboard/render.ts";
import type { DashboardComparison, DashboardDisplayModel } from "../src/api-dashboard/model.ts";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const exampleRoot = resolve(packageRoot, "../../examples/api-dashboard");
type VisualDashboard = { width: number; height: number; sources: any[]; display: DashboardDisplayModel };
type VisualScenario = { name: string; value: VisualDashboard };

function healthyDashboard(base: { width: number; height: number; sources: any[] }): VisualDashboard {
  const value: VisualDashboard = { ...structuredClone(base), display: { layout: "cards" } };
  for (const source of value.sources) {
    source.freshness = "fresh";
    source.status = "operational";
    source.error = undefined;
    source.incidents = [];
    source.maintenance = [];
    for (const component of source.components) if (!component.isGroup) component.status = "operational";
  }
  return value;
}

function officeSource(id: string, displayName: string, hostname: string, names: string[], provider: "atlassian-statuspage" | "uptime-kuma" = "atlassian-statuspage") {
  const customerGroup = { id: `${id}-customer`, name: "Customer services", order: 0 };
  const sharedGroup = { id: `${id}-shared`, name: "Shared services", order: 1 };
  const components = [
    { id: customerGroup.id, name: customerGroup.name, status: "operational", sampledAt: null, groupId: null, groupName: null, isGroup: true, groupOrder: 0, componentOrder: 0 },
    ...names.slice(0, 4).map((name, index) => ({ id: `${id}-customer-${index}`, name, status: "operational", sampledAt: null, groupId: customerGroup.id, groupName: customerGroup.name, groupOrder: 0, componentOrder: index + 1 })),
    { id: sharedGroup.id, name: sharedGroup.name, status: "operational", sampledAt: null, groupId: null, groupName: null, isGroup: true, groupOrder: 1, componentOrder: 5 },
    ...names.slice(4).map((name, index) => ({ id: `${id}-shared-${index}`, name, status: "operational", sampledAt: null, groupId: sharedGroup.id, groupName: sharedGroup.name, groupOrder: 1, componentOrder: index + 6 })),
  ];
  return {
    id, provider, displayName, hostname,
    fetchedAt: "2026-11-05T12:00:00.000Z", freshness: "fresh", status: "operational",
    statusDescription: "All systems operational", groups: [customerGroup, sharedGroup], components, incidents: [],
    maintenance: [{ id: `${id}-maintenance`, name: "Sample flight-planning service v4.2.0 update", status: "scheduled", impact: "maintenance", updatedAt: "2026-11-05T11:45:00.000Z", scheduledFor: "2026-11-06T02:00:00.000Z", scheduledUntil: "2026-11-06T03:30:00.000Z", componentNames: names.slice(0, 2) }],
  };
}

function officeCards(base: VisualDashboard): VisualDashboard {
  return {
    width: base.width,
    height: base.height,
    display: { layout: "cards" },
    sources: [
      officeSource("west", "West region services", "status-west.example.net", ["Flight search", "Booking API", "Check-in", "Payment service", "Public website", "Notifications"]),
      officeSource("north", "North region services", "monitor-north.example.net", ["Search API", "Booking API", "Mobile check-in", "Payment service", "Public website", "Messaging"], "uptime-kuma"),
    ],
  };
}

function componentID(source: any, name: string): string {
  const component = source.components.find((item: any) => !item.isGroup && item.name === name);
  if (!component) throw new Error(`Synthetic service ${name} was not found in ${source.id}.`);
  return component.id;
}

function comparisonDashboard(office: VisualDashboard): VisualDashboard {
  const value = structuredClone(office);
  const rows = [
    ["search", "Search", "Flight search", "Search API"],
    ["booking", "Booking API", "Booking API", "Booking API"],
    ["check-in", "Check-in", "Check-in", "Mobile check-in"],
    ["payment", "Payment", "Payment service", "Payment service"],
    ["website", "Public website", "Public website", "Public website"],
    ["messaging", "Messaging", "Notifications", "Messaging"],
  ] as const;
  const comparison: DashboardComparison = { groups: [{ id: "customer-facing", name: "Customer-facing services", rows: rows.map(([id, label, west, north]) => ({
    id,
    label,
    component_ids: { west: componentID(value.sources[0], west), north: componentID(value.sources[1], north) },
  })) }] };
  value.display = { layout: "comparison", comparison };
  return value;
}

function issueComparison(value: VisualDashboard): VisualDashboard {
  const output = structuredClone(value);
  const rows = output.display.comparison!.groups[0].rows;
  output.sources[0].components.find((component: any) => component.id === rows[2].component_ids.west).status = "degraded";
  output.sources[0].status = "degraded";
  output.sources[0].incidents = [{ id: "office-incident", name: "Synthetic elevated booking latency", status: "investigating", impact: "major", updatedAt: "2026-11-05T11:58:00.000Z" }];
  output.sources[1].components.find((component: any) => component.id === rows[4].component_ids.north).status = "down";
  output.sources[1].status = "down";
  output.sources[1].incidents = [{ id: "office-incident-2", name: "Synthetic public web outage", status: "identified", impact: "critical", updatedAt: "2026-11-05T11:59:00.000Z" }];
  output.sources[1].maintenance = [{ id: "office-maintenance", name: "Synthetic network update", status: "scheduled", impact: "maintenance", updatedAt: "2026-11-05T11:45:00.000Z", scheduledFor: "2026-11-06T02:00:00.000Z", scheduledUntil: "2026-11-06T03:30:00.000Z", componentNames: ["Messaging"] }];
  return output;
}

function staleAndFailedComparison(value: VisualDashboard): VisualDashboard {
  const output = structuredClone(value);
  Object.assign(output.sources[0], { freshness: "stale", status: "stale", fetchedAt: "2026-11-05T11:40:00.000Z" });
  for (const component of output.sources[0].components) if (!component.isGroup) component.status = "stale";
  Object.assign(output.sources[1], { freshness: "unavailable", status: "stale", error: "Synthetic timeout", groups: [], components: [], incidents: [], maintenance: [], cache: { heartbeat: { contentFetchedAt: "2026-11-05T11:40:00.000Z" } } });
  return output;
}

function comparisonScenarios(office: VisualDashboard): VisualScenario[] {
  const scenarios: VisualScenario[] = [];
  for (const [width, height] of [[1920, 1080], [1280, 720]]) {
    const healthy: VisualDashboard = { ...structuredClone(office), width, height };
    scenarios.push({ name: `comparison-healthy-${width}x${height}`, value: healthy });
    scenarios.push({ name: `comparison-incidents-${width}x${height}`, value: issueComparison(healthy) });
    scenarios.push({ name: `comparison-stale-failed-${width}x${height}`, value: staleAndFailedComparison(healthy) });
  }
  for (const [width, height] of [[1600, 1200], [640, 480], [640, 360], [3840, 2160]]) {
    scenarios.push({ name: `comparison-healthy-${width}x${height}`, value: { ...structuredClone(office), width, height } });
  }
  const missing: VisualDashboard = structuredClone(office);
  missing.sources[0].components.reverse();
  missing.sources[0].displayName = "A long synthetic regional service source name for overflow checks";
  const rows = missing.display.comparison!.groups[0].rows;
  rows[0].label = "A long synthetic public search service with an extended description";
  rows[5].component_ids.north = "missing-notification-service";
  rows.push({ id: "unmapped", label: "Unmapped capacity service", component_ids: { west: "west-capacity-missing" } });
  for (const [width, height] of [[1920, 1080], [1280, 720]]) {
    scenarios.push({ name: `comparison-missing-long-${width}x${height}`, value: { ...structuredClone(missing), width, height } });
  }
  return scenarios;
}

function providerLayoutScenarios(): VisualScenario[] {
  const office = officeCards({ width: 1920, height: 1080, display: { layout: "cards" }, sources: [] });
  const scenarios: VisualScenario[] = [];
  for (const [width, height] of [[1920, 1080], [1280, 720]]) {
    for (const source of office.sources) {
      const provider = source.provider === "atlassian-statuspage" ? "statuspage" : "uptime-kuma";
      scenarios.push({ name: `office-${provider}-cards-${width}x${height}`, value: {
        width, height, display: { layout: "cards" }, sources: [structuredClone(source)],
      } });
    }
    scenarios.push({ name: `office-statuspage-kuma-comparison-${width}x${height}`, value: comparisonDashboard({
      ...office, width, height,
    }) });
  }
  return scenarios;
}

function cardScenarios(healthy: VisualDashboard, base: VisualDashboard): VisualScenario[] {
  const clone = () => structuredClone(healthy);
  const scenarios: VisualScenario[] = [{ name: "all-services-operational", value: clone() }];
  const maintenanceAgenda = structuredClone(base);
  maintenanceAgenda.sources[0].maintenance[0].scheduledFor = "2026-11-06T02:00:00.000Z";
  maintenanceAgenda.sources[1].maintenance[0].scheduledFor = "2026-11-07T02:00:00.000Z";
  scenarios.push({ name: "maintenance-agenda-row", value: maintenanceAgenda });

  const degraded = clone();
  degraded.sources[0].components[0].status = "degraded";
  degraded.sources[0].status = "degraded";
  scenarios.push({ name: "degraded-service", value: degraded });
  const down = clone();
  down.sources[2].components[0].status = "down";
  down.sources[2].status = "down";
  down.sources[2].incidents = [{ id: "incident-down", name: "Customer identity service unavailable", status: "identified", impact: "major", updatedAt: "2026-11-05T11:57:00.000Z" }];
  scenarios.push({ name: "service-down", value: down });
  const incident = clone();
  incident.sources[0].incidents = [{ id: "incident-active", name: "Elevated API response times", status: "investigating", impact: "minor", updatedAt: "2026-11-05T11:58:00.000Z" }];
  scenarios.push({ name: "active-incident", value: incident });
  const maintenance = clone();
  maintenance.sources[1].maintenance = [{ id: "maintenance-active", name: "Sample flight-planning service v4.2.0 update", status: "scheduled", impact: "maintenance", updatedAt: "2026-11-05T11:45:00.000Z", scheduledFor: "2026-11-06T02:00:00.000Z" }];
  maintenance.sources[1].components[0].status = "maintenance";
  scenarios.push({ name: "scheduled-maintenance", value: maintenance });

  const partial = clone();
  Object.assign(partial.sources.at(-1), { freshness: "unavailable", status: "stale", statusDescription: "Status source unavailable", error: "Status API request timed out.", cache: { summary: { contentFetchedAt: "2026-11-05T11:40:00.000Z" } }, groups: [], components: [], incidents: [], maintenance: [] });
  scenarios.push({ name: "partial-source-failure", value: partial });
  const stale = clone();
  Object.assign(stale.sources[0], { freshness: "stale", status: "stale", fetchedAt: "2026-11-05T12:10:00.000Z" });
  for (const component of stale.sources[0].components) if (!component.isGroup) {
    Object.assign(component, { status: "stale", sampledAt: "2026-11-05T11:50:00.000Z", history: [{ at: "2026-11-05T11:50:00.000Z", status: "operational" }] });
  }
  scenarios.push({ name: "stale-monitor-data", value: stale });
  const unavailable = clone();
  for (const source of unavailable.sources) Object.assign(source, { freshness: "unavailable", status: "stale", statusDescription: "Status source unavailable", error: "Status API request timed out.", cache: { summary: { contentFetchedAt: "2026-11-05T11:40:00.000Z" } }, groups: [], components: [], incidents: [], maintenance: [] });
  scenarios.push({ name: "all-sources-unavailable", value: unavailable });

  const largeGroup = clone();
  largeGroup.sources = [largeGroup.sources[0]];
  largeGroup.sources[0].groups = [{ id: "edge", name: "Core network and application infrastructure services", order: 0 }];
  largeGroup.sources[0].components = Array.from({ length: 72 }, (_, index) => ({ id: `service-${index}`, name: `Synthetic monitored service ${index + 1}`, status: "operational", sampledAt: "2026-11-05T11:59:40.000Z", groupId: "edge", groupName: "Core network and application infrastructure services", groupOrder: 0, componentOrder: index }));
  scenarios.push({ name: "large-monitor-group", value: largeGroup });
  const longNames = clone();
  longNames.sources = [longNames.sources[0]];
  longNames.sources[0].displayName = "Synthetic customer identity and account provisioning platform across the western processing region";
  longNames.sources[0].groups = [{ id: "long-group", name: "Regional authentication, authorization and account lifecycle services", order: 0 }];
  longNames.sources[0].components = [{ id: "long-name", name: "Customer identity and account provisioning service across the regional transaction processing network", status: "degraded", sampledAt: "2026-11-05T11:59:30.000Z", groupId: "long-group", groupName: "Regional authentication, authorization and account lifecycle services", groupOrder: 0, componentOrder: 0 }];
  longNames.sources[0].status = "degraded";
  longNames.sources[0].incidents = [{ id: "long-incident", name: "Intermittent elevated response latency affecting identity verification", status: "investigating", impact: "minor", updatedAt: "2026-11-05T11:58:00.000Z" }];
  scenarios.push({ name: "long-component-names", value: longNames });
  scenarios.push({ name: "realistic-seven-source", value: { ...base, display: { layout: "cards" } } });
  return scenarios;
}

function visualScenarios(input: { width: number; height: number; sources: any[] }): VisualScenario[] {
  const healthy = healthyDashboard(input);
  const officeWithMaintenance = officeCards(healthy);
  const officeWithoutMaintenance: VisualDashboard = structuredClone(officeWithMaintenance);
  for (const source of officeWithoutMaintenance.sources) source.maintenance = [];
  const comparison = comparisonDashboard(officeWithoutMaintenance);
  return [
    ...cardScenarios(healthy, officeWithMaintenance),
    { name: "office-statuspage-display", value: officeWithMaintenance },
    { name: "office-statuspage-no-maintenance", value: officeWithoutMaintenance },
    ...comparisonScenarios(comparison),
    ...providerLayoutScenarios(),
  ];
}

const fixture = JSON.parse(await readFile(new URL("../src/api-dashboard/fixtures/realistic-seven-source.json", import.meta.url), "utf8"));
const scenarios = visualScenarios(fixture);
const outputDirectory = join(exampleRoot, "visual-samples");
await mkdir(outputDirectory, { recursive: true });

for (const scenario of scenarios) {
  const png = await renderDashboardPNG(scenario.value.sources, scenario.value.width, scenario.value.height, scenario.value.display);
  await writeFile(join(outputDirectory, `${scenario.name}.png`), png);
  if (scenario.name === "realistic-seven-source") await writeFile(join(exampleRoot, "status-dashboard.png"), png);
}

process.stdout.write(`Rendered ${scenarios.length} dashboard sample images to ${outputDirectory}\n`);

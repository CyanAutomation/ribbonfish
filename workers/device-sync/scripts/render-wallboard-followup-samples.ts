import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { renderDashboardPNG } from "../src/api-dashboard/render.ts";
import type { DashboardComparison, DashboardDisplayModel, DashboardSource } from "../src/api-dashboard/model.ts";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const exampleRoot = resolve(packageRoot, "../../examples/api-dashboard");
const fixture = JSON.parse(await readFile(new URL("../src/api-dashboard/fixtures/wallboard-followup.json", import.meta.url), "utf8")) as WallboardFixture;

type DemoProvider = "uptime-kuma" | "atlassian-statuspage";
type DemoService = { id: string; label: string };
type DemoRegion = { id: string; provider: DemoProvider; display_name: string; hostname: string; service_count: number };
type ComparisonRegion = Omit<DemoRegion, "service_count"> & { component_order: string[] };
type WallboardFixture = {
  reference_at: string;
  regions: DemoRegion[];
  comparison: {
    group_id: string;
    group_name: string;
    row_order: string[];
    regions: ComparisonRegion[];
    services: DemoService[];
  };
};
type VisualScenario = { name: string; width: number; height: number; sources: DashboardSource[]; display: DashboardDisplayModel };

function makeRegion(input: DemoRegion): DashboardSource {
  return {
    id: input.id,
    provider: input.provider,
    displayName: input.display_name,
    hostname: input.hostname,
    fetchedAt: fixture.reference_at,
    freshness: "fresh",
    status: "operational",
    statusDescription: "Synthetic healthy state",
    components: Array.from({ length: input.service_count }, (_, index) => ({
      id: `${input.id}-service-${index + 1}`,
      name: `Synthetic service ${index + 1}`,
      status: "operational" as const,
      sampledAt: fixture.reference_at,
      groupId: null,
      groupName: null,
      componentOrder: index,
    })),
    incidents: [],
    maintenance: [],
  };
}

function makeComparisonSource(input: ComparisonRegion, services: DemoService[]): DashboardSource {
  const serviceByID = new Map(services.map((service) => [service.id, service]));
  return {
    id: input.id,
    provider: input.provider,
    displayName: input.display_name,
    hostname: input.hostname,
    fetchedAt: fixture.reference_at,
    freshness: "fresh",
    status: "operational",
    statusDescription: "Synthetic healthy state",
    components: input.component_order.map((serviceID, index) => {
      const service = serviceByID.get(serviceID);
      if (!service) throw new Error(`Synthetic component ${serviceID} was not found for ${input.id}.`);
      return {
        id: `${input.id}-${serviceID}`,
        name: service.label,
        status: "operational" as const,
        sampledAt: fixture.reference_at,
        groupId: null,
        groupName: null,
        componentOrder: index,
      };
    }),
    incidents: [],
    maintenance: [],
  };
}

function buildComparison(regions: DashboardSource[]): DashboardComparison {
  const services = new Map(fixture.comparison.services.map((service) => [service.id, service]));
  return {
    groups: [{
      id: fixture.comparison.group_id,
      name: fixture.comparison.group_name,
      rows: fixture.comparison.row_order.map((serviceID) => {
        const service = services.get(serviceID);
        if (!service) throw new Error(`Synthetic comparison row ${serviceID} was not found.`);
        const component_ids = Object.fromEntries(regions.map((region) => [region.id, `${region.id}-${serviceID}`]));
        return { id: service.id, label: service.label, component_ids };
      }),
    }],
  };
}

const healthySources = fixture.regions.map(makeRegion);
const scenarios: VisualScenario[] = [];
for (const [width, height] of [[1920, 1080], [1280, 720], [640, 360]]) {
  scenarios.push({ name: `wallboard-followup-healthy-cards-${width}x${height}`, width, height, sources: structuredClone(healthySources), display: { layout: "cards" } });
}

const exceptions = structuredClone(healthySources);
const dense = exceptions.find((source) => source.provider === "uptime-kuma")!;
dense.components[0].status = "down";
dense.components[1].status = "degraded";
dense.components[2].status = "unknown";
dense.status = "down";
scenarios.push({ name: "wallboard-followup-dense-exceptions-1280x720", width: 1280, height: 720, sources: exceptions, display: { layout: "cards" } });

const staleUnavailable = structuredClone(healthySources);
const stale = staleUnavailable.find((source) => source.provider === "uptime-kuma")!;
stale.freshness = "stale";
stale.status = "stale";
for (const component of stale.components) component.status = "stale";
const unavailable = staleUnavailable.find((source) => source.provider === "atlassian-statuspage")!;
unavailable.freshness = "unavailable";
unavailable.status = "stale";
unavailable.error = "Synthetic source timeout";
unavailable.components = [];
scenarios.push({ name: "wallboard-followup-stale-unavailable-1280x720", width: 1280, height: 720, sources: staleUnavailable, display: { layout: "cards" } });

const comparisonSources = fixture.comparison.regions.map((region) => makeComparisonSource(region, fixture.comparison.services));
const comparison = buildComparison(comparisonSources);
for (const [width, height] of [[1920, 1080], [1280, 720], [640, 360]]) {
  scenarios.push({ name: `wallboard-followup-symmetric-comparison-${width}x${height}`, width, height,
    sources: structuredClone(comparisonSources), display: { layout: "comparison", comparison } });
}

const outputDirectory = join(exampleRoot, "visual-samples");
await mkdir(outputDirectory, { recursive: true });
for (const scenario of scenarios) {
  const png = await renderDashboardPNG(scenario.sources, scenario.width, scenario.height, scenario.display);
  await writeFile(join(outputDirectory, `${scenario.name}.png`), png);
}
process.stdout.write(`Rendered ${scenarios.length} synthetic wallboard samples to ${outputDirectory}\n`);

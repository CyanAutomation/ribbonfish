// @typecheck-node-test
import assert from "node:assert/strict";
import { test } from "node:test";
import { dashboardSVG, renderDashboardPNG } from "./render.ts";
import { dashboardColors } from "./render-health.ts";
import { dashboardLayoutMetrics, dashboardLayoutTokens, historyLegendMetrics, shortRegionHeading, sourcePublicAddress, svgCheckHistory, svgEventPanel, svgFreshnessBadge, svgGroupSummary, svgHealthOverview, svgHistoryLegend, svgMaintenanceAgenda, svgPanel, svgProviderIdentity, svgProviderLabel, svgServiceRow, svgSourceAddress, svgSourceNotice, svgStatusBadge, svgStatusBadgeWidth, svgStatusDot, svgText, truncateText } from "./render-components.ts";
import type { DashboardDisplayModel, DashboardSource } from "./model.ts";

const sample: DashboardSource = { id: "source-1", provider: "uptime-kuma", displayName: "<SCRIPT>alert('x')</SCRIPT>", fetchedAt: "2026-01-01T00:00:00.000Z", freshness: "fresh", status: "operational", statusDescription: "All systems operational", incidents: [], maintenance: [], components: [
  { id: "1", name: "A very long component name that cannot fit in a compact dashboard and must be shortened safely", status: "operational", latencyMs: 87, sampledAt: null, groupId: "g", groupName: "Primary group" },
  { id: "2", name: "Unknown service", status: "unknown", sampledAt: null, groupId: "g", groupName: "Primary group" },
] };

function relativeLuminance(hex: string): number {
  const channels = hex.slice(1).match(/../g)!.map((channel) => Number.parseInt(channel, 16) / 255);
  const linear = channels.map((channel) => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
  return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
}

function contrastRatio(first: string, second: string): number {
  const luminances = [relativeLuminance(first), relativeLuminance(second)].sort((a, b) => b - a);
  return (luminances[0] + 0.05) / (luminances[1] + 0.05);
}

function sourceCardRects(svg: string): RegExpMatchArray[] {
  const pattern = new RegExp(String.raw`<rect x="([\d.]+)" y="([\d.]+)" width="([\d.]+)" height="([\d.]+)" rx="[\d.]+" fill="${dashboardLayoutTokens.panel}" stroke="${dashboardLayoutTokens.border}"`, "g");
  return [...svg.matchAll(pattern)];
}

function svgTextMetrics(svg: string): Array<{ text: string; x: number; y: number; fontSize: number; anchor: string; left: number; right: number }> {
  return [...svg.matchAll(/<text\b([^>]*)>([\s\S]*?)<\/text>/g)].map(([, attributes, content]) => {
    const value = (name: string) => new RegExp(`${name}="([^"]+)"`).exec(attributes)?.[1];
    const text = content;
    const x = Number(value("x"));
    const y = Number(value("y"));
    const fontSize = Number(value("font-size"));
    const anchor = value("text-anchor") ?? "start";
    const width = text.length * fontSize * 0.58;
    const left = anchor === "end" ? x - width : anchor === "middle" ? x - width / 2 : x;
    return { text, x, y, fontSize, anchor, left, right: left + width };
  });
}

function svgAttributeNumber(attributes: string, name: string): number {
  return Number(new RegExp(`${name}="([\\d.]+)"`).exec(attributes)?.[1]);
}

test("dashboard surfaces retain the original shared navy palette hierarchy", () => {
  assert.equal(dashboardLayoutTokens.canvas, "#0b1422");
  assert.equal(dashboardLayoutTokens.panel, "#142238");
  assert.equal(dashboardLayoutTokens.raised, "#202d40");
  assert.equal(dashboardLayoutTokens.border, "#566e8c");
  assert.equal(dashboardLayoutTokens.group, "#172a45");
  assert.equal(dashboardLayoutTokens.rowAlternate, "#1a2d48");
});

test("summary badge gives a deterministic all-service tally without green uncertainty", () => {
  const makeSources = (): DashboardSource[] => ["statuspage", "kuma"].map((sourceID) => ({
    ...sample,
    id: sourceID,
    provider: sourceID === "statuspage" ? "atlassian-statuspage" : "uptime-kuma",
    displayName: sourceID === "statuspage" ? "Statuspage services" : "Kuma services",
    components: Array.from({ length: 36 }, (_, index) => ({
      ...sample.components[0], id: `${sourceID}-${index}`, name: `Synthetic service ${index + 1}`, status: "operational",
    })),
  }));
  const comparisonFor = (sources: DashboardSource[]) => ({ layout: "comparison" as const, comparison: { groups: [{ id: "services", name: "Services", rows: Array.from({ length: 36 }, (_, index) => ({
    id: `service-${index}`, label: `Service ${index + 1}`, component_ids: { statuspage: `statuspage-${index}`, kuma: `kuma-${index}` },
  })) }] } });
  const cases = [
    { name: "healthy", expected: "72/72 Operational", color: dashboardColors.operational, operational: true, mutate: (_sources: DashboardSource[]) => {} },
    { name: "degraded", expected: "Degraded · 71/72 operational", color: dashboardColors.degraded, operational: false, mutate: (sources: DashboardSource[]) => {
      sources[0].status = "degraded";
      sources[0].components[0].status = "degraded";
    } },
    { name: "stale", expected: "Stale · 36 unconfirmed", color: dashboardColors.stale, operational: false, mutate: (sources: DashboardSource[]) => {
      sources[1].freshness = "stale";
      sources[1].status = "stale";
      for (const component of sources[1].components) component.status = "stale";
    } },
    { name: "unavailable", expected: "Unavailable", color: dashboardColors.stale, operational: false, mutate: (sources: DashboardSource[]) => {
      for (const source of sources) {
        source.freshness = "unavailable";
        source.status = "stale";
        source.components = [];
      }
    } },
  ];

  for (const scenario of cases) for (const layout of ["cards", "comparison"] as const) {
    const sources = makeSources();
    scenario.mutate(sources);
    const display = layout === "comparison" ? comparisonFor(sources) : { layout: "cards" as const };
    const svg = dashboardSVG(sources, 1920, 1080, display);
    const badge = svg.match(/<g role="status" aria-label="([^"]+)" data-health-badge="true">([\s\S]*?)<\/g>/);
    assert.equal(badge?.[1], scenario.expected, `${scenario.name} ${layout} badge label`);
    assert.ok(badge?.[2].includes(`stroke="${scenario.color}"`), `${scenario.name} ${layout} badge outline reflects its state`);
    const state = scenario.name === "healthy" ? "operational" : scenario.name;
    assert.ok(svg.includes(`data-health-glyph="${state}"`), `${scenario.name} ${layout} badge glyph reflects its state`);
    assert.ok(svg.includes(`>${scenario.expected}</text>`),
      `${scenario.name} ${layout} keeps the complete critical badge label visible`);
    assert.equal(scenario.color === dashboardColors.operational, scenario.operational,
      `${scenario.name} uses green only for confirmed operational health`);
  }
});

test("summary badge reflows beside the title without clipping at office and compact sizes", () => {
  const unavailable = ["statuspage", "kuma"].map((id) => ({
    ...sample, id, displayName: `${id} services`, freshness: "unavailable" as const, status: "stale" as const, components: [],
  }));
  for (const [width, height] of [[1920, 1080], [1280, 720], [640, 360]]) {
    const svg = dashboardSVG(unavailable, width, height);
    const badge = svg.match(/<g role="status" aria-label="([^"]+)" data-health-badge="true"><rect x="([\d.]+)" y="([\d.]+)" width="([\d.]+)" height="([\d.]+)"[^>]*stroke-width="([\d.]+)"/);
    assert.ok(badge, `${width}x${height} renders an accessible health badge`);
    const badgeX = Number(badge![2]);
    const badgeY = Number(badge![3]);
    assert.ok(badgeX >= 0 && badgeX + Number(badge![4]) <= width, `${width}x${height} badge stays inside the viewport`);
    assert.ok(badgeY >= 0 && badgeY + Number(badge![5]) <= height, `${width}x${height} badge stays inside the viewport`);
    const scale = Number(badge![5]) / 60;
    const stroke = Number(badge![6]);
    const paintedTop = badgeY - stroke / 2;
    const paintedRight = badgeX + Number(badge![4]) + stroke / 2;
    assert.ok(Math.abs(paintedTop - dashboardLayoutMetrics.safeInset * scale) < 0.01,
      `${width}x${height} painted outline respects the shared top safe inset`);
    assert.ok(Math.abs(width - paintedRight - dashboardLayoutMetrics.safeInset * scale) < 0.01,
      `${width}x${height} painted outline respects the shared content right inset`);
    assert.ok(badgeY + Number(badge![5]) + stroke / 2 < Math.max(dashboardLayoutMetrics.summaryHeaderHeight * scale, 116),
      `${width}x${height} badge stays within the reserved summary header`);
    assert.equal(Number(svg.match(/<text x="[\d.]+" y="([\d.]+)" fill="#c0cede"[^>]*>OPERATIONS STATUS/ )?.[1]),
      dashboardLayoutMetrics.summaryLabelBaseline * scale, `${width}x${height} left header label aligns with the safe area`);
    assert.equal(Number(svg.match(/<text x="[\d.]+" y="([\d.]+)" fill="#[0-9a-f]+" font-family="Ribbon Sans" font-size="[\d.]+" font-weight="700">Monitoring data unavailable/ )?.[1]),
      width === 640 ? 62 : dashboardLayoutMetrics.summaryHeadlineBaseline * scale, `${width}x${height} headline keeps its spacing below the header label`);
    assert.equal(badge![1], "Unavailable");
    const title = svg.match(/<text x="([\d.]+)" y="([\d.]+)" fill="#[0-9a-f]+" font-family="Ribbon Sans" font-size="([\d.]+)" font-weight="700">Monitoring data unavailable<\/text>/);
    assert.ok(title, `${width}x${height} retains the unavailable headline`);
    assert.ok(Number(title![1]) + "Monitoring data unavailable".length * Number(title![3]) * 0.6 <= badgeX,
      `${width}x${height} title leaves room for the right-side badge`);
    const textY = [...svg.matchAll(/<text x="[^"]+" y="([\d.]+)"/g)].map((match) => Number(match[1]));
    assert.ok(textY.every((value) => value > 0 && value < height), `${width}x${height} badge and summary text stay on screen`);
  }
});

test("unavailable summary badge does not imply an incomplete source total is fully counted", () => {
  const stale: DashboardSource = {
    ...sample,
    id: "stale-region",
    freshness: "stale",
    status: "stale",
    components: Array.from({ length: 6 }, (_, index) => ({ ...sample.components[0], id: `stale-${index}`, status: "stale" })),
  };
  const unavailable: DashboardSource = {
    ...sample,
    id: "unavailable-region",
    freshness: "unavailable",
    status: "stale",
    components: [],
  };

  for (const [width, height] of [[1920, 1080], [1280, 720], [640, 360]]) {
    const svg = dashboardSVG([stale, unavailable], width, height);
    const badge = svg.match(/<g role="status" aria-label="([^"]+)" data-health-badge="true">([\s\S]*?)<\/g>/);
    assert.equal(badge?.[1], "Unavailable");
    assert.match(svg, />Unavailable<\/text>/, `${width}x${height} avoids a misleading complete tally`);
  }
});

test("640x360 summary lines reserve separate measured baselines for source totals and last success", () => {
  const fresh: DashboardSource = { ...sample, id: "fresh", components: [{ ...sample.components[0], id: "fresh-api" }] };
  const unavailable: DashboardSource = {
    ...sample, id: "unavailable", freshness: "unavailable", status: "stale", components: [],
    cache: { summary: { contentFetchedAt: "2026-01-01T12:20:00.000Z" } },
  };
  const nodes = svgTextMetrics(dashboardSVG([fresh, unavailable], 640, 360));
  const sourceSummary = nodes.find((node) => node.text.startsWith("2 configured sources"));
  const freshnessEvidence = nodes.find((node) => node.text.startsWith("Last successful update"));

  assert.ok(sourceSummary, "the source summary is visible");
  assert.ok(freshnessEvidence, "the last successful update is visible");
  const baselineGap = freshnessEvidence!.y - sourceSummary!.y;
  const requiredGap = (sourceSummary!.fontSize + freshnessEvidence!.fontSize) * 0.72;
  assert.ok(baselineGap >= requiredGap,
    `the 640x360 summary reserves enough baseline space (${baselineGap}px >= ${requiredGap}px)`);
});

test("SVG text is escaped and dashboard output is deterministic", () => {
  const first = dashboardSVG([sample]);
  const second = dashboardSVG([structuredClone(sample)]);
  assert.equal(first, second);
  assert.match(first, /&lt;script&gt;/i);
  assert.doesNotMatch(first, /<script\b/i);
  assert.match(first, /Unknown service/);
});

test("comparison grid uses explicit IDs, stable configured order, and labelled missing states", () => {
  const west: DashboardSource = {
    ...sample,
    id: "west",
    displayName: "West region",
    components: [
      { ...sample.components[0], id: "search-west", name: "Search (west provider label)", status: "operational" },
      { ...sample.components[0], id: "api-west", name: "API (west provider label)", status: "degraded" },
      { ...sample.components[0], id: "same-name-west", name: "Database", status: "down" },
    ],
  };
  const north: DashboardSource = {
    ...sample,
    id: "north",
    displayName: "North region",
    components: [
      { ...sample.components[0], id: "api-north", name: "API north", status: "operational" },
      { ...sample.components[0], id: "search-north", name: "Search north", status: "unknown" },
    ],
  };
  const display: DashboardDisplayModel = {
    layout: "comparison" as const,
    comparison: { groups: [{ id: "platform", name: "Platform services", rows: [
      { id: "api", label: "API", component_ids: { west: "api-west", north: "api-north" } },
      { id: "search", label: "Search", component_ids: { west: "search-west", north: "search-north" } },
      { id: "database-primary", label: "Database primary", component_ids: { west: "same-name-west", north: "database-north-missing" } },
      { id: "notifications", label: "Notifications", component_ids: { west: "notification-west" } },
    ] }] },
  };
  const svg = dashboardSVG([west, north], 1920, 1080, display);
  assert.match(svg, /Comparison grid/);
  assert.ok(svg.indexOf("API</text>") < svg.indexOf("Search</text>"), "configured row order is stable");
  assert.ok(svg.indexOf("West region</text>") < svg.indexOf("North region</text>"), "source columns keep configured order");
  assert.match(svg, /Degraded/);
  assert.match(svg, /Unknown/);
  assert.match(svg, /Missing service/);
  assert.match(svg, /Not mapped/);
  assert.doesNotMatch(svg, /Database primary[\s\S]*?Database north provider label/);
});

test("sparse explicit comparison uses readable adaptive text aligned with the status glyph", () => {
  const logical = ["Search", "Public API", "Identity", "Billing", "Messaging", "Notifications"];
  const sources = [
    { ...sample, id: "status-west", provider: "atlassian-statuspage" as const, displayName: "West synthetic region", components: logical.map((name, index) => ({
      ...sample.components[0], id: `west-${name}`, name, status: "operational" as const, componentOrder: index,
    })) },
    { ...sample, id: "status-east", provider: "atlassian-statuspage" as const, displayName: "East synthetic region", components: [...logical].reverse().map((name, index) => ({
      ...sample.components[0], id: `east-${name}`, name, status: "operational" as const, componentOrder: index,
    })) },
  ];
  const comparison: DashboardDisplayModel = { layout: "comparison", comparison: { groups: [{ id: "services", name: "Synthetic services", rows: logical.map((label) => ({
    id: label.toLowerCase().replaceAll(" ", "-"), label,
    component_ids: { "status-west": `west-${label}`, "status-east": `east-${label}` },
  })) }] } };
  const svg = dashboardSVG(sources, 1920, 1080, comparison);
  const statusText = /<text[^>]*data-comparison-cell-status="true"[^>]*font-size="([\d.]+)"[^>]*>(?:Operational|Degraded|Down|Maintenance|Pending|Unknown|Stale)<\/text>/.exec(svg);
  const statusGlyph = /<g data-comparison-status-glyph="operational"><g data-health-glyph="operational" aria-hidden="true" transform="translate\(([\d.]+) ([\d.]+)\) scale\(([\d.]+)\)"/.exec(svg);

  assert.ok(statusText && statusGlyph, "the mapped status has a marked label and shape-led glyph for bound checks");
  assert.ok(Number(statusText![1]) >= 22, `sparse 1080p comparison state text is enlarged (${statusText![1]}px)`);
  const node = svgTextMetrics(svg).find((item) => item.text === "Operational" && item.fontSize === Number(statusText![1]));
  assert.ok(node, "comparison status text geometry is available");
  const glyphScale = Number(statusGlyph![3]);
  assert.ok(glyphScale * 16 >= 24, "comparison state glyphs have a clear shape at 1080p");
  const dotCenterY = Number(statusGlyph![2]) + 8 * glyphScale;
  const textCenterY = node!.y - node!.fontSize * 0.35;
  assert.ok(Math.abs(dotCenterY - textCenterY) <= 4,
    `comparison status glyph and text center together (${dotCenterY}px vs ${textCenterY}px)`);
});

test("comparison lookup treats prototype-named source IDs as unmapped unless explicitly mapped", () => {
  const constructorSource: DashboardSource = {
    ...sample,
    id: "constructor",
    displayName: "Constructor region",
    components: [{ ...sample.components[0], id: "constructor-api", name: "API", status: "operational" }],
  };
  const stringSource: DashboardSource = {
    ...sample,
    id: "toString",
    displayName: "String region",
    components: [{ ...sample.components[0], id: "string-api", name: "API", status: "operational" }],
  };
  const display: DashboardDisplayModel = { layout: "comparison", comparison: { groups: [{ id: "core", name: "Core", rows: [
    { id: "api", label: "API", component_ids: { toString: "string-api" } },
  ] }] } };

  const svg = dashboardSVG([constructorSource, stringSource], 1920, 1080, display);
  assert.match(svg, /Not mapped/);
  assert.match(svg, /Operational/);
  assert.doesNotMatch(svg, /Missing service/);
});

test("comparison grid uses 16:9 and 4:3 viewports without clipping", () => {
  const sources = ["west", "north"].map((sourceID) => ({ ...sample, id: sourceID,
    components: Array.from({ length: 6 }, (_, index) => ({ ...sample.components[0], id: `${sourceID}-${index}`, name: `${sourceID} service ${index + 1}` })) }));
  const display: DashboardDisplayModel = { layout: "comparison", comparison: { groups: [{ id: "core", name: "Core services", rows: [
    ...Array.from({ length: 6 }, (_, index) => ({ id: `service-${index}`, label: `Service ${index + 1}`, component_ids: { west: `west-${index}`, north: `north-${index}` } })),
  ] }] } };
  for (const [width, height] of [[1920, 1080], [1280, 720], [1600, 1200], [3840, 2160]]) {
    const svg = dashboardSVG(sources, width, height, display);
    const labelY = svgTextMetrics(svg).find((node) => node.text === "Service 6")?.y ?? Number.NaN;
    assert.ok(labelY / height > 0.78, `${width}x${height} should use more of the available display height`);
    assert.ok(labelY < height - 25, `${width}x${height} comparison labels must stay on screen`);
  }
});

test("minimum supported viewports keep the summary and service status text on screen", () => {
  const sources = ["west", "north"].map((sourceID) => ({ ...sample, id: sourceID,
    components: [{ ...sample.components[0], id: `${sourceID}-api`, name: `${sourceID} API` }] }));
  const display: DashboardDisplayModel = { layout: "comparison", comparison: { groups: [{ id: "core", name: "Core", rows: [
    { id: "api", label: "Public API", component_ids: { west: "west-api", north: "north-api" } },
  ] }] } };
  for (const [width, height] of [[640, 360], [640, 480]]) {
    const svg = dashboardSVG(sources, width, height, display);
    assert.match(svg, /All systems operational/);
    assert.match(svg, /Public API/);
    assert.match(svg, /Operational/);
    const textY = [...svg.matchAll(/<text x="[^"]+" y="([\d.]+)"/g)].map((match) => Number(match[1]));
    assert.ok(textY.length > 0 && textY.every((value) => value > 0 && value < height), `${width}x${height} text stays inside the capture viewport`);
  }
});

test("comparison grid does not present stale or failed sources as healthy and escapes labels", () => {
  const stale: DashboardSource = {
    ...sample,
    id: "west",
    displayName: "West <region>",
    freshness: "stale",
    status: "stale",
    error: "Synthetic timeout",
    components: [{ ...sample.components[0], id: "api-west", name: "API", status: "operational" }],
  };
  const unavailable: DashboardSource = {
    ...sample,
    id: "north",
    displayName: "North region",
    freshness: "unavailable",
    status: "stale",
    components: [],
  };
  const display: DashboardDisplayModel = {
    layout: "comparison" as const,
    comparison: { groups: [{ id: "core", name: "Core <systems>", rows: [
      { id: "api", label: "API & auth", component_ids: { west: "api-west", north: "api-north" } },
    ] }] },
  };
  const svg = dashboardSVG([stale, unavailable], 1280, 720, display);
  assert.match(svg, /Core &lt;systems&gt;/);
  assert.match(svg, /API &amp; auth/);
  assert.match(svg, /Unconfirmed/);
  assert.match(svg, /Feed unavailable/);
  assert.doesNotMatch(svg, /<text[^>]*>Operational<\/text>/);
});

test("comparison layout keeps unconfigured provider services visible in stable source-specific groups", () => {
  const west: DashboardSource = { ...sample, id: "west", displayName: "West", components: [
    { ...sample.components[0], id: "service-z", name: "Zebra queue" },
    { ...sample.components[0], id: "service-a", name: "Account API" },
  ] };
  const north: DashboardSource = { ...sample, id: "north", displayName: "North", components: [
    { ...sample.components[0], id: "north-worker", name: "Worker" },
  ] };
  const display: DashboardDisplayModel = { layout: "comparison", comparison: { groups: [{ id: "matched", name: "Matched services", rows: [
    { id: "booking", label: "Booking", component_ids: { west: "booking-west", north: "booking-north" } },
  ] }] } };
  const svg = dashboardSVG([west, north], 1920, 1080, display);
  assert.match(svg, /Other services · West/);
  assert.match(svg, /Other services · North/);
  assert.ok(svg.indexOf("Account API") < svg.indexOf("Zebra queue"), "extra rows sort by service name, not provider order");
  assert.match(svg, /Account API/);
  assert.match(svg, /Zebra queue/);
  assert.match(svg, /Worker/);
});

test("disabled sources are labelled separately and do not make active sources stale", () => {
  const disabled: DashboardSource = { ...sample, disabled: true, freshness: "unavailable", status: "unknown", components: [] };
  const svg = dashboardSVG([sample, disabled]);
  assert.match(svg, />Disabled · 1\/2 confirmed<\/text>/);
  assert.match(svg, /Source is disabled and not polled/);
  assert.match(svg, /2 configured sources · 2 monitored services · 1 disabled source/);
  assert.match(svg, />1\/2 operational · 1 unknown<\/text>/);
  assert.doesNotMatch(svg, /0 stale|0 pending/);
  assert.doesNotMatch(svg, /Monitoring data unavailable|Monitoring data delayed/);
});

test("dashboard layout ranks unhealthy sources first without reordering its input", () => {
  const healthy: DashboardSource = {
    ...sample,
    id: "healthy-source",
    displayName: "Healthy source",
    components: [{ ...sample.components[0], name: "Healthy component", status: "operational" }],
  };
  const down: DashboardSource = {
    ...sample,
    id: "down-source",
    displayName: "Down source",
    components: [{ ...sample.components[0], name: "Down component", status: "down" }],
  };
  const sources = [healthy, down];
  const originalSources = [...sources];

  const svg = dashboardSVG(sources);

  assert.ok(svg.indexOf("Down source") < svg.indexOf("Healthy source"));
  assert.deepEqual(sources, originalSources);
});

test("fresh incident sources receive deterministic emphasis while their service rows stay visible", () => {
  const quiet: DashboardSource = {
    ...sample,
    id: "quiet",
    displayName: "Quiet region",
    components: [{ ...sample.components[0], id: "quiet-api", name: "Quiet API", status: "operational" }],
  };
  const incident: DashboardSource = {
    ...sample,
    id: "incident",
    displayName: "Affected region",
    components: [{ ...sample.components[0], id: "affected-api", name: "Affected API", status: "operational" }],
    incidents: [{ id: "incident-1", name: "Synthetic elevated error rate", status: "investigating", impact: "major", updatedAt: "2026-01-01T00:00:00Z" }],
  };
  const svg = dashboardSVG([quiet, incident]);
  assert.ok(svg.indexOf("Affected region") < svg.indexOf("Quiet region"));
  assert.match(svg, /Affected API/);
  assert.match(svg, /Synthetic elevated error rate/);
});

test("groups with unhealthy services render before healthy groups", () => {
  const grouped: DashboardSource = {
    ...sample,
    groups: [
      { id: "healthy", name: "Healthy systems", order: 0 },
      { id: "affected", name: "Affected systems", order: 1 },
    ],
    components: [
      { ...sample.components[0], id: "healthy-service", name: "Healthy API", groupId: "healthy", groupName: "Healthy systems", status: "operational" },
      { ...sample.components[0], id: "affected-service", name: "Affected API", groupId: "affected", groupName: "Affected systems", status: "down" },
    ],
  };

  const svg = dashboardSVG([grouped]);

  assert.ok(svg.indexOf("Affected systems") < svg.indexOf("Healthy systems"));
  assert.ok(svg.indexOf("Affected API") < svg.indexOf("Healthy API"));
});

test("card row sorting keeps configured order with deterministic name and ID ties", () => {
  const components = [
    { ...sample.components[0], id: "zulu", name: "Zulu service", status: "operational" as const, componentOrder: 2 },
    { ...sample.components[0], id: "beta", name: "Beta service", status: "operational" as const, componentOrder: 2 },
    { ...sample.components[0], id: "gamma", name: "Gamma service", status: "operational" as const, componentOrder: 9 },
    { ...sample.components[0], id: "alpha", name: "Alpha service", status: "operational" as const, componentOrder: 1 },
  ];
  const make = (ordered: typeof components) => ({ ...sample, components: ordered });
  const labels = (svg: string) => [...svg.matchAll(/<text x="[\d.]+" y="[\d.]+" fill="#f4f7fa" font-size="[\d.]+">([^<]+)<\/text>/g)].map((match) => match[1]);
  const first = labels(dashboardSVG([make(components)]));
  const second = labels(dashboardSVG([make([...components].reverse())]));

  assert.deepEqual(first, ["Alpha service", "Beta service", "Zulu service", "Gamma service"]);
  assert.deepEqual(second, first, "provider response order cannot change ties after configured order is applied");
});

test("overflow and active event footer labels occupy separate rows", () => {
  const crowded: DashboardSource = {
    ...sample,
    components: Array.from({ length: 100 }, (_, index) => ({ ...sample.components[0], id: String(index), name: `Component ${index}`, status: "down" })),
    incidents: [{ id: "incident-1", name: "Active incident", status: "investigating", impact: "major", updatedAt: null }],
  };
  const svg = dashboardSVG([crowded]);
  const overflowY = Number(svg.match(/<g role="status" aria-label="[^"]+" data-health-overflow="true" data-hidden-services="\d+"><rect x="[^"]+" y="([\d.]+)"/)?.[1]);
  const overflowHeight = Number(svg.match(/<g role="status" aria-label="[^"]+" data-health-overflow="true" data-hidden-services="\d+"><rect x="[\d.]+" y="[\d.]+" width="[\d.]+" height="([\d.]+)"/)?.[1]);
  const eventTop = Number(svg.match(/<rect x="[\d.]+" y="([\d.]+)" width="[\d.]+" height="[\d.]+" rx="[\d.]+" fill="#202d40"\/>[\s\S]*?<g role="status" aria-label="Incident:/)?.[1]);
  const eventsY = Number(svg.match(/<text x="[^"]+" y="([\d.]+)"[^>]*>Active incident/)?.[1]);
  assert.ok(Number.isFinite(overflowY));
  assert.ok(Number.isFinite(overflowHeight));
  assert.ok(Number.isFinite(eventTop));
  assert.ok(overflowY + overflowHeight < eventTop, "overflow status stays above the incident panel without overlap");
  assert.ok(Number.isFinite(eventsY));
  assert.ok(Math.abs(overflowY - eventsY) >= 18, `footer baselines are too close: ${overflowY} and ${eventsY}`);
});

test("provider group parents render as headings instead of duplicate monitored services", () => {
  const grouped: DashboardSource = {
    ...sample,
    provider: "atlassian-statuspage",
    components: [
      { id: "database-group", name: "Database", status: "degraded", sampledAt: null, groupId: null, groupName: null, isGroup: true, groupOrder: 0, componentOrder: 0 },
      { id: "database-primary", name: "Primary database", status: "degraded", sampledAt: null, groupId: "database-group", groupName: "Database", groupOrder: 0, componentOrder: 1 },
    ],
  };
  const svg = dashboardSVG([grouped]);
  assert.match(svg, />Database<\/text>/);
  assert.match(svg, />Primary database<\/text>/);
  assert.doesNotMatch(svg, /Database \(group\)/);
});

test("long text uses supported ASCII ellipses rather than missing font glyphs", () => {
  const longName = { ...sample, displayName: "Synthetic source name with an intentionally long label", components: [{ ...sample.components[0], name: "Synthetic service name with many details that must be shortened to fit the screen" }] };
  const svg = dashboardSVG([longName, ...Array.from({ length: 6 }, (_, index) => ({ ...sample, id: `source-${index + 2}` }))]);
  assert.match(svg, /\.\.\./);
  assert.doesNotMatch(svg, /…/);
});

test("small source sets show their public page addresses, provider, and update time", () => {
  const kuma: DashboardSource = {
    ...sample,
    displayName: "Operations status",
    hostname: "monitor-west.example.org",
    slug: "west",
    fetchedAt: "2026-01-01T12:34:00.000Z",
  };
  const svg = dashboardSVG([kuma, { ...kuma, id: "source-2", displayName: "Operations status", hostname: "monitor-east.example.org", slug: "east" }]);
  const cards = sourceCardRects(svg);
  assert.equal(cards.length, 2);
  assert.ok(Number(cards[0][3]) > 800, "two sources should use wide cards on a 1920px canvas");
  assert.ok(Number(cards[0][4]) > 700, "source cards should use the available vertical screen space");
  assert.match(svg, /https:\/\/monitor-west\.example\.org\/status\/west/);
  assert.match(svg, /https:\/\/monitor-east\.example\.org\/status\/east/);
  assert.match(svg, /Checked 12:34 UTC/);
});

test("regional cards use concise headings and align service identities across regions", () => {
  const makeRegion = (id: string, displayName: string, groupID: string, services: Array<{ name: string; status: "operational" | "down"; order: number }>): DashboardSource => ({
    ...sample,
    id,
    provider: "atlassian-statuspage",
    displayName,
    hostname: `${id}.synthetic.example.org`,
    groups: [{ id: groupID, name: "Services", order: id === "west" ? 9 : 1 }],
    components: services.map((service) => ({
      ...sample.components[0], id: `${id}-${service.name.toLowerCase().replaceAll(" ", "-")}`,
      name: service.name, status: service.status, groupId: groupID, groupName: "Services", componentOrder: service.order,
    })),
  });
  const west = makeRegion("west", "Status Page West Europe & UK", "west-services", [
    { name: "OData", status: "down", order: 0 }, { name: "Crew swap", status: "operational", order: 1 },
  ]);
  const north = makeRegion("north", "Status Page North America", "north-services", [
    { name: "Crew swap", status: "down", order: 0 }, { name: "OData", status: "operational", order: 1 },
  ]);
  const svg = dashboardSVG([west, north], 1920, 1080);
  const textNodes = svgTextMetrics(svg);
  const cards = sourceCardRects(svg);
  const cardFor = (index: number) => ({ left: Number(cards[index]![1]), right: Number(cards[index]![1]) + Number(cards[index]![3]) });
  const rowY = (name: string, card: ReturnType<typeof cardFor>) => textNodes.find((node) => node.text === name && node.x >= card.left && node.x < card.right)?.y;
  const westCard = cardFor(0);
  const northCard = cardFor(1);

  assert.match(svg, />West Europe &amp; UK<\/text>/);
  assert.match(svg, />North America<\/text>/);
  assert.doesNotMatch(svg, /Status Page (?:West|North)/);
  assert.match(svg, /https:\/\/west\.synthetic\.example\.org\//);
  assert.match(svg, /https:\/\/north\.synthetic\.example\.org\//);
  assert.equal(rowY("Crew swap", westCard), rowY("Crew swap", northCard), "the same service identity stays on the same row in both regions");
  assert.equal(rowY("OData", westCard), rowY("OData", northCard), "the same service identity stays on the same row in both regions");
  assert.ok(rowY("Crew swap", westCard)! < rowY("OData", westCard)!, "service rows use the same stable name order in each region");
  const serviceRows = [...svg.matchAll(/<g role="img" data-service-row="true" data-service-state="([^"]+)" data-service-status="([^"]*)"/g)];
  assert.equal(serviceRows.length, 4);
  assert.equal(serviceRows.filter(([, state]) => state === "operational").length, 2);
  assert.ok(serviceRows.filter(([, state]) => state === "operational").every(([, , status]) => status === ""), "healthy service glyphs do not repeat the word Operational on every row");
  assert.ok(serviceRows.filter(([, state]) => state === "down").every(([, , status]) => status === "Down"), "exception rows keep an explicit status label");
  const downGlyph = svg.match(/data-service-row="true" data-service-state="down"[\s\S]*?<g data-health-glyph="down" aria-hidden="true" transform="translate\([\d.]+ [\d.]+\) scale\(([\d.]+)\)"/);
  assert.ok(downGlyph && Number(downGlyph[1]) * 16 >= 24, "service status glyphs have a clear shape at 1080p");
});

test("dense 720p layouts keep cards readable and center the final partial row", () => {
  const sources = Array.from({ length: 7 }, (_, index) => ({ ...sample, id: `source-${index}`, displayName: `Operations source ${index + 1}` }));
  const svg = dashboardSVG(sources, 1280, 720);
  const cards = sourceCardRects(svg);
  assert.equal(cards.length, 7);
  assert.ok(Number(cards[0][4]) > 160, "three-card rows reserve legible history-key separation and keep usable card height");
  const serviceTextSize = Number(svg.match(/<text x="[\d.]+" y="[\d.]+" fill="#f4f7fa" font-size="([\d.]+)">Unknown service<\/text>/)?.[1]);
  assert.ok(serviceTextSize >= 13, `dense 720p service names stay at least 13px (${serviceTextSize}px)`);
  assert.notEqual(cards[0][1], cards[1][1]);
  assert.notEqual(cards[1][1], cards[2][1]);
  assert.equal(cards[6][1], cards[1][1], "the single card on the last row should be centered");
  assert.notEqual(cards[6][2], cards[1][2]);
});

test("compact cards keep the source health label and omit full-card details", () => {
  const sources = Array.from({ length: 30 }, (_, index) => ({ ...sample, id: `source-${index}` }));
  const svg = dashboardSVG(sources, 3840, 2160);

  assert.match(svg, />1\/2 operational · 1 unknown<\/text>/);
  assert.doesNotMatch(svg, /Data fresh/);
  assert.doesNotMatch(svg, /Checked 00:00 UTC/);
});

test("source health badges do not squeeze longer card titles", () => {
  const sources = Array.from({ length: 4 }, (_, index) => ({ ...sample, id: `source-${index}`, displayName: "North America services" }));
  const svg = dashboardSVG(sources);
  assert.match(svg, />North America services<\/text>/);
  assert.match(svg, />1\/2 operational · 1 unknown<\/text>/);
});

test("narrow source cards keep public page addresses and freshness visible", () => {
  const sources = Array.from({ length: 4 }, (_, index) => ({
    ...sample,
    id: `source-${index}`,
    displayName: `Source ${index + 1}`,
    hostname: `monitor-${index + 1}.example.org`,
    slug: `page-${index + 1}`,
  }));
  const svg = dashboardSVG(sources);
  for (const source of sources) assert.match(svg, new RegExp(`https:\\/\\/${source.hostname}\\/status\\/${source.slug}`));
  assert.match(svg, /Checked 00:00 UTC/);
});

test("shared SVG primitives escape text and render status panels, dots, and badges", () => {
  assert.equal(svgText("<service & 'status'>"), "&lt;service &amp; &apos;status&apos;&gt;");
  assert.equal(truncateText("long-name", 6), "lon...");
  assert.ok(svgPanel(1, 2, 30, 40, 1, "#20c997").includes(`stroke="${dashboardLayoutTokens.border}"`));
  assert.match(svgSourceNotice({ x: 0, y: 0, width: 320, scale: 1, title: "Feed unavailable", detail: "HTTP 403 & blocked", color: "#ff647c", unavailable: true }), /HTTP 403 &amp; blocked/);
  assert.match(svgStatusDot(4, 5, 6, "#ff647c"), /<circle cx="4" cy="5" r="6" fill="#ff647c"\/>/);
  assert.match(svgStatusBadge(0, 0, 200, 50, 1, "Down", "#ff647c"), />Down<\/text>/);
  assert.match(svgHealthOverview(10, 20, 1000, 1, [{ label: "Operational", count: 2, color: "#20c997" }, { label: "Down", count: 1, color: "#ff647c" }]), />2 Operational<\/text>/);
  assert.match(svgHealthOverview(10, 20, 1000, 1, [{ label: '<img onerror="x">', count: 1, color: "#20c997" }]), /&lt;img onerror=&quot;x&quot;&gt;/);
  assert.match(svgProviderIdentity(10, 20, 1, "Uptime Kuma", "status.example.com"), /Uptime Kuma<\/tspan><tspan> \| status\.example\.com/);
  assert.match(svgProviderLabel(10, 20, 1, "Uptime Kuma"), />Uptime Kuma<\/text>/);
  assert.equal(shortRegionHeading("Status Page West Europe & UK"), "West Europe & UK");
  assert.equal(shortRegionHeading("  Statuspage: North   America  "), "North America");
  assert.equal(shortRegionHeading("North America"), "North America");
  assert.doesNotMatch(svgProviderIdentity(10, 20, 1, "Uptime Kuma", "<SCRIPT>alert(1)</SCRIPT>"), /<\/?script\b/i);
  assert.match(svgServiceRow({ x: 10, y: 30, right: 600, scale: 1, name: "API <edge>", status: "Down", color: "#ff647c" }), /API &lt;edge&gt;/);
  const summary = svgGroupSummary({ x: 10, y: 30, right: 600, scale: 1, label: "more operational", count: 2, history: ["operational", "down"] });
  assert.match(summary, />2 more operational<\/text>/);
  assert.match(summary, />UTC<\/text>/);
  assert.match(summary, />check<\/text>/);
  assert.equal((svgCheckHistory({ x: 0, y: 0, width: 100, height: 8, states: ["operational", "down"] }).match(/<rect /g) ?? []).length, 2);
  assert.doesNotMatch(svgServiceRow({ x: 10, y: 30, right: 600, scale: 1, name: "API", status: "Operational", color: "#20c997" }), /120 ms/);
});

test("source identity derives public pages from validated hosts and provider paths", () => {
  assert.equal(sourcePublicAddress({ provider: "atlassian-statuspage", hostname: "WEST.Example.org" }), "https://west.example.org/");
  assert.equal(sourcePublicAddress({ provider: "uptime-kuma", hostname: "kuma.example.org", slug: "north_america-2" }), "https://kuma.example.org/status/north_america-2");
  assert.equal(sourcePublicAddress({ provider: "atlassian-statuspage", hostname: "https://user:token@status.example.org/api/v2?key=secret#private" }), undefined);
  assert.equal(sourcePublicAddress({ provider: "atlassian-statuspage", hostname: "status.example.org&token=secret" }), undefined);
  assert.equal(sourcePublicAddress({ provider: "atlassian-statuspage", hostname: "status.internal" }), undefined);
  assert.equal(sourcePublicAddress({ provider: "uptime-kuma", hostname: "kuma.example.org", slug: "../api?token=secret" }), undefined);
});

test("source address SVG is escaped, accessible, and clipped to its column without exposing query data", () => {
  const longHost = `${Array.from({ length: 12 }, (_, index) => `long-subdomain-${index}`).join(".")}.status.example.org`;
  const source = { provider: "uptime-kuma", hostname: longHost, slug: "north-1" } as const;
  const address = sourcePublicAddress(source)!;
  const svg = svgSourceAddress({ x: 10, y: 30, width: 240, scale: 1, source });
  assert.match(svg, /data-source-address="true"/);
  assert.match(svg, /aria-label="Public source address: https:\/\//);
  assert.match(svg, /\.\.\./, "long address text uses a visible ellipsis instead of overflowing");
  assert.match(svg, new RegExp(address.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "the full safe address remains available to assistive tools");
  assert.doesNotMatch(svg, /\/api\/|token=|#private/);
});

test("card and comparison layouts show each source's own public address below its region name", () => {
  const west: DashboardSource = { ...sample, id: "west-address", provider: "atlassian-statuspage", displayName: "Status Page West Europe", hostname: "west.synthetic.example.org" };
  const north: DashboardSource = { ...sample, id: "north-address", provider: "uptime-kuma", displayName: "North America", hostname: "kuma.synthetic.example.org", slug: "north" };
  const cardSvg = dashboardSVG([west, north], 1920, 1080);
  assert.match(cardSvg, /https:\/\/west\.synthetic\.example\.org\//);
  assert.match(cardSvg, /https:\/\/kuma\.synthetic\.example\.org\/status\/north/);
  assert.ok(cardSvg.indexOf("West Europe") < cardSvg.indexOf("https://west.synthetic.example.org/"));
  const comparison: DashboardDisplayModel = { layout: "comparison", comparison: { groups: [{ id: "core", name: "Core", rows: [
    { id: "status", label: "Status", component_ids: { "west-address": "1", "north-address": "1" } },
  ] }] } };
  const comparisonSvg = dashboardSVG([west, north], 1920, 1080, comparison);
  assert.match(comparisonSvg, /https:\/\/west\.synthetic\.example\.org\//);
  assert.match(comparisonSvg, /https:\/\/kuma\.synthetic\.example\.org\/status\/north/);
  assert.doesNotMatch(comparisonSvg, /\/api\/status-page\//);
});

test("source card outlines meet the minimum non-text contrast against the dashboard background", () => {
  const panel = svgPanel(1, 2, 30, 40, 1, "#20c997");
  const border = panel.match(/stroke="(#[0-9a-f]{6})"/)?.[1];
  assert.ok(border, "the source panel has a visible outline");
  assert.ok(contrastRatio(border!, dashboardLayoutTokens.canvas) >= 3, "the outline meets 3:1 contrast against the page background");
  assert.ok(contrastRatio(border!, dashboardLayoutTokens.panel) >= 3, "the outline meets 3:1 contrast against the card surface");
});

test("shared dashboard text keeps readable contrast across navy surfaces", () => {
  const surfaces = [dashboardLayoutTokens.canvas, dashboardLayoutTokens.panel, dashboardLayoutTokens.raised, dashboardLayoutTokens.group, dashboardLayoutTokens.rowAlternate];
  for (const color of [dashboardLayoutTokens.text, dashboardLayoutTokens.muted, dashboardLayoutTokens.subtle]) {
    for (const surface of surfaces) {
      assert.ok(contrastRatio(color, surface) >= 4.5, `text ${color} on ${surface} is at least 4.5:1`);
    }
  }
});

test("comparison status text meets 4.5:1 contrast on the badge and both cell surfaces", () => {
  for (const [status, color] of Object.entries(dashboardColors)) {
    for (const surface of [dashboardLayoutTokens.panel, dashboardLayoutTokens.raised, dashboardLayoutTokens.rowAlternate]) {
      assert.ok(contrastRatio(color, surface) >= 4.5, `${status} label contrast on ${surface} is at least 4.5:1`);
    }
  }
});

test("healthy slide dashboards keep the overall takeaway and show labelled per-monitor history", () => {
  const historical: DashboardSource = {
    ...sample,
    fetchedAt: "2026-01-02T03:05:00.000Z",
    components: [{ ...sample.components[0], status: "operational", history: [
      { at: "2026-01-01T04:00:00.000Z", status: "down" },
      { at: "2026-01-02T03:04:00.000Z", status: "operational" },
    ] }],
  };
  const svg = dashboardSVG([historical]);
  assert.match(svg, />All systems operational</);
  assert.match(svg, /aria-label="1\/1 Operational" data-health-badge="true"/);
  assert.match(svg, /History · 2h intervals · oldest → latest check/);
  assert.match(svg, /13 UTC-aligned 2-hour buckets for A very long component name/);
  assert.match(svg, /History key/);
  assert.equal((svg.match(/aria-label="History key"/g) ?? []).length, 1, "the history key is shared once across the dashboard");
  assert.ok(svg.indexOf('aria-label="History key"') < svg.indexOf(`stroke="${dashboardLayoutTokens.border}"`), "the history key is placed in the page header before the cards");
  assert.match(svg, /aria-label="History key"[\s\S]*?font-size="14"/);
  const compactSvg = dashboardSVG([historical], 1280, 720);
  assert.match(compactSvg, /aria-label="History key"[\s\S]*?font-size="12"/);
});

test("dashboard history key covers synthesized group windows as well as recorded checks", () => {
  const synthesizedHistory: DashboardSource = {
    ...sample,
    components: [
      { ...sample.components[0], status: "degraded", history: undefined },
      { ...sample.components[1], status: "operational", history: undefined },
    ],
  };
  const svg = dashboardSVG([synthesizedHistory]);
  assert.match(svg, /data-state="no-data"/);
  assert.equal((svg.match(/aria-label="History key"/g) ?? []).length, 1);
});

test("large healthy Uptime Kuma groups list representative monitors and summarize the remainder without latency", () => {
  const healthy: DashboardSource = {
    ...sample,
    groups: [{ id: "g", name: "Primary group", order: 0 }],
    components: Array.from({ length: 32 }, (_, index) => ({ ...sample.components[0], id: String(index), name: `Service ${index}`, componentOrder: index, latencyMs: 99 })),
  };
  const svg = dashboardSVG([healthy]);
  assert.match(svg, /Primary group/);
  assert.match(svg, /Service 0/);
  assert.match(svg, /Service 15/);
  assert.match(svg, /16 more operational/);
  assert.match(svg, /History key/, "the key also explains an empty group history strip");
  assert.doesNotMatch(svg, /Service 16|99 ms/);
  assert.match(svg, />Uptime Kuma<\/text>/);
  assert.doesNotMatch(svg, /monitor-[\w.-]+/);
});

test("Uptime Kuma history bars include checks from all monitors in a large group", () => {
  const grouped: DashboardSource = {
    ...sample,
    groups: [{ id: "g", name: "Primary group", order: 0 }],
    components: Array.from({ length: 32 }, (_, index) => ({
      ...sample.components[0],
      id: String(index),
      name: `Service ${index}`,
      history: [{
        at: index === 0 ? "2025-12-31T23:00:00.000Z" : "2025-12-31T23:10:00.000Z",
        status: index === 0 ? "down" as const : "operational" as const,
      }],
    })),
  };
  const svg = dashboardSVG([grouped]);
  assert.match(svg, /History · 2h intervals · oldest → latest check/);
  assert.match(svg, /13 UTC-aligned 2-hour buckets[^\"]*Down/);
});

test("small healthy Uptime Kuma groups list routine monitors without response time", () => {
  const smallGroup: DashboardSource = {
    ...sample,
    groups: [{ id: "g", name: "West Europe", order: 0 }],
    components: [
      { ...sample.components[0], id: "web", name: "Public web", latencyMs: 84, sampledAt: "2026-01-01T12:30:00.000Z" },
      { ...sample.components[0], id: "api", name: "API", latencyMs: 121, sampledAt: "2026-01-01T12:30:00.000Z" },
    ],
  };
  const svg = dashboardSVG([smallGroup]);
  assert.match(svg, /Public web/);
  assert.match(svg, />API</);
  assert.equal([...svg.matchAll(/aria-label=\"[^\"]*Operational/g)].length > 0, true, "operational state stays available to assistive technology and the shared key");
  assert.doesNotMatch(svg, /84 ms|121 ms/);
});

test("wide Kuma cards show per-monitor history instead of duplicating the group strip", () => {
  const historical: DashboardSource = {
    ...sample,
    fetchedAt: "2026-01-02T03:05:00.000Z",
    components: [{ ...sample.components[0], status: "operational", history: [
      { at: "2026-01-01T04:00:00.000Z", status: "down" },
      { at: "2026-01-02T03:04:00.000Z", status: "operational" },
    ] }],
  };
  const svg = dashboardSVG([historical]);
  assert.equal((svg.match(/History · 2h intervals · oldest → latest check/g) ?? []).length, 1, "the shared key supplies the only shared direction label");
  assert.match(svg, /13 UTC-aligned 2-hour buckets for A very long component name/);
  assert.doesNotMatch(svg, /<title>12 two-hour windows/);
  assert.match(svg, /#ff647c/);
});

test("history bars distinguish no data, report sparse coverage, and name each two-hour window", () => {
  const svg = svgGroupSummary({ x: 10, y: 30, right: 600, scale: 1, label: "more operational", count: 2,
    history: ["down", null, null, null, null, null, null, null, null, null, null, "operational"] });
  assert.match(svg, /2\/12 windows have data · 10 empty/);
  assert.match(svg, /aria-label="12 two-hour windows, oldest to newest:/);
  assert.match(svg, /22–24 hours ago: Down/);
  assert.match(svg, /0–2 hours ago: Operational/);
  assert.match(svg, /2–4 hours ago: No data/);
  assert.match(svg, /data-state="no-data" fill="none" stroke="#cbd5e1"/);
  assert.match(svg, /No data/);
  const strip = svgCheckHistory({ x: 0, y: 0, width: 100, height: 12, states: ["unknown", null] });
  assert.match(strip, /data-state="unknown" data-observed="true" fill="#94a3b8"/);
  assert.match(strip, /<rect[^>]*data-state="no-data" fill="none" stroke="#cbd5e1"/);
  assert.ok(contrastRatio("#cbd5e1", dashboardLayoutTokens.raised) >= 3, "no-data markers meet 3:1 non-text contrast against the card");
  const compactSummary = svgGroupSummary({ x: 10, y: 30, right: 360, scale: 1, label: "more operational", count: 1, history: Array(12).fill(null) });
  assert.match(compactSummary, /1 more operational/);
});

test("group coverage reports monitor coverage only for windows that have observations", () => {
  const summary = svgGroupSummary({ x: 10, y: 30, right: 600, scale: 1, label: "services", count: 9,
    history: [
      { status: "operational", observedCount: 9, totalCount: 9, start: Date.parse("2026-01-01T00:00:00.000Z") },
      { status: null, observedCount: 0, totalCount: 9, start: Date.parse("2026-01-01T02:00:00.000Z") },
      { status: "unknown", observedCount: 2, totalCount: 9, start: Date.parse("2026-01-01T04:00:00.000Z") },
    ] });

  assert.match(summary, /2\/3 windows have data · 2–9\/9 monitors observed/);
});

test("group history coverage and labels use the supplied history window count", () => {
  const svg = svgGroupSummary({ x: 10, y: 30, right: 600, scale: 1, label: "more operational", count: 1,
    history: ["down", null, "operational"] });

  assert.match(svg, /2\/3 windows have data · 1 empty/);
  assert.match(svg, /3 8-hour windows/);
  assert.match(svg, /16–24 hours ago: Down/);
  assert.match(svg, /0–8 hours ago: Operational/);
});

test("compact 24-hour history keeps the Now label clear of its final marker", () => {
  const svg = svgGroupSummary({ x: 10, y: 30, right: 320, scale: 0.5, label: "more operational", count: 2,
    history: Array.from({ length: 12 }, (_, index) => index % 3 === 0 ? null : "operational") });
  const markerTags = [...svg.matchAll(/<(rect|circle)\b([^>]*data-state="(?:operational|no-data)"[^>]*)>/g)];
  const lastMarker = markerTags.at(-1);
  const now = svgTextMetrics(svg).find((node) => node.text === "check");

  assert.ok(lastMarker && now, "the history strip and Now label are rendered");
  const markerAttrs = lastMarker![2];
  const markerRight = lastMarker![1] === "circle"
    ? svgAttributeNumber(markerAttrs, "cx") + svgAttributeNumber(markerAttrs, "r")
    : svgAttributeNumber(markerAttrs, "x") + svgAttributeNumber(markerAttrs, "width");
  assert.ok(now!.left >= markerRight + 6,
    `Now starts at least 6px after the final marker (${now!.left}px after ${markerRight}px)`);
});

test("full coverage and mixed-monitor group history use the worst observed status per window", () => {
  const full = svgGroupSummary({ x: 10, y: 30, right: 600, scale: 1, label: "more operational", count: 2, history: Array(12).fill("operational") });
  assert.match(full, /12\/12 windows have data · 0 empty/);
  assert.doesNotMatch(full, /Limited history/);

  const mixed: DashboardSource = { ...sample, fetchedAt: "2026-01-02T03:05:00.000Z", components: [
    { ...sample.components[0], id: "api", status: "down", history: [{ at: "2026-01-02T00:00:00.000Z", status: "down" }] },
    { ...sample.components[0], id: "web", status: "operational", history: undefined },
  ] };
  const svg = dashboardSVG([mixed]);
  assert.doesNotMatch(svg, /Partial data: 1 of 2 monitors observed, Down/);
  assert.match(svg, /No data in UTC bucket/);
});

test("service rows can display their own accessible 24-hour history", () => {
  const row = svgServiceRow({
    x: 10,
    y: 40,
    right: 620,
    scale: 1,
    name: "API",
    status: "Operational",
    color: "#20c997",
    history: ["down", null, ...Array(10).fill("operational")],
  });

  assert.match(row, /API/);
  assert.doesNotMatch(row, /13 UTC 2h buckets/, "a service row does not repeat the shared axis");
  assert.match(row, /12 two-hour windows for API/);
  assert.match(row, /22–24 hours ago: Down/);
  assert.match(row, /<rect[^>]*data-state="no-data" fill="none" stroke="#cbd5e1"/);
});

test("per-service history labels clear their markers and keep row text inside bounds", () => {
  for (const scale of [0.5, 2 / 3, 1]) {
    const left = 20;
    const right = 620;
    const row = svgServiceRow({
      x: left,
      y: 80,
      right,
      scale,
      name: "Synthetic service with readable name",
      status: "Down",
      statusMeta: "Checked 12:00 UTC",
      color: "#ff647c",
      showStatus: true,
      history: Array(12).fill("down"),
    });
    const texts = svgTextMetrics(row);
    const serviceName = texts.find((node) => node.text.startsWith("Syntheti"));
  const serviceStatus = texts.find((node) => node.text.startsWith("Down"));
    const markerTags = [...row.matchAll(/<(rect|circle)\b([^>]*data-state="down"[^>]*)>/g)];
    const markerLeft = (tag: RegExpMatchArray) => tag[1] === "circle"
      ? svgAttributeNumber(tag[2], "cx") - svgAttributeNumber(tag[2], "r")
      : svgAttributeNumber(tag[2], "x");

    assert.ok(serviceName && serviceStatus && markerTags.length === 12,
      `${scale}x row contains service/status text and all history markers (${Boolean(serviceName)}, ${Boolean(serviceStatus)}, ${markerTags.length})`);
    assert.ok(serviceName!.left >= left && serviceName!.right <= markerLeft(markerTags[0]!),
      `${scale}x service text ends before the history strip`);
    assert.ok(serviceStatus!.right <= markerLeft(markerTags[0]!),
      `${scale}x status text ends before the history strip`);
    assert.ok(serviceStatus!.right <= right,
      `${scale}x status text stays inside the row's right edge`);
  }
});

test("stale service statuses reserve their history strip at 720p", () => {
  const source: DashboardSource = {
    ...sample,
    fetchedAt: "2026-01-02T03:05:00.000Z",
    freshness: "stale",
    status: "stale",
    components: [{
      ...sample.components[0],
      id: "stale-api",
      name: "Stale API",
      status: "stale",
      lastObservedStatus: "operational",
      historyBuckets: {
        version: 1,
        bucketMinutes: 120,
        buckets: Array.from({ length: 13 }, (_, index) => ({
          start: Date.UTC(2026, 0, 1, index * 2),
          status: index === 4 ? "down" as const : "operational" as const,
        })),
      },
    }],
  };
  const svg = dashboardSVG([source], 1280, 720);
  const text = svgTextMetrics(svg);
  const status = text.find((node) => node.text.startsWith("Last:"));
  const markers = [...svg.matchAll(/<rect\b([^>]*data-state="(?:operational|down|no-data)"[^>]*)>/g)];

  assert.ok(svg.includes("Stale API: last known Operational; source data stale and unconfirmed") && markers.length === 13,
    "stale row retains accessible last-known health and every history bucket");
  assert.ok(status === undefined, "the stale status word is not repeated beside the glyph");
  assert.ok(svg.includes('data-history-axis="13-utc-buckets"'), "the source history column has one aligned axis header");
});

test("640x360 compact Kuma cards keep the tally clear and show observed-window coverage", () => {
  const source: DashboardSource = {
    ...sample,
    displayName: "Synthetic Kuma region",
    components: Array.from({ length: 51 }, (_, monitor) => ({
      ...sample.components[0],
      id: `monitor-${monitor}`,
      name: `Synthetic service ${monitor + 1}`,
      status: monitor < 36 ? "operational" as const : "down" as const,
      historyBuckets: {
        version: 1,
        bucketMinutes: 120,
        buckets: Array.from({ length: 13 }, (_, index) => ({
          start: Date.UTC(2026, 0, 1, index * 2),
          status: index === 5 ? "unknown" as const : "operational" as const,
        })),
      },
    })),
  };
  const companion: DashboardSource = {
    ...sample,
    id: "companion-source",
    provider: "atlassian-statuspage",
    displayName: "Companion source",
    components: [{ ...sample.components[0], id: "companion-service", name: "Companion service" }],
  };
  const svg = dashboardSVG([source, companion], 640, 360);
  const card = sourceCardRects(svg)[0]!;
  const cardRight = Number(card[1]) + Number(card[3]);
  const texts = svgTextMetrics(svg);
  const tally = texts.find((node) => node.text.startsWith("36/51 operational"));
  const coverage = texts.find((node) => node.text.includes("windows ·") && node.text.includes("observed"));
  const history = [...svg.matchAll(/<rect\b([^>]*data-state="(?:operational|unknown|no-data)"[^>]*)>/g)];
  const markerTops = history.map(([, attrs]) => svgAttributeNumber(attrs, "y"));

  assert.ok(tally && tally.right <= cardRight, "the current health tally stays inside its source card");
  assert.ok(coverage, "compact group history explicitly reports observed-window coverage");
  assert.equal(history.length, 13, "the compact card renders the complete timeline");
  assert.ok(markerTops.every((top) => top > tally!.y), "the history timeline starts below the current health tally");

  const medium = dashboardSVG([source, companion], 1280, 720);
  const mediumCoverage = svgTextMetrics(medium).find((node) => node.text.includes("windows") && node.text.includes("observed"));
  assert.match(mediumCoverage?.text ?? "", /^\d+\/13 windows · 36\/36 observed$/,
    "the 720p two-column card uses a concise coverage label instead of clipping the full wording");
  assert.ok(mediumCoverage && mediumCoverage.fontSize >= 11, "720p coverage remains legible in a compact row");
  const nearbyMarkers = [...medium.matchAll(/<rect\b([^>]*data-state="(?:operational|degraded|down|maintenance|pending|unknown|stale|no-data)"[^>]*)>/g)]
    .map(([, attributes]) => ({
      left: svgAttributeNumber(attributes, "x"),
      centerY: svgAttributeNumber(attributes, "y") + svgAttributeNumber(attributes, "height") / 2,
    }))
    .filter((marker) => Math.abs(marker.centerY - mediumCoverage!.y) <= 30);
  assert.ok(nearbyMarkers.length >= 13 && mediumCoverage!.right <= Math.min(...nearbyMarkers.map((marker) => marker.left)),
    "the complete compact coverage line clears all 13 group history markers");

  const staleSource: DashboardSource = {
    ...source,
    id: "stale-kuma",
    displayName: "Stale synthetic region",
    freshness: "stale",
    status: "stale",
    components: source.components.slice(0, 9).map((component) => ({ ...component, status: "stale" })),
  };
  const staleCompact = dashboardSVG([source, staleSource], 640, 360);
  assert.doesNotMatch(staleCompact, /Service data is stale; health unconfirmed/,
    "the compact header already identifies a stale feed, so a tall notice cannot cover history");
});

test("fresh Kuma monitor rows render their own history without mixing sibling monitors", () => {
  const source: DashboardSource = {
    ...sample,
    fetchedAt: "2026-01-02T03:05:00.000Z",
    components: [
      { ...sample.components[0], id: "api", name: "Public API", status: "operational", history: [
        { at: "2026-01-02T00:00:00.000Z", status: "down" },
        { at: "2026-01-02T03:00:00.000Z", status: "operational" },
      ] },
      { ...sample.components[0], id: "web", name: "Web", status: "operational", history: [
        { at: "2026-01-02T03:00:00.000Z", status: "operational" },
      ] },
    ],
  };

  const svg = dashboardSVG([source]);
  const apiHistoryStart = svg.indexOf("13 UTC-aligned 2-hour buckets for Public API");
  const webHistoryStart = svg.indexOf("13 UTC-aligned 2-hour buckets for Web");
  assert.ok(apiHistoryStart >= 0, "Public API history boundary should be present");
  assert.ok(webHistoryStart > apiHistoryStart, "Web history boundary should follow Public API history");
  const apiHistory = svg.slice(apiHistoryStart, webHistoryStart);

  assert.match(apiHistory, /UTC bucket 2026-01-02T00:00:00.000Z to 2026-01-02T02:00:00.000Z: Down/);
  assert.match(apiHistory, /UTC bucket 2026-01-02T02:00:00.000Z to 2026-01-02T04:00:00.000Z: Operational/);
  assert.doesNotMatch(apiHistory, /history for Web/);
});

test("affected service rows retain a last sample timestamp while healthy rows summarize", () => {
  const affected: DashboardSource = {
    ...sample,
    fetchedAt: "2026-01-02T03:00:00.000Z",
    components: [
      { ...sample.components[0], id: "api", name: "Public API", status: "down", sampledAt: "2026-01-02T02:59:00.000Z", statusChangedAt: "2026-01-02T01:00:00.000Z" },
      { ...sample.components[0], id: "web", name: "Web", status: "operational" },
      { ...sample.components[0], id: "jobs", name: "Job runner", status: "unknown", sampledAt: "2026-01-01T12:31:00.000Z" },
    ],
  };
  const svg = dashboardSVG([affected]);
  assert.match(svg, /aria-label="Public API: Down; current/);
  assert.match(svg, />2h<\/text>/, "confirmed exception rows use concise elapsed duration");
  assert.match(svg, /since 2026-01-02 01:00:00 UTC/, "the accessible row label keeps the exact transition time");
  assert.doesNotMatch(svg, /since 01:00/);
  assert.doesNotMatch(svg, /Checked 12:31 UTC/);
  assert.match(svg, /1 more operational/);
  assert.doesNotMatch(svg, /87 ms/);
});

test("stale source rows retain their last-known state while marking it unconfirmed", () => {
  const stale: DashboardSource = {
    ...sample,
    id: "synthetic-stale",
    displayName: "Stale synthetic region",
    fetchedAt: "2026-01-02T03:05:00.000Z",
    freshness: "stale",
    status: "stale",
    cache: { heartbeat: { contentFetchedAt: "2026-01-02T02:43:00.000Z" } },
    components: [{ ...sample.components[0], id: "stale-api", name: "Synthetic API", status: "stale", lastObservedStatus: "operational",
      sampledAt: "2026-01-02T03:04:00.000Z" }],
  };
  const svg = dashboardSVG([stale]);

  assert.match(svg, /aria-label="Synthetic API: last known Operational; source data stale and unconfirmed/);
  assert.match(svg, /data-health-glyph="operational"/);
  assert.match(svg, /data-health-glyph="stale"/);
  assert.doesNotMatch(svg, />Last: Operational/);
  assert.doesNotMatch(svg, />0m<|>1m<|sample 1m old/, "a failed source does not make last-known samples look current");
  assert.match(svg, /Last successful check: 2026-01-02 02:43:00 UTC/);
  assert.match(svg, /aria-label="Service data is stale; health unconfirmed; Stale · 1 service unconfirmed; Last successful check: 2026-01-02 02:43:00 UTC/);
});

test("a specifically stale monitor keeps its age when the source itself is fresh", () => {
  const source: DashboardSource = {
    ...sample,
    fetchedAt: "2026-01-02T03:05:00.000Z",
    components: [{ ...sample.components[0], id: "stale-monitor", name: "Stale monitor", status: "stale",
      lastObservedStatus: "operational", sampledAt: "2026-01-02T02:43:00.000Z" }],
  };
  const svg = dashboardSVG([source]);
  assert.match(svg, /Stale monitor: last known Operational; source data stale and unconfirmed; sample 22m old/);
  assert.match(svg, />22m<\/text>/);
  assert.doesNotMatch(svg, /Last successful check:/, "one stale monitor does not make a source-level stale banner");
});

test("dashboard headline keeps confirmed outages visible alongside stale regions", () => {
  const stale: DashboardSource = {
    ...sample,
    id: "synthetic-stale-region",
    displayName: "Stale synthetic region",
    freshness: "stale",
    status: "stale",
    components: Array.from({ length: 9 }, (_, index) => ({ ...sample.components[0], id: `stale-${index}`, status: "stale" as const,
      lastObservedStatus: "operational" as const, sampledAt: "2026-01-01T23:00:00.000Z" })),
  };
  const live: DashboardSource = {
    ...sample,
    id: "synthetic-live-region",
    displayName: "Live synthetic region",
    status: "down",
    components: Array.from({ length: 5 }, (_, index) => ({ ...sample.components[0], id: `live-${index}`, status: index < 3 ? "down" as const : "degraded" as const,
      sampledAt: "2026-01-02T03:04:00.000Z", statusChangedAt: "2026-01-02T03:00:00.000Z" })),
  };
  const svg = dashboardSVG([stale, live]);

  for (const [width, height] of [[1920, 1080], [1280, 720], [640, 360]]) {
    const rendered = dashboardSVG([stale, live], width, height);
    const headline = [...rendered.matchAll(/<text x="([\d.]+)" y="([\d.]+)" fill="#[0-9a-f]+" font-family="Ribbon Sans" font-size="([\d.]+)" font-weight="700">([^<]+)<\/text>/g)]
      .find((match) => match[4] === "3 services down");
    const badge = rendered.match(/<g role="status" aria-label="([^"]+)" data-health-badge="true"><rect x="([\d.]+)" y="[\d.]+" width="([\d.]+)"/);
    assert.ok(headline && badge, `${width}x${height} keeps the headline and health badge measurable`);
    assert.equal(headline![4], "3 services down");
    assert.ok(Number(headline![1]) + headline![4].length * Number(headline![3]) * 0.6 <= Number(badge![2]),
      `${width}x${height} keeps the live issue badge clear of the delayed headline`);
    assert.equal(badge![1], width === 640 ? "3 down · 2 degraded · 9 unconfirmed" : "3 down · 2 degraded · 1 stale region · 9 unconfirmed");
  }
  assert.match(svg, />3 services down<\/text>/);
  assert.match(svg, /data-health-glyph="down"/);
  assert.match(svg, /3 down · 2 degraded · 1 stale region · 9 unconfirmed/);
  assert.match(svg, /Service data is stale; health unconfirmed/);
});

test("confirmed outages stay in the headline when another feed is unavailable", () => {
  const unavailable: DashboardSource = {
    ...sample,
    id: "unavailable-region",
    displayName: "Unavailable region",
    freshness: "unavailable",
    status: "stale",
    cache: { heartbeat: { contentFetchedAt: "2026-01-02T02:43:00.000Z" } },
    error: "Synthetic feed failure",
  };
  const live: DashboardSource = {
    ...sample,
    id: "live-region",
    displayName: "Live region",
    components: [{ ...sample.components[0], id: "down-api", name: "Down API", status: "down" }],
  };
  for (const [width, height] of [[1920, 1080], [1280, 720], [640, 360]]) {
    const svg = dashboardSVG([unavailable, live], width, height);
    assert.match(svg, />1 service down<\/text>/, `${width}x${height} prioritizes the confirmed outage`);
    assert.match(svg, /1 down · 1 unavailable feed/, `${width}x${height} keeps unavailable feed context in the badge`);
    assert.doesNotMatch(svg, /1 stale region|0 unconfirmed/, `${width}x${height} does not mislabel an unavailable feed`);
  }
});

test("stale and unavailable cached incidents are not presented as active incidents", () => {
  const cachedIncident = { id: "cached-incident", name: "Cached API outage", status: "investigating", impact: "major", updatedAt: "2026-01-02T02:50:00.000Z" };
  for (const freshness of ["stale", "unavailable"] as const) {
    const source: DashboardSource = {
      ...sample,
      freshness,
      status: "stale",
      incidents: [cachedIncident],
      cache: { summary: { contentFetchedAt: "2026-01-02T02:43:00.000Z" } },
    };
    const svg = dashboardSVG([source]);
    assert.doesNotMatch(svg, /Cached API outage|active incident/, `${freshness} cached incidents are not treated as confirmed`);
  }
});

test("operational summary history covers only the monitors represented by its count", () => {
  const source: DashboardSource = {
    ...sample,
    fetchedAt: "2026-01-02T03:05:00.000Z",
    groups: [{ id: "group", name: "Synthetic group", order: 0 }],
    components: Array.from({ length: 18 }, (_, index) => ({ ...sample.components[0], id: `monitor-${index}`,
      name: index === 0 ? "Synthetic outage" : `Synthetic service ${index}`,
      status: index === 0 ? "down" as const : "operational" as const,
      history: [{ at: "2026-01-02T02:10:00.000Z", status: index === 0 ? "down" as const : "operational" as const }],
      groupId: "group", groupName: "Synthetic group" })),
  };
  const svg = dashboardSVG([source]);

  assert.match(svg, /17 more operational/);
  assert.doesNotMatch(svg, /Partial data: 1 of 18 monitors observed, Down/);
  assert.match(svg, /1\/13 windows have data · 17\/17 monitors observed/);
  assert.doesNotMatch(svg, /Partial data: .*Down/);
});

test("stale source freshness reports last success without making a cached incident active", () => {
  const source: DashboardSource = {
    ...sample,
    freshness: "stale",
    fetchedAt: "2026-01-01T12:34:00.000Z",
    cache: { summary: { contentFetchedAt: "2026-01-01T12:00:00.000Z" } },
    incidents: [{ id: "incident", name: "API interruption", status: "investigating", impact: "major", updatedAt: "2026-01-01T12:20:00.000Z" }],
  };
  const svg = dashboardSVG([source]);
  assert.match(svg, /Last successful update 12:00 UTC/);
  assert.match(svg, /Last successful check: 2026-01-01 12:00:00 UTC/);
  assert.match(svg, /Service data is stale; health unconfirmed/);
  assert.doesNotMatch(svg, /API interruption|14m ago|active incident/);
  assert.doesNotMatch(svg, /1 more operational/);
});

test("Statuspage provider status and dashboard feed freshness have separate labels", () => {
  const source: DashboardSource = {
    ...sample,
    provider: "atlassian-statuspage",
    statusDescription: "All Systems Operational",
    status: "operational",
    freshness: "fresh",
    hostname: "status.example.com",
    fetchedAt: "2026-01-01T12:34:00.000Z",
    components: [{ ...sample.components[0], status: "operational" }],
  };
  const svg = dashboardSVG([source]);
  assert.match(svg, /1\/1 operational/);
  assert.match(svg, /Data fresh/);
  assert.match(svg, /Checked 12:34 UTC/);
  assert.doesNotMatch(svg, /Statuspage: All Systems Operational/);
  assert.match(svg, /1 configured source · 1 monitored service/);
});

test("unavailable feeds do not summarize old component data as operational", () => {
  const unavailable: DashboardSource = {
    ...sample,
    provider: "atlassian-statuspage",
    freshness: "unavailable",
    status: "stale",
    statusDescription: "Status source unavailable",
    hostname: "status.example.com",
    error: "Status API request failed.",
    cache: { statusPage: { contentFetchedAt: "2026-01-01T12:00:00.000Z" } },
  };
  const svg = dashboardSVG([unavailable]);
  assert.match(svg, /1 unavailable feed/);
  assert.match(svg, /Feed unavailable/);
  assert.match(svg, /Monitoring data unavailable/);
  assert.match(svg, /1 unavailable feed/);
  assert.match(svg, /Service status cannot be confirmed/);
  assert.match(svg, /last known Operational; feed unavailable and unconfirmed/);
  assert.match(svg, new RegExp(String.raw`aria-label="Monitoring feed unavailable[^"]*"><rect x="[^"]+" y="[^"]+" width="[^"]+" height="[^"]+" rx="[^"]+" fill="${dashboardLayoutTokens.raised}" stroke="#fb923c"`));
  assert.match(svg, /2 cached services · total unknown/);
  assert.doesNotMatch(svg, /2\/2 operational/);
  assert.doesNotMatch(svg, /2 active services · 2 services operational/);
  assert.doesNotMatch(svg, /Statuspage: Status source unavailable/);
  assert.match(svg, /Status API request failed\./);
  assert.match(svg, /Last success 12:00 UTC/);
  const noticeY = Number(svg.match(/<g role="status" aria-label="Monitoring feed unavailable[^"]*"><rect x="[^"]+" y="([\d.]+)"/)?.[1]);
  const tallyY = Number(svg.match(/<text x="[^"]+" y="([\d.]+)" fill="#[0-9a-f]+" font-size="16" font-weight="700">Feed unavailable · 2 cached services · total unknown<\/text>/)?.[1]);
  assert.ok(noticeY > tallyY, "source errors should sit below the source health tally");
});

test("stale service data is described separately from service outages and includes its age", () => {
  const stale: DashboardSource = {
    ...sample,
    fetchedAt: "2026-01-01T10:40:00.000Z",
    freshness: "stale",
    status: "stale",
    cache: { heartbeat: { contentFetchedAt: "2026-01-01T03:13:00.000Z" } },
    error: "Status API request failed or timed out.",
    components: [{ ...sample.components[0], status: "stale", sampledAt: "2026-01-01T03:13:00.000Z" }],
  };
  const svg = dashboardSVG([stale]);
  assert.match(svg, /Monitoring data delayed/);
  assert.match(svg, /1 service with stale data/);
  assert.match(svg, /1 stale feed/);
  assert.match(svg, /Stale · 1 service unconfirmed/);
  assert.match(svg, /Service data is stale; health unconfirmed/);
  assert.match(svg, /Status API request failed or timed out\./);
  assert.doesNotMatch(svg, /1 down/);
  assert.match(svg, /Last successful check: 2026-01-01 03:13:00 UTC/);
  const compact = dashboardSVG([stale, { ...sample, id: "fresh-region", displayName: "Fresh region" }], 640, 360);
  const compactCheck = svgTextMetrics(compact).find(({ text }) => text.includes("last check 2026-01-01 03:13:00 UTC"));
  assert.ok(compactCheck, "the compact stale source label keeps the full UTC last-success timestamp");
  assert.ok(compactCheck!.right <= 620, "the compact source-level timestamp remains within the 640px dashboard margin");
  const narrow = dashboardSVG(Array.from({ length: 4 }, (_, index) => ({
    ...stale,
    id: `stale-${index}`,
    components: [{ ...stale.components[0], history: [{ at: "2026-01-01T03:13:00.000Z", status: "operational" as const }] }],
  })));
  assert.match(narrow, /last known Operational; source data stale and unconfirmed/);
  assert.doesNotMatch(narrow, /sample 7h27m old|>7h27m</);
});

test("stale service cards sort a copy of history to show the latest known status", () => {
  const history = [
    { at: "2026-01-01T03:10:00.000Z", status: "degraded" as const },
    { at: "2026-01-01T03:13:00.000Z", status: "operational" as const },
  ];
  const originalHistory = history.map((item) => ({ ...item }));
  const stale: DashboardSource = {
    ...sample,
    fetchedAt: "2026-01-01T10:40:00.000Z",
    freshness: "stale",
    status: "stale",
    components: [{ ...sample.components[0], status: "stale", sampledAt: "2026-01-01T03:13:00.000Z", history }],
  };

  const svg = dashboardSVG([stale]);

  assert.match(svg, /last known Operational; source data stale and unconfirmed/);
  assert.deepEqual(history, originalHistory);
});

test("unexpected cached statuses use the Unknown label in wide and narrow cards", () => {
  const invalid: DashboardSource = {
    ...sample,
    freshness: "unavailable",
    fetchedAt: "2026-01-01T10:40:00.000Z",
    components: [{ ...sample.components[0], status: "future-status" as DashboardSource["components"][number]["status"], sampledAt: "2026-01-01T10:40:00.000Z" }],
  };
  const wide = dashboardSVG([invalid]);
  assert.match(wide, /Unknown/);
  assert.match(wide, /feed unavailable and unconfirmed/);
  assert.doesNotMatch(wide, /Last: undefined/);

  const narrow = dashboardSVG(Array.from({ length: 4 }, (_, index) => ({ ...invalid, id: `invalid-${index}` })));
  assert.match(narrow, /Unknown/);
  assert.match(narrow, /feed unavailable and unconfirmed/);
  assert.doesNotMatch(narrow, /Last: undefined/);
});

test("Statuspage incidents remain in their source card while maintenance uses the shared agenda", () => {
  const source: DashboardSource = {
    ...sample,
    provider: "atlassian-statuspage",
    fetchedAt: "2026-01-02T03:00:00.000Z",
    incidents: [{ id: "incident", name: "Elevated error rate", status: "investigating", impact: "major", updatedAt: null }],
    maintenance: [{ id: "maintenance", name: "Sample flight-planning service v4.2.0 update", status: "scheduled", impact: "maintenance", updatedAt: "2026-01-02T03:00:00.000Z", scheduledFor: "2026-01-02T05:00:00.000Z" }],
  };
  const svg = dashboardSVG([source]);
  assert.ok(svg.includes(`fill="${dashboardLayoutTokens.raised}"`));
  assert.match(svg, /data-health-glyph="down"/);
  assert.match(svg, /Scheduled maintenance · 1 event/);
  assert.match(svg, /Elevated error rate/);
  assert.match(svg, /Sample flight-planning service v4\.2\.0 update/);
  assert.match(svg, /Starts 2026-01-02 05:00 UTC/);
  assert.match(svg, /in 2 hours/);
  assert.match(svg, /Updated 03:00 UTC/);
  assert.doesNotMatch(svg, /MAINTENANCE · Sample flight-planning/);
});

test("scheduled maintenance is promoted into one shared, detailed agenda and duplicate feeds are combined", () => {
  const west: DashboardSource = {
    ...sample,
    id: "west",
    displayName: "West Europe",
    provider: "atlassian-statuspage",
    fetchedAt: "2026-01-02T03:00:00.000Z",
    components: [{ ...sample.components[0], name: "Flight app", status: "maintenance" }],
    maintenance: [{ id: "maintenance-west", name: "Platform update", status: "scheduled", impact: "maintenance", updatedAt: "2026-01-02T02:30:00.000Z", scheduledFor: "2026-01-02T05:00:00.000Z", scheduledUntil: "2026-01-02T06:00:00.000Z", componentNames: ["Flight app"] }],
  };
  const north: DashboardSource = {
    ...west,
    id: "north",
    displayName: "North America",
    components: [{ ...sample.components[0], name: "Reporting", status: "maintenance" }],
    maintenance: [{ ...west.maintenance[0], id: "maintenance-north", status: "in_progress", componentNames: ["Reporting"] }],
  };

  const svg = dashboardSVG([west, north], 1280, 720);

  assert.match(svg, /Scheduled maintenance · 1 event/);
  assert.equal((svg.match(/Platform update/g) ?? []).length, 1, "a shared event should render once");
  assert.match(svg, /IN PROGRESS/);
  assert.match(svg, /Starts 2026-01-02 05:00 UTC/);
  assert.match(svg, /Ends 2026-01-02 06:00 UTC/);
  assert.doesNotMatch(svg, /in 2 hours/);
  assert.match(svg, /Impact: maintenance/);
  assert.match(svg, /Affected: Flight app, Reporting/);
  assert.match(svg, /Sources: West Europe, North America/);
  assert.match(svg, /Updated 02:30 UTC/);
  assert.doesNotMatch(svg, /MAINTENANCE · Platform update/);
});

test("unscheduled duplicates merge with a single scheduled match and promote their active status", () => {
  const createSource = (id: string, displayName: string, maintenance: DashboardSource["maintenance"][number]): DashboardSource => ({
    ...sample,
    id,
    displayName,
    provider: "atlassian-statuspage",
    maintenance: [maintenance],
  });
  const west = createSource("west", "West", { id: "west-update", name: "Platform update", status: "scheduled", impact: "maintenance", updatedAt: null });
  const north = createSource("north", "North", { id: "north-update", name: "Platform update", status: "in_progress", impact: "major", updatedAt: null, scheduledFor: "2026-01-02T05:00:00.000Z" });

  const svg = dashboardSVG([west, north]);

  assert.match(svg, /Scheduled maintenance · 1 event/);
  assert.equal((svg.match(/Platform update/g) ?? []).length, 1);
  assert.match(svg, /IN PROGRESS/);
  assert.match(svg, /Sources: West, North/);
  assert.match(svg, /Starts 2026-01-02 05:00 UTC/);
});

test("unscheduled duplicates with different statuses merge without a scheduled time", () => {
  const west: DashboardSource = {
    ...sample,
    id: "west",
    displayName: "West",
    maintenance: [{ id: "west-update", name: "Platform update", status: "scheduled", impact: "maintenance", updatedAt: null }],
  };
  const north: DashboardSource = {
    ...west,
    id: "north",
    displayName: "North",
    maintenance: [{ id: "north-update", name: "Platform update", status: "in_progress", impact: "maintenance", updatedAt: null }],
  };

  const svg = dashboardSVG([west, north]);

  assert.match(svg, /Scheduled maintenance · 1 event/);
  assert.equal((svg.match(/Platform update/g) ?? []).length, 1);
  assert.match(svg, /IN PROGRESS/);
  assert.match(svg, /Sources: West, North/);
  assert.match(svg, /Schedule time not provided/);
});

test("an unscheduled event stays separate when the same name has multiple scheduled windows", () => {
  const source: DashboardSource = {
    ...sample,
    maintenance: [
      { id: "window-one", name: "Platform update", status: "scheduled", impact: "maintenance", updatedAt: null, scheduledFor: "2026-01-02T05:00:00.000Z" },
      { id: "window-two", name: "Platform update", status: "scheduled", impact: "maintenance", updatedAt: null, scheduledFor: "2026-01-02T07:00:00.000Z" },
      { id: "unscheduled", name: "Platform update", status: "scheduled", impact: "maintenance", updatedAt: null },
    ],
  };

  const svg = dashboardSVG([source]);

  assert.match(svg, /Scheduled maintenance · 3 events/);
  assert.equal((svg.match(/Platform update/g) ?? []).length, 2, "two cards render and the third event is summarized in the overflow count");
  assert.match(svg, /\+ 1 more maintenance event/);
});

test("the service cards reclaim the agenda space when no maintenance is active", () => {
  const source: DashboardSource = {
    ...sample,
    provider: "atlassian-statuspage",
    maintenance: [{ id: "maintenance", name: "Platform update", status: "scheduled", impact: "maintenance", updatedAt: null, scheduledFor: "2026-01-02T05:00:00.000Z" }],
  };
  const cardY = (svg: string) => Number(sourceCardRects(svg)[0]?.[2]);
  const withoutMaintenance = dashboardSVG([{ ...source, maintenance: [] }], 1280, 720);
  const withMaintenance = dashboardSVG([source], 1280, 720);

  assert.doesNotMatch(withoutMaintenance, /Scheduled maintenance/);
  assert.equal(cardY(withMaintenance), cardY(withoutMaintenance), "source cards remain anchored below the dashboard summary");
  const cardHeight = (svg: string) => Number(sourceCardRects(svg)[0]?.[4]);
  assert.ok(cardHeight(withMaintenance) < cardHeight(withoutMaintenance), "only active maintenance reduces source-card height");
  assert.match(withMaintenance, /Platform update/);
  const agendaY = Number(withMaintenance.match(/data-maintenance-card="0" data-row="0" data-column="0"><rect x="[\d.]+" y="([\d.]+)"/)?.[1]);
  assert.ok(agendaY > cardY(withMaintenance));
  assert.doesNotMatch(withMaintenance, /MAINTENANCE · Platform update/);
});

test("the agenda gives active work priority, shows the next scheduled work, and counts overflow", () => {
  const source: DashboardSource = {
    ...sample,
    maintenance: [
      { id: "later", name: "Later maintenance", status: "scheduled", impact: "minor", updatedAt: null, scheduledFor: "2026-01-03T05:00:00.000Z" },
      { id: "soon", name: "Next maintenance", status: "scheduled", impact: "major", updatedAt: null, scheduledFor: "2026-01-02T05:00:00.000Z" },
      { id: "active", name: "Active maintenance", status: "in_progress", impact: "major", updatedAt: null, scheduledFor: "2026-01-02T02:00:00.000Z" },
    ],
  };

  const svg = dashboardSVG([source], 1280, 720);

  assert.ok(svg.indexOf("Active maintenance") < svg.indexOf("Next maintenance"));
  assert.match(svg, /Scheduled maintenance · 3 events/);
  assert.match(svg, /\+ 1 more maintenance event/);
  assert.doesNotMatch(svg, /Later maintenance/);
});

test("dense multirow dashboards expand one maintenance card and summarize the rest", () => {
  const sources = Array.from({ length: 4 }, (_, index) => ({ ...sample, id: `source-${index}` }));
  sources[0].maintenance = [
    { id: "active", name: "Active maintenance", status: "in_progress", impact: "major", updatedAt: null, scheduledFor: "2026-01-02T02:00:00.000Z" },
    { id: "next", name: "Next maintenance", status: "scheduled", impact: "minor", updatedAt: null, scheduledFor: "2026-01-02T05:00:00.000Z" },
    { id: "later", name: "Later maintenance", status: "scheduled", impact: "minor", updatedAt: null, scheduledFor: "2026-01-03T05:00:00.000Z" },
  ];

  const svg = dashboardSVG(sources, 1280, 720);

  assert.match(svg, /Scheduled maintenance · 3 events/);
  assert.match(svg, /Active maintenance/);
  assert.doesNotMatch(svg, /Next maintenance|Later maintenance/);
  assert.match(svg, /\+ 2 more maintenance events/);
});

test("cached maintenance from stale feeds is not shown as current work", () => {
  const source: DashboardSource = {
    ...sample,
    freshness: "stale",
    maintenance: [{ id: "old", name: "Possibly outdated work", status: "scheduled", impact: "maintenance", updatedAt: null, scheduledFor: "2026-01-02T05:00:00.000Z" }],
  };
  assert.doesNotMatch(dashboardSVG([source]), /Scheduled maintenance|Possibly outdated work/);
});

test("maintenance-free office cards keep service rows compact instead of stretching them through empty space", () => {
  const source: DashboardSource = {
    ...sample,
    provider: "atlassian-statuspage",
    groups: [{ id: "customer", name: "Customer services", order: 0 }, { id: "shared", name: "Shared services", order: 1 }],
    components: [
      { ...sample.components[0], id: "flight", name: "Flight search", groupId: "customer", groupName: "Customer services", groupOrder: 0, componentOrder: 0 },
      { ...sample.components[0], id: "booking", name: "Booking API", groupId: "customer", groupName: "Customer services", groupOrder: 0, componentOrder: 1 },
      { ...sample.components[0], id: "web", name: "Public website", groupId: "shared", groupName: "Shared services", groupOrder: 1, componentOrder: 2 },
      { ...sample.components[0], id: "mail", name: "Notifications", groupId: "shared", groupName: "Shared services", groupOrder: 1, componentOrder: 3 },
    ],
    maintenance: [],
  };
  const svg = dashboardSVG([source], 1280, 720);
  const labels = ["Customer services", "Flight search", "Booking API", "Shared services", "Public website", "Notifications"];
  const baselines = labels.map((label) => Number(svg.match(new RegExp(`<text x="[^\"]+" y="([\\d.]+)"[^>]*>${label}</text>`))?.[1]));

  assert.ok(baselines.every(Number.isFinite));
  const orderedBaselines = baselines.toSorted((first, second) => first - second);
  assert.ok(orderedBaselines.slice(1).every((baseline, index) => baseline - orderedBaselines[index] <= 56), `sparse service row gaps should stay bounded: ${orderedBaselines}`);
  assert.ok(Number(svg.match(/<text x="[\d.]+" y="[\d.]+" fill="#f4f7fa" font-size="([\d.]+)">Flight search<\/text>/)?.[1]) > 13,
    "sparse 720p service names grow above their dense baseline");
  assert.doesNotMatch(svg, /Scheduled maintenance/);
});

test("healthy Statuspage groups show service names when they fit", () => {
  const source: DashboardSource = {
    ...sample,
    provider: "atlassian-statuspage",
    groups: [{ id: "flight", name: "Flight services", order: 0 }],
    components: [
      { ...sample.components[0], id: "group-flight", name: "Flight services", isGroup: true, groupId: null, groupName: null },
      { ...sample.components[0], id: "check-in", name: "Online check-in", status: "operational", groupId: "group-flight", groupName: "Flight services" },
      { ...sample.components[0], id: "booking", name: "Booking", status: "operational", groupId: "group-flight", groupName: "Flight services" },
    ],
  };
  const svg = dashboardSVG([source]);
  assert.match(svg, /Online check-in/);
  assert.match(svg, /data-service-state="operational" data-service-status=""/);
  assert.match(svg, /Booking/);
});

test("dense Statuspage cards keep stable service order and account for healthy overflow", () => {
  const source: DashboardSource = {
    ...sample,
    provider: "atlassian-statuspage",
    groups: [{ id: "platform", name: "Platform", order: 0 }],
    components: [
      { ...sample.components[0], id: "platform", name: "Platform", isGroup: true, groupId: null, groupName: null },
      ...Array.from({ length: 51 }, (_, index) => ({ ...sample.components[0], id: `service-${index}`, name: `Service ${index + 1}`, status: index === 50 ? "down" as const : "operational" as const, componentOrder: index + 1, groupId: "platform", groupName: "Platform" })),
    ],
  };
  const svg = dashboardSVG([source], 1280, 720);
  const visibleServices = [...svg.matchAll(/data-service-row="true" data-service-state="[^"]+" data-service-status="[^"]*"[^>]*>[\s\S]*?<text x="[^"]+" y="[^"]+" fill="#f4f7fa" font-size="[\d.]+"[^>]*>(Service \d+)<\/text>/g)].map(([, name]) => name);
  const stableNames = source.components.filter((component) => !component.isGroup).map((component) => component.name)
    .toSorted((first, second) => first.toLowerCase() < second.toLowerCase() ? -1 : first.toLowerCase() > second.toLowerCase() ? 1 : 0);
  assert.equal(visibleServices[0], "Service 1", "stable service identity order does not change with health state");
  assert.deepEqual(visibleServices, stableNames.slice(0, visibleServices.length), "visible rows stay in deterministic service identity order");
  assert.match(svg, /services omitted/);
  assert.match(svg, /1 down/);
  assert.doesNotMatch(svg, /Service 48/);
});

test("640x360 compact Statuspage cards keep the affected service visible and summarize healthy rows", () => {
  const source: DashboardSource = {
    ...sample,
    id: "compact-incident",
    provider: "atlassian-statuspage",
    displayName: "Synthetic west region",
    status: "down",
    groups: [{ id: "flight", name: "Flight services", order: 0 }, { id: "services", name: "Services", order: 1 }],
    components: [
      { ...sample.components[0], id: "flight", name: "Flight services", isGroup: true, groupId: null, groupName: null },
      { ...sample.components[0], id: "services", name: "Services", isGroup: true, groupId: null, groupName: null },
      ...Array.from({ length: 24 }, (_, index) => ({
        ...sample.components[0], id: `healthy-${index + 1}`, name: `Synthetic service ${String(index + 1).padStart(2, "0")}`,
        status: "operational" as const, groupId: index < 12 ? "flight" : "services",
        groupName: index < 12 ? "Flight services" : "Services", componentOrder: index,
      })),
      { ...sample.components[0], id: "odata", name: "Z OData (synthetic)", status: "down", groupId: "services", groupName: "Services", componentOrder: 25 },
    ],
  };

  const comparisonRegion: DashboardSource = {
    ...source,
    id: "compact-healthy",
    provider: "uptime-kuma",
    displayName: "Synthetic north region",
    status: "operational",
    components: Array.from({ length: 24 }, (_, index) => ({
      ...sample.components[0], id: `north-${index + 1}`, name: `North synthetic service ${index + 1}`,
      status: "operational" as const, groupId: null, groupName: null, componentOrder: index,
    })),
  };
  const svg = dashboardSVG([source, comparisonRegion], 640, 360);
  const visibleRows = [...svg.matchAll(/<g role="img" data-service-row="true" data-service-state="([^"]+)" data-service-status="([^"]*)"[^>]*aria-label="([^"]+)"[^>]*>[\s\S]*?<text x="[\d.]+" y="[\d.]+" fill="#f4f7fa" font-size="[\d.]+"[^>]*>([^<]+)<\/text>/g)];

  assert.ok(visibleRows.some(([, state, status, , name]) => state === "down" && status.includes("Down") && name === "Z OData (synthetic)"),
    `the affected OData component remains a named, status-labeled service row at 640x360 (${visibleRows.map(([, state, status, , name]) => `${name}:${state}:${status}`).join(", ")}; tags=${svg.match(/<g role="img" data-service-row="true"[^>]*>/g)?.join(" | ") ?? "none"})`);
  assert.match(svg, />24\/25 operational · 1 down · 2 groups<\/text>/,
    "the card tally summarizes the healthy components when there is room for the named incident row");
  assert.match(svg, /fill="#f4f7fa" font-size="10">Z OData \(synthetic\)<\/text>/,
    "the compact exception label keeps a 10px minimum font size");
  assert.doesNotMatch(svg, /Synthetic service 24/);
});

test("dense stale Statuspage rows preserve icon clearance and report exact overflow", () => {
  const total = 51;
  const source: DashboardSource = {
    ...sample,
    id: "dense-stale",
    provider: "atlassian-statuspage",
    displayName: "Dense synthetic stale region",
    freshness: "stale",
    status: "stale",
    groups: [{ id: "platform", name: "Platform", order: 0 }],
    components: [
      { ...sample.components[0], id: "platform", name: "Platform", isGroup: true, groupId: null, groupName: null },
      ...Array.from({ length: total }, (_, index) => ({
        ...sample.components[0], id: `stale-${index + 1}`, name: `Synthetic stale service ${index + 1}`,
        status: "stale" as const, groupId: "platform", groupName: "Platform", componentOrder: index,
      })),
    ],
  };

  const svg = dashboardSVG([source], 1920, 1080);
  const rows = [...svg.matchAll(/data-service-row="true"[\s\S]*?<text x="[\d.]+" y="([\d.]+)" fill="#f4f7fa" font-size="([\d.]+)"[^>]*>([^<]+)<\/text>/g)]
    .map(([, y, fontSize, name]) => ({ y: Number(y), fontSize: Number(fontSize), name }));

  assert.ok(rows.length > 1, "the dense stale card keeps multiple service rows visible");
  assert.ok(rows.slice(1).every((row, index) => row.y - rows[index]!.y >= 36),
    `stale icon and text rows keep at least 36px between baselines: ${rows.slice(0, 4).map(({ y }) => y)}`);
  const overflow = svg.match(/data-health-overflow="true" data-hidden-services="(\d+)"/);
  assert.ok(overflow, "overflow remains explicitly summarized after rows gain legible spacing");
  assert.equal(rows.length + Number(overflow![1]), total,
    "every stale service is either visible or included in the exact unconfirmed overflow count");
});

test("dense unknown Statuspage rows preserve icon clearance and report exact overflow", () => {
  const total = 51;
  const source: DashboardSource = {
    ...sample,
    id: "dense-unknown",
    provider: "atlassian-statuspage",
    displayName: "Dense synthetic unknown region",
    freshness: "fresh",
    status: "unknown",
    groups: [{ id: "platform", name: "Platform", order: 0 }],
    components: [
      { ...sample.components[0], id: "platform", name: "Platform", isGroup: true, groupId: null, groupName: null },
      ...Array.from({ length: total }, (_, index) => ({
        ...sample.components[0], id: `unknown-${index + 1}`, name: `Synthetic unknown service ${index + 1}`,
        status: "unknown" as const, groupId: "platform", groupName: "Platform", componentOrder: index,
      })),
    ],
  };

  const svg = dashboardSVG([source], 1920, 1080);
  const rows = [...svg.matchAll(/data-service-row="true"[\s\S]*?<text x="[\d.]+" y="([\d.]+)" fill="#f4f7fa" font-size="([\d.]+)"[^>]*>([^<]+)<\/text>/g)]
    .map(([, y]) => Number(y));

  assert.ok(rows.length > 1, "the dense unknown card keeps multiple service rows visible");
  assert.ok(rows.slice(1).every((y, index) => y - rows[index]! + 0.01 >= 36),
    `unknown glyph rows keep at least 36px between baselines: ${rows.slice(0, 4)}`);
  const overflow = svg.match(/data-health-overflow="true" data-hidden-services="(\d+)"/);
  assert.ok(overflow, "unknown overflow remains explicitly summarized");
  assert.equal(rows.length + Number(overflow![1]), total,
    "every unknown service is either visible or included in the exact overflow count");
});

test("regional cards show confirmed service totals and label the 51-service healthy overflow as omitted", () => {
  const services = (id: string, count: number) => Array.from({ length: count }, (_, index) => ({
    ...sample.components[0], id: `${id}-${index + 1}`, name: `Synthetic ${id} service ${index + 1}`,
    status: "operational" as const, groupId: null, groupName: null, componentOrder: index,
  }));
  const dense: DashboardSource = {
    ...sample, id: "dense", provider: "uptime-kuma", displayName: "Dense synthetic region",
    status: "operational", components: services("dense", 51),
  };
  const small: DashboardSource = {
    ...sample, id: "small", provider: "atlassian-statuspage", displayName: "Small synthetic region",
    status: "operational", components: services("small", 9),
  };

  const svg = dashboardSVG([dense, small], 1280, 720);

  assert.match(svg, />51\/51 operational<\/text>/);
  assert.match(svg, />9\/9 operational<\/text>/);
  assert.match(svg, /60 monitored services/);
  assert.match(svg, />35 more operational<\/text>/);
  assert.doesNotMatch(svg, />35 services operational<\/text>/);
  assert.match(svg, /Synthetic small service 9/);
  assert.doesNotMatch(svg, />1 more operational<\/text>/,
    "a sparse nine-service Statuspage card should not apply a fixed eight-row cap");
});

test("sparse nine-service Kuma region keeps every service beside a dense 51-service region", () => {
  const services = (id: string, count: number) => Array.from({ length: count }, (_, index) => ({
    ...sample.components[0], id: `${id}-${index + 1}`, name: `Synthetic ${id} service ${index + 1}`,
    status: "operational" as const, groupId: null, groupName: null, componentOrder: index,
  }));
  const north: DashboardSource = {
    ...sample, id: "kuma-north", provider: "uptime-kuma", displayName: "Dense synthetic Kuma north",
    status: "operational", components: services("north", 51),
  };
  const south: DashboardSource = {
    ...sample, id: "kuma-south", provider: "uptime-kuma", displayName: "Sparse synthetic Kuma south",
    status: "operational", components: services("south", 9),
  };
  const svg = dashboardSVG([north, south], 1920, 1080);

  assert.match(svg, /Synthetic south service 9/);
  assert.match(svg, />35 more operational<\/text>/);
  assert.doesNotMatch(svg, />1 more operational<\/text>/);
});

test("unavailable source totals remain unknown in both card and dashboard summaries", () => {
  const known = {
    ...sample, id: "known-kuma", provider: "uptime-kuma" as const, displayName: "Known synthetic region",
    components: Array.from({ length: 51 }, (_, index) => ({
      ...sample.components[0], id: `known-${index}`, name: `Synthetic known service ${index + 1}`, status: "operational" as const,
    })),
  };
  const unavailable: DashboardSource = {
    ...sample, id: "unknown-statuspage", provider: "atlassian-statuspage", displayName: "Unknown synthetic region",
    freshness: "unavailable", status: "stale", components: [],
  };
  const svg = dashboardSVG([known, unavailable], 1920, 1080);

  assert.match(svg, />Feed unavailable · 0 cached services · total unknown<\/text>/);
  assert.match(svg, /51 known service records · 1 source total unknown/);
  assert.doesNotMatch(svg, /51 monitored services/,
    "the dashboard does not turn one confirmed source into a false complete-source total");
  assert.equal(svg.match(/<g role="status" aria-label="([^"]+)" data-health-badge="true"/)?.[1], "Unavailable");

  const cachedUnavailable: DashboardSource = { ...unavailable, components: [
    { ...sample.components[0], id: "cached-1", name: "Synthetic cached service one" },
    { ...sample.components[0], id: "cached-2", name: "Synthetic cached service two" },
  ] };
  const cachedSVG = dashboardSVG([cachedUnavailable], 1280, 720);
  assert.match(cachedSVG, />Feed unavailable · 2 cached services · total unknown<\/text>/);
  assert.match(cachedSVG, /2 known service records · 1 source total unknown/);
});

test("source tally dots keep a measured gap before both regional counts", () => {
  const sources = ["north", "south"].map((id) => ({
    ...sample, id, displayName: `${id} synthetic region`, components: [sample.components[0]],
  }));
  const svg = dashboardSVG(sources, 1280, 720);
  const labels = [...svg.matchAll(/data-status-label="source" data-dot-gap="([\d.]+)"/g)];

  assert.equal(labels.length, 2, "each card uses the same source status label primitive");
  for (const label of labels) {
    const groupEnd = svg.indexOf("</text>", label.index!);
    const group = svg.slice(label.index, groupEnd + "</text>".length);
    const glyph = /<g data-health-glyph="[^"]+" aria-hidden="true" transform="translate\(([\d.]+) ([\d.]+)\) scale\(([\d.]+)\)"/.exec(group);
    const text = /<text x="([\d.]+)"/.exec(group);
    assert.ok(glyph && text, "source tally label has a glyph and text");
    const glyphRight = Number(glyph![1]) + 16 * Number(glyph![3]);
    const measuredGap = Number(text![1]) - glyphRight;
    assert.ok(measuredGap >= Number(label[1]) - 0.01, `the source tally glyph leaves its configured text gap (${measuredGap}px)`);
    assert.ok(measuredGap >= 5.99, "the visible gap remains at least 6px at 720p");
  }
});

test("sparse Statuspage cards fit nine healthy services when available space allows", () => {
  const source: DashboardSource = {
    ...sample, provider: "atlassian-statuspage", displayName: "Nine-service synthetic Statuspage region",
    components: Array.from({ length: 9 }, (_, index) => ({
      ...sample.components[0], id: `statuspage-${index}`, name: `Synthetic Statuspage service ${index + 1}`,
      status: "operational" as const, groupId: null, groupName: null, componentOrder: index,
    })),
  };
  const svg = dashboardSVG([source], 1920, 1080);

  assert.match(svg, /Synthetic Statuspage service 9/);
  assert.doesNotMatch(svg, />1 more operational<\/text>/);
  assert.match(svg, />9\/9 operational<\/text>/);
});

test("overflow reports the exact omitted status mix when exceptions exceed visible capacity", () => {
  const statuses = [
    ...Array.from({ length: 25 }, () => "down" as const),
    ...Array.from({ length: 15 }, () => "degraded" as const),
    ...Array.from({ length: 2 }, () => "unknown" as const),
    ...Array.from({ length: 9 }, () => "operational" as const),
  ];
  const source: DashboardSource = {
    ...sample, id: "dense-exceptions", provider: "uptime-kuma", displayName: "Exception-heavy synthetic region",
    status: "down", components: statuses.map((status, index) => ({
      ...sample.components[0], id: `exception-${index + 1}`, name: `Synthetic service ${index + 1}`, status, componentOrder: index,
    })),
  };

  const svg = dashboardSVG([source], 1280, 720);
  const overflow = svg.match(/<g role="status" aria-label="([^"]+)" data-health-overflow="true" data-hidden-services="(\d+)"[^>]*>([\s\S]*?)<\/g>/);

  assert.ok(overflow, "exception overflow has a prominent accessible status summary");
  assert.ok(Number(overflow![2]) > 0, "some services are omitted in the dense 720p card");
  assert.match(svg, /25 down/, "the source tally reports down services even when those exceptions are visible");
  assert.match(overflow![1], /degraded/);
  assert.match(overflow![1], /unknown/);
  assert.match(overflow![1], /operational/);
  assert.match(overflow![3], /services omitted/);
  assert.doesNotMatch(overflow![3], /more operational/);
  const statusCounts = [...overflow![1].matchAll(/(\d+) (down|degraded|unknown|operational)/g)]
    .reduce((total, match) => total + Number(match[1]), 0);
  assert.equal(statusCounts, Number(overflow![2]), "the omitted status breakdown accounts for every omitted service");
});

test("freshness and unknown region summaries never present unconfirmed services as operational", () => {
  const stale: DashboardSource = {
    ...sample, id: "stale-region", displayName: "Stale synthetic region", freshness: "stale", status: "stale",
    components: Array.from({ length: 9 }, (_, index) => ({ ...sample.components[0], id: `stale-${index}`, status: "stale" as const })),
  };
  const unknown: DashboardSource = {
    ...sample, id: "unknown-region", displayName: "Unknown synthetic region", provider: "atlassian-statuspage",
    components: Array.from({ length: 9 }, (_, index) => ({ ...sample.components[0], id: `unknown-${index}`, status: "unknown" as const })),
  };

  const svg = dashboardSVG([stale, unknown], 1920, 1080);
  assert.match(svg, /9 unknown · 1 stale region · 9 unconfirmed/);
  assert.match(svg, />0\/9 operational · 9 unknown<\/text>/);
  assert.doesNotMatch(svg, />9\/9 operational<\/text>/);
});

test("stale and disabled overflows retain exact hidden group and service counts", () => {
  const groupedSource = (state: "stale" | "operational", disabled = false): DashboardSource => {
    const groups = Array.from({ length: 48 }, (_, index) => ({ id: `group-${index}`, name: `Synthetic group ${index + 1}`, order: index }));
    return {
      ...sample, id: disabled ? "disabled-groups" : "stale-groups", displayName: disabled ? "Disabled synthetic groups" : "Stale synthetic groups",
      freshness: disabled ? "fresh" : "stale", disabled, status: disabled ? "operational" : "stale", groups,
      components: groups.map((group, index) => ({ ...sample.components[0], id: `service-${index}`, name: `Synthetic service ${index + 1}`,
        status: state, groupId: group.id, groupName: group.name, componentOrder: index })),
    };
  };
  const staleSvg = dashboardSVG([groupedSource("stale")], 1280, 720);
  const disabledSvg = dashboardSVG([groupedSource("operational", true)], 1280, 720);

  for (const [name, svg, context] of [
    ["stale", staleSvg, "Service health unconfirmed"],
    ["disabled", disabledSvg, "Source disabled; health unconfirmed"],
  ] as const) {
    assert.match(svg, /\d+ more groups/, `${name} overflow preserves the hidden group count`);
    assert.match(svg, /\d+ services omitted/, `${name} overflow preserves the hidden service count`);
    assert.match(svg, new RegExp(context), `${name} overflow keeps its unconfirmed state clear`);
  }
});

test("source tally includes a provider exception that differs from its component exceptions", () => {
  const source: DashboardSource = {
    ...sample,
    id: "provider-down",
    displayName: "Synthetic region with provider outage",
    status: "down",
    components: [
      { ...sample.components[0], id: "provider-down-healthy", name: "Synthetic healthy service", status: "operational" },
      { ...sample.components[0], id: "provider-down-degraded", name: "Synthetic degraded service", status: "degraded" },
    ],
  };

  const svg = dashboardSVG([source], 1920, 1080);
  assert.match(svg, />1\/2 operational · 1 degraded · Provider status down<\/text>/);
});

test("sparse source cards enlarge service text while dense cards retain a readable size cap", () => {
  const sparse: DashboardSource = { ...sample, components: [
    { ...sample.components[0], id: "sparse-a", name: "Synthetic API", status: "operational", groupId: null, groupName: null },
    { ...sample.components[0], id: "sparse-b", name: "Synthetic search", status: "degraded", groupId: null, groupName: null },
  ] };
  const dense: DashboardSource = { ...sample, components: Array.from({ length: 51 }, (_, index) => ({
    ...sample.components[0], id: `dense-${index}`, name: `Synthetic service ${index + 1}`, status: "operational" as const,
  })) };
  const sparseSvg = dashboardSVG([sparse], 1920, 1080);
  const denseSvg = dashboardSVG([dense, { ...dense, id: "second" }], 1280, 720);
  const sparseFont = Number(sparseSvg.match(/<text x="[\d.]+" y="[\d.]+" fill="#f4f7fa" font-size="([\d.]+)">Synthetic search<\/text>/)?.[1]);
  const denseFont = Number(denseSvg.match(/<text x="[\d.]+" y="[\d.]+" fill="#f4f7fa" font-size="([\d.]+)">Synthetic service 1<\/text>/)?.[1]);

  assert.ok(sparseFont > 20, `sparse rows grow beyond the baseline 20px text (${sparseFont})`);
  assert.ok(denseFont >= 14, `dense 720p text remains at least 14px (${denseFont})`);
  assert.ok(denseFont < sparseFont, "dense rows remain smaller than sparse rows");
});

test("header emphasizes issue counts without a redundant status key", () => {
  const source: DashboardSource = {
    ...sample,
    provider: "atlassian-statuspage",
    components: [
      { ...sample.components[0], id: "a", name: "API", status: "operational" },
      { ...sample.components[0], id: "b", name: "Web", status: "down" },
    ],
  };
  const svg = dashboardSVG([source]);
  assert.match(svg, />1 Operational<\/text>/);
  assert.match(svg, />1 Down<\/text>/);
});

test("shared event panel escapes names and gives scheduled time a separate visual line", () => {
  const panel = svgEventPanel({ x: 0, y: 0, width: 800, height: 72, scale: 1, events: [
    { kind: "Maintenance", name: "Sample <service upgrade>", status: "scheduled", color: "#a78bfa", scheduledFor: "2026-01-02T05:00:00.000Z", referenceAt: "2026-01-02T03:00:00.000Z" },
  ] });
  assert.match(panel, /MAINTENANCE/);
  assert.match(panel, /Sample &lt;service upgrade&gt;/);
  assert.match(panel, /Starts 2026-01-02 05:00 UTC/);
  assert.match(panel, /in 2 hours/);
});

test("maintenance agenda is a reusable, escaped UI component with a visible overflow count", () => {
  const agenda = svgMaintenanceAgenda({ x: 10, y: 20, width: 900, height: 300, scale: 1, events: [
    { name: "Upgrade <core>", status: "in_progress", impact: "major", color: "#a78bfa", scheduledFor: "2026-01-02T02:00:00.000Z", scheduledUntil: "2026-01-02T06:00:00.000Z", referenceAt: "2026-01-02T03:00:00.000Z", updatedAt: "2026-01-02T02:30:00.000Z", sources: ["West"], affected: ["API"] },
  ], hiddenCount: 2 });
  assert.match(agenda, /Scheduled maintenance · 3 events/);
  assert.match(agenda, /Upgrade &lt;core&gt;/);
  assert.match(agenda, /IN PROGRESS/);
  assert.match(agenda, /started 1 hour ago/);
  assert.match(agenda, /Starts 2026-01-02 02:00 UTC/);
  assert.match(agenda, /Ends 2026-01-02 06:00 UTC/);
  assert.match(agenda, /Impact: major/);
  assert.match(agenda, /Sources: West/);
  assert.match(agenda, /Affected: API/);
  assert.match(agenda, /2 more maintenance events/);
  assert.doesNotMatch(agenda, /<core>/);
});

test("history key is a reusable visual primitive that explains known states and missing checks", () => {
  const legend = svgHistoryLegend({ x: 10, y: 20, scale: 1 });
  assert.match(legend, /History key/);
  assert.match(legend, /Operational/);
  assert.match(legend, /Degraded/);
  assert.match(legend, /Down/);
  assert.match(legend, /Maintenance/);
  assert.match(legend, /Pending/);
  assert.match(legend, /Unknown/);
  assert.match(legend, /No data/);
  assert.match(legend, /Partial data/);
  assert.match(legend, /History · 2h intervals · oldest → latest check/);
  assert.match(legend, /oldest at left and source check at right/);
  assert.match(legend, /fill="none" stroke="#cbd5e1"/);
  for (const state of ["operational", "degraded", "down", "maintenance", "pending", "unknown", "stale", "unavailable", "no-data", "partial"]) {
    assert.match(legend, new RegExp(`data-health-glyph="${state}"`), `the key uses a distinct ${state} shape`);
  }
  assert.match(svgHistoryLegend({ x: 10, y: 20, scale: 1, width: 250 }), /data-rows="[2-9]"/);
});

test("compact history key wraps state glyphs with measured breathing room", () => {
  const metrics = historyLegendMetrics(544, 0.5);
  const legend = svgHistoryLegend({ x: 48, y: 130, scale: 0.5, width: 544 });
  const pairs = [...legend.matchAll(/<g role="img" aria-label="([^"]+)">([\s\S]*?)<\/g>/g)];

  assert.ok(metrics.itemGap >= 10, "compact legend labels keep a clear gap between neighboring entries");
  assert.ok(metrics.markerTextGap >= 5, "compact glyphs do not touch their labels");
  assert.ok(metrics.rows > 1, "the 640px legend wraps instead of packing glyphs against text");
  assert.ok(pairs.length >= 10, "all history states remain labelled in the compact legend");
  assert.match(legend, /aria-label="History key"/);
});

test("thirteen Kuma buckets describe their real UTC range and partial edge window", () => {
  const starts = Array.from({ length: 13 }, (_, index) => Date.parse("2026-01-01T02:00:00.000Z") + index * 2 * 60 * 60_000);
  const history = starts.map((start, index) => ({ status: index === 0 ? "unknown" : "operational", observedCount: 1, totalCount: 1,
    start, edgeAt: Date.parse("2026-01-02T03:05:00.000Z") }));
  const rendered = svgCheckHistory({ x: 10, y: 20, width: 180, height: 14, states: history as any });

  assert.match(rendered, /13 UTC-aligned 2-hour buckets/);
  assert.match(rendered, /2026-01-01T02:00:00\.000Z through source check 2026-01-02T03:05:00\.000Z/);
  assert.match(rendered, /current bucket is partial/);
  assert.doesNotMatch(rendered, /24-hour view/);
});

test("an exact UTC bucket boundary shows 13 aligned slots with the boundary check at Now", () => {
  const source: DashboardSource = {
    ...sample,
    fetchedAt: "2026-01-02T02:00:00.000Z",
    components: [{ ...sample.components[0], id: "boundary-api", name: "Boundary API", groupId: null, groupName: null,
      historyBuckets: { version: 1, bucketMinutes: 120, buckets: [
        { start: Date.parse("2026-01-01T02:00:00.000Z"), status: "unknown" },
        { start: Date.parse("2026-01-02T00:00:00.000Z"), status: "operational" },
        { start: Date.parse("2026-01-02T02:00:00.000Z"), status: "down" },
      ] } }],
  };
  const svg = dashboardSVG([source]);
  const history = svg.slice(svg.indexOf("13 UTC-aligned 2-hour buckets for Boundary API"));
  const historyGroup = history.slice(0, history.indexOf("</g>") + 4);

  assert.match(history, /2026-01-01T02:00:00\.000Z through source check 2026-01-02T02:00:00\.000Z/);
  assert.equal((historyGroup.match(/<rect /g) ?? []).length, 13, "the aligned range stays 13 slots at the exact 02:00Z boundary");
  assert.match(history, /UTC bucket 2026-01-02T02:00:00\.000Z to 2026-01-02T04:00:00\.000Z: Down/);
});

test("history pips use hollow no-data rectangles and mark partial group observations", () => {
  const history = svgCheckHistory({ x: 10, y: 20, width: 160, height: 14, states: [
    null,
    "unknown",
    { status: "operational", observedCount: 8, totalCount: 51 },
  ] as any, subject: "Synthetic monitor group" });
  assert.match(history, /data-state="no-data"[^>]*fill="none" stroke="#cbd5e1"/);
  assert.match(history, /data-state="unknown"[^>]*data-observed="true"[^>]*fill="#94a3b8"/);
  assert.match(history, /data-state="operational"[^>]*data-partial="true"/);
  assert.match(history, /Partial data: 8 of 51 monitors observed, Operational/);
  assert.match(history, /UTC-aligned 2-hour buckets/);
});

test("history legend leaves measured breathing room before the source cards", () => {
  const source: DashboardSource = {
    ...sample, provider: "uptime-kuma", components: [{ ...sample.components[0], history: [
      { at: "2026-01-01T12:00:00.000Z", status: "operational" },
    ] }],
  };
  const svg = dashboardSVG([source], 1280, 720);
  const legend = svg.match(/<g role="group" aria-label="History key" data-history-legend="true"[^>]*>([\s\S]*?)<\/g>/);
  const cardTop = Number(sourceCardRects(svg)[0]?.[2]);

  assert.ok(legend, "the shared history key is rendered");
  assert.ok(Number.isFinite(cardTop), "the first source card is measurable");
  const legendTexts = svgTextMetrics(legend![1]);
  const textBottom = Math.max(...legendTexts.map((node) => node.y + node.fontSize * 0.22));
  const markerBottoms = [...legend![1].matchAll(/<(rect|circle)\b([^>]*)\/>/g)].map(([, shape, attributes]) => shape === "circle"
    ? svgAttributeNumber(attributes, "cy") + svgAttributeNumber(attributes, "r")
    : svgAttributeNumber(attributes, "y") + svgAttributeNumber(attributes, "height"));
  const legendBottom = Math.max(textBottom, ...markerBottoms);
  assert.ok(cardTop - legendBottom >= 10,
    `the legend leaves 10px or more below its text and markers (${cardTop - legendBottom}px)`);
});

test("maintenance agenda lays event cards in a row when they fit and stacks them on narrow canvases", () => {
  const events = [
    { name: "Platform update", status: "scheduled", color: "#a78bfa", sources: ["West"], affected: ["Flight app"] },
    { name: "Database maintenance", status: "scheduled", color: "#a78bfa", sources: ["North"], affected: ["Reporting"] },
  ];
  const wide = svgMaintenanceAgenda({ x: 10, y: 20, width: 1200, height: 250, scale: 1, events });
  assert.match(wide, /data-columns="2"/);
  const wideCardYs = [...wide.matchAll(/data-maintenance-card="[^"]+" data-row="(\d+)"/g)].map((match) => match[1]);
  assert.deepEqual(wideCardYs, ["0", "0"]);

  const narrow = svgMaintenanceAgenda({ x: 10, y: 20, width: 640, height: 450, scale: 1, events });
  assert.match(narrow, /data-columns="1"/);
  const narrowCardYs = [...narrow.matchAll(/data-maintenance-card="[^"]+" data-row="(\d+)"/g)].map((match) => match[1]);
  assert.deepEqual(narrowCardYs, ["0", "1"]);
});

test("freshness badge is a reusable, labelled SVG primitive for every feed state", () => {
  assert.match(svgFreshnessBadge(10, 20, 1, "Data fresh", "#20c997"), /Data fresh/);
  assert.match(svgFreshnessBadge(10, 20, 1, "Feed unavailable", "#ff647c"), /#ff647c/);
  assert.doesNotMatch(svgFreshnessBadge(10, 20, 1, '<img onerror="x">', "#20c997"), /<img/);
});

test("SVG color attributes escape caller-provided values", () => {
  const hostileColor = '#fff" onload="alert(1)';
  const fragments = [
    svgStatusDot(0, 0, 2, hostileColor),
    svgPanel(0, 0, 10, 10, 1, hostileColor),
    svgStatusBadge(0, 0, 80, 30, 1, "Status", hostileColor),
    svgFreshnessBadge(0, 20, 1, "Data fresh", hostileColor),
    svgServiceRow({ x: 0, y: 12, right: 200, scale: 1, name: "Service", status: "Up", color: hostileColor, showStatus: true }),
    svgEventPanel({ x: 0, y: 0, width: 240, height: 58, scale: 1, events: [{ kind: "Incident", name: "Service", status: "investigating", color: hostileColor }] }),
    svgMaintenanceAgenda({ x: 0, y: 0, width: 400, height: 220, scale: 1, events: [{ name: "Maintenance", status: "scheduled", color: hostileColor, sources: [], affected: [] }] }),
  ];
  for (const fragment of fragments) {
    assert.doesNotMatch(fragment, /onload="|<script\b/i);
    assert.match(fragment, /&quot; onload=&quot;/);
  }
});

test("affected services appear before operational services within a group", () => {
  const mixed: DashboardSource = {
    ...sample,
    components: [
      { ...sample.components[0], id: "healthy", name: "Healthy service", status: "operational", componentOrder: 0 },
      { ...sample.components[0], id: "failed", name: "Failed service", status: "down", componentOrder: 1 },
    ],
  };
  const svg = dashboardSVG([mixed]);
  assert.ok(svg.indexOf("Failed service") < svg.indexOf("1 more operational"));
});

test("overflow counts only omitted services and reports hidden incidents explicitly", () => {
  const crowded: DashboardSource = {
    ...sample,
    components: Array.from({ length: 100 }, (_, index) => ({ ...sample.components[0], id: String(index), name: `Component ${index}`, status: "down" })),
    incidents: Array.from({ length: 4 }, (_, index) => ({ id: `incident-${index}`, name: `Active incident ${index}`, status: "investigating", impact: "major", updatedAt: null })),
  };
  const svg = dashboardSVG([crowded]);
  assert.match(svg, /services omitted/);
  assert.match(svg, /\+1 more active events/);
});

test("renderer produces a valid dimensioned PNG and stable bytes", async () => {
  const first = await renderDashboardPNG([sample]);
  const second = await renderDashboardPNG([sample]);
  assert.equal(first[0], 137);
  assert.equal(String.fromCharCode(...first.slice(1, 4)), "PNG");
  assert.equal(new DataView(first.buffer, first.byteOffset).getUint32(16), 1920);
  assert.equal(new DataView(first.buffer, first.byteOffset).getUint32(20), 1080);
  assert.deepEqual(first, second);
  assert.ok(first.byteLength < 32 * 1024 * 1024);
});

test("renderer rejects overlarge and undersized workloads", async () => {
  assert.throws(() => dashboardSVG([], 5000, 1080));
  await assert.rejects(renderDashboardPNG([], 100, 100));
});

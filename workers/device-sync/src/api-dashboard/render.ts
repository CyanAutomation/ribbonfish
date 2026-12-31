import { Resvg, initWasm } from "@resvg/resvg-wasm";
import { healthLabel, overallHealth, type DashboardDisplayModel, type DashboardSource, type Health } from "./model.ts";
import { dashboardLayoutMetrics, dashboardLayoutTokens, historyLegendMetrics, maintenanceAgendaMetrics, shortRegionHeading, svgEventPanel, svgHealthGlyph, svgHealthOverview, svgHistoryLegend, svgMaintenanceAgenda, svgStatusBadge, svgStatusBadgeWidth, svgText, type SvgDashboardEvent, type SvgMaintenanceAgendaEvent } from "./render-components.ts";
import { renderCard, sourceHasHistoryStrip } from "./render-card.ts";
import { dashboardColors, healthOrder, sourceHealth } from "./render-health.ts";
import { renderComparisonGrid } from "./render-comparison.ts";

const MAX_PIXELS = 3840 * 2160;
const MAX_PNG_BYTES = 32 * 1024 * 1024;
let wasmReady: Promise<void> | undefined;

type DashboardLayout = {
  scale: number;
  pad: number;
  gap: number;
  headerHeight: number;
  showHistoryLegend: boolean;
  agendaHeight: number;
  agendaTop: number;
  cardTop: number;
  columns: number;
  cardWidth: number;
  rowHeights: number[];
  orderedSources: DashboardSource[];
  maintenanceEvents: SvgMaintenanceAgendaEvent[];
  visibleMaintenanceEvents: SvgMaintenanceAgendaEvent[];
  hiddenMaintenanceEvents: number;
};

type DashboardCounts = {
  activeSources: DashboardSource[];
  totalServices: number;
  downServices: number;
  degradedServices: number;
  maintenanceServices: number;
  pendingServices: number;
  unknownServices: number;
  staleServices: number;
  staleSources: number;
  unavailableSources: number;
  disabledSources: number;
};

function validateDashboard(sources: DashboardSource[], width: number, height: number): void {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 640 || height < 360 || width > 3840 || height > 2160 || width * height > MAX_PIXELS) {
    throw new Error("Dashboard dimensions are outside the supported limit.");
  }
  if (sources.length > 30) throw new Error("Dashboard has too many sources.");
  if (sources.reduce((sum, source) => sum + source.components.length, 0) > 2_000) throw new Error("Dashboard has too many components.");
}

type MaintenanceSourceRecord = {
  source: DashboardSource;
  maintenance: DashboardSource["maintenance"][number];
  order: number;
  start?: string;
};

const activeMaintenanceStatus = (status: string) => /active|in.?progress|ongoing|started/i.test(status);
const maintenanceImpactRanks: Record<string, number> = { critical: 0, major: 1, minor: 2, maintenance: 3, unknown: 4 };

function maintenanceImpactRank(impact: string | undefined): number {
  return maintenanceImpactRanks[impact?.toLowerCase() ?? "unknown"] ?? 4;
}

function mergeMaintenanceRecords(records: MaintenanceSourceRecord[]): SvgMaintenanceAgendaEvent {
  records = records.toSorted((a, b) => a.order - b.order);
  const first = records[0];
  let status = first.maintenance.status;
  let impact = first.maintenance.impact;
  const sources = new Set<string>();
  const affected = new Set<string>();
  const updatedAt: string[] = [];
  const fetchedAt: string[] = [];
  const scheduledUntil: string[] = [];
  for (const { source, maintenance } of records) {
    sources.add(shortRegionHeading(source.displayName));
    const componentNames = maintenance.componentNames?.length
      ? maintenance.componentNames
      : source.components.filter((component) => !component.isGroup && component.status === "maintenance").map((component) => component.name);
    for (const name of componentNames) affected.add(name);
    if (activeMaintenanceStatus(maintenance.status) && !activeMaintenanceStatus(status)) status = maintenance.status;
    if (maintenanceImpactRank(maintenance.impact) < maintenanceImpactRank(impact)) impact = maintenance.impact;
    if (maintenance.updatedAt) updatedAt.push(maintenance.updatedAt);
    if (source.fetchedAt) fetchedAt.push(source.fetchedAt);
    if (maintenance.scheduledUntil && Number.isFinite(Date.parse(maintenance.scheduledUntil))) scheduledUntil.push(new Date(maintenance.scheduledUntil).toISOString());
  }
  const latest = (timestamps: string[]) => timestamps.toSorted((a, b) => Date.parse(a) - Date.parse(b)).at(-1);
  return {
    name: first.maintenance.name,
    status,
    impact,
    color: dashboardColors.maintenance,
    scheduledFor: records.find((record) => record.start)?.start,
    scheduledUntil: latest(scheduledUntil),
    referenceAt: latest(fetchedAt),
    updatedAt: latest(updatedAt),
    sources: [...sources],
    affected: [...affected],
  };
}

function buildMaintenanceEvents(sources: DashboardSource[]): SvgMaintenanceAgendaEvent[] {
  const recordsByName = new Map<string, MaintenanceSourceRecord[]>();
  let order = 0;
  for (const source of sources) {
    if (source.disabled || source.freshness !== "fresh") continue;
    for (const maintenance of source.maintenance) {
      const normalizedName = maintenance.name.trim().toLocaleLowerCase().replace(/\s+/g, " ");
      const start = maintenance.scheduledFor && Number.isFinite(Date.parse(maintenance.scheduledFor))
        ? new Date(maintenance.scheduledFor).toISOString()
        : undefined;
      const record = { source, maintenance, start, order: order++ };
      recordsByName.set(normalizedName, [...(recordsByName.get(normalizedName) ?? []), record]);
    }
  }

  const events: SvgMaintenanceAgendaEvent[] = [];
  for (const records of recordsByName.values()) {
    const scheduledByStart = new Map<string, MaintenanceSourceRecord[]>();
    const unscheduled: MaintenanceSourceRecord[] = [];
    for (const record of records) {
      if (!record.start) {
        unscheduled.push(record);
        continue;
      }
      scheduledByStart.set(record.start, [...(scheduledByStart.get(record.start) ?? []), record]);
    }
    const scheduledGroups = [...scheduledByStart.values()];
    if (unscheduled.length) {
      // Missing times can match a named window only when that name has one scheduled time.
      if (scheduledGroups.length === 1) scheduledGroups[0].push(...unscheduled);
      else scheduledGroups.push(unscheduled);
    }
    events.push(...scheduledGroups.map(mergeMaintenanceRecords));
  }

  return events.sort((a, b) => Number(activeMaintenanceStatus(b.status)) - Number(activeMaintenanceStatus(a.status))
    || (Date.parse(a.scheduledFor ?? "") || Number.MAX_SAFE_INTEGER) - (Date.parse(b.scheduledFor ?? "") || Number.MAX_SAFE_INTEGER)
    || a.name.localeCompare(b.name));
}

function headerHeightForDisplay(scale: number, showHistoryLegend: boolean, width: number): number {
  if (!showHistoryLegend) return scale <= 0.5 ? 150 : Math.max(dashboardLayoutMetrics.summaryHeaderHeight * scale, 116);
  const pad = dashboardLayoutMetrics.safeInset * scale;
  const legend = historyLegendMetrics(width - 2 * pad, scale);
  if (scale <= 0.5) return 130 + legend.height + 4;
  const legendY = dashboardLayoutMetrics.summaryDetailsBaseline * scale + 40 * scale;
  return Math.max(dashboardLayoutMetrics.summaryHistoryHeaderHeight * scale, legendY + legend.height + 8 * scale);
}

function buildDashboardLayout(sources: DashboardSource[], width: number, height: number): DashboardLayout {
  const scale = Math.max(0.5, Math.min(width / 1920, height / 1080));
  const pad = dashboardLayoutMetrics.safeInset * scale;
  const gap = 20 * scale;
  const showHistoryLegend = sources.some(sourceHasHistoryStrip);
  const headerHeight = headerHeightForDisplay(scale, showHistoryLegend, width);
  const minimumCardWidth = Math.max(360, 430 * scale);
  const columns = Math.min(sources.length || 1, 4, Math.max(1, Math.floor((width - 2 * pad + gap) / minimumCardWidth)));
  const rows = Math.ceil(sources.length / columns);
  const cardWidth = (width - 2 * pad - gap * (columns - 1)) / columns;
  const maintenanceEvents = buildMaintenanceEvents(sources);
  const maxVisibleMaintenanceEvents = rows === 1 && height >= 540 ? 2 : 1;
  const visibleMaintenanceEvents = maintenanceEvents.slice(0, maxVisibleMaintenanceEvents);
  const hiddenMaintenanceEvents = maintenanceEvents.length - visibleMaintenanceEvents.length;
  const agendaWidth = cardWidth * columns + gap * (columns - 1);
  const agendaHeight = maintenanceEvents.length
    ? maintenanceAgendaMetrics(agendaWidth, scale, visibleMaintenanceEvents.length, hiddenMaintenanceEvents).height
    : 0;
  const cardTop = headerHeight;
  const agendaTop = height - pad - agendaHeight;
  const agendaGap = agendaHeight ? gap : 0;
  const availableCardHeight = (agendaTop - cardTop - agendaGap - gap * Math.max(0, rows - 1)) / Math.max(rows, 1);
  return {
    scale,
    pad,
    gap,
    headerHeight,
    showHistoryLegend,
    agendaHeight,
    agendaTop,
    cardTop,
    columns,
    cardWidth,
    rowHeights: Array.from({ length: rows }, () => availableCardHeight),
    orderedSources: sources.map((source, index) => ({ source, index })).toSorted((a, b) => {
      const healthA = healthOrder(sourceHealth(a.source));
      const healthB = healthOrder(sourceHealth(b.source));
      const incidentA = activeIncidentRank(a.source);
      const incidentB = activeIncidentRank(b.source);
      return Math.min(healthA, incidentA) - Math.min(healthB, incidentB)
        || incidentA - incidentB
        || healthA - healthB
        || a.index - b.index;
    }).map(({ source }) => source),
    maintenanceEvents,
    visibleMaintenanceEvents,
    hiddenMaintenanceEvents,
  };
}

function countServices(sources: DashboardSource[], status: Health): number {
  return sources.filter((source) => source.freshness === "fresh").reduce((sum, source) => sum + source.components.filter((component) => !component.isGroup && component.status === status).length, 0);
}

function summarizeSources(sources: DashboardSource[]): DashboardCounts {
  const activeSources = sources.filter((source) => !source.disabled);
  return {
    activeSources,
    totalServices: activeSources.reduce((sum, source) => sum + source.components.filter((component) => !component.isGroup).length, 0),
    downServices: countServices(activeSources, "down"),
    degradedServices: countServices(activeSources, "degraded"),
    maintenanceServices: countServices(activeSources, "maintenance"),
    pendingServices: countServices(activeSources, "pending"),
    unknownServices: countServices(activeSources, "unknown"),
    staleServices: activeSources.filter((source) => source.freshness !== "unavailable").reduce((sum, source) => sum + source.components.filter((component) => !component.isGroup && (source.freshness === "stale" || component.status === "stale")).length, 0),
    staleSources: activeSources.filter((source) => source.freshness !== "fresh").length,
    unavailableSources: activeSources.filter((source) => source.freshness === "unavailable").length,
    disabledSources: sources.length - activeSources.length,
  };
}

function dashboardHeadline(overall: Health, counts: DashboardCounts, unavailable: boolean): string {
  if (overall === "operational" && counts.totalServices) return "All systems operational";
  if (unavailable) return "Monitoring data unavailable";
  if (overall === "stale") return "Monitoring data delayed";
  if (overall === "down") return `Service health: Down · ${counts.downServices} down`;
  if (overall === "unknown") return counts.totalServices ? "Service health: Unknown" : "No monitored services";
  const labels: Record<Health, string> = { operational: "Operational", degraded: "Degraded", down: "Down", maintenance: "Maintenance", pending: "Pending", unknown: "Unknown", stale: "Delayed" };
  return `Service health: ${labels[overall]}`;
}

function downServicesHeadline(downServices: number): string | undefined {
  if (!downServices) return undefined;
  return `${downServices} service${downServices === 1 ? "" : "s"} down`;
}

function dashboardSummaryHeadline(overall: Health, counts: DashboardCounts, unavailable: boolean, compact: boolean): string {
  const fullHeadline = downServicesHeadline(counts.downServices) ?? dashboardHeadline(overall, counts, unavailable);
  return compact && overall === "stale" && fullHeadline === "Monitoring data delayed" ? "Data delayed" : fullHeadline;
}

type DashboardBadge = { label: string; color: string };

function staleIssueBadge(counts: DashboardCounts): DashboardBadge | undefined {
  const confirmedIssues = [
    [counts.downServices, "down", dashboardColors.down],
    [counts.degradedServices, "degraded", dashboardColors.degraded],
    [counts.pendingServices, "pending", dashboardColors.pending],
    [counts.maintenanceServices, "maintenance", dashboardColors.maintenance],
    [counts.unknownServices, "unknown", dashboardColors.unknown],
  ] as const;
  const visibleIssues = confirmedIssues.filter(([count]) => count > 0);
  if (!visibleIssues.length || (!counts.staleSources && !counts.staleServices)) return undefined;
  const criticalIssues = visibleIssues.filter(([, label]) => label === "down" || label === "degraded");
  const incidentLabel = (criticalIssues.length ? criticalIssues : visibleIssues)
    .map(([count, label]) => `${count} ${label}`).join(" · ");
  return { label: [incidentLabel, ...sourceFreshnessContext(counts)].join(" · "), color: visibleIssues[0]![2] };
}

function sourceFreshnessContext(counts: DashboardCounts): string[] {
  const staleRegions = counts.activeSources.filter((source) => source.freshness === "stale").length;
  return [
    staleRegions ? `${staleRegions} stale ${staleRegions === 1 ? "region" : "regions"}` : undefined,
    counts.unavailableSources ? `${counts.unavailableSources} unavailable ${counts.unavailableSources === 1 ? "feed" : "feeds"}` : undefined,
    counts.staleServices ? `${counts.staleServices} unconfirmed` : undefined,
  ].filter((label): label is string => Boolean(label));
}

function dashboardHealthBadge(overall: Health, counts: DashboardCounts): DashboardBadge {
  const incidentBadge = staleIssueBadge(counts);
  if (incidentBadge) return incidentBadge;
  const operationalServices = countServices(counts.activeSources, "operational");
  const tally = `${operationalServices}/${counts.totalServices}`;
  const candidates = [
    { active: counts.unavailableSources > 0, value: { label: "Unavailable", color: dashboardColors.stale } },
    { active: counts.staleSources > 0 || counts.staleServices > 0, value: { label: `Stale · ${counts.staleServices ? `${counts.staleServices} unconfirmed` : "feed unconfirmed"}`, color: dashboardColors.stale } },
    { active: counts.disabledSources > 0, value: { label: `Disabled · ${tally} confirmed`, color: dashboardColors.unknown } },
    { active: !counts.totalServices || overall === "unknown", value: { label: `Unknown · ${tally} confirmed`, color: dashboardColors.unknown } },
    { active: overall === "operational" && operationalServices === counts.totalServices, value: { label: `${counts.totalServices}/${counts.totalServices} Operational`, color: dashboardColors.operational } },
  ];
  const selected = candidates.find((candidate) => candidate.active);
  if (selected) return selected.value;
  const labels: Record<Health, string> = { operational: "Operational", degraded: "Degraded", down: "Down", maintenance: "Maintenance", pending: "Pending", unknown: "Unknown", stale: "Stale" };
  return { label: `${labels[overall]} · ${tally} operational`, color: dashboardColors[overall] };
}

function dashboardSourceSummary(sourceCount: number, counts: DashboardCounts): string {
  const sourceLabel = sourceCount === 1 ? "source" : "sources";
  const serviceLabel = counts.totalServices === 1 ? "service" : "services";
  const disabled = counts.disabledSources ? ` · ${counts.disabledSources} disabled ${counts.disabledSources === 1 ? "source" : "sources"}` : "";
  const totalLabel = counts.unavailableSources
    ? `${counts.totalServices} known service ${counts.totalServices === 1 ? "record" : "records"} · ${counts.unavailableSources} source total unknown`
    : `${counts.totalServices} monitored ${serviceLabel}`;
  return `${sourceCount} configured ${sourceLabel} · ${totalLabel}${disabled}`;
}

function dashboardSummaryDetails(sources: DashboardSource[], incidentCount: number, maintenanceCount: number): string {
  const lastSuccessful = lastSuccessfulUpdate(sources);
  return [lastSuccessful ? `Last successful update ${formatSummaryClock(lastSuccessful)}` : undefined,
    incidentCount ? `${incidentCount} active ${incidentCount === 1 ? "incident" : "incidents"}` : undefined,
    maintenanceCount ? `${maintenanceCount} scheduled ${maintenanceCount === 1 ? "maintenance event" : "maintenance events"}` : undefined].filter(Boolean).join(" · ");
}

function renderDashboardSummary(sources: DashboardSource[], width: number, scale: number, pad: number, overall: Health, maintenanceCount: number, showHistoryLegend: boolean): string {
  const counts = summarizeSources(sources);
  const { activeSources } = counts;
  const incidentCount = activeSources.reduce((sum, source) => sum + activeIncidents(source).length, 0);
  const headlineHealth: Health = counts.downServices ? "down" : overall;
  const headline = dashboardSummaryHeadline(overall, counts, activeSources.some((source) => source.freshness === "unavailable"), scale <= 0.5);
  const titleSize = Math.max(22, 44 * scale);
  const compactSummary = scale <= 0.5;
  const baselines = compactSummary
    ? { label: 32, headline: 62, source: 90, details: 112, health: 134 }
    : {
        label: dashboardLayoutMetrics.summaryLabelBaseline * scale,
        headline: dashboardLayoutMetrics.summaryHeadlineBaseline * scale,
        source: dashboardLayoutMetrics.summarySourceBaseline * scale,
        details: dashboardLayoutMetrics.summaryDetailsBaseline * scale,
        health: dashboardLayoutMetrics.summaryHealthBaseline * scale,
      };
  const fullBadge = dashboardHealthBadge(overall, counts);
  const badge = scale <= 0.5 ? { ...fullBadge, label: fullBadge.label.replace(/ · \d+ stale regions?/, "") } : fullBadge;
  const badgeWidth = svgStatusBadgeWidth(badge.label, scale, 420 * scale, width - 2 * pad);
  const sourceSummary = dashboardSourceSummary(sources.length, counts);
  const sourceSummarySize = Math.max(13, Math.min(19 * scale, (width - 2 * pad) / (sourceSummary.length * 0.58)));
  let svg = `<text x="${pad}" y="${baselines.label}" fill="#c0cede" font-family="Ribbon Sans" font-size="${Math.max(13, 16 * scale)}" font-weight="700">OPERATIONS STATUS</text>`;
  svg += svgStatusBadge(width - pad - badgeWidth - scale, dashboardLayoutMetrics.safeInset * scale + scale, badgeWidth, 60 * scale, scale, badge.label, badge.color);
  svg += svgHealthGlyph(pad + 8 * scale, baselines.headline - 15 * scale, 16 * scale, headlineHealth);
  svg += `<text x="${pad + 28 * scale}" y="${baselines.headline}" fill="${dashboardColors[headlineHealth]}" font-family="Ribbon Sans" font-size="${titleSize}" font-weight="700">${svgText(headline)}</text>`;
  svg += `<text x="${pad}" y="${baselines.source}" fill="#d2dae1" font-family="Ribbon Sans" font-size="${sourceSummarySize}">${svgText(sourceSummary)}</text>`;
  const details = dashboardSummaryDetails(sources, incidentCount, maintenanceCount);
  if (details) svg += `<text x="${pad}" y="${baselines.details}" fill="#b9c4cd" font-family="Ribbon Sans" font-size="${Math.max(14, 16 * scale)}">${svgText(details)}</text>`;
  if (!showHistoryLegend) svg += renderHealthOverview(activeSources, counts, width, scale, pad, maintenanceCount, baselines.health);
  return svg;
}

function formatSummaryClock(value: string): string {
  return `${new Date(value).toISOString().slice(11, 16)} UTC`;
}

function lastSuccessfulUpdate(sources: DashboardSource[]): string | undefined {
  const candidates = sources.filter((source) => !source.disabled).flatMap((source) => [
    source.freshness === "fresh" ? source.fetchedAt : undefined,
    source.cache?.summary?.contentFetchedAt,
    source.cache?.statusPage?.contentFetchedAt,
    source.cache?.heartbeat?.contentFetchedAt,
  ]).filter((value): value is string => typeof value === "string" && Number.isFinite(Date.parse(value)));
  return candidates.toSorted((a, b) => Date.parse(b) - Date.parse(a))[0];
}

function renderHealthOverview(activeSources: DashboardSource[], counts: DashboardCounts, width: number, scale: number, pad: number, maintenanceCount: number, baseline: number): string {
  const overview: Array<{ label: string; count: number; color: string; showCount?: boolean }> = [];
  const hasIssues = counts.downServices + counts.degradedServices + counts.pendingServices + counts.maintenanceServices + counts.unknownServices + counts.staleServices + counts.unavailableSources + counts.staleSources > 0;
  const freshOperational = hasIssues ? activeSources.reduce((sum, source) => sum + (source.freshness === "fresh" ? source.components.filter((component) => !component.isGroup && component.status === "operational").length : 0), 0) : 0;
  if (freshOperational) overview.push({ label: "Operational", count: freshOperational, color: dashboardColors.operational });
  const statuses: Array<[number, string, Health]> = [
    [counts.downServices, "Down", "down"], [counts.degradedServices, "Degraded", "degraded"],
    [counts.pendingServices, "Pending", "pending"], [counts.maintenanceServices, "Maintenance", "maintenance"], [counts.unknownServices, "Unknown", "unknown"],
  ];
  for (const [count, label, health] of statuses) if (count) overview.push({ label, count, color: dashboardColors[health] });
  if (maintenanceCount) overview.push({ label: "scheduled maintenance", count: maintenanceCount, color: dashboardColors.maintenance });
  if (counts.staleServices) overview.push({ label: `${counts.staleServices} ${counts.staleServices === 1 ? "service" : "services"} with stale data`, count: 1, color: dashboardColors.stale, showCount: false });
  if (counts.unavailableSources) overview.push({ label: `${counts.unavailableSources} ${counts.unavailableSources === 1 ? "unavailable feed" : "unavailable feeds"}`, count: 1, color: dashboardColors.stale, showCount: false });
  const staleFeeds = counts.staleSources - counts.unavailableSources;
  if (staleFeeds) overview.push({ label: `${staleFeeds} ${staleFeeds === 1 ? "stale feed" : "stale feeds"}`, count: 1, color: dashboardColors.stale, showCount: false });
  return overview.length ? svgHealthOverview(pad, baseline, width - 2 * pad, scale, overview) : "";
}

function activeIncidentRank(source: DashboardSource): number {
  const active = activeIncidents(source);
  if (!active.length) return Number.MAX_SAFE_INTEGER;
  const rank: Record<string, number> = { critical: 0, major: 1, minor: 2, none: 3 };
  return Math.min(...active.map((incident) => rank[incident.impact.toLowerCase()] ?? 3));
}

function activeIncidents(source: DashboardSource): DashboardSource["incidents"] {
  if (source.disabled || source.freshness !== "fresh") return [];
  return source.incidents.filter((incident) => !/resolved|closed|complete|cancel/i.test(incident.status));
}

function dashboardIncidentEvents(sources: DashboardSource[]): SvgDashboardEvent[] {
  const rank: Record<string, number> = { critical: 0, major: 1, minor: 2, none: 3 };
  const events = sources.flatMap((source, sourceIndex) => activeIncidents(source).map((incident, incidentIndex) => ({
    kind: "Incident" as const,
    name: `${shortRegionHeading(source.displayName)}: ${incident.name}`,
    status: incident.status,
    impact: incident.impact,
    color: incident.impact.toLowerCase() === "critical" || incident.impact.toLowerCase() === "major" ? dashboardColors.down : dashboardColors.degraded,
    updatedAt: incident.updatedAt,
    referenceAt: source.fetchedAt,
    order: sourceIndex * 1000 + incidentIndex,
  })));
  return events.toSorted((a, b) => (rank[a.impact?.toLowerCase() ?? "none"] ?? 3) - (rank[b.impact?.toLowerCase() ?? "none"] ?? 3)
    || a.order - b.order || a.name.localeCompare(b.name));
}

function renderIncidentPanel(events: SvgDashboardEvent[], x: number, y: number, width: number, scale: number): string {
  const visible = events.slice(0, 2);
  if (!visible.length) return "";
  return svgEventPanel({ x, y, width, height: (20 + visible.length * 54) * scale, scale, events: visible, hiddenCount: events.length - visible.length });
}

function renderDashboardCards(layout: DashboardLayout): string {
  return layout.orderedSources.map((source, index) => {
    const col = index % layout.columns;
    const row = Math.floor(index / layout.columns);
    const y = layout.cardTop + layout.rowHeights.slice(0, row).reduce((sum, value) => sum + value + layout.gap, 0);
    const rowCount = Math.min(layout.columns, layout.orderedSources.length - row * layout.columns);
    const rowOffset = (layout.columns - rowCount) * (layout.cardWidth + layout.gap) / 2;
    return renderCard({
      source,
      x: layout.pad + rowOffset + col * (layout.cardWidth + layout.gap),
      y,
      width: layout.cardWidth,
      height: layout.rowHeights[row],
      scale: layout.scale,
    });
  }).join("");
}

function renderMaintenanceAgenda(layout: DashboardLayout): string {
  if (!layout.visibleMaintenanceEvents.length) return "";
  return svgMaintenanceAgenda({
    x: layout.pad,
    y: layout.agendaTop,
    width: layout.cardWidth * layout.columns + layout.gap * (layout.columns - 1),
    height: layout.agendaHeight,
    scale: layout.scale,
    events: layout.visibleMaintenanceEvents,
    hiddenCount: layout.hiddenMaintenanceEvents,
  });
}

export function dashboardSVG(sources: DashboardSource[], width = 1920, height = 1080, display: DashboardDisplayModel = { layout: "cards" }): string {
  validateDashboard(sources, width, height);
  const layout = buildDashboardLayout(sources, width, height);
  const overall = overallHealth(sources);
  let svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="100%" height="100%" fill="${dashboardLayoutTokens.canvas}"/>`;
  svg += renderDashboardSummary(sources, width, layout.scale, layout.pad, overall, layout.maintenanceEvents.length, layout.showHistoryLegend);
  if (layout.showHistoryLegend) {
    const legendY = layout.scale <= 0.5 ? 130 : dashboardLayoutMetrics.summaryDetailsBaseline * layout.scale + 40 * layout.scale;
    svg += svgHistoryLegend({ x: layout.pad, y: legendY, scale: layout.scale, width: width - 2 * layout.pad });
  }
  if (!sources.length) svg += `<text x="${layout.pad}" y="${layout.headerHeight + 45 * layout.scale}" fill="#c0cede" font-family="Ribbon Sans" font-size="${20 * layout.scale}">No status sources are configured.</text>`;
  svg += renderMaintenanceAgenda(layout);
  const incidentEvents = dashboardIncidentEvents(sources);
  const incidentPanelHeight = incidentEvents.length ? (20 + Math.min(2, incidentEvents.length) * 54) * layout.scale : 0;
  const comparisonTop = layout.cardTop + incidentPanelHeight + (incidentPanelHeight ? layout.gap : 0);
  const comparison = display.layout === "comparison" && display.comparison
    ? renderComparisonGrid({ sources, comparison: display.comparison, x: layout.pad, y: comparisonTop,
      width: width - 2 * layout.pad, height: (layout.agendaHeight ? layout.agendaTop - layout.gap : height - layout.pad) - comparisonTop, scale: layout.scale })
    : undefined;
  if (comparison) {
    svg += renderIncidentPanel(incidentEvents, layout.pad, layout.cardTop, width - 2 * layout.pad, layout.scale);
    svg += comparison;
  }
  else svg += renderDashboardCards(layout);
  return svg + "</svg>";
}

export async function renderDashboardPNG(sources: DashboardSource[], width = 1920, height = 1080, display: DashboardDisplayModel = { layout: "cards" }): Promise<Uint8Array> {
  const svg = dashboardSVG(sources, width, height, display);
  const isNode = typeof navigator !== "undefined" && /Node\.js/i.test(navigator.userAgent);
  let font: Uint8Array;
  if (isNode) {
    const load = new Function("specifier", "return import(specifier)") as (specifier: string) => Promise<{ readFile(path: URL): Promise<Uint8Array> }>;
    font = await load("node:fs/promises").then((fs) => fs.readFile(new URL("./dashboard-font.bin", (import.meta as ImportMeta & { url: string }).url)));
  } else {
    const fontModule = await import("./dashboard-font.bin");
    font = new Uint8Array(fontModule.default);
  }
  wasmReady ??= (async () => {
    // Node is used for deterministic fixture tests. Production Workers load the
    // statically bundled WebAssembly module through Wrangler's module rule.
    if (isNode) {
      const load = new Function("specifier", "return import(specifier)") as (specifier: string) => Promise<{ readFile(path: URL): Promise<Uint8Array> }>;
      const fs = await load("node:fs/promises");
      await initWasm(await fs.readFile(new URL("../../node_modules/@resvg/resvg-wasm/index_bg.wasm", (import.meta as ImportMeta & { url: string }).url)));
    } else {
      const module = await import("@resvg/resvg-wasm/index_bg.wasm");
      await initWasm(module.default);
    }
  })();
  await wasmReady;
  const renderer = new Resvg(svg, { font: { fontBuffers: [font], defaultFontFamily: "Ribbon Sans", loadSystemFonts: false }, textRendering: 1, shapeRendering: 1 });
  try {
    const image = renderer.render();
    try {
      if (image.width !== width || image.height !== height) throw new Error("Renderer returned unexpected dimensions.");
      const png = image.asPng();
      if (png.byteLength > MAX_PNG_BYTES || png[0] !== 137 || png[1] !== 80 || png[2] !== 78 || png[3] !== 71) throw new Error("Rendered dashboard PNG is invalid or too large.");
      return png;
    } finally { image.free(); }
  } finally { renderer.free(); }
}

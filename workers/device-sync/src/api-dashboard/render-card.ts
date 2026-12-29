import { healthLabel, type DashboardSource, type Health } from "./model.ts";
import {
  svgEventPanel,
  svgFreshnessBadge,
  svgGroupSummary,
  svgPanel,
  svgProviderIdentity,
  svgServiceRow,
  svgSourceNotice,
  svgStatusDot,
  svgText,
  truncateText,
  svgHealthOverflow,
  type SvgDashboardEvent,
} from "./render-components.ts";
import { dashboardColors as colors, healthOrder, sourceHealth } from "./render-health.ts";

type ServiceDisplayRow =
  | { kind: "group"; name: string }
  | { kind: "empty"; name: string }
  | { kind: "summary"; count: number; components: DashboardSource["components"]; history: Array<Health | null> }
  | { kind: "service"; component: DashboardSource["components"][number] };

type CardProps = {
  source: DashboardSource;
  x: number;
  y: number;
  width: number;
  height: number;
  scale: number;
};

type CardLayout = CardProps & {
  health: Health;
  compact: boolean;
  showIndividualHistory: boolean;
  pad: number;
  left: number;
  services: DashboardSource["components"];
  hasParentGroups: boolean;
  serviceRows: ServiceDisplayRow[];
  events: SvgDashboardEvent[];
  visibleEvents: SvgDashboardEvent[];
  eventAreaHeight: number;
  hasDetails: boolean;
  contentY: number;
  lineHeight: number;
  visibleRows: ServiceDisplayRow[];
  hiddenServices: number;
  hiddenGroups: number;
  rowTextScale: number;
  overflowLines: string[];
  sourceStatusLabel: string;
  statusTextX: number;
  statusDotX: number;
  titleMaxChars: number;
};

type CardRowsFit = {
  contentOffset: number;
  lineHeight: number;
  visibleRows: ServiceDisplayRow[];
  hiddenServices: number;
  hiddenGroups: number;
  overflowLines: string[];
};

type CardRowsFitInput = Pick<CardProps, "source" | "width" | "height" | "scale"> & {
  pad: number;
  compact: boolean;
  services: DashboardSource["components"];
  serviceRows: ServiceDisplayRow[];
  eventAreaHeight: number;
  hasDetails: boolean;
};

function formatClock(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return undefined;
  return `${date.toISOString().slice(11, 16)} UTC`;
}

function formatFetched(value: string): string | undefined {
  const time = formatClock(value);
  return time ? `Checked ${time}` : undefined;
}

function lastSuccessfulUpdate(source: DashboardSource): string | undefined {
  const timestamps = Object.values(source.cache ?? {}).map((metadata) => metadata?.contentFetchedAt)
    .filter((value): value is string => Boolean(value) && Number.isFinite(Date.parse(value)));
  if (!timestamps.length) return undefined;
  return formatClock(timestamps.sort((a, b) => Date.parse(b) - Date.parse(a))[0]);
}

function formatAge(sampledAt: string | null | undefined, fetchedAt: string): string | undefined {
  if (!sampledAt) return undefined;
  const ageMinutes = Math.max(0, Math.round((Date.parse(fetchedAt) - Date.parse(sampledAt)) / 60_000));
  if (!Number.isFinite(ageMinutes)) return undefined;
  const hours = Math.floor(ageMinutes / 60);
  const minutes = ageMinutes % 60;
  if (hours && minutes) return `${hours}h ${minutes}m old`;
  if (hours) return `${hours}h old`;
  return `${minutes}m old`;
}

function freshnessColor(source: DashboardSource): string {
  if (source.disabled) return colors.unknown;
  if (source.freshness === "fresh") return colors.operational;
  return colors.stale;
}

function freshnessLabel(source: DashboardSource): string {
  if (source.disabled) return "Disabled · Not polled";
  if (source.freshness === "fresh") return ["Data fresh", formatFetched(source.fetchedAt)].filter(Boolean).join(" · ");
  const successful = lastSuccessfulUpdate(source);
  const state = source.freshness === "stale" ? "Service data stale" : "Feed unavailable";
  return [state, successful ? `Last success ${successful}` : undefined].filter(Boolean).join(" · ");
}

function statusCounts(components: DashboardSource["components"]): Record<Health, number> {
  const counts: Record<Health, number> = { operational: 0, degraded: 0, down: 0, maintenance: 0, pending: 0, unknown: 0, stale: 0 };
  for (const component of components) counts[component.status] += 1;
  return counts;
}

function serviceTally(source: DashboardSource): string {
  const services = source.components.filter((component) => !component.isGroup);
  const total = services.length;
  const plural = total === 1 ? "service" : "services";
  if (source.disabled) return `Disabled · ${total} ${plural}`;
  if (source.freshness !== "fresh") {
    const state = source.freshness === "stale" ? "Stale" : "Feed unavailable";
    return `${state} · ${total} ${plural} unconfirmed`;
  }
  if (!total) return "No service data";
  return confirmedServiceTally(source, services, total);
}

function confirmedServiceTally(source: DashboardSource, services: DashboardSource["components"], total: number): string {
  const counts = statusCounts(services);
  const tally = `${counts.operational}/${total} operational`;
  const exceptions: Health[] = ["down", "degraded", "stale", "pending", "unknown", "maintenance"];
  const details = exceptions.filter((health) => counts[health] > 0)
    .map((health) => `${counts[health]} ${healthLabel[health].toLowerCase()}`);
  if (source.status !== "operational" && counts[source.status] === 0) {
    details.push(`Provider status ${healthLabel[source.status].toLowerCase()}`);
  }
  return [tally, ...details].join(" · ");
}

function groupOverflowLabel(hiddenGroups: number): string {
  return hiddenGroups ? `${hiddenGroups} more ${hiddenGroups === 1 ? "group" : "groups"}` : "";
}

function unconfirmedOverflowLines(source: DashboardSource, hidden: DashboardSource["components"]): string[] {
  const total = hidden.length;
  const noun = total === 1 ? "service" : "services";
  const context = source.disabled ? "Source disabled; health unconfirmed" : "Service health unconfirmed";
  return [`${total} ${noun} omitted`, context];
}

function overflowStatusDetails(counts: Record<Health, number>, source: DashboardSource): string[] {
  const ordered: Health[] = ["down", "degraded", "stale", "pending", "unknown", "maintenance", "operational"];
  const details = ordered.filter((health) => counts[health] > 0)
    .map((health) => `${counts[health]} ${healthLabel[health].toLowerCase()}`);
  if (source.status !== "operational" && counts[source.status] === 0) {
    details.push(`source status ${healthLabel[source.status].toLowerCase()}`);
  }
  return details;
}

function wrappedOverflowDetails(details: string[], width: number, scale: number): string[] {
  const fontSize = Math.max(12, scale * 15);
  const characters = Math.max(20, Math.floor((width - scale * 44) / (fontSize * 0.58)));
  const lines: string[] = [];
  for (const detail of details) {
    const previous = lines.at(-1);
    if (previous && previous.length + detail.length + 3 <= characters) lines[lines.length - 1] = `${previous} · ${detail}`;
    else lines.push(detail);
  }
  return lines;
}

function overflowLines(source: DashboardSource, hidden: DashboardSource["components"], hiddenGroups: number, width: number, scale: number): string[] {
  const groupLabel = groupOverflowLabel(hiddenGroups);
  if (!hidden.length) return groupLabel ? [groupLabel] : [];
  if (source.freshness !== "fresh" || source.disabled) return unconfirmedOverflowLines(source, hidden);
  const counts = statusCounts(hidden);
  const allOperational = counts.operational === hidden.length && source.status === "operational";
  if (allOperational) return [`${groupLabel ? `${groupLabel} · ` : ""}${hidden.length} more operational`];
  const noun = hidden.length === 1 ? "service" : "services";
  const title = [groupLabel, `${hidden.length} ${noun} omitted`].filter(Boolean).join(" · ");
  return [title, ...wrappedOverflowDetails(overflowStatusDetails(counts, source), width, scale)];
}

function recentGroupChecks(components: DashboardSource["components"], fetchedAt: string): Array<Health | null> {
  const reference = Date.parse(fetchedAt);
  if (!Number.isFinite(reference)) return [];
  const buckets: Array<Health | null> = Array.from({ length: 12 }, () => null);
  const rank = (health: Health) => ({ down: 0, degraded: 1, stale: 2, pending: 3, unknown: 4, maintenance: 5, operational: 6 })[health];
  for (const component of components) for (const beat of component.history ?? []) {
    const age = reference - Date.parse(beat.at);
    if (!Number.isFinite(age) || age < 0 || age >= 24 * 60 * 60_000) continue;
    const index = 11 - Math.floor(age / (2 * 60 * 60_000));
    const existing = buckets[index];
    if (!existing || rank(beat.status) < rank(existing)) buckets[index] = beat.status;
  }
  return buckets;
}

function recentServiceChecks(component: DashboardSource["components"][number], fetchedAt: string): Array<Health | null> | undefined {
  if (!component.history?.length) return undefined;
  return recentGroupChecks([component], fetchedAt);
}

function addGroupRows(
  rows: ServiceDisplayRow[],
  source: DashboardSource,
  name: string,
  components: DashboardSource["components"],
  groupHeader: boolean,
  showIndividualHistory: boolean,
) {
  if (groupHeader) rows.push({ kind: "group", name });
  if (!components.length) {
    rows.push({ kind: "empty", name });
    return;
  }
  if (source.freshness !== "fresh") {
    for (const component of components) rows.push({ kind: "service", component });
    return;
  }
  const issues = components.filter((component) => component.status !== "operational");
  const operationalCount = components.length - issues.length;
  const operationalComponents = components.filter((component) => component.status === "operational");
  if (source.provider === "atlassian-statuspage") {
    const visible = components.slice(0, 8);
    for (const component of visible) rows.push({ kind: "service", component });
    const operationalOverflow = components.slice(8).filter((component) => component.status === "operational");
    if (operationalOverflow.length) rows.push({ kind: "summary", count: operationalOverflow.length, components: operationalOverflow, history: [] });
  } else if (issues.length) {
    issues.sort((a, b) => healthOrder(a.status) - healthOrder(b.status) || (a.componentOrder ?? 0) - (b.componentOrder ?? 0) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    for (const component of issues) rows.push({ kind: "service", component });
    if (operationalCount || components.some((component) => component.history?.length)) {
      rows.push({ kind: "summary", count: operationalCount, components: operationalComponents, history: recentGroupChecks(components, source.fetchedAt) });
    }
  } else if (source.provider === "uptime-kuma" && components.length <= 16 && components.some((component) => component.history?.length)) {
    if (!showIndividualHistory) rows.push({ kind: "summary", count: 0, components: [], history: recentGroupChecks(components, source.fetchedAt) });
    for (const component of components) rows.push({ kind: "service", component });
  } else if (source.provider === "uptime-kuma" && components.length <= 16) {
    for (const component of components) rows.push({ kind: "service", component });
  } else if (source.provider === "uptime-kuma") {
    const visible = components.slice(0, 16);
    for (const component of visible) rows.push({ kind: "service", component });
    const hidden = components.slice(visible.length);
    rows.push({ kind: "summary", count: hidden.length, components: hidden, history: recentGroupChecks(components, source.fetchedAt) });
  } else {
    rows.push({ kind: "summary", count: operationalCount, components: operationalComponents, history: recentGroupChecks(components, source.fetchedAt) });
  }
}

function buildServiceRows(source: DashboardSource, showIndividualHistory: boolean): ServiceDisplayRow[] {
  const parentGroups = (source.groups ?? source.components.filter((component) => component.isGroup)
    .map((component) => ({ id: component.id, name: component.name, order: component.groupOrder ?? component.componentOrder ?? 0 })))
    .sort((a, b) => a.order - b.order);
  const services = source.components.filter((component) => !component.isGroup);
  const rows: ServiceDisplayRow[] = [];
  const seenServices = new Set<string>();
  const groupedParents = parentGroups.map((parent) => {
    const children = services.filter((component) => component.groupId === parent.id || (!component.groupId && component.groupName === parent.name))
      .sort((a, b) => healthOrder(a.status) - healthOrder(b.status) || (a.componentOrder ?? 0) - (b.componentOrder ?? 0) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    const priority = children.length ? Math.min(...children.map((component) => healthOrder(component.status))) : healthOrder("operational");
    return { parent, children, priority };
  }).sort((a, b) => a.priority - b.priority || a.parent.order - b.parent.order || a.parent.name.localeCompare(b.parent.name) || a.parent.id.localeCompare(b.parent.id));
  for (const { parent, children } of groupedParents) {
    addGroupRows(rows, source, parent.name, children, true, showIndividualHistory);
    for (const component of children) seenServices.add(component.id);
  }
  const remaining = services.filter((component) => !seenServices.has(component.id))
    .sort((a, b) => (a.groupOrder ?? 0) - (b.groupOrder ?? 0) || healthOrder(a.status) - healthOrder(b.status) || (a.componentOrder ?? 0) - (b.componentOrder ?? 0) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  const groups = new Map<string, typeof remaining>();
  for (const component of remaining) {
    const name = component.groupName ?? "Services";
    groups.set(name, [...(groups.get(name) ?? []), component]);
  }
  const orderedGroups = [...groups.entries()].sort(([nameA, a], [nameB, b]) => {
    const priority = (components: typeof remaining) => Math.min(...components.map((component) => healthOrder(component.status)));
    return priority(a) - priority(b) || (a[0]?.groupOrder ?? 0) - (b[0]?.groupOrder ?? 0) || nameA.localeCompare(nameB);
  });
  for (const [groupName, components] of orderedGroups) {
    addGroupRows(rows, source, groupName, components, components.length > 0 && (parentGroups.length > 0 || orderedGroups.length > 1 || groupName !== "Services"), showIndividualHistory);
  }
  return rows;
}

/** Whether a fresh Uptime Kuma source renders any strip that needs the shared history key. */
export function sourceHasHistoryStrip(source: DashboardSource): boolean {
  if (source.disabled || source.freshness !== "fresh" || source.provider !== "uptime-kuma") return false;
  const services = source.components.filter((component) => !component.isGroup);
  return services.some((component) => component.history?.length)
    || buildServiceRows(source, false).some((row) => row.kind === "summary" && row.history.length > 0);
}

function buildCardEvents(source: DashboardSource): SvgDashboardEvent[] {
  return [
    ...source.incidents.map((item) => ({ kind: "Incident" as const, name: item.name, status: item.status, impact: item.impact,
      color: item.impact === "critical" || item.impact === "major" ? colors.down : colors.degraded, updatedAt: item.updatedAt })),
  ];
}

function visibleRows(rows: ServiceDisplayRow[], maxLines: number): ServiceDisplayRow[] {
  const visible = rows.slice(0, maxLines);
  while (visible.at(-1)?.kind === "group") visible.pop();
  return visible;
}

function hiddenComponents(services: DashboardSource["components"], rows: ServiceDisplayRow[]): DashboardSource["components"] {
  const represented = new Set<string>();
  for (const row of rows) {
    if (row.kind === "service") represented.add(row.component.id);
    if (row.kind === "summary") for (const component of row.components) represented.add(component.id);
  }
  return services.filter((component) => !represented.has(component.id));
}

function cardContentOffset(source: DashboardSource, width: number, scale: number, compact: boolean): number {
  if (compact) return 60;
  if (source.freshness === "unavailable") return lastSuccessfulUpdate(source) ? 230 : 210;
  if (source.freshness === "stale") return 196;
  return width < scale * 520 ? 140 : 120;
}

function rowsAtCardSpace(input: CardRowsFitInput, availableContentHeight: number, rowSpace: number): Omit<CardRowsFit, "contentOffset"> & { nextRowSpace: number } {
  const { source, width, scale, pad, services, serviceRows } = input;
  const lineHeight = Math.min(scale * (input.compact ? 30 : 78), Math.max(scale * (input.compact ? 18 : 20), rowSpace / Math.max(1, serviceRows.length)));
  const rows = visibleRows(serviceRows, Math.floor(rowSpace / lineHeight));
  const hidden = hiddenComponents(services, rows);
  const hiddenGroups = Math.max(0, serviceRows.filter((row) => row.kind === "group").length - rows.filter((row) => row.kind === "group").length);
  const lines = overflowLines(source, hidden, hiddenGroups, width - pad * 2, scale);
  const footerHeight = scale * 12 + lines.length * Math.max(15, Math.max(12, scale * 15) * 1.16);
  const nextRowSpace = lines.length ? Math.max(0, availableContentHeight - footerHeight - scale * 6) : rowSpace;
  return { lineHeight, visibleRows: rows, hiddenServices: hidden.length, hiddenGroups, overflowLines: lines, nextRowSpace };
}

function fitCardRows(input: CardRowsFitInput): CardRowsFit {
  const { height, scale, eventAreaHeight, hasDetails } = input;
  const contentOffset = cardContentOffset(input.source, input.width, scale, input.compact);
  const availableContentHeight = height - scale * contentOffset - eventAreaHeight - scale * (hasDetails ? 20 : 8);
  let rowSpace = Math.max(0, availableContentHeight);
  let fit = rowsAtCardSpace(input, availableContentHeight, rowSpace);
  for (let attempt = 0; attempt < 3; attempt++) {
    if (!fit.overflowLines.length || Math.abs(fit.nextRowSpace - rowSpace) < 0.1) break;
    rowSpace = fit.nextRowSpace;
    fit = rowsAtCardSpace(input, availableContentHeight, rowSpace);
  }
  const { nextRowSpace: _nextRowSpace, ...result } = fit;
  return { ...result, contentOffset };
}

function buildCardLayout(props: CardProps): CardLayout {
  const { source, x, y, width, height, scale } = props;
  const s = (n: number) => n * scale;
  const health = sourceHealth(source);
  const compact = height < s(170);
  const pad = s(22);
  const left = x + pad;
  const services = source.components.filter((component) => !component.isGroup);
  const hasParentGroups = Boolean(source.groups?.length || source.components.some((component) => component.isGroup));
  const showIndividualHistory = source.provider === "uptime-kuma" && source.freshness === "fresh" && width >= scale * 720;
  const serviceRows = buildServiceRows(source, showIndividualHistory);
  const events = buildCardEvents(source);
  const visibleEvents = events.slice(0, 3);
  const eventAreaHeight = visibleEvents.length ? s(18 + visibleEvents.length * 54) : 0;
  const hasDetails = serviceRows.some((row) => row.kind === "service" || row.kind === "empty" || row.kind === "summary");
  const fit = fitCardRows({ source, width, height, scale, pad, compact, services, serviceRows, eventAreaHeight, hasDetails });
  const contentY = y + s(fit.contentOffset) + s(8);
  const sourceStatusLabel = serviceTally(source);
  const statusTextWidth = sourceStatusLabel.length * (compact ? Math.max(7.5, s(7.5)) : Math.max(7.5, s(8.5)));
  const statusTextX = compact ? x + width - pad - statusTextWidth : left + s(14);
  const statusDotX = compact ? statusTextX - s(14) : left + s(7);
  const titleMaxChars = compact
    ? Math.max(8, Math.floor((statusDotX - left - s(14)) / s(10)))
    : Math.max(8, Math.floor((width - pad * 2 - s(16)) / s(17)));
  const rowTextScale = compact ? scale : Math.max(scale, Math.min(s(1.35), fit.lineHeight / s(46)));
  return { ...props, health, compact, pad, left, services, hasParentGroups, serviceRows, events, visibleEvents,
    eventAreaHeight, hasDetails, contentY, lineHeight: fit.lineHeight, visibleRows: fit.visibleRows,
    hiddenServices: fit.hiddenServices, hiddenGroups: fit.hiddenGroups, rowTextScale, overflowLines: fit.overflowLines, showIndividualHistory,
    sourceStatusLabel, statusTextX, statusDotX, titleMaxChars };
}

function renderFullCardHeader(layout: CardLayout): string {
  const { source, x, y, width, scale, pad, left, health, statusDotX, statusTextX } = layout;
  const s = (n: number) => n * scale;
  const sourceProvider = source.provider === "uptime-kuma" ? "Uptime Kuma" : "Statuspage";
  const sourceIdentity = source.hostname ?? "Public status page";
  const freshnessText = freshnessLabel(source);
  const freshnessTextWidth = freshnessText.length * Math.max(s(9), 7.5);
  const freshnessX = x + width - pad - freshnessTextWidth - s(12);
  const identityLimit = Math.floor((freshnessX - left - s(16)) / s(8.5));
  const stacked = identityLimit < 16;
  const identityMax = stacked ? Math.floor((width - pad * 2) / s(8.5)) : identityLimit;
  const freshnessY = y + s(stacked ? 92 : 70);
  const statusY = y + s(stacked ? 116 : 96);
  const statusDotY = y + s(stacked ? 110 : 90);
  let svg = svgProviderIdentity(left, y + s(70), scale, sourceProvider, truncateText(sourceIdentity, Math.max(8, identityMax - sourceProvider.length - 3)));
  svg += svgFreshnessBadge(stacked ? left : freshnessX, freshnessY, scale, freshnessText, freshnessColor(source));
  svg += svgStatusDot(statusDotX, statusDotY, s(7), colors[health]);
  svg += `<text x="${statusTextX}" y="${statusY}" fill="${svgText(colors[health])}" font-size="${Math.max(13, s(16))}" font-weight="700">${svgText(layout.sourceStatusLabel)}</text>`;
  return svg;
}

function renderCardHeader(layout: CardLayout): string {
  const { source, x, y, width, scale, left, health, compact, titleMaxChars, statusDotX, statusTextX } = layout;
  const s = (n: number) => n * scale;
  let svg = `<text x="${left}" y="${y + s(compact ? 25 : 42)}" fill="#f5f8fc" font-size="${s(compact ? 17 : 32)}" font-weight="700">${svgText(truncateText(source.displayName, titleMaxChars))}</text>`;
  if (compact) {
    svg += svgStatusDot(statusDotX, y + s(20), s(7), colors[health]);
    svg += `<text x="${statusTextX}" y="${y + s(26)}" fill="${svgText(colors[health])}" font-size="${Math.max(12, s(13))}" font-weight="700">${svgText(layout.sourceStatusLabel)}</text>`;
    return svg;
  }
  return svg + renderFullCardHeader(layout);
}

function renderServiceDisplayRow(row: ServiceDisplayRow, layout: CardLayout, rowY: number): string {
  if (row.kind === "group") {
    const { left, width, scale, compact, rowTextScale } = layout;
    const s = (n: number) => n * scale;
    return `<text x="${left}" y="${rowY}" fill="#c1d1e2" font-size="${rowTextScale * (compact ? 12 : 15)}" font-weight="700">${svgText(truncateText(row.name, Math.floor(width / (rowTextScale * 10))))}</text>`;
  }
  if (row.kind === "empty") {
    const { left, scale, compact, rowTextScale } = layout;
    const s = (n: number) => n * scale;
    return `<text x="${left + s(16)}" y="${rowY}" fill="#aab8ca" font-size="${rowTextScale * (compact ? 11 : 14)}">No services reported</text>`;
  }
  if (row.kind === "summary") {
    const { x, width, scale, pad, left, rowTextScale } = layout;
    const s = (n: number) => n * scale;
    return svgGroupSummary({ x: left + s(16), y: rowY, right: x + width - pad, scale, textScale: rowTextScale,
      rowHeight: layout.lineHeight, label: "more operational", count: row.count, history: row.history });
  }

  return renderServiceComponentRow(row.component, layout, rowY);
}

function renderServiceComponentRow(component: DashboardSource["components"][number], layout: CardLayout, rowY: number): string {
  const { source, x, width, scale, pad, left, compact } = layout;
  const { name } = component;
  const { displayStatus, color, statusMeta } = serviceStatusPresentation(component, source, layout);
  const history = layout.showIndividualHistory
    ? recentServiceChecks(component, source.fetchedAt)
    : undefined;
  return svgServiceRow({ x: left, y: rowY, right: x + width - pad, scale, textScale: layout.rowTextScale, name, status: displayStatus, color, statusMeta, compact, showStatus: true, history });
}

function serviceStatusPresentation(
  component: DashboardSource["components"][number],
  source: DashboardSource,
  layout: CardLayout,
) {
  const context = serviceStatusContext(component, source);
  const conciseUnconfirmed = (context.staleReading || context.unconfirmed) && layout.width < layout.scale * 520;
  const statusText = healthLabel[component.status as Health] ?? healthLabel.unknown;
  const conciseAge = compactServiceAge(context.sampledAge);
  const color = context.unconfirmed ? colors.unknown : colors[component.status as Health] ?? colors.unknown;
  return {
    displayStatus: serviceDisplayStatus({
      conciseUnconfirmed,
      lastKnownLabel: context.lastKnownLabel,
      conciseAge,
      staleReading: context.staleReading,
      unconfirmed: context.unconfirmed,
      statusText,
    }),
    color,
    statusMeta: serviceStatusMeta(component, context, conciseUnconfirmed),
  };
}

type ServiceStatusContext = {
  staleReading: boolean;
  unconfirmed: boolean;
  lastKnownLabel: string | undefined;
  sampledAge: string | undefined;
};

function serviceStatusContext(
  component: DashboardSource["components"][number],
  source: DashboardSource,
): ServiceStatusContext {
  const { status } = component;
  const unconfirmed = source.freshness !== "fresh" && status !== "stale";
  const staleReading = status === "stale";
  const lastKnown = lastKnownServiceStatus(component, staleReading || unconfirmed, unconfirmed);
  const lastKnownLabel = lastKnown ? healthLabel[lastKnown] ?? healthLabel.unknown : undefined;
  const sampledAge = staleReading || unconfirmed ? formatAge(component.sampledAt, source.fetchedAt) : undefined;
  return { staleReading, unconfirmed, lastKnownLabel, sampledAge };
}

function serviceStatusMeta(
  component: DashboardSource["components"][number],
  context: ServiceStatusContext,
  conciseUnconfirmed: boolean,
): string | undefined {
  if (conciseUnconfirmed) return undefined;
  const changedTime = formatClock(component.statusChangedAt);
  const sampledTime = formatClock(component.sampledAt);
  const stateChangeTime = changedTime && ["down", "degraded", "maintenance"].includes(component.status)
    ? changedTime
    : undefined;
  const label = serviceTimelineLabel(component.status, context, sampledTime, stateChangeTime);
  return [label, context.sampledAge].filter(Boolean).join(" · ") || undefined;
}

function serviceTimelineLabel(
  status: string,
  context: ServiceStatusContext,
  sampledTime: string | undefined,
  stateChangeTime: string | undefined,
): string | undefined {
  if ((context.staleReading || context.unconfirmed) && sampledTime) {
    return context.lastKnownLabel ? sampledTime : `Last check ${sampledTime}`;
  }
  if (stateChangeTime) return `Since ${stateChangeTime}`;
  if (status !== "operational" && sampledTime) return `Checked ${sampledTime}`;
  return undefined;
}

function compactServiceAge(sampledAge: string | undefined): string | undefined {
  return sampledAge?.replace(/(\d+)h (\d+)m old/, "$1h$2m").replace(/(\d+)m old/, "$1m");
}

function lastKnownServiceStatus(
  component: DashboardSource["components"][number],
  shouldFindStatus: boolean,
  unconfirmed: boolean,
): Health | undefined {
  if (!shouldFindStatus) return undefined;
  const fromHistory = (component.history ?? []).toSorted((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .find((beat) => beat.status !== "stale")?.status;
  return fromHistory ?? (unconfirmed ? component.status as Health : undefined);
}

function serviceDisplayStatus({ conciseUnconfirmed, lastKnownLabel, conciseAge, staleReading, unconfirmed, statusText }: {
  conciseUnconfirmed: boolean;
  lastKnownLabel: string | undefined;
  conciseAge: string | undefined;
  staleReading: boolean;
  unconfirmed: boolean;
  statusText: string;
}) {
  if (conciseUnconfirmed) {
    if (lastKnownLabel) return `Last: ${lastKnownLabel} · ${conciseAge ?? "stale"}`;
    const label = staleReading ? "Stale" : "Unconfirmed";
    return `${label} · ${conciseAge ?? ""}`.trim();
  }
  if (lastKnownLabel) return `Last known: ${lastKnownLabel}`;
  if (staleReading) return "Stale";
  if (unconfirmed) return "Unconfirmed";
  return statusText;
}

function renderCardRows(layout: CardLayout): string {
  return layout.visibleRows.map((row, index) => renderServiceDisplayRow(row, layout, layout.contentY + index * layout.lineHeight)).join("");
}

function renderContextMessage(layout: CardLayout): string {
  const { source, left, contentY, scale, services, hasParentGroups } = layout;
  if (source.disabled) return `<text x="${left}" y="${contentY}" fill="#aab8ca" font-size="${scale * 17}">Source is disabled and not polled</text>`;
  if (source.freshness === "unavailable") {
    const lastSuccessful = lastSuccessfulUpdate(source);
    const details = [source.error, "Service status cannot be confirmed", lastSuccessful ? `Last successful feed data ${lastSuccessful}` : undefined].filter(Boolean).join(" · ");
    return svgSourceNotice({ x: left, y: layout.y + scale * 124, width: layout.width - layout.pad * 2, scale,
      title: "Monitoring feed unavailable", detail: details, color: colors.stale, unavailable: true });
  }
  if (source.freshness === "stale") {
    return svgSourceNotice({ x: left, y: layout.y + scale * 124, width: layout.width - layout.pad * 2, scale,
      title: "Service data is stale; health unconfirmed", detail: source.error ?? "", color: colors.stale });
  }
  if (!services.length && !source.error && !hasParentGroups) return `<text x="${left}" y="${contentY}" fill="#aab8ca" font-size="${scale * 17}">No component data available</text>`;
  return "";
}

function renderCardOverflow(layout: CardLayout): string {
  const { hiddenServices, hiddenGroups, overflowLines } = layout;
  if (!hiddenServices && !hiddenGroups) return "";
  const s = (n: number) => n * layout.scale;
  const fontSize = Math.max(12, s(15));
  const lineHeight = Math.max(15, fontSize * 1.16);
  const height = s(12) + overflowLines.length * lineHeight;
  return svgHealthOverflow({ x: layout.left, y: layout.y + layout.height - layout.eventAreaHeight - height - s(4),
    width: layout.width - layout.pad * 2, scale: layout.scale, title: overflowLines[0] ?? `${hiddenGroups} more groups`,
    details: overflowLines.slice(1), color: colors[sourceHealth(layout.source)], hiddenServices });
}

function renderCardEvents(layout: CardLayout): string {
  if (!layout.visibleEvents.length) return "";
  const s = (n: number) => n * layout.scale;
  return svgEventPanel({ x: layout.x + s(12), y: layout.y + layout.height - layout.eventAreaHeight,
    width: layout.width - s(24), height: layout.eventAreaHeight, scale: layout.scale,
    events: layout.visibleEvents, hiddenCount: layout.events.length - layout.visibleEvents.length });
}

export function renderCard(props: CardProps): string {
  const layout = buildCardLayout(props);
  return `<g>${svgPanel(layout.x, layout.y, layout.width, layout.height, layout.scale, colors[layout.health])}` +
    renderCardHeader(layout) + renderContextMessage(layout) + renderCardRows(layout) +
    renderCardOverflow(layout) + renderCardEvents(layout) + "</g>";
}

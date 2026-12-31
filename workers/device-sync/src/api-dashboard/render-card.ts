import { healthLabel, type DashboardSource, type Health } from "./model.ts";
import {
  svgEventPanel,
  svgFreshnessBadge,
  svgCompactIncidentBadge,
  svgGroupSummary,
  svgPanel,
  svgProviderLabel,
  svgServiceRow,
  shortRegionHeading,
  svgSourceAddress,
  sourcePublicAddress,
  svgSourceNotice,
  svgSourceNoticeHeight,
  svgStatusLabel,
  svgHistoryAxis,
  svgTextBaselineForGap,
  svgTextInkBounds,
  sourceAddressFontSize,
  providerLabelFontSize,
  wallboardTypographySpacing,
  svgText,
  truncateText,
  svgHealthOverflow,
  type HistoryPipState,
  type SvgDashboardEvent,
} from "./render-components.ts";
import { dashboardColors as colors, healthOrder, sourceHealth } from "./render-health.ts";

type ServiceDisplayRow =
  | { kind: "group"; name: string }
  | { kind: "empty"; name: string }
  | { kind: "summary"; count: number; components: DashboardSource["components"]; history: HistoryPipState[]; label?: string }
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
  headerMetrics: CardHeaderMetrics;
};

type CardHeaderMetrics = {
  titleY: number;
  titleFontSize: number;
  addressY?: number;
  addressFontSize?: number;
  providerY?: number;
  providerFontSize?: number;
  statusDotX?: number;
  statusTextX?: number;
  statusTextAnchor?: "start" | "end";
  titleMaxWidth?: number;
  incidentX?: number;
  incidentY?: number;
  incidentWidth?: number;
  addressWidth?: number;
  provider: string;
  freshnessX: number;
  stacked: boolean;
  freshnessText: string;
  freshnessY: number;
  statusY: number;
  statusDotY: number;
  headerBottom: number;
  noticeY: number;
  contentOffset: number;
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
  headerMetrics: CardHeaderMetrics;
};

function formatClock(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return undefined;
  return `${date.toISOString().slice(11, 16)} UTC`;
}

function formatUtcTimestamp(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return undefined;
  return date.toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
}

function formatFetched(value: string): string | undefined {
  const time = formatClock(value);
  return time ? `Checked ${time}` : undefined;
}

function lastSuccessfulTimestamp(source: DashboardSource): string | undefined {
  const timestamps = Object.values(source.cache ?? {}).map((metadata) => metadata?.contentFetchedAt)
    .filter((value): value is string => Boolean(value) && Number.isFinite(Date.parse(value)));
  if (!timestamps.length) return undefined;
  return timestamps.toSorted((a, b) => Date.parse(b) - Date.parse(a))[0];
}

function lastSuccessfulUpdate(source: DashboardSource): string | undefined {
  return formatClock(lastSuccessfulTimestamp(source));
}

function lastSuccessfulCheck(source: DashboardSource): string {
  const timestamp = formatUtcTimestamp(lastSuccessfulTimestamp(source));
  return timestamp ? `Last successful check: ${timestamp}` : "Last successful check unknown";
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

function formatDuration(startedAt: string | undefined, referenceAt: string): string | undefined {
  if (!startedAt) return undefined;
  const start = Date.parse(startedAt);
  const end = Date.parse(referenceAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) return undefined;
  const minutes = Math.round((end - start) / 60_000);
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  if (hours && remainder) return `${hours}h ${remainder}m`;
  if (hours) return `${hours}h`;
  return `${minutes}m`;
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
  if (source.freshness === "unavailable") return `Feed unavailable · ${total} cached ${plural} · total unknown`;
  if (source.freshness === "stale") return `Stale · ${total} ${plural} unconfirmed`;
  if (!total) return "No service data";
  return confirmedServiceTally(source, services, total);
}

function compactServiceTally(source: DashboardSource): string {
  const services = source.components.filter((component) => !component.isGroup);
  const total = services.length;
  if (source.disabled) return `Disabled · ${total} services`;
  if (source.freshness === "unavailable") return `Feed unavailable · ${total} cached`;
  if (source.freshness === "stale") {
    const timestamp = formatUtcTimestamp(lastSuccessfulTimestamp(source));
    return [`Stale · ${total} unconfirmed`, timestamp ? `last check ${timestamp}` : "last check unknown"].join(" · ");
  }
  const counts = statusCounts(services);
  const labels: Array<[Health, string]> = [["down", "down"], ["degraded", "degraded"], ["maintenance", "maint"], ["pending", "pending"], ["unknown", "unknown"]];
  return [`${counts.operational}/${total} operational`, ...labels.filter(([health]) => counts[health] > 0).map(([health, label]) => `${counts[health]} ${label}`)].join(" · ");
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

function unconfirmedOverflowLines(source: DashboardSource, hidden: DashboardSource["components"], groupLabel: string): string[] {
  const total = hidden.length;
  const noun = total === 1 ? "service" : "services";
  const context = source.disabled ? "Source disabled; health unconfirmed" : "Service health unconfirmed";
  const title = [groupLabel, `${total} ${noun} omitted`].filter(Boolean).join(" · ");
  return [title, context];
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
  if (source.freshness !== "fresh" || source.disabled) return unconfirmedOverflowLines(source, hidden, groupLabel);
  const counts = statusCounts(hidden);
  const allOperational = counts.operational === hidden.length && source.status === "operational";
  if (allOperational) return [`${groupLabel ? `${groupLabel} · ` : ""}${hidden.length} more operational`];
  const noun = hidden.length === 1 ? "service" : "services";
  const title = [groupLabel, `${hidden.length} ${noun} omitted`].filter(Boolean).join(" · ");
  return [title, ...wrappedOverflowDetails(overflowStatusDetails(counts, source), width, scale)];
}

const historyBucketMs = 2 * 60 * 60_000;
const historyHealthRank: Record<Health, number> = {
  down: 0, degraded: 1, maintenance: 2, pending: 3, unknown: 4, operational: 5, stale: 6,
};

function componentHasHistory(component: DashboardSource["components"][number]): boolean {
  return Boolean(component.historyBuckets?.version === 1 && component.historyBuckets.buckets.length)
    || Boolean(component.history?.length);
}

function savedHistoryStatuses(component: DashboardSource["components"][number], start: number): Health[] {
  const buckets = component.historyBuckets?.version === 1 && component.historyBuckets.bucketMinutes === 120
    ? component.historyBuckets.buckets
    : [];
  return buckets.filter((bucket) => bucket.start === start && bucket.status !== "stale").map((bucket) => bucket.status);
}

function legacyHistoryStatuses(component: DashboardSource["components"][number], start: number): Health[] {
  return (component.history ?? []).filter((beat) => {
    const timestamp = Date.parse(beat.at);
    return Number.isFinite(timestamp) && Math.floor(timestamp / historyBucketMs) * historyBucketMs === start && beat.status !== "stale";
  }).map((beat) => beat.status);
}

function recentComponentStatus(component: DashboardSource["components"][number], start: number): Health | undefined {
  return [...savedHistoryStatuses(component, start), ...legacyHistoryStatuses(component, start)]
    .toSorted((left, right) => historyHealthRank[left] - historyHealthRank[right])[0];
}

function recentGroupChecks(components: DashboardSource["components"], fetchedAt: string): HistoryPipState[] {
  const reference = Date.parse(fetchedAt);
  if (!Number.isFinite(reference)) return [];
  const monitors = components.filter((component) => !component.isGroup);
  const firstStart = Math.floor((reference - 24 * 60 * 60_000) / historyBucketMs) * historyBucketMs;
  const lastStart = Math.floor(reference / historyBucketMs) * historyBucketMs;
  const starts: number[] = [];
  for (let start = firstStart; start <= lastStart; start += historyBucketMs) starts.push(start);
  return starts.map((start) => {
    let observedCount = 0;
    let worst: Health | undefined;
    for (const component of monitors) {
      const status = recentComponentStatus(component, start);
      if (!status) continue;
      observedCount += 1;
      if (!worst || historyHealthRank[status] < historyHealthRank[worst]) worst = status;
    }
    return { status: worst ?? null, observedCount, totalCount: monitors.length, start, edgeAt: reference };
  });
}

function recentServiceChecks(component: DashboardSource["components"][number], fetchedAt: string): HistoryPipState[] | undefined {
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
    for (const component of components) rows.push({ kind: "service", component });
  } else if (issues.length) {
    issues.sort((a, b) => healthOrder(a.status) - healthOrder(b.status) || (a.componentOrder ?? 0) - (b.componentOrder ?? 0) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    for (const component of issues) rows.push({ kind: "service", component });
    if (operationalCount || components.some(componentHasHistory) || (source.provider === "uptime-kuma" && !showIndividualHistory)) {
      rows.push({ kind: "summary", count: operationalCount, components: operationalComponents, history: recentGroupChecks(operationalComponents, source.fetchedAt) });
    }
  } else if (source.provider === "uptime-kuma" && components.length <= 16) {
    if (!showIndividualHistory) rows.push({ kind: "summary", count: 0, components: [], history: recentGroupChecks(components, source.fetchedAt) });
    for (const component of components) rows.push({ kind: "service", component });
  } else if (source.provider === "uptime-kuma") {
    const visible = components.slice(0, 16);
    for (const component of visible) rows.push({ kind: "service", component });
    const hidden = components.slice(visible.length);
    rows.push({ kind: "summary", count: hidden.length, components: hidden, history: recentGroupChecks(hidden, source.fetchedAt) });
  } else {
    rows.push({ kind: "summary", count: operationalCount, components: operationalComponents, history: recentGroupChecks(components, source.fetchedAt) });
  }
}

function normalizedServiceIdentity(value: string): string {
  return value.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
}

function compareServiceIdentity(first: { name: string; id: string }, second: { name: string; id: string }): number {
  const firstName = normalizedServiceIdentity(first.name);
  const secondName = normalizedServiceIdentity(second.name);
  return firstName < secondName ? -1 : firstName > secondName ? 1 : first.id.localeCompare(second.id);
}

type ServiceComponent = DashboardSource["components"][number];
type ServiceParent = { id: string; name: string; order: number };
type GroupedServiceParent = { parent: ServiceParent; children: ServiceComponent[]; priority: number };
type UngroupedServiceGroup = [string, ServiceComponent[]];

function compareKumaService(first: ServiceComponent, second: ServiceComponent): number {
  return healthOrder(first.status) - healthOrder(second.status)
    || (first.componentOrder ?? 0) - (second.componentOrder ?? 0)
    || compareServiceIdentity(first, second);
}

function compareStatuspageParent(first: ServiceParent, second: ServiceParent): number {
  return compareServiceIdentity(first, second);
}

function compareKumaParent(first: ServiceParent, second: ServiceParent): number {
  return first.order - second.order;
}

function compareStatuspageParentRows(first: GroupedServiceParent, second: GroupedServiceParent): number {
  return compareStatuspageParent(first.parent, second.parent);
}

function compareKumaParentRows(first: GroupedServiceParent, second: GroupedServiceParent): number {
  return first.priority - second.priority || first.parent.order - second.parent.order
    || first.parent.name.localeCompare(second.parent.name) || first.parent.id.localeCompare(second.parent.id);
}

function compareStatuspageRemaining(first: ServiceComponent, second: ServiceComponent): number {
  return normalizedServiceIdentity(first.groupName ?? "Services").localeCompare(normalizedServiceIdentity(second.groupName ?? "Services"))
    || compareServiceIdentity(first, second);
}

function compareKumaRemaining(first: ServiceComponent, second: ServiceComponent): number {
  return (first.groupOrder ?? 0) - (second.groupOrder ?? 0) || compareKumaService(first, second);
}

function serviceGroupPriority(components: ServiceComponent[]): number {
  return Math.min(...components.map((component) => healthOrder(component.status)));
}

function compareStatuspageServiceGroups(first: UngroupedServiceGroup, second: UngroupedServiceGroup): number {
  return normalizedServiceIdentity(first[0]).localeCompare(normalizedServiceIdentity(second[0]));
}

function compareKumaServiceGroups(first: UngroupedServiceGroup, second: UngroupedServiceGroup): number {
  return serviceGroupPriority(first[1]) - serviceGroupPriority(second[1])
    || (first[1][0]?.groupOrder ?? 0) - (second[1][0]?.groupOrder ?? 0)
    || first[0].localeCompare(second[0]);
}

const statuspageServiceOrdering = {
  compareParent: compareStatuspageParent,
  compareChild: compareServiceIdentity,
  compareParentRows: compareStatuspageParentRows,
  compareRemaining: compareStatuspageRemaining,
  compareGroups: compareStatuspageServiceGroups,
};

const kumaServiceOrdering = {
  compareParent: compareKumaParent,
  compareChild: compareKumaService,
  compareParentRows: compareKumaParentRows,
  compareRemaining: compareKumaRemaining,
  compareGroups: compareKumaServiceGroups,
};

function serviceOrderingFor(provider: DashboardSource["provider"]) {
  return provider === "atlassian-statuspage" ? statuspageServiceOrdering : kumaServiceOrdering;
}

function compactKumaSummaryRows(source: DashboardSource): ServiceDisplayRow[] {
  const services = source.components.filter((component) => !component.isGroup);
  return [{ kind: "summary", count: services.length, components: services, label: "services", history: recentGroupChecks(services, source.fetchedAt) }];
}

function serviceGroupCount(source: DashboardSource): number {
  const services = source.components.filter((component) => !component.isGroup);
  const namedGroups = new Set(services.flatMap((component) => component.groupName ? [component.groupName] : []));
  return Math.max(namedGroups.size, source.groups?.length ?? 0, source.components.filter((component) => component.isGroup).length);
}

function compactStatuspageRows(source: DashboardSource, showIndividualHistory: boolean): ServiceDisplayRow[] {
  const rows = buildServiceRows(source, showIndividualHistory);
  if (source.freshness !== "fresh" || source.disabled) return rows;

  const services = source.components.filter((component) => !component.isGroup);
  const exceptions = rows.filter((row): row is Extract<ServiceDisplayRow, { kind: "service" }> =>
    row.kind === "service" && row.component.status !== "operational")
    .toSorted((first, second) => healthOrder(first.component.status) - healthOrder(second.component.status)
      || compareServiceIdentity(first.component, second.component));
  if (!exceptions.length && source.status !== "operational") return rows;

  const operational = services.filter((component) => component.status === "operational");
  const groupCount = serviceGroupCount(source);
  return [
    ...exceptions,
    ...(operational.length ? [{
      kind: "summary" as const,
      count: operational.length,
      components: operational,
      label: groupCount ? `more operational · ${groupCount} ${groupCount === 1 ? "group" : "groups"}` : "more operational",
      history: [] as HistoryPipState[],
    }] : []),
  ];
}

function buildCardServiceRows(source: DashboardSource, showIndividualHistory: boolean, compact: boolean): ServiceDisplayRow[] {
  if (!compact) return buildServiceRows(source, showIndividualHistory);
  if (source.provider === "uptime-kuma") return compactKumaSummaryRows(source);
  return source.provider === "atlassian-statuspage" ? compactStatuspageRows(source, showIndividualHistory) : buildServiceRows(source, showIndividualHistory);
}

function buildServiceRows(source: DashboardSource, showIndividualHistory: boolean): ServiceDisplayRow[] {
  const services = source.components.filter((component) => !component.isGroup);
  const ordering = serviceOrderingFor(source.provider);
  const parentGroups = (source.groups ?? source.components.filter((component) => component.isGroup)
    .map((component) => ({ id: component.id, name: component.name, order: component.groupOrder ?? component.componentOrder ?? 0 })))
    .sort(ordering.compareParent);
  const rows: ServiceDisplayRow[] = [];
  const seenServices = new Set<string>();
  const groupedParents = parentGroups.map((parent) => {
    const children = services.filter((component) => component.groupId === parent.id || (!component.groupId && component.groupName === parent.name))
      .sort(ordering.compareChild);
    const priority = children.length ? Math.min(...children.map((component) => healthOrder(component.status))) : healthOrder("operational");
    return { parent, children, priority };
  }).sort(ordering.compareParentRows);
  for (const { parent, children } of groupedParents) {
    addGroupRows(rows, source, parent.name, children, true, showIndividualHistory);
    for (const component of children) seenServices.add(component.id);
  }
  const remaining = services.filter((component) => !seenServices.has(component.id))
    .sort(ordering.compareRemaining);
  const groups = new Map<string, typeof remaining>();
  for (const component of remaining) {
    const name = component.groupName ?? "Services";
    groups.set(name, [...(groups.get(name) ?? []), component]);
  }
  const orderedGroups = [...groups.entries()].sort(ordering.compareGroups);
  for (const [groupName, components] of orderedGroups) {
    addGroupRows(rows, source, groupName, components, components.length > 0 && (parentGroups.length > 0 || orderedGroups.length > 1 || groupName !== "Services"), showIndividualHistory);
  }
  return rows;
}

/** Whether a fresh Uptime Kuma source renders any strip that needs the shared history key. */
export function sourceHasHistoryStrip(source: DashboardSource): boolean {
  if (source.disabled || source.freshness === "unavailable" || source.provider !== "uptime-kuma") return false;
  const services = source.components.filter((component) => !component.isGroup);
  return source.freshness === "fresh" ? services.length > 0 : services.some(componentHasHistory)
    || buildServiceRows(source, false).some((row) => row.kind === "summary" && row.history.length > 0);
}

function buildCardEvents(source: DashboardSource): SvgDashboardEvent[] {
  if (source.disabled || source.freshness !== "fresh") return [];
  return [
    ...source.incidents.map((item) => ({ kind: "Incident" as const, name: item.name, status: item.status, impact: item.impact,
      color: item.impact === "critical" || item.impact === "major" ? colors.down : colors.degraded, updatedAt: item.updatedAt, referenceAt: source.fetchedAt })),
  ];
}

function showIndividualKumaHistory(source: DashboardSource, services: DashboardSource["components"], compact: boolean, width: number, scale: number): boolean {
  if (compact || source.provider !== "uptime-kuma" || width < scale * 720) return false;
  return source.freshness === "fresh" || services.some(componentHasHistory);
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
  if (compact) return 76;
  if (source.freshness === "unavailable") return lastSuccessfulUpdate(source) ? 230 : 210;
  if (source.freshness === "stale") return 234;
  return width < scale * 520 ? 140 : 120;
}

function staleNoticeDetails(source: DashboardSource, sourceStatusLabel: string): string[] {
  return [sourceStatusLabel, lastSuccessfulCheck(source), source.error]
    .filter((detail): detail is string => typeof detail === "string");
}

function unavailableNoticeDetails(source: DashboardSource, sourceStatusLabel: string): string[] {
  const lastSuccessful = lastSuccessfulUpdate(source);
  return [sourceStatusLabel, source.error, "Service status cannot be confirmed", lastSuccessful ? `Last successful feed data ${lastSuccessful}` : undefined]
    .filter((detail): detail is string => typeof detail === "string");
}

function minimumServiceRowHeight(source: DashboardSource, compact: boolean, scale: number): number {
  if (source.provider === "atlassian-statuspage" || source.freshness !== "fresh" || source.disabled) return Math.max(24, scale * 36);
  return scale * (compact ? 24 : 20);
}

function compactStatuspageTallyRepresentsRows(source: DashboardSource, compact: boolean): boolean {
  return compact && source.provider === "atlassian-statuspage" && source.freshness === "fresh";
}

function cardSourceStatusLabel(source: DashboardSource, compact: boolean): string {
  if (!compact) return serviceTally(source);
  const tally = compactServiceTally(source);
  if (source.provider !== "atlassian-statuspage") return tally;
  const groups = serviceGroupCount(source);
  return groups ? `${tally} · ${groups} ${groups === 1 ? "group" : "groups"}` : tally;
}

function cardRowTextScale(source: DashboardSource, services: DashboardSource["components"], compact: boolean, scale: number, lineHeight: number): number {
  if (!compact) return Math.max(scale, Math.min(scale * 1.35, lineHeight / (46 * scale)));
  const hasException = source.freshness !== "fresh" || services.some((component) => component.status !== "operational");
  return source.provider === "atlassian-statuspage" && hasException ? Math.max(scale, 10 / 14) : scale;
}

type CardRowSpace = { lineHeight: number; capacity: number };
type CardRowsAtCapacity = Pick<CardRowsFit, "visibleRows" | "hiddenServices" | "hiddenGroups" | "overflowLines"> & { nextRowSpace: number };

function cardRowSpace(input: CardRowsFitInput, rowSpace: number): CardRowSpace {
  const minimum = minimumServiceRowHeight(input.source, input.compact, input.scale);
  const lineHeight = Math.min(input.scale * (input.compact ? 48 : 78), Math.max(minimum, rowSpace / Math.max(1, input.serviceRows.length)));
  return { lineHeight, capacity: Math.floor(rowSpace / lineHeight) };
}

function rowIsServiceException(row: ServiceDisplayRow): boolean {
  return row.kind === "service" && row.component.status !== "operational";
}

function confirmedExceptionRow(source: DashboardSource, rows: ServiceDisplayRow[]): ServiceDisplayRow | undefined {
  return source.freshness === "fresh" ? rows.find(rowIsServiceException) : undefined;
}

function compactExceptionFits(input: CardRowsFitInput, availableContentHeight: number): boolean {
  const { scale, compact } = input;
  const glyphBottom = -scale * 7 + Math.max(18, scale * 28) / 2;
  return compact && availableContentHeight + scale * 12 - glyphBottom >= Math.max(6, scale * 8);
}

function rowsWithinCapacity(input: CardRowsFitInput, capacity: number, availableContentHeight: number, minimumRowHeight: number): ServiceDisplayRow[] {
  const rows = visibleRows(input.serviceRows, capacity);
  const exception = confirmedExceptionRow(input.source, input.serviceRows);
  const hasVisibleException = rows.some(rowIsServiceException);
  const exceptionFits = availableContentHeight >= minimumRowHeight || compactExceptionFits(input, availableContentHeight);
  if (capacity !== 0 || !exception || hasVisibleException || !exceptionFits) return rows;
  return [exception, ...rows.filter((row) => row.kind !== "group")].slice(0, 1);
}

function cardRowsOverflow(input: CardRowsFitInput, rows: ServiceDisplayRow[], availableContentHeight: number, rowSpace: number): CardRowsAtCapacity {
  const hidden = hiddenComponents(input.services, rows);
  // A compact Statuspage card's source tally already counts every confirmed service state,
  // so row details can collapse without a second footer displacing the remaining exception rows.
  const overflowHidden = compactStatuspageTallyRepresentsRows(input.source, input.compact) ? [] : hidden;
  const hiddenGroups = Math.max(0, input.serviceRows.filter((row) => row.kind === "group").length - rows.filter((row) => row.kind === "group").length);
  const lines = overflowLines(input.source, overflowHidden, hiddenGroups, input.width - input.pad * 2, input.scale);
  const footerHeight = input.scale * 12 + lines.length * Math.max(15, Math.max(12, input.scale * 15) * 1.16);
  const nextRowSpace = lines.length ? Math.max(0, availableContentHeight - footerHeight - input.scale * 6) : rowSpace;
  return { visibleRows: rows, hiddenServices: overflowHidden.length, hiddenGroups, overflowLines: lines, nextRowSpace };
}

function rowsAtCardSpace(input: CardRowsFitInput, availableContentHeight: number, rowSpace: number): Omit<CardRowsFit, "contentOffset"> & { nextRowSpace: number } {
  const { lineHeight, capacity } = cardRowSpace(input, rowSpace);
  const minimumRowHeight = minimumServiceRowHeight(input.source, input.compact, input.scale);
  const rows = rowsWithinCapacity(input, capacity, availableContentHeight, minimumRowHeight);
  return { lineHeight, ...cardRowsOverflow(input, rows, availableContentHeight, rowSpace) };
}

function fitCardRows(input: CardRowsFitInput): CardRowsFit {
  const { height, scale, eventAreaHeight, hasDetails } = input;
  const contentOffset = input.headerMetrics.contentOffset;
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
  const showIndividualHistory = showIndividualKumaHistory(source, services, compact, width, scale);
  const serviceRows = buildCardServiceRows(source, showIndividualHistory, compact);
  const events = buildCardEvents(source);
  const visibleEvents = events.slice(0, 3);
  const eventAreaHeight = visibleEvents.length && !compact ? s(18 + visibleEvents.length * 54) : 0;
  const hasDetails = serviceRows.some((row) => row.kind === "service" || row.kind === "empty" || row.kind === "summary");
  const sourceStatusLabel = cardSourceStatusLabel(source, compact);
  const headerMetrics = compact
    ? compactCardHeaderMetrics({ source, x, y, width, scale, pad, sourceStatusLabel, hasIncident: visibleEvents[0]?.kind === "Incident" })
    : fullCardHeaderMetrics({ source, x, y, width, scale, pad, sourceStatusLabel });
  const fit = fitCardRows({ source, width, height, scale, pad, compact, services, serviceRows, eventAreaHeight, hasDetails, headerMetrics });
  const contentY = y + s(fit.contentOffset) + s(8);
  const statusDotRadius = sourceStatusGlyphRadius(source, scale);
  const statusGap = Math.max(6, s(6));
  const statusTextX = left + statusDotRadius + statusGap;
  const statusDotX = left + statusDotRadius;
  const titleMaxChars = compact
    ? Math.max(8, Math.floor((width - pad * 2 - (visibleEvents.length ? s(176) : 0)) / (Math.max(12, s(17)) * 0.58)))
    : Math.max(8, Math.floor((width - pad * 2 - s(16)) / s(17)));
  const rowTextScale = cardRowTextScale(source, services, compact, scale, fit.lineHeight);
  return { ...props, health, compact, pad, left, services, hasParentGroups, serviceRows, events, visibleEvents,
    eventAreaHeight, hasDetails, contentY, lineHeight: fit.lineHeight, visibleRows: fit.visibleRows,
    hiddenServices: fit.hiddenServices, hiddenGroups: fit.hiddenGroups, rowTextScale, overflowLines: fit.overflowLines, showIndividualHistory,
    sourceStatusLabel, statusTextX, statusDotX, titleMaxChars, headerMetrics };
}

function sourceStatusGlyphRadius(source: DashboardSource, scale: number): number {
  return source.provider === "atlassian-statuspage" ? Math.max(7, scale * 9) : Math.max(4, scale * 7);
}

function fullCardHeaderBottom(input: { source: DashboardSource; scale: number; statusY: number; statusDotY: number; freshnessY: number;
  providerY: number; addressY?: number; providerFontSize: number; addressFontSize?: number }): number {
  const { source, scale, statusY, statusDotY, freshnessY, providerY, addressY, providerFontSize, addressFontSize } = input;
  const bottoms = [svgTextInkBounds(providerY, providerFontSize).bottom];
  if (addressY !== undefined && addressFontSize !== undefined) bottoms.push(svgTextInkBounds(addressY, addressFontSize).bottom);
  if (!(source.provider === "uptime-kuma" && source.freshness !== "fresh")) {
    const radius = sourceStatusGlyphRadius(source, scale);
    const fontSize = Math.max(13, scale * 16);
    bottoms.push(Math.max(statusDotY + radius, svgTextInkBounds(statusY, fontSize).bottom));
    bottoms.push(svgTextInkBounds(freshnessY, fontSize).bottom);
  }
  return Math.max(...bottoms);
}

function fullCardNoticeMetrics(source: DashboardSource, sourceStatusLabel: string, y: number, scale: number, headerBottom: number, gap: number): { noticeY: number; contentBottom: number } {
  if (source.freshness === "stale") {
    const noticeY = Math.max(y + scale * 84, headerBottom + gap);
    return { noticeY, contentBottom: noticeY + svgSourceNoticeHeight(scale, staleNoticeDetails(source, sourceStatusLabel)) };
  }
  if (source.freshness === "unavailable") {
    const noticeY = Math.max(y + scale * 124, headerBottom + gap);
    return { noticeY, contentBottom: noticeY + svgSourceNoticeHeight(scale, unavailableNoticeDetails(source, sourceStatusLabel), true) };
  }
  return { noticeY: y, contentBottom: headerBottom };
}

function fullCardFirstRowRise(source: DashboardSource, scale: number): number {
  const glyphSize = source.provider === "atlassian-statuspage" ? Math.max(18, scale * 28) : Math.max(16, scale * 22);
  return Math.max(scale * 7 + glyphSize / 2, scale * 1.35 * 20 * 0.8);
}

function cardContentOffsetFromHeader(source: DashboardSource, width: number, y: number, scale: number, compact: boolean,
  bottomAnchor: number, gap: number, firstRowRise: number): number {
  const minimumContentOffset = (bottomAnchor + gap + firstRowRise - y) / scale - 8;
  return Math.max(cardContentOffset(source, width, scale, compact), minimumContentOffset);
}

function renderFullCardHeader(layout: CardLayout): string {
  const { source, y, scale, left, health, statusDotX } = layout;
  const metrics = layout.headerMetrics;
  let svg = svgSourceAddress({ x: left, y: metrics.addressY ?? metrics.titleY, width: layout.width - layout.pad * 2, scale, source });
  svg += svgProviderLabel(left, metrics.providerY ?? y + scale * 84, scale, metrics.provider);
  if (source.provider === "uptime-kuma" && source.freshness !== "fresh") return svg;
  svg += svgFreshnessBadge(metrics.stacked ? left : metrics.freshnessX, metrics.freshnessY, scale, metrics.freshnessText, freshnessColor(source));
  const statusRadius = sourceStatusGlyphRadius(source, scale);
  svg += svgStatusLabel({ dotX: statusDotX, dotY: metrics.statusDotY, radius: statusRadius, gap: Math.max(6, scale * 6), y: metrics.statusY,
    color: colors[health], fontSize: Math.max(13, scale * 16), label: layout.sourceStatusLabel, state: health });
  return svg;
}

type HeaderMetricsInput = Pick<CardProps, "source" | "x" | "y" | "width" | "scale"> & { pad: number; sourceStatusLabel: string; hasIncident?: boolean };

type CardHeadingMetrics = Pick<CardHeaderMetrics, "titleY" | "titleFontSize" | "addressY" | "addressFontSize">;

function cardHeadingMetrics(source: DashboardSource, y: number, scale: number, compact: boolean): CardHeadingMetrics {
  const titleY = y + (compact ? Math.max(scale * 25, 16) : scale * 42);
  const titleFontSize = compact ? Math.max(12, scale * 17) : scale * 32;
  const addressFontSize = sourcePublicAddress(source) ? sourceAddressFontSize(scale, compact) : undefined;
  const addressY = addressFontSize === undefined ? undefined : svgTextBaselineForGap(titleY, titleFontSize, addressFontSize,
    Math.max(compact ? 6 : 7, scale * wallboardTypographySpacing.titleToAddress));
  return { titleY, titleFontSize, addressY, addressFontSize };
}

function cardProviderName(source: DashboardSource): string {
  return source.provider === "uptime-kuma" ? "Uptime Kuma" : "Statuspage";
}

function fullHeaderProviderMetrics(input: { source: DashboardSource; x: number; y: number; width: number; scale: number; pad: number;
  heading: CardHeadingMetrics; provider: string }): Required<Pick<CardHeaderMetrics, "providerY" | "providerFontSize" | "freshnessX" | "stacked" | "freshnessText" | "freshnessY" | "statusY" | "statusDotY">> {
  const { source, x, y, width, scale, pad, heading, provider } = input;
  const providerFontSize = providerLabelFontSize(scale);
  const providerFromY = heading.addressY ?? heading.titleY;
  const providerFromSize = heading.addressY === undefined ? heading.titleFontSize : heading.addressFontSize!;
  const providerGap = heading.addressY === undefined ? Math.max(7, scale * wallboardTypographySpacing.titleToAddress)
    : Math.max(6, scale * wallboardTypographySpacing.addressToProvider);
  const providerY = svgTextBaselineForGap(providerFromY, providerFromSize, providerFontSize, providerGap);
  const freshnessText = freshnessLabel(source);
  const freshnessTextWidth = freshnessText.length * Math.max(scale * 9, 7.5);
  const freshnessX = x + width - pad - freshnessTextWidth - scale * 12;
  const stacked = freshnessX - (x + pad) < scale * 230;
  const detailFontSize = Math.max(13, scale * 16);
  const detailGap = Math.max(5, scale * wallboardTypographySpacing.providerToDetails);
  const freshnessY = stacked ? svgTextBaselineForGap(providerY, providerFontSize, detailFontSize, detailGap) : providerY;
  const statusY = svgTextBaselineForGap(stacked ? freshnessY : providerY, stacked ? detailFontSize : providerFontSize, detailFontSize, detailGap);
  return { providerY, providerFontSize, freshnessX, stacked, freshnessText, freshnessY, statusY,
    statusDotY: statusY - Math.max(6, scale * 6) };
}

function fullCardHeaderMetrics(input: HeaderMetricsInput): CardHeaderMetrics {
  const { source, x, y, width, scale, pad, sourceStatusLabel } = input;
  const provider = cardProviderName(source);
  const heading = cardHeadingMetrics(source, y, scale, false);
  const details = fullHeaderProviderMetrics({ source, x, y, width, scale, pad, heading, provider });
  const headerBottom = fullCardHeaderBottom({ source, scale, ...details, addressY: heading.addressY,
    addressFontSize: heading.addressFontSize });
  const gap = Math.max(10, scale * 10);
  const notice = fullCardNoticeMetrics(source, sourceStatusLabel, y, scale, headerBottom, gap);
  const firstRowRise = fullCardFirstRowRise(source, scale);
  const contentOffset = cardContentOffsetFromHeader(source, width, y, scale, false, notice.contentBottom, gap, firstRowRise);
  const { noticeY } = notice;
  return { ...heading, ...details, provider, headerBottom, noticeY, contentOffset };
}

type CompactHeaderStatusMetrics = Required<Pick<CardHeaderMetrics, "statusY" | "statusDotY" | "statusDotX" | "statusTextX" | "statusTextAnchor" | "titleMaxWidth">>;

function compactHeaderStatusMetrics(input: { source: DashboardSource; x: number; width: number; scale: number; pad: number;
  heading: CardHeadingMetrics; sourceStatusLabel: string }): CompactHeaderStatusMetrics {
  const { source, x, width, scale, pad, heading, sourceStatusLabel } = input;
  const statusFontSize = Math.max(11, scale * 13);
  const statusDotY = heading.titleY - heading.titleFontSize * 0.3;
  const statusRadius = sourceStatusGlyphRadius(source, scale);
  const statusTextWidth = sourceStatusLabel.length * statusFontSize * 0.58;
  const right = x + width - pad;
  const statusDotX = right - statusTextWidth - Math.max(6, scale * 8) - statusRadius;
  return { statusY: heading.titleY, statusDotY, statusDotX, statusTextX: right, statusTextAnchor: "end",
    titleMaxWidth: Math.max(8 * heading.titleFontSize * 0.58, statusDotX - statusRadius - scale * 8 - (x + pad)) };
}

type CompactHeaderIncidentMetrics = Pick<CardHeaderMetrics, "incidentX" | "incidentY" | "incidentWidth" | "addressWidth">;

function compactHeaderIncidentMetrics(input: { x: number; width: number; scale: number; pad: number; heading: CardHeadingMetrics; hasIncident: boolean }): CompactHeaderIncidentMetrics {
  const { x, width, scale, pad, heading, hasIncident } = input;
  if (!hasIncident) return {};
  const incidentWidth = Math.max(0, Math.min(scale * 176, width - pad * 2 - scale * 120));
  const incidentY = heading.addressY ?? svgTextBaselineForGap(heading.titleY, heading.titleFontSize, Math.max(10, scale * 15),
    Math.max(6, scale * wallboardTypographySpacing.titleToAddress));
  const addressWidth = heading.addressY === undefined ? undefined : Math.max(0, width - pad * 2 - incidentWidth - scale * 12);
  return { incidentX: x + pad, incidentY, incidentWidth, addressWidth };
}

function compactHeaderBottom(heading: CardHeadingMetrics, status: CompactHeaderStatusMetrics, scale: number,
  source: DashboardSource, incidentY?: number): number {
  const statusFontSize = Math.max(11, scale * 13);
  const statusBottom = Math.max(status.statusDotY + sourceStatusGlyphRadius(source, scale),
    svgTextInkBounds(status.statusY, statusFontSize).bottom);
  const bottomBounds = [svgTextInkBounds(heading.titleY, heading.titleFontSize).bottom, statusBottom];
  if (heading.addressY !== undefined && heading.addressFontSize !== undefined) bottomBounds.push(svgTextInkBounds(heading.addressY, heading.addressFontSize).bottom);
  if (incidentY !== undefined) bottomBounds.push(incidentY + Math.max(scale * 2.5, Math.max(10, scale * 15) * 0.25));
  return Math.max(...bottomBounds);
}

function compactCardHeaderMetrics(input: HeaderMetricsInput): CardHeaderMetrics {
  const { source, x, y, width, scale, pad, sourceStatusLabel, hasIncident = false } = input;
  const heading = cardHeadingMetrics(source, y, scale, true);
  const provider = cardProviderName(source);
  const status = compactHeaderStatusMetrics({ source, x, width, scale, pad, heading, sourceStatusLabel });
  const incident = compactHeaderIncidentMetrics({ x, width, scale, pad, heading, hasIncident });
  const headerBottom = compactHeaderBottom(heading, status, scale, source, incident.incidentY);
  const gap = Math.max(5, scale * wallboardTypographySpacing.compactHeaderToFirstRow);
  const contentOffset = cardContentOffsetFromHeader(source, width, y, scale, true, headerBottom, gap, fullCardFirstRowRise(source, scale));
  return { ...heading, provider, freshnessX: x + pad, stacked: false, freshnessText: "", freshnessY: status.statusY,
    ...status, ...incident, headerBottom, noticeY: y, contentOffset };
}

function renderCardHeading(layout: CardLayout): string {
  const { source, left, width, pad, compact, titleMaxChars } = layout;
  const { titleY, titleFontSize, titleMaxWidth } = layout.headerMetrics;
  const innerWidth = width - pad * 2;
  const compactTitleWidth = Math.min(titleMaxWidth ?? innerWidth, layout.visibleEvents[0] ? innerWidth * 0.43 : innerWidth);
  const compactTitleMaxChars = Math.max(8, Math.floor(compactTitleWidth / (titleFontSize * 0.58)));
  const shownTitle = truncateText(shortRegionHeading(source.displayName), compact ? compactTitleMaxChars : titleMaxChars);
  return `<text data-card-heading="true" x="${left}" y="${titleY}" fill="#f5f8fc" font-size="${titleFontSize}" font-weight="700">${svgText(shownTitle)}</text>`;
}

function renderCompactIncidentCue(layout: CardLayout): string {
  const event = layout.visibleEvents[0];
  if (!event) return "";
  const { width, pad, scale, left, headerMetrics } = layout;
  return svgCompactIncidentBadge({ x: headerMetrics.incidentX ?? left, y: headerMetrics.incidentY ?? headerMetrics.titleY,
    width: headerMetrics.incidentWidth ?? width - pad * 2, scale, event });
}

function renderCompactSourceAddress(layout: CardLayout): string {
  const { source, x, width, pad, scale, headerMetrics } = layout;
  return svgSourceAddress({ x: x + width - pad, y: headerMetrics.addressY ?? headerMetrics.titleY,
    width: headerMetrics.addressWidth ?? width - pad * 2, scale, source, compact: true, align: "end" });
}

function renderCompactSourceTally(layout: CardLayout): string {
  const { source, scale, health, statusDotX, sourceStatusLabel, headerMetrics } = layout;
  const s = (n: number) => n * scale;
  const radius = sourceStatusGlyphRadius(source, scale);
  return svgStatusLabel({ dotX: headerMetrics.statusDotX ?? statusDotX, dotY: headerMetrics.statusDotY, radius, gap: Math.max(6, s(6)),
    y: headerMetrics.statusY, color: colors[health], fontSize: Math.max(11, s(13)), label: sourceStatusLabel, state: health,
    textX: headerMetrics.statusTextX, textAnchor: headerMetrics.statusTextAnchor });
}

function renderCompactCardHeader(layout: CardLayout): string {
  return renderCompactIncidentCue(layout) + renderCompactSourceAddress(layout) + renderCompactSourceTally(layout);
}

function renderCardHeader(layout: CardLayout): string {
  const heading = renderCardHeading(layout);
  return layout.compact ? heading + renderCompactCardHeader(layout) : heading + renderFullCardHeader(layout);
}

function renderServiceDisplayRow(row: ServiceDisplayRow, layout: CardLayout, rowY: number): string {
  if (row.kind === "group") {
    const { left, width, scale, compact, rowTextScale } = layout;
    const s = (n: number) => n * scale;
    const historyRight = layout.x + width - layout.pad;
    const historyX = historyRight - s(160);
    const groupWidth = layout.showIndividualHistory ? historyX - left - s(12) : width;
    return `<text x="${left}" y="${rowY}" fill="#c1d1e2" font-size="${rowTextScale * (compact ? 12 : 15)}" font-weight="700">${svgText(truncateText(row.name, Math.floor(groupWidth / (rowTextScale * 10))))}</text>`;
  }
  if (row.kind === "empty") {
    const { left, scale, compact, rowTextScale } = layout;
    const s = (n: number) => n * scale;
    return `<text x="${left + s(16)}" y="${rowY}" fill="#aab8ca" font-size="${rowTextScale * (compact ? 11 : 14)}">No services reported</text>`;
  }
  if (row.kind === "summary") {
    const { x, width, scale, pad, left, rowTextScale, showIndividualHistory } = layout;
    const s = (n: number) => n * scale;
    const right = x + width - pad;
    const historyWidth = s(160);
    const historyX = right - historyWidth;
    return svgGroupSummary({ x: left + s(16), y: rowY, right: x + width - pad, scale, textScale: rowTextScale,
      rowHeight: layout.lineHeight, label: row.label ?? "more operational", count: row.count, history: row.history,
      showAxis: false, ...(showIndividualHistory ? { historyWidth, historyX } : {}) });
  }

  return renderServiceComponentRow(row.component, layout, rowY);
}

function renderServiceComponentRow(component: DashboardSource["components"][number], layout: CardLayout, rowY: number): string {
  const { source, x, width, scale, pad, left, compact } = layout;
  const { name } = component;
  const presentation = serviceStatusPresentation(component, source);
  const history = layout.showIndividualHistory
    ? recentServiceChecks(component, source.fetchedAt)
    : undefined;
  return svgServiceRow({ x: left, y: rowY, right: x + width - pad, scale, textScale: layout.rowTextScale, name,
    status: presentation.status, color: presentation.color, statusMeta: presentation.statusMeta,
    glyphState: presentation.glyphState, glyphSize: source.provider === "atlassian-statuspage" ? Math.max(18, scale * 28) : undefined,
    staleOverlay: presentation.staleOverlay, ariaLabel: presentation.ariaLabel,
    compact, showStatus: source.provider !== "uptime-kuma" && presentation.status !== "Operational", history });
}

function serviceStatusPresentation(component: DashboardSource["components"][number], source: DashboardSource) {
  const context = serviceStatusContext(component, source);
  const state = serviceRowHealth(component, context);
  const stateLabel = healthLabel[state] ?? healthLabel.unknown;
  const unconfirmed = context.staleReading || context.unconfirmed;
  const sampledAge = source.freshness === "fresh" ? compactServiceAge(context.sampledAge) : undefined;
  const statusMeta = serviceRowStatusMeta(component, state, unconfirmed, sampledAge, source.fetchedAt);
  const freshness = serviceRowFreshness(source, unconfirmed);
  return {
    status: stateLabel,
    color: unconfirmed ? colors.stale : colors[state] ?? colors.unknown,
    statusMeta,
    glyphState: state,
    staleOverlay: freshness.overlay,
    ariaLabel: serviceStatusAriaLabel(component, context, stateLabel, unconfirmed, freshness.label, sampledAge, statusMeta),
  };
}

function serviceStatusAriaLabel(
  component: DashboardSource["components"][number],
  context: ServiceStatusContext,
  stateLabel: string,
  unconfirmed: boolean,
  freshnessLabel: string,
  sampledAge: string | undefined,
  statusMeta: string | undefined,
): string {
  const statusStartedAt = statusMeta && !unconfirmed ? formatUtcTimestamp(component.statusChangedAt) : undefined;
  return [
    `${component.name}: ${serviceRowLastKnown(context, stateLabel, unconfirmed)}`,
    freshnessLabel,
    sampledAge ? `sample ${sampledAge} old` : undefined,
    statusMeta ? `${statusMeta}${statusStartedAt ? `, since ${statusStartedAt}` : ""}` : undefined,
  ].filter(Boolean).join("; ");
}

function serviceRowHealth(component: DashboardSource["components"][number], context: ServiceStatusContext): Health {
  return context.lastKnownStatus ?? (context.staleReading ? "unknown" : component.status);
}

function serviceRowStatusMeta(component: DashboardSource["components"][number], state: Health, unconfirmed: boolean, sampledAge: string | undefined, referenceAt: string): string | undefined {
  if (unconfirmed) return sampledAge;
  const duration = formatDuration(component.statusChangedAt, referenceAt);
  return duration && ["down", "degraded", "maintenance"].includes(state) ? duration : undefined;
}

function serviceRowFreshness(source: DashboardSource, unconfirmed: boolean): { overlay: "stale" | "unavailable" | undefined; label: string } {
  if (source.freshness === "unavailable") return { overlay: "unavailable", label: "feed unavailable and unconfirmed" };
  if (unconfirmed) return { overlay: "stale", label: "source data stale and unconfirmed" };
  return { overlay: undefined, label: "current" };
}

function serviceRowLastKnown(context: ServiceStatusContext, stateLabel: string, unconfirmed: boolean): string {
  if (context.lastKnownStatus) return `last known ${stateLabel}`;
  return unconfirmed ? "no verified last-known state" : stateLabel;
}

type ServiceStatusContext = {
  staleReading: boolean;
  unconfirmed: boolean;
  lastKnownStatus: Health | undefined;
  sampledAge: string | undefined;
};

function serviceStatusContext(
  component: DashboardSource["components"][number],
  source: DashboardSource,
): ServiceStatusContext {
  const { status } = component;
  const unconfirmed = source.freshness !== "fresh" && status !== "stale";
  const staleReading = status === "stale";
  const lastKnownStatus = lastKnownServiceStatus(component, staleReading || unconfirmed, unconfirmed);
  const sampledAge = staleReading || unconfirmed ? formatAge(component.sampledAt, source.fetchedAt) : undefined;
  return { staleReading, unconfirmed, lastKnownStatus, sampledAge };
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
  return component.lastObservedStatus && component.lastObservedStatus !== "stale"
    ? component.lastObservedStatus
    : fromHistory ?? (unconfirmed ? component.status as Health : undefined);
}

function renderCardRows(layout: CardLayout): string {
  const rows = layout.visibleRows.map((row, index) => renderServiceDisplayRow(row, layout, layout.contentY + index * layout.lineHeight)).join("");
  if (!layout.showIndividualHistory) return rows;
  const right = layout.x + layout.width - layout.pad;
  const historyWidth = layout.scale * 160;
  const axisY = layout.visibleRows[0]?.kind === "group" ? layout.contentY : layout.contentY - layout.scale * 23;
  const axis = svgHistoryAxis({ x: right - historyWidth, y: axisY, width: historyWidth,
    scale: layout.scale, referenceAt: layout.source.fetchedAt });
  return `${axis}${rows}`;
}

function renderContextMessage(layout: CardLayout): string {
  const { source, left, contentY, scale, services, hasParentGroups } = layout;
  if (layout.compact) return "";
  if (source.disabled) return `<text x="${left}" y="${contentY}" fill="#aab8ca" font-size="${scale * 17}">Source is disabled and not polled</text>`;
  const sourceNotice = renderFreshnessContextNotice(layout);
  if (sourceNotice) return sourceNotice;
  if (!services.length && !source.error && !hasParentGroups) return `<text x="${left}" y="${contentY}" fill="#aab8ca" font-size="${scale * 17}">No component data available</text>`;
  return "";
}

function renderFreshnessContextNotice(layout: CardLayout): string | undefined {
  if (layout.source.freshness === "unavailable") return renderUnavailableSourceNotice(layout);
  if (layout.source.freshness === "stale") return renderStaleSourceNotice(layout);
  return undefined;
}

function renderUnavailableSourceNotice(layout: CardLayout): string {
  const details = unavailableNoticeDetails(layout.source, layout.sourceStatusLabel);
  return svgSourceNotice({ x: layout.left, y: layout.headerMetrics.noticeY ?? layout.y + layout.scale * 124, width: layout.width - layout.pad * 2, scale: layout.scale,
    title: "Monitoring feed unavailable", detail: details, color: colors.stale, unavailable: true });
}

function renderStaleSourceNotice(layout: CardLayout): string {
  const details = staleNoticeDetails(layout.source, layout.sourceStatusLabel);
  return svgSourceNotice({ x: layout.left, y: layout.headerMetrics.noticeY ?? layout.y + layout.scale * 84, width: layout.width - layout.pad * 2, scale: layout.scale,
    title: "Service data is stale; health unconfirmed", detail: details, color: colors.stale });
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

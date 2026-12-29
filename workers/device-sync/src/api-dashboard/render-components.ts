/** Small, shared SVG components used by the captured API status dashboard. */
export const dashboardLayoutTokens = {
  canvas: "#0b1422",
  panel: "#142238",
  raised: "#202d40",
  rowAlternate: "#1a2d48",
  group: "#172a45",
  border: "#627d9e",
  text: "#f4f7fa",
  muted: "#b8c3cc",
  subtle: "#95a1aa",
} as const;

export const dashboardLayoutMetrics = {
  safeInset: 48,
  summaryLabelBaseline: 64,
  summaryHeadlineBaseline: 112,
  summarySourceBaseline: 144,
  summaryDetailsBaseline: 165,
  summaryHealthBaseline: 194,
  summaryHeaderHeight: 226,
  summaryHistoryHeaderHeight: 226,
  historyLegendBottomGap: 8,
} as const;

export function svgText(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[char]!);
}

export function truncateText(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, Math.max(0, max - 3))}...` : value;
}

export function svgStatusDot(cx: number, cy: number, radius: number, color: string): string {
  return `<circle cx="${cx}" cy="${cy}" r="${radius}" fill="${svgText(color)}"/>`;
}

export function svgStatusLabel(input: { dotX: number; dotY: number; radius: number; gap: number; y: number; color: string; fontSize: number; label: string }): string {
  const { dotX, dotY, radius, gap, y, color, fontSize, label } = input;
  return `<g data-status-label="source" data-dot-gap="${gap}">${svgStatusDot(dotX, dotY, radius, color)}<text x="${dotX + radius + gap}" y="${y}" fill="${svgText(color)}" font-size="${fontSize}" font-weight="700">${svgText(label)}</text></g>`;
}

export interface SvgHealthCount {
  label: string;
  count: number;
  color: string;
  showCount?: boolean;
}

/** Reusable status notice for stale readings and unavailable monitoring feeds. */
export function svgSourceNotice(input: { x: number; y: number; width: number; scale: number; title: string; detail: string; color: string; unavailable?: boolean }): string {
  const { x, y, width, scale, title, detail, color, unavailable = false } = input;
  const showDetail = unavailable || Boolean(detail);
  const height = unavailable ? 84 + (detail.split(" · ").length > 2 ? 19 : 0) : showDetail ? 66 : 48;
  const titleY = y + scale * (unavailable || showDetail ? 22 : 29);
  const detailParts = detail.split(" · ");
  const detailY = y + scale * (unavailable ? 50 : 43);
  const titleText = truncateText(title, Math.max(8, Math.floor((width - scale * 34) / (scale * 8.5))));
  const detailSvg = showDetail ? detailParts.slice(0, unavailable ? 3 : 1).map((part, index) => `<text x="${x + scale * 14}" y="${detailY + index * scale * 19}" fill="#d0dbea" font-size="${scale * 13}">${svgText(truncateText(part, Math.max(8, Math.floor((width - scale * 34) / (scale * 8.5)))))}</text>`).join("") : "";
  return `<g role="group" aria-label="${svgText(title)}"><rect x="${x}" y="${y}" width="${width}" height="${scale * height}" rx="${scale * 9}" fill="${dashboardLayoutTokens.raised}" stroke="${svgText(color)}" stroke-width="${scale}"/><rect x="${x}" y="${y}" width="${scale * 4}" height="${scale * height}" rx="${scale * 2}" fill="${svgText(color)}"/><text x="${x + scale * 14}" y="${titleY}" fill="${svgText(color)}" font-size="${scale * 15}" font-weight="700">${svgText(titleText)}</text>${detailSvg}</g>`;
}

/** Prominent, readable health counts used above the detail cards. */
export function svgHealthOverview(x: number, y: number, width: number, scale: number, items: SvgHealthCount[]): string {
  const s = (value: number) => value * scale;
  const visibleItems = items.filter((item) => item.count > 0);
  if (!visibleItems.length) return `<text x="${x}" y="${y}" fill="#c0cede" font-size="${s(17)}">No active service data</text>`;
  const gap = s(12);
  let cursor = x;
  let result = `<g role="group" aria-label="Current service health">`;
  for (const item of visibleItems) {
    const label = item.showCount === false ? item.label : `${item.count} ${item.label}`;
    const chipWidth = s(34 + label.length * 8.5);
    if (cursor + chipWidth > x + width) break;
    result += `<rect x="${cursor}" y="${y - s(23)}" width="${chipWidth}" height="${s(31)}" rx="${s(8)}" fill="${dashboardLayoutTokens.panel}" stroke="${svgText(item.color)}" stroke-width="${s(1)}"/>`;
    result += svgStatusDot(cursor + s(13), y - s(7), s(4), item.color);
    result += `<text x="${cursor + s(23)}" y="${y}" fill="${svgText(item.color)}" font-size="${s(15)}" font-weight="700">${svgText(label)}</text>`;
    cursor += chipWidth + gap;
  }
  return `${result}</g>`;
}

export function svgPanel(x: number, y: number, width: number, height: number, scale: number, accentColor: string): string {
  return `<rect x="${x}" y="${y}" width="${width}" height="${height}" rx="${18 * scale}" fill="${dashboardLayoutTokens.panel}" stroke="${dashboardLayoutTokens.border}" stroke-width="${2 * scale}"/><rect x="${x}" y="${y}" width="${7 * scale}" height="${height}" rx="${4 * scale}" fill="${svgText(accentColor)}"/>`;
}

export function svgStatusBadge(x: number, y: number, width: number, height: number, scale: number, label: string, color: string): string {
  const fontSize = Math.max(12, 20 * scale);
  const textX = x + 56 * scale;
  const maxCharacters = Math.max(6, Math.floor((width - 72 * scale) / (fontSize * 0.58)));
  const shownLabel = truncateText(label, maxCharacters);
  const baseline = y + height / 2 + fontSize * 0.35;
  return `<g role="status" aria-label="${svgText(label)}" data-health-badge="true"><rect x="${x}" y="${y}" width="${width}" height="${height}" rx="${18 * scale}" fill="${dashboardLayoutTokens.panel}" stroke="${svgText(color)}" stroke-width="${2 * scale}"/>${svgStatusDot(x + 34 * scale, y + height / 2, 9 * scale, color)}<text x="${textX}" y="${baseline}" fill="${svgText(color)}" font-family="Ribbon Sans" font-size="${fontSize}" font-weight="700">${svgText(shownLabel)}</text></g>`;
}

export function svgStatusBadgeWidth(label: string, scale: number, preferredWidth: number, availableWidth: number): number {
  const fontSize = Math.max(12, 20 * scale);
  const requiredWidth = Math.ceil(72 * scale + label.length * fontSize * 0.62);
  return Math.min(availableWidth, Math.max(preferredWidth, requiredWidth));
}

/** Compact, reusable feed-health label kept visually distinct from service status. */
export function svgFreshnessBadge(x: number, y: number, scale: number, label: string, color: string): string {
  return `${svgStatusDot(x, y - 4 * scale, 4 * scale, color)}<text x="${x + 12 * scale}" y="${y}" fill="${svgText(color)}" font-size="${Math.max(13, 16 * scale)}" font-weight="700">${svgText(label)}</text>`;
}

/** Provider identity kept visible in every source card header. */
export function svgProviderIdentity(x: number, y: number, scale: number, provider: string, hostname: string): string {
  return `<text x="${x}" y="${y}" fill="#d0dbea" font-size="${17 * scale}"><tspan fill="#f5f8fc" font-weight="700">${svgText(provider)}</tspan><tspan> | ${svgText(hostname)}</tspan></text>`;
}

function serviceStatusShare(statusLabel: string): number {
  const longStatus = ["Stale", "Unconfirmed", "Last:", "Last known:"].some((prefix) => statusLabel.startsWith(prefix));
  return longStatus ? 0.96 : 0.48;
}

function serviceHistoryLayout(history: Array<string | null> | undefined, scale: number, compact: boolean) {
  if (!history?.length) return { width: 0, labelFontSize: 0, labelReserve: 0, gap: 0 };
  const width = scale * (compact ? 88 : 174);
  const labelFontSize = Math.max(11, scale * (compact ? 10 : 12));
  const labelReserve = "24h".length * labelFontSize * 0.58 + Math.max(6, scale * 6);
  return { width, labelFontSize, labelReserve, gap: scale * 12 };
}

export function svgServiceRow(input: { x: number; y: number; right: number; scale: number; textScale?: number; name: string; status: string; color: string; statusMeta?: string; compact?: boolean; showStatus?: boolean; history?: Array<string | null> }): string {
  const { x, y, right, scale, name, status, color, statusMeta, compact = false, showStatus = false, history } = input;
  const statusLabel = status === "Operational" && !showStatus ? "" : [status, statusMeta].filter(Boolean).join(" · ");
  const textScale = input.textScale ?? scale;
  const statusCharWidth = textScale * (compact ? 7 : 9.5);
  const statusShare = serviceStatusShare(statusLabel);
  const maxStatusChars = Math.floor((right - x) * statusShare / statusCharWidth);
  const shownStatus = statusLabel ? truncateText(statusLabel, maxStatusChars) : "";
  const statusWidth = shownStatus.length * statusCharWidth;
  const historyLayout = serviceHistoryLayout(history, scale, compact);
  const maxName = Math.max(8, Math.floor((right - x - scale * 38 - statusWidth - historyLayout.width - historyLayout.labelReserve - historyLayout.gap) / (textScale * 10.5)));
  let row = svgStatusDot(x + scale * 7, y - scale * 5, scale * 5, color);
  row += `<text x="${x + scale * 22}" y="${y}" fill="${dashboardLayoutTokens.text}" font-size="${textScale * (compact ? 14 : 20)}">${svgText(truncateText(name, maxName))}</text>`;
  if (history?.length) {
    const historyX = right - (shownStatus ? statusWidth + historyLayout.gap : 0) - historyLayout.width;
    row += `<text x="${historyX - historyLayout.labelReserve}" y="${y - scale * 3}" fill="#b8c3cc" font-size="${historyLayout.labelFontSize}">24h</text>`;
    row += svgCheckHistory({ x: historyX, y: y - scale * 19, width: historyLayout.width, height: Math.max(9, scale * 14), states: history, scale, subject: name });
  }
  if (shownStatus) row += `<text x="${right}" y="${y}" text-anchor="end" fill="${svgText(color)}" font-size="${textScale * (compact ? 13 : 17)}" font-weight="700">${svgText(shownStatus)}</text>`;
  return row;
}

const historyLegendItems = [
    { label: "Operational", color: "#20c997", shape: "square" },
    { label: "Degraded", color: "#f6c453", shape: "square" },
    { label: "Down", color: "#ff647c", shape: "square" },
    { label: "Unknown", color: "#94a3b8", shape: "square" },
    { label: "No data", color: "#cbd5e1", shape: "circle" },
  ];

export function historyLegendMetrics(width: number, scale: number) {
  const fontSize = Math.max(12, scale * 14);
  const markerSize = Math.max(9, scale * 12);
  const markerTextGap = Math.max(5, scale * 6);
  const itemGap = Math.max(10, scale * 12);
  const itemWidth = (label: string) => markerSize + markerTextGap + label.length * fontSize * 0.58 + itemGap;
  const positions: Array<{ row: number; offset: number }> = [];
  let row = 0;
  let offset = 0;
  historyLegendItems.forEach((item) => {
    const nextWidth = itemWidth(item.label);
    if (width > 0 && offset > 0 && offset + nextWidth > width) {
      row += 1;
      offset = 0;
    }
    positions.push({ row, offset });
    offset += nextWidth;
  });
  const rows = row + 1;
  const lineHeight = Math.max(18, fontSize * 1.4);
  return { fontSize, markerSize, markerTextGap, itemGap, itemWidth, positions, wraps: rows > 1, rows, lineHeight, height: rows * lineHeight };
}

/** Visible, responsive key shared by Uptime Kuma history strips. */
export function svgHistoryLegend(input: { x: number; y: number; scale: number; width?: number }): string {
  const { x, y, scale, width = 0 } = input;
  const metrics = historyLegendMetrics(width, scale);
  let result = `<g role="group" aria-label="History key" data-history-legend="true" data-rows="${metrics.rows}">`;
  historyLegendItems.forEach((item, index) => {
    const placement = metrics.positions[index];
    const cursor = x + placement.offset;
    const rowY = y + placement.row * metrics.lineHeight;
    const markerY = rowY - metrics.markerSize + 2;
    result += item.shape === "circle"
      ? `<circle cx="${cursor + metrics.markerSize / 2}" cy="${markerY + metrics.markerSize / 2}" r="${metrics.markerSize / 2}" fill="${item.color}"/>`
      : `<rect x="${cursor}" y="${markerY}" width="${metrics.markerSize}" height="${metrics.markerSize}" rx="${scale * 1.5}" fill="${item.color}"/>`;
    const textX = cursor + metrics.markerSize + metrics.markerTextGap;
    result += `<text x="${textX}" y="${rowY}" fill="#c0cede" font-size="${metrics.fontSize}">${item.label}</text>`;
  });
  return `${result}</g>`;
}

export function svgGroupSummary(input: { x: number; y: number; right: number; scale: number; label: string; count: number; history?: Array<string | null>; textScale?: number; rowHeight?: number }): string {
  const { x, y, right, scale, label, count, history = [] } = input;
  const textScale = input.textScale ?? scale;
  const summaryLabel = count ? `${count} ${label}` : "";
  const historyWidth = scale * 174;
  const nowFontSize = Math.max(11, scale * 12);
  const nowTextWidth = "Now".length * nowFontSize * 0.58;
  const nowGap = Math.max(8, scale * 10);
  const historyRight = right - nowTextWidth - nowGap;
  const historyX = historyRight - historyWidth;
  const historyLabelFontSize = Math.max(11, scale * 14);
  const historyLabelGap = Math.max(6, scale * 8);
  const historyLabelWidth = "24h".length * historyLabelFontSize * 0.58;
  const historyReserve = right - historyX + historyLabelGap + historyLabelWidth;
  const summaryWidth = right - x - (history.length ? historyReserve : 0);
  const summaryFontSize = summaryLabel
    ? Math.min(textScale * 17, Math.max(12, summaryWidth / (summaryLabel.length * 0.58)))
    : textScale * 17;
  let result = summaryLabel ? `<text x="${x}" y="${y}" fill="#d0dbea" font-size="${summaryFontSize}" font-weight="700">${svgText(summaryLabel)}</text>` : "";
  if (history.length) {
    result += `<text x="${historyX - historyLabelGap}" y="${y}" text-anchor="end" fill="#c0cede" font-size="${historyLabelFontSize}">24h</text>`;
    result += svgCheckHistory({ x: historyX, y: y - scale * 14, width: historyWidth, height: Math.max(9, scale * 13), states: history, scale });
    result += `<text x="${right}" y="${y}" text-anchor="end" fill="#c0cede" font-size="${nowFontSize}">Now</text>`;
    const withData = history.filter((state) => state !== null).length;
    const noData = history.length - withData;
    const coverage = `${withData}/${history.length} windows observed · ${noData} no data`;
    const coverageWidth = Math.max(0, right - x - historyReserve);
    const coverageChars = Math.max(8, Math.floor(coverageWidth / (Math.max(10, scale * 12) * 0.58)));
    const coverageFontSize = Math.max(10, scale * 12);
    const coverageOffset = Math.max(scale * 15, summaryFontSize * 1.25);
    if (input.rowHeight === undefined || coverageOffset + coverageFontSize * 0.5 <= input.rowHeight) {
      result += `<text x="${x}" y="${y + coverageOffset}" fill="#b8c3cc" font-size="${coverageFontSize}">${svgText(truncateText(coverage, coverageChars))}</text>`;
    }
  }
  return result;
}

/** Accessible exception overflow shared by source cards at dense display sizes. */
export function svgHealthOverflow(input: { x: number; y: number; width: number; scale: number; title: string; details?: string[]; color: string; hiddenServices: number }): string {
  const { x, y, width, scale, title, details = [], color, hiddenServices } = input;
  const fontSize = Math.max(12, scale * 15);
  const detailLines: string[] = [];
  const maxCharacters = Math.max(20, Math.floor((width - scale * 22) / (fontSize * 0.58)));
  for (const detail of details) {
    const prior = detailLines.at(-1);
    if (prior && prior.length + detail.length + 3 <= maxCharacters) detailLines[detailLines.length - 1] = `${prior} · ${detail}`;
    else detailLines.push(detail);
  }
  const lines = [title, ...detailLines];
  const lineHeight = Math.max(15, fontSize * 1.16);
  const height = scale * 12 + lineHeight * lines.length;
  const ariaLabel = [title, ...details].join(": ");
  const text = lines.map((line, index) => `<text x="${x + scale * 10}" y="${y + scale * 10 + fontSize + index * lineHeight}" fill="${svgText(color)}" font-size="${fontSize}" font-weight="${index === 0 ? "700" : "600"}">${svgText(line)}</text>`).join("");
  return `<g role="status" aria-label="${svgText(ariaLabel)}" data-health-overflow="true" data-hidden-services="${hiddenServices}"><rect x="${x}" y="${y}" width="${width}" height="${height}" rx="${Math.max(4, scale * 7)}" fill="${dashboardLayoutTokens.raised}" stroke="${svgText(color)}" stroke-width="${Math.max(1, scale)}"/>${text}</g>`;
}

export interface SvgDashboardEvent {
  kind: "Incident" | "Maintenance";
  name: string;
  status: string;
  impact?: string;
  color: string;
  updatedAt?: string | null;
  scheduledFor?: string | null;
  referenceAt?: string | null;
}

export interface SvgMaintenanceAgendaEvent {
  name: string;
  status: string;
  impact?: string;
  color: string;
  scheduledFor?: string | null;
  scheduledUntil?: string | null;
  referenceAt?: string | null;
  updatedAt?: string | null;
  sources: string[];
  affected: string[];
}

/** Shared sizing rules used by both dashboard layout and agenda rendering. */
export function maintenanceAgendaMetrics(width: number, scale: number, eventCount: number, hiddenCount = 0) {
  const s = (value: number) => value * scale;
  const innerWidth = Math.max(0, width - s(24));
  const columnGap = s(16);
  const minimumCardWidth = Math.max(320, s(520));
  const columns = eventCount > 1 && innerWidth >= minimumCardWidth * 2 + columnGap ? 2 : 1;
  const rows = Math.ceil(eventCount / columns);
  const cardHeight = s(138);
  const rowGap = s(12);
  const headerHeight = s(42);
  const overflowHeight = hiddenCount ? s(25) : 0;
  const paddingBottom = s(12);
  const height = eventCount
    ? headerHeight + rows * cardHeight + Math.max(0, rows - 1) * rowGap + overflowHeight + paddingBottom
    : 0;
  return { columns, rows, cardHeight, rowGap, columnGap, headerHeight, height, innerWidth, minimumCardWidth };
}

function eventClock(value: string | null | undefined, includeDate = false): string | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return undefined;
  return includeDate ? `${date.toISOString().slice(0, 10)} ${date.toISOString().slice(11, 16)} UTC` : `${date.toISOString().slice(11, 16)} UTC`;
}

function relativeTime(value: string | null | undefined, reference: string | null | undefined): string | undefined {
  if (!value || !reference) return undefined;
  const target = Date.parse(value);
  const now = Date.parse(reference);
  if (!Number.isFinite(target) || !Number.isFinite(now)) return undefined;
  const delta = target - now;
  const absMinutes = Math.max(1, Math.round(Math.abs(delta) / 60_000));
  const hours = Math.round(absMinutes / 60);
  const days = Math.round(absMinutes / (24 * 60));
  const duration = absMinutes < 60 ? `${absMinutes} ${absMinutes === 1 ? "minute" : "minutes"}`
    : absMinutes < 24 * 60 ? `${hours} ${hours === 1 ? "hour" : "hours"}`
      : `${days} ${days === 1 ? "day" : "days"}`;
  return delta >= 0 ? `in ${duration}` : `started ${duration} ago`;
}

function formatEventStatus(value: string): string {
  return value.replace(/_/g, " ").toUpperCase();
}

function formatEventScope(label: string, names: string[]): string {
  if (!names.length) return `${label}: Not specified`;
  return `${label}: ${names.join(", ")}`;
}

/** Expanded, shared agenda card for upcoming and active maintenance. */
export function svgMaintenanceAgenda(input: { x: number; y: number; width: number; height: number; scale: number; events: SvgMaintenanceAgendaEvent[]; hiddenCount?: number }): string {
  const { x, y, width, height, scale, events, hiddenCount = 0 } = input;
  if (!events.length || width <= 0 || height <= 0) return "";
  const s = (value: number) => value * scale;
  const totalCount = events.length + hiddenCount;
  const headerBaseline = y + s(31);
  const title = `Scheduled maintenance · ${totalCount} ${totalCount === 1 ? "event" : "events"}`;
  const metrics = maintenanceAgendaMetrics(width, scale, events.length, hiddenCount);
  const innerX = x + s(12);
  const cardWidth = (metrics.innerWidth - (metrics.columns - 1) * metrics.columnGap) / metrics.columns;
  let result = `<g role="group" aria-label="${svgText(title)}" data-columns="${metrics.columns}"><rect x="${x}" y="${y}" width="${width}" height="${height}" rx="${s(14)}" fill="${dashboardLayoutTokens.panel}" stroke="#9a84c7" stroke-width="${s(2)}"/><rect x="${x}" y="${y}" width="${s(7)}" height="${height}" rx="${s(4)}" fill="#a78bfa"/><text x="${x + s(20)}" y="${headerBaseline}" fill="#e3d8ff" font-size="${s(24)}" font-weight="700">${svgText(title)}</text>`;
  events.forEach((event, index) => {
    const column = index % metrics.columns;
    const row = Math.floor(index / metrics.columns);
    const cardX = innerX + column * (cardWidth + metrics.columnGap);
    const rowTop = y + metrics.headerHeight + row * (metrics.cardHeight + metrics.rowGap);
    const textX = cardX + s(18);
    const contentWidth = cardWidth - s(36);
    const maxChars = (fontSize: number) => Math.max(8, Math.floor(contentWidth / (fontSize * s(0.54))));
    result += `<g role="group" aria-label="Maintenance event ${index + 1}" data-maintenance-card="${index}" data-row="${row}" data-column="${column}"><rect x="${cardX}" y="${rowTop}" width="${cardWidth}" height="${metrics.cardHeight}" rx="${s(10)}" fill="${dashboardLayoutTokens.raised}" stroke="${dashboardLayoutTokens.border}" stroke-width="${s(1)}"/>`;
    result += `<rect x="${cardX}" y="${rowTop}" width="${s(5)}" height="${metrics.cardHeight}" rx="${s(2)}" fill="${svgText(event.color)}"/>`;
    result += `<text x="${textX}" y="${rowTop + s(26)}" fill="#f4f7fb" font-size="${s(26)}" font-weight="700">${svgText(truncateText(event.name, maxChars(26)))}</text>`;
    const alreadyStarted = /active|in.?progress|ongoing|started/i.test(event.status);
    const startsInFuture = Date.parse(event.scheduledFor ?? "") > Date.parse(event.referenceAt ?? "");
    const relativeStart = alreadyStarted && startsInFuture ? undefined : relativeTime(event.scheduledFor, event.referenceAt);
    const stateParts = [formatEventStatus(event.status), relativeStart, event.impact && event.impact !== "unknown" ? `Impact: ${event.impact}` : undefined].filter(Boolean);
    result += `<text x="${textX}" y="${rowTop + s(51)}" fill="${svgText(event.color)}" font-size="${s(20)}" font-weight="700">${svgText(truncateText(stateParts.join(" · "), maxChars(20)))}</text>`;
    const schedule = [event.scheduledFor ? `Starts ${eventClock(event.scheduledFor, true)}` : undefined, event.scheduledUntil ? `Ends ${eventClock(event.scheduledUntil, true)}` : undefined].filter(Boolean).join(" · ") || "Schedule time not provided";
    result += `<text x="${textX}" y="${rowTop + s(76)}" fill="#d0dbea" font-size="${s(19)}">${svgText(truncateText(schedule, maxChars(19)))}</text>`;
    const scope = `${formatEventScope("Sources", event.sources)} · ${formatEventScope("Affected", event.affected)}`;
    result += `<text x="${textX}" y="${rowTop + s(101)}" fill="#d0dbea" font-size="${s(19)}">${svgText(truncateText(scope, maxChars(19)))}</text>`;
    if (event.updatedAt) result += `<text x="${textX}" y="${rowTop + s(126)}" fill="#9eacc0" font-size="${s(17)}">${svgText(`Updated ${eventClock(event.updatedAt) ?? "time unavailable"}`)}</text>`;
    result += `</g>`;
  });
  if (hiddenCount) {
    const hiddenY = y + metrics.headerHeight + metrics.rows * (metrics.cardHeight + metrics.rowGap) - metrics.rowGap + s(18);
    result += `<text x="${x + s(20)}" y="${hiddenY}" fill="#d0dbea" font-size="${s(17)}">+ ${hiddenCount} more maintenance ${hiddenCount === 1 ? "event" : "events"}</text>`;
  }
  return `${result}</g>`;
}

/** Shared, high-contrast event panel for active incidents and scheduled work. */
export function svgEventPanel(input: { x: number; y: number; width: number; height: number; scale: number; events: SvgDashboardEvent[]; hiddenCount?: number }): string {
  const { x, y, width, height, scale, events, hiddenCount = 0 } = input;
  if (!events.length || width <= 0 || height <= 0) return "";
  const s = (value: number) => value * scale;
  let result = `<rect x="${x}" y="${y}" width="${width}" height="${height}" rx="${s(10)}" fill="${dashboardLayoutTokens.raised}"/>`;
  events.forEach((event, index) => {
    const rowY = y + s(7 + index * 54);
    const titleBaseline = rowY + s(19);
    const metaBaseline = rowY + s(42);
    const title = `${event.kind.toUpperCase()} · ${event.name}`;
    const relativeStart = relativeTime(event.scheduledFor, event.referenceAt);
    const meta = event.kind === "Maintenance"
      ? [event.status.replace(/_/g, " "), relativeStart, event.scheduledFor ? `Starts ${eventClock(event.scheduledFor, true)}` : undefined, event.updatedAt ? `Updated ${eventClock(event.updatedAt)}` : undefined].filter(Boolean).join(" · ")
      : [event.status.replace(/_/g, " "), event.impact ? `${event.impact} impact` : undefined, event.updatedAt ? `Updated ${eventClock(event.updatedAt)}` : undefined].filter(Boolean).join(" · ");
    const isLast = index === events.length - 1;
    const suffix = isLast && hiddenCount ? ` · +${hiddenCount} more active events` : "";
    const maxChars = Math.max(8, Math.floor((width - s(42)) / s(11)));
    result += `<rect x="${x}" y="${rowY}" width="${s(5)}" height="${s(44)}" rx="${s(2)}" fill="${svgText(event.color)}"/>`;
    result += `<text x="${x + s(16)}" y="${titleBaseline}" fill="#f4f7fb" font-size="${s(20)}" font-weight="700">${svgText(truncateText(title, maxChars))}</text>`;
    result += `<text x="${x + s(16)}" y="${metaBaseline}" fill="${svgText(event.color)}" font-size="${s(15)}">${svgText(truncateText(`${meta}${suffix}`, maxChars))}</text>`;
  });
  return result;
}

/** Accessible, compact 24-hour status history shared by source group summaries. */
export function svgCheckHistory(input: { x: number; y: number; width: number; height: number; states: Array<string | null>; scale?: number; subject?: string }): string {
  const { x, y, width, height, states, scale = 1, subject } = input;
  const palette: Record<string, string> = { operational: "#20c997", degraded: "#f6c453", down: "#ff647c", maintenance: "#a78bfa", pending: "#60a5fa", unknown: "#94a3b8", stale: "#fb923c" };
  if (!states.length) return "";
  const gap = scale * 2;
  const cellWidth = (width - gap * (states.length - 1)) / states.length;
  const labels: Record<string, string> = { operational: "Operational", degraded: "Degraded", down: "Down", maintenance: "Maintenance", pending: "Pending", unknown: "Unknown", stale: "Stale" };
  const hoursPerWindow = 24 / states.length;
  const windowSize = hoursPerWindow === 2 ? "two" : String(Number(hoursPerWindow.toFixed(1)));
  const describe = (state: string | null, index: number) => {
    const from = Number((24 - (index + 1) * hoursPerWindow).toFixed(1));
    const to = Number((24 - index * hoursPerWindow).toFixed(1));
    return `${from}–${to} hours ago: ${state === null ? "No data" : labels[state] ?? "Unknown"}`;
  };
  const historyDescription = `24-hour history${subject ? ` for ${subject}` : ""} in ${states.length} ${windowSize}-hour windows, oldest to newest: ${states.map(describe).join("; ")}`;
  return `<g role="img" aria-label="${svgText(historyDescription)}"><title>${svgText(historyDescription)}</title>${states.map((state, index) => {
    const title = describe(state, index);
    const cellX = x + index * (cellWidth + gap);
    return state === null
      ? `<circle cx="${cellX + cellWidth / 2}" cy="${y + height / 2}" r="${Math.min(cellWidth, height) / 2}" data-state="no-data" fill="#cbd5e1"><title>${svgText(title)}</title></circle>`
      : `<rect x="${cellX}" y="${y}" width="${cellWidth}" height="${height}" rx="${scale * 2}" data-state="${svgText(state)}" fill="${palette[state] ?? palette.unknown}"><title>${svgText(title)}</title></rect>`;
  }).join("")}</g>`;
}

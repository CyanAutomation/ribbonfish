/** Small, shared SVG components used by the captured API status dashboard. */
import { sourceConfigErrors } from "./config.ts";

export const dashboardLayoutTokens = {
  canvas: "#0b1422",
  panel: "#142238",
  raised: "#202d40",
  rowAlternate: "#1a2d48",
  group: "#172a45",
  border: "#566e8c",
  text: "#f4f7fa",
  muted: "#b8c3cc",
  subtle: "#95a1aa",
} as const;

export const wallboardTypographySpacing = {
  titleToAddress: 14,
  addressToProvider: 10,
  providerToDetails: 10,
  headerToFirstRow: 10,
  compactHeaderToFirstRow: 8,
} as const;

export function svgTextInkBounds(baseline: number, fontSize: number): { top: number; bottom: number } {
  return { top: baseline - fontSize * 0.8, bottom: baseline + fontSize * 0.25 };
}

export function svgTextBaselineForGap(previousBaseline: number, previousFontSize: number, nextFontSize: number, visibleGap: number): number {
  return svgTextInkBounds(previousBaseline, previousFontSize).bottom + visibleGap + nextFontSize * 0.8;
}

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

/** Removes a redundant generic status-page prefix while keeping configured region names. */
export function shortRegionHeading(value: string): string {
  const normalized = value.trim().replace(/\s+/g, " ");
  const shortened = normalized.replace(/^(?:(?:Atlassian\s+)?Status\s*Page|Statuspage)\s*(?:[:|–—-]\s*)?/i, "").trim();
  return shortened || normalized;
}

export function svgStatusDot(cx: number, cy: number, radius: number, color: string): string {
  return `<circle cx="${cx}" cy="${cy}" r="${radius}" fill="${svgText(color)}"/>`;
}

type GlyphState = "operational" | "degraded" | "down" | "maintenance" | "pending" | "unknown" | "stale" | "unavailable" | "no-data" | "partial";

const glyphColors: Record<GlyphState, string> = {
  operational: "#20c997", degraded: "#f6c453", down: "#ff647c", maintenance: "#a78bfa",
  pending: "#60a5fa", unknown: "#94a3b8", stale: "#fb923c", unavailable: "#fb923c",
  "no-data": "#cbd5e1", partial: "#cbd5e1",
};

const glyphLabelStates: Array<[RegExp, GlyphState]> = [
  [/unavailable/, "unavailable"], [/(?:stale|delayed)/, "stale"], [/degraded/, "degraded"],
  [/(?:maintenance|maint)/, "maintenance"], [/pending/, "pending"], [/unknown/, "unknown"],
  [/down/, "down"], [/(?:operational|healthy|data fresh)/, "operational"],
];

function glyphStateFromLabel(value: string): GlyphState {
  const label = value.toLowerCase();
  return glyphLabelStates.find(([pattern]) => pattern.test(label))?.[1] ?? "unknown";
}

/** Small shape-led state glyph shared by the dashboard key, cards and events. */
export function svgHealthGlyph(cx: number, cy: number, size: number, state: GlyphState | string): string {
  const normalized = state in glyphColors ? state as GlyphState : glyphStateFromLabel(state);
  const color = glyphColors[normalized];
  const stroke = `stroke="${color}" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"`;
  const outline = (path: string) => `<path d="${path}" fill="none" ${stroke}/>`;
  let shape = "";
  switch (normalized) {
    case "operational": shape = `${outline("M8 1.5a6.5 6.5 0 1 0 0 13a6.5 6.5 0 1 0 0-13")}${outline("M4.6 8.1l2.2 2.2l4.6-4.7")}`; break;
    case "down": shape = `${outline("M8 1.5a6.5 6.5 0 1 0 0 13a6.5 6.5 0 1 0 0-13")}${outline("M5.5 5.5l5 5m0-5l-5 5")}`; break;
    case "degraded": shape = `${outline("M8 1.3L14.6 13H1.4L8 1.3Z")}${outline("M8 5v3.4") }<circle cx="8" cy="10.8" r="0.7" fill="${color}"/>`; break;
    case "maintenance": shape = outline("M13.2 2.3a4.3 4.3 0 0 0-5.6 5.6l-4.9 4.9a1.7 1.7 0 0 0 2.4 2.4L10 10.3a4.3 4.3 0 0 0 5.6-5.6l-2.5 2.5l-2.3-2.3l2.4-2.6Z"); break;
    case "pending": shape = `${outline("M8 1.5a6.5 6.5 0 1 0 0 13a6.5 6.5 0 1 0 0-13")}${outline("M8 4v4.2l3 1.8")}`; break;
    case "unknown": shape = `${outline("M8 1.5a6.5 6.5 0 1 0 0 13a6.5 6.5 0 1 0 0-13")}${outline("M5.8 5.7a2.4 2.4 0 1 1 4.1 1.7c-1.1 1-1.9 1-1.9 2.1") }<circle cx="8" cy="11.5" r="0.7" fill="${color}"/>`; break;
    case "stale": shape = `${outline("M8 1.5a6.5 6.5 0 1 0 0 13a6.5 6.5 0 1 0 0-13")}${outline("M8 4v4.1l2.6 1.6")}${outline("M2.7 13.3l10.6-10.6")}`; break;
    case "unavailable": shape = `${outline("M5 1.5h6l3.5 3.5v6L11 14.5H5L1.5 11V5L5 1.5Z")}${outline("M5.5 5.5l5 5m0-5l-5 5")}`; break;
    case "no-data": shape = outline("M1.3 1.7h13.4v12.6H1.3z"); break;
    case "partial": shape = `${outline("M1.3 1.7h13.4v12.6H1.3z")}${outline("M3 12.7L13 2.7")}`; break;
  }
  return `<g data-health-glyph="${normalized}" aria-hidden="true" transform="translate(${cx - size / 2} ${cy - size / 2}) scale(${size / 16})">${shape}</g>`;
}

export function svgStatusLabel(input: { dotX: number; dotY: number; radius: number; gap: number; y: number; color: string; fontSize: number; label: string;
  state?: string; textX?: number; textAnchor?: "start" | "end" }): string {
  const { dotX, dotY, radius, gap, y, color, fontSize, label } = input;
  const textX = input.textX ?? dotX + radius + gap;
  const anchor = input.textAnchor ? ` text-anchor="${input.textAnchor}"` : "";
  return `<g data-status-label="source" data-dot-gap="${gap}">${svgHealthGlyph(dotX, dotY, radius * 2, input.state ?? label)}<text x="${textX}" y="${y}"${anchor} fill="${svgText(color)}" font-size="${fontSize}" font-weight="700">${svgText(label)}</text></g>`;
}

export interface SvgHealthCount {
  label: string;
  count: number;
  color: string;
  showCount?: boolean;
}

/** Reusable status notice for stale readings and unavailable monitoring feeds. */
export function svgSourceNotice(input: { x: number; y: number; width: number; scale: number; title: string; detail: string | string[]; color: string; unavailable?: boolean }): string {
  const { x, y, width, scale, title, detail, color, unavailable = false } = input;
  const detailParts = Array.isArray(detail) ? detail.filter(Boolean) : detail ? [detail] : [];
  const showDetail = unavailable || detailParts.length > 0;
  const visibleDetails = detailParts.slice(0, 3);
  const height = svgSourceNoticeHeight(scale, detailParts, unavailable);
  const titleY = y + scale * (unavailable || showDetail ? 22 : 29);
  const detailY = y + scale * (unavailable || showDetail ? 48 : 43);
  const titleText = truncateText(title, Math.max(8, Math.floor((width - scale * 34) / (scale * 8.5))));
  const detailSvg = showDetail ? visibleDetails.map((part, index) => `<text x="${x + scale * 14}" y="${detailY + index * scale * 19}" fill="#d0dbea" font-size="${scale * 13}">${svgText(truncateText(part, Math.max(8, Math.floor((width - scale * 34) / (scale * 8.5)))))}</text>`).join("") : "";
  const accessibleLabel = [title, ...visibleDetails].join("; ");
  return `<g role="status" aria-label="${svgText(accessibleLabel)}"><rect x="${x}" y="${y}" width="${width}" height="${height}" rx="${scale * 9}" fill="${dashboardLayoutTokens.raised}" stroke="${svgText(color)}" stroke-width="${scale}"/><rect x="${x}" y="${y}" width="${scale * 4}" height="${height}" rx="${scale * 2}" fill="${svgText(color)}"/>${svgHealthGlyph(x + scale * 24, y + scale * 23, scale * 17, unavailable ? "unavailable" : "stale")}<text x="${x + scale * 40}" y="${titleY}" fill="${svgText(color)}" font-size="${scale * 15}" font-weight="700">${svgText(titleText)}</text>${detailSvg}</g>`;
}

/** Shared notice height keeps card row fitting aligned with the rendered notice border. */
export function svgSourceNoticeHeight(scale: number, detail: string | string[], unavailable = false): number {
  const detailParts = Array.isArray(detail) ? detail.filter(Boolean) : detail ? [detail] : [];
  const showDetail = unavailable || detailParts.length > 0;
  const height = showDetail ? 50 + Math.min(3, detailParts.length) * 19 : 48;
  return scale * height;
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
    result += svgHealthGlyph(cursor + s(13), y - s(7), s(13), label);
    result += `<text x="${cursor + s(23)}" y="${y}" fill="${svgText(item.color)}" font-size="${s(15)}" font-weight="700">${svgText(label)}</text>`;
    cursor += chipWidth + gap;
  }
  return `${result}</g>`;
}

export function svgPanel(x: number, y: number, width: number, height: number, scale: number, accentColor: string): string {
  return `<rect x="${x}" y="${y}" width="${width}" height="${height}" rx="${18 * scale}" fill="${dashboardLayoutTokens.panel}" stroke="${dashboardLayoutTokens.border}" stroke-width="${2 * scale}"/><rect x="${x}" y="${y}" width="${7 * scale}" height="${height}" rx="${4 * scale}" fill="${svgText(accentColor)}"/>`;
}

export function svgStatusBadge(x: number, y: number, width: number, height: number, scale: number, label: string, color: string): string {
  const fontSize = Math.max(13, 22 * scale);
  const iconSize = Math.max(14, 20 * scale);
  const textX = x + 60 * scale;
  const maxCharacters = Math.max(6, Math.floor((width - 78 * scale) / (fontSize * 0.58)));
  const shownLabel = truncateText(label, maxCharacters);
  const baseline = y + height / 2 + fontSize * 0.35;
  return `<g role="status" aria-label="${svgText(label)}" data-health-badge="true"><rect x="${x}" y="${y}" width="${width}" height="${height}" rx="${18 * scale}" fill="${dashboardLayoutTokens.panel}" stroke="${svgText(color)}" stroke-width="${2 * scale}"/>${svgHealthGlyph(x + 34 * scale, y + height / 2, iconSize, label)}<text x="${textX}" y="${baseline}" fill="${svgText(color)}" font-family="Ribbon Sans" font-size="${fontSize}" font-weight="700">${svgText(shownLabel)}</text></g>`;
}

export function svgStatusBadgeWidth(label: string, scale: number, preferredWidth: number, availableWidth: number): number {
  const fontSize = Math.max(13, 22 * scale);
  const requiredWidth = Math.ceil(84 * scale + label.length * fontSize * 0.62);
  return Math.min(availableWidth, Math.max(preferredWidth, requiredWidth));
}

/** Compact, reusable feed-health label kept visually distinct from service status. */
export function svgFreshnessBadge(x: number, y: number, scale: number, label: string, color: string): string {
  return `${svgHealthGlyph(x, y - 4 * scale, 13 * scale, label)}<text x="${x + 12 * scale}" y="${y}" fill="${svgText(color)}" font-size="${Math.max(13, 16 * scale)}" font-weight="700">${svgText(label)}</text>`;
}

/** Provider identity kept visible in every source card header. */
export function svgProviderIdentity(x: number, y: number, scale: number, provider: string, hostname: string): string {
  return `<text x="${x}" y="${y}" fill="#d0dbea" font-size="${17 * scale}"><tspan fill="#f5f8fc" font-weight="700">${svgText(provider)}</tspan><tspan> | ${svgText(hostname)}</tspan></text>`;
}

/** Provider label for primary wallboard display, which keeps source hosts in metadata only. */
export function svgProviderLabel(x: number, y: number, scale: number, provider: string): string {
  return `<text data-provider-label="true" x="${x}" y="${y}" fill="#f5f8fc" font-size="${providerLabelFontSize(scale)}" font-weight="700">${svgText(provider)}</text>`;
}

export function providerLabelFontSize(scale: number): number {
  return Math.max(12, 17 * scale);
}

type PublicSourceIdentity = { provider: string; hostname?: string; slug?: string };

/** Derives only the human-facing public status page address from existing source configuration. */
export function sourcePublicAddress(source: PublicSourceIdentity): string | undefined {
  const hostname = source.hostname?.trim().toLowerCase();
  if (!hostname || hostname.length > 253) return undefined;
  const errors = sourceConfigErrors({ id: "source", provider: source.provider, display_name: "source", enabled: true, hostname, slug: source.slug });
  if (errors.provider || errors.hostname || errors.slug) return undefined;
  if (source.provider === "atlassian-statuspage") return `https://${hostname}/`;
  if (source.provider === "uptime-kuma" && source.slug && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(source.slug)) {
    return `https://${hostname}/status/${source.slug}`;
  }
  return undefined;
}

function fitSourceAddress(value: string, maxCharacters: number): string {
  if (value.length <= maxCharacters) return value;
  if (maxCharacters < 12) return truncateText(value, maxCharacters);
  const available = maxCharacters - 3;
  const head = Math.ceil(available * 0.62);
  return `${value.slice(0, head)}...${value.slice(value.length - (available - head))}`;
}

export function sourceAddressFontSize(scale: number, compact = false): number {
  return compact ? Math.max(11, scale * 14) : Math.max(12, scale * 16);
}

/** Shared muted public source address used by cards and comparison columns. */
export function svgSourceAddress(input: { x: number; y: number; width: number; scale: number; source: PublicSourceIdentity; compact?: boolean; align?: "start" | "end" }): string {
  const address = sourcePublicAddress(input.source);
  if (!address) return "";
  const fontSize = sourceAddressFontSize(input.scale, input.compact);
  const maxCharacters = Math.max(8, Math.floor(input.width / (fontSize * 0.58)));
  const anchor = input.align ?? "start";
  return `<text data-source-address="true" aria-label="Public source address: ${svgText(address)}" x="${input.x}" y="${input.y}" text-anchor="${anchor}" fill="#b8c3cc" font-size="${fontSize}">${svgText(fitSourceAddress(address, maxCharacters))}</text>`;
}

function serviceStatusShare(statusLabel: string): number {
  const longStatus = ["Stale", "Unconfirmed", "Last:", "Last known:"].some((prefix) => statusLabel.startsWith(prefix));
  return longStatus ? 0.96 : 0.48;
}

export type HistoryPipState = string | null | { status: string | null; observedCount: number; totalCount: number; start?: number; edgeAt?: number };

function serviceHistoryLayout(history: HistoryPipState[] | undefined, scale: number, compact: boolean) {
  if (!history?.length) return { width: 0, labelFontSize: 0, labelReserve: 0, gap: 0 };
  const width = scale * (compact ? 88 : 160);
  return { width, labelFontSize: 0, labelReserve: 0, gap: scale * 12 };
}

type ServiceRowInput = { x: number; y: number; right: number; scale: number; textScale?: number; name: string; status: string; color: string; statusMeta?: string; glyphState?: string; glyphSize?: number; staleOverlay?: "stale" | "unavailable"; ariaLabel?: string; compact?: boolean; showStatus?: boolean; history?: HistoryPipState[] };

function serviceRowStatusLayout(input: ServiceRowInput) {
  const { x, right, scale, status, statusMeta, history } = input;
  const compact = input.compact ?? false;
  const statusLabel = [input.showStatus ? status : undefined, statusMeta].filter(Boolean).join(" · ");
  if (!statusLabel) return { statusLabel, shownStatus: "", statusColumnWidth: 0 };
  const textScale = input.textScale ?? scale;
  const statusCharWidth = textScale * (compact ? 7 : 9.5);
  const statusColumnWidth = Math.min(scale * (compact ? 90 : 170), (right - x) * (history?.length ? 0.3 : serviceStatusShare(statusLabel)));
  return { statusLabel, shownStatus: truncateText(statusLabel, Math.floor(statusColumnWidth / statusCharWidth)), statusColumnWidth };
}

function serviceRowGeometry(input: ServiceRowInput, statusLabel: string, statusColumnWidth: number) {
  const { x, right, scale, history } = input;
  const compact = input.compact ?? false;
  const textScale = input.textScale ?? scale;
  const historyLayout = serviceHistoryLayout(history, scale, compact);
  const glyphSize = input.glyphSize ?? Math.max(16, scale * 22);
  const glyphX = x + scale * 2;
  const textX = glyphX + glyphSize + scale * 8;
  const historyX = right - historyLayout.width;
  const statusRight = history?.length ? historyX - historyLayout.gap : right;
  let nameRight = history?.length ? historyX - historyLayout.gap : right;
  if (statusLabel) nameRight = statusRight - statusColumnWidth - scale * 8;
  const maxName = Math.max(8, Math.floor((nameRight - textX) / (textScale * 12)));
  return { textScale, glyphSize, glyphX, glyphCenterX: glyphX + glyphSize / 2, textX, historyX, maxName, statusRight, historyLayout };
}

function serviceRowTextLayout(input: ServiceRowInput) {
  const status = serviceRowStatusLayout(input);
  const geometry = serviceRowGeometry(input, status.statusLabel, status.statusColumnWidth);
  return { ...status, ...geometry };
}

function serviceRowAccessibleLabel(input: ServiceRowInput): string {
  if (input.ariaLabel) return input.ariaLabel;
  return `${input.name}: ${input.status}${input.staleOverlay ? ", data is unconfirmed" : ""}${input.statusMeta ? `, ${input.statusMeta}` : ""}`;
}

export function svgServiceRow(input: ServiceRowInput): string {
  const { y, scale, name, status, color, history } = input;
  const { textScale, glyphSize, glyphX, glyphCenterX, textX, historyX, maxName, statusRight, historyLayout, shownStatus } = serviceRowTextLayout(input);
  const compact = input.compact ?? false;
  const accessibleLabel = serviceRowAccessibleLabel(input);
  const row = [`<g role="img" data-service-row="true" data-service-state="${svgText(input.glyphState ?? status)}" data-service-status="${svgText(shownStatus)}" aria-label="${svgText(accessibleLabel)}">`,
    svgHealthGlyph(glyphCenterX, y - scale * 7, glyphSize, input.glyphState ?? status)];
  if (input.staleOverlay) row.push(svgHealthGlyph(glyphX + glyphSize * 0.8, y - scale * 15, Math.max(9, scale * 11), input.staleOverlay));
  row.push(`<text x="${textX}" y="${y}" fill="${dashboardLayoutTokens.text}" font-size="${textScale * (compact ? 14 : 20)}">${svgText(truncateText(name, maxName))}</text>`);
  if (history?.length) row.push(svgCheckHistory({ x: historyX, y: y - scale * 19, width: historyLayout.width, height: Math.max(9, scale * 14), states: history, scale, subject: name }));
  if (shownStatus) row.push(`<text x="${statusRight}" y="${y}" text-anchor="end" fill="${svgText(color)}" font-size="${textScale * (compact ? 13 : 17)}" font-weight="700">${svgText(shownStatus)}</text>`);
  row.push("</g>");
  return row.join("");
}

const historyLegendItems: Array<{ label: string; state?: GlyphState }> = [
    { label: "History · 2h intervals · oldest → latest check" },
    { label: "Operational", state: "operational" },
    { label: "Degraded", state: "degraded" },
    { label: "Down", state: "down" },
    { label: "Maintenance", state: "maintenance" },
    { label: "Pending", state: "pending" },
    { label: "Unknown", state: "unknown" },
    { label: "Stale", state: "stale" },
    { label: "Unavailable", state: "unavailable" },
    { label: "No data", state: "no-data" },
    { label: "Partial data", state: "partial" },
  ];

export function historyLegendMetrics(width: number, scale: number) {
  const compact = scale <= 0.5;
  const fontSize = compact ? 10 : Math.max(12, scale * 14);
  const markerSize = compact ? 12 : Math.max(14, scale * 16);
  const markerTextGap = compact ? 6 : Math.max(7, scale * 8);
  const itemGap = compact ? 10 : Math.max(14, scale * 16);
  const visibleLabel = (label: string) => compact
    ? ({ "History · 2h intervals · oldest → latest check": "History · 2h · oldest → latest", Maintenance: "Maint", Unavailable: "Unavail", "Partial data": "Partial" }[label] ?? label)
    : label;
  const itemWidth = (label: string, state?: GlyphState) => (state ? markerSize + markerTextGap : 0) + visibleLabel(label).length * fontSize * 0.58 + itemGap;
  const positions: Array<{ row: number; offset: number }> = [];
  let row = 0;
  let offset = 0;
  historyLegendItems.forEach((item, index) => {
    const nextWidth = itemWidth(item.label, item.state);
    const finalPair = index === historyLegendItems.length - 2
      && offset > 0
      && offset + nextWidth + itemWidth(historyLegendItems[index + 1]!.label, historyLegendItems[index + 1]!.state) > width;
    if (width > 0 && offset > 0 && (offset + nextWidth > width || finalPair)) {
      row += 1;
      offset = 0;
    }
    positions.push({ row, offset });
    offset += nextWidth;
  });
  const rows = row + 1;
  const lineHeight = Math.max(18, fontSize * 1.4);
  return { fontSize, markerSize, markerTextGap, itemGap, itemWidth: (label: string) => itemWidth(label, "unknown"), visibleLabel, positions, wraps: rows > 1, rows, lineHeight, height: rows * lineHeight };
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
    const markerY = rowY - metrics.markerSize + 1;
    const marker = item.state ? svgHealthGlyph(cursor + metrics.markerSize / 2, markerY + metrics.markerSize / 2, metrics.markerSize, item.state) : "";
    const textX = cursor + (item.state ? metrics.markerSize + metrics.markerTextGap : 0);
    const ariaLabel = item.state ? item.label : "13 UTC-aligned 2-hour buckets; the first may begin 26 hours before the source check, the current bucket is partial; oldest at left and source check at right";
    result += `<g role="img" aria-label="${ariaLabel}">${marker}<text x="${textX}" y="${rowY}" fill="#c0cede" font-size="${metrics.fontSize}"${item.state ? "" : ' font-weight="700"'}>${metrics.visibleLabel(item.label)}</text></g>`;
  });
  return `${result}</g>`;
}

export function svgHistoryAxis(input: { x: number; y: number; width: number; scale: number; referenceAt: string }): string {
  const reference = Date.parse(input.referenceAt);
  if (!Number.isFinite(reference)) return "";
  const bucketMs = 2 * 60 * 60_000;
  const firstStart = Math.floor((reference - 24 * 60 * 60_000) / bucketMs) * bucketMs;
  const edge = new Date(reference).toISOString();
  const start = new Date(firstStart).toISOString();
  const ageHours = (reference - firstStart) / 60 / 60_000;
  const wholeHours = `${Math.floor(ageHours)}–${Math.ceil(ageHours)}`;
  const accessible = `13 UTC-aligned 2-hour buckets from ${start} through source check ${edge}; spans ${wholeHours} hours; first edge may include up to 2 hours before the 24-hour cutoff and the current bucket is partial`;
  const clock = edge.slice(11, 16);
  const label = input.scale <= 0.75 ? `2h UTC · ${clock}Z` : `13 × 2h UTC · ${clock}Z`;
  return `<text role="img" aria-label="${svgText(accessible)}" data-history-axis="13-utc-buckets" x="${input.x + input.width}" y="${input.y}" text-anchor="end" fill="#c0cede" font-size="${Math.max(9, input.scale * 12)}" font-weight="700">${label}</text>`;
}

type GroupHistoryCoverage = { withData: number; noData: number; totalCount?: number; minimum: number; maximum: number };

function historyStateObserved(state: HistoryPipState): boolean {
  return state !== null && (typeof state === "string" || state.status !== null);
}

function summarizeGroupHistory(history: HistoryPipState[]): GroupHistoryCoverage {
  const totalCount = history.find((state) => state !== null && typeof state === "object")?.totalCount;
  const observed = history.filter(historyStateObserved).map((state) => typeof state === "object" && state !== null ? state.observedCount : totalCount ?? 0);
  return {
    withData: observed.length,
    noData: history.length - observed.length,
    ...(totalCount !== undefined ? { totalCount } : {}),
    minimum: observed.length ? Math.min(...observed) : 0,
    maximum: observed.length ? Math.max(...observed) : 0,
  };
}

function compactCoverageLabel(historyLength: number, coverage: GroupHistoryCoverage): string {
  const observed = coverage.minimum === coverage.maximum ? `${coverage.minimum}` : `${coverage.minimum}–${coverage.maximum}`;
  return `${coverage.withData}/${historyLength} windows · ${observed}/${coverage.totalCount} observed`;
}

function fullCoverageLabel(historyLength: number, coverage: GroupHistoryCoverage): string {
  const monitorCoverage = coverage.totalCount === undefined || !coverage.withData ? ""
    : ` · ${coverage.minimum === coverage.maximum ? `${coverage.minimum}` : `${coverage.minimum}–${coverage.maximum}`}/${coverage.totalCount} monitors observed`;
  return `${coverage.withData}/${historyLength} windows have data${coverage.totalCount === undefined ? ` · ${coverage.noData} empty` : ""}${monitorCoverage}`;
}

function renderGroupCoverage(input: { x: number; y: number; right: number; scale: number; historyLength: number; summaryFontSize: number; historyReserve: number; rowHeight?: number; coverage: GroupHistoryCoverage }): string {
  const { x, y, right, scale, historyLength, summaryFontSize, historyReserve, coverage } = input;
  if (scale <= 0.5 && coverage.totalCount !== undefined) {
    return `<text x="${x}" y="${y}" fill="#d0dbea" font-size="${Math.max(9, scale * 20)}" font-weight="700">${svgText(compactCoverageLabel(historyLength, coverage))}</text>`;
  }
  if (scale <= 0.75 && coverage.totalCount !== undefined) {
    const fontSize = Math.max(11, scale * 15);
    const offset = Math.max(scale * 13, summaryFontSize * 1.15);
    if (input.rowHeight !== undefined && offset + fontSize * 0.5 > input.rowHeight) return "";
    return `<text x="${x}" y="${y + offset}" fill="#b8c3cc" font-size="${fontSize}">${svgText(compactCoverageLabel(historyLength, coverage))}</text>`;
  }
  const fontSize = Math.max(10, scale * 12);
  const offset = Math.max(scale * 15, summaryFontSize * 1.25);
  if (input.rowHeight !== undefined && offset + fontSize * 0.5 > input.rowHeight) return "";
  const width = Math.max(0, right - x - historyReserve);
  const characters = Math.max(8, Math.floor(width / (fontSize * 0.58)));
  return `<text x="${x}" y="${y + offset}" fill="#b8c3cc" font-size="${fontSize}">${svgText(truncateText(fullCoverageLabel(historyLength, coverage), characters))}</text>`;
}

function renderGroupHistory(input: { x: number; y: number; right: number; scale: number; history: HistoryPipState[]; historyX: number; historyWidth: number; showAxis: boolean; axisGap: number; axisFontSize: number; nowFontSize: number; summaryFontSize: number; historyReserve: number; rowHeight?: number; coverage: GroupHistoryCoverage }): string {
  const { x, y, right, scale, history, historyX, historyWidth, showAxis, axisGap, axisFontSize, nowFontSize, summaryFontSize, historyReserve, coverage } = input;
  const axis = showAxis ? `<text x="${historyX - axisGap}" y="${y}" text-anchor="end" fill="#c0cede" font-size="${axisFontSize}">UTC</text>` : "";
  const now = showAxis ? `<text x="${right}" y="${y}" text-anchor="end" fill="#c0cede" font-size="${nowFontSize}">check</text>` : "";
  const pips = svgCheckHistory({ x: historyX, y: y - scale * 14, width: historyWidth, height: Math.max(9, scale * 13), states: history, scale });
  const summary = renderGroupCoverage({ x, y, right, scale, historyLength: history.length, summaryFontSize, historyReserve, rowHeight: input.rowHeight, coverage });
  return `${axis}${pips}${now}${summary}`;
}

export function svgGroupSummary(input: { x: number; y: number; right: number; scale: number; label: string; count: number; history?: HistoryPipState[]; textScale?: number; rowHeight?: number; showAxis?: boolean; historyWidth?: number; historyX?: number }): string {
  const { x, y, right, scale, label, count, history = [] } = input;
  const textScale = input.textScale ?? scale;
  const summaryLabel = count ? `${count} ${label}` : "";
  const showAxis = input.showAxis ?? true;
  const historyWidth = input.historyWidth ?? scale * 174;
  const nowFontSize = Math.max(11, scale * 12);
  const nowTextWidth = "check".length * nowFontSize * 0.58;
  const nowGap = Math.max(8, scale * 10);
  const historyRight = right - nowTextWidth - nowGap;
  const historyX = input.historyX ?? historyRight - historyWidth;
  const historyLabelFontSize = Math.max(11, scale * 14);
  const historyLabelGap = Math.max(6, scale * 8);
  const historyLabelWidth = showAxis ? "UTC".length * historyLabelFontSize * 0.58 : 0;
  const historyReserve = right - historyX + (showAxis ? historyLabelGap + historyLabelWidth : 0);
  const summaryWidth = right - x - (history.length ? historyReserve : 0);
  const summaryFontSize = summaryLabel
    ? Math.min(textScale * 17, Math.max(12, summaryWidth / (summaryLabel.length * 0.58)))
    : textScale * 17;
  const coverage = history.length ? summarizeGroupHistory(history) : undefined;
  const summary = summaryLabel ? `<text x="${x}" y="${y}" fill="#d0dbea" font-size="${summaryFontSize}" font-weight="700">${svgText(summaryLabel)}</text>` : "";
  const historyMarkup = coverage ? renderGroupHistory({ x, y, right, scale, history, historyX, historyWidth, showAxis,
    axisGap: historyLabelGap, axisFontSize: historyLabelFontSize, nowFontSize, summaryFontSize, historyReserve, rowHeight: input.rowHeight, coverage }) : "";
  const compactCoverageOnly = scale <= 0.5 && coverage?.totalCount !== undefined;
  return compactCoverageOnly ? historyMarkup : `${summary}${historyMarkup}`;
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

function eventTimeDelta(value: string | null | undefined, reference: string | null | undefined): number | undefined {
  if (!value || !reference) return undefined;
  const target = Date.parse(value);
  const now = Date.parse(reference);
  if (!Number.isFinite(target) || !Number.isFinite(now)) return undefined;
  return target - now;
}

function relativeTime(value: string | null | undefined, reference: string | null | undefined): string | undefined {
  const delta = eventTimeDelta(value, reference);
  if (delta === undefined) return undefined;
  const absMinutes = Math.max(1, Math.round(Math.abs(delta) / 60_000));
  const hours = Math.round(absMinutes / 60);
  const days = Math.round(absMinutes / (24 * 60));
  const duration = absMinutes < 60 ? `${absMinutes} ${absMinutes === 1 ? "minute" : "minutes"}`
    : absMinutes < 24 * 60 ? `${hours} ${hours === 1 ? "hour" : "hours"}`
      : `${days} ${days === 1 ? "day" : "days"}`;
  return delta >= 0 ? `in ${duration}` : `started ${duration} ago`;
}

function conciseEventAge(value: string | null | undefined, reference: string | null | undefined): string | undefined {
  const delta = eventTimeDelta(value, reference);
  if (delta === undefined) return undefined;
  if (delta > 0) return `since ${eventClock(value) ?? "time unavailable"}`;
  const minutes = Math.floor(-delta / 60_000);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

/** Small incident cue used inside compact source headers to preserve history space. */
export function svgCompactIncidentBadge(input: { x: number; y: number; width: number; scale: number; event: SvgDashboardEvent }): string {
  const { x, y, width, scale, event } = input;
  if (event.kind !== "Incident") return "";
  const state: GlyphState = event.impact?.toLowerCase() === "critical" || event.impact?.toLowerCase() === "major" ? "down"
    : event.impact?.toLowerCase() === "minor" ? "degraded" : "unknown";
  const age = conciseEventAge(event.updatedAt, event.referenceAt);
  const shortAge = age?.replace(/ ago$/, "");
  const severity = event.impact ? `${event.impact[0]!.toUpperCase()}${event.impact.slice(1)}` : "Incident";
  const label = [severity, shortAge].filter(Boolean).join(" · ");
  const fontSize = Math.max(10, scale * 15);
  const maxChars = Math.max(4, Math.floor((width - scale * 16) / (fontSize * 0.58)));
  const ariaLabel = `Incident: ${event.name}${event.impact ? `, ${event.impact} impact` : ""}${age ? `, ${age}` : ""}`;
  return `<g role="status" aria-label="${svgText(ariaLabel)}">${svgHealthGlyph(x + scale * 7, y - scale * 5, scale * 15, state)}<text x="${x + scale * 17}" y="${y}" text-anchor="start" fill="${svgText(event.color)}" font-size="${fontSize}" font-weight="700">${svgText(truncateText(label, maxChars))}</text></g>`;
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
function eventPanelMeta(event: SvgDashboardEvent): string {
  if (event.kind !== "Maintenance") return [event.impact, conciseEventAge(event.updatedAt, event.referenceAt)].filter(Boolean).join(" · ");
  const relativeStart = relativeTime(event.scheduledFor, event.referenceAt);
  return [event.status.replace(/_/g, " "), relativeStart, event.scheduledFor ? `Starts ${eventClock(event.scheduledFor, true)}` : undefined,
    event.updatedAt ? `Updated ${eventClock(event.updatedAt)}` : undefined].filter(Boolean).join(" · ");
}

function eventPanelGlyphState(event: SvgDashboardEvent): GlyphState {
  if (event.kind === "Maintenance") return "maintenance";
  const impact = event.impact?.toLowerCase();
  if (impact === "critical" || impact === "major") return "down";
  return impact === "minor" ? "degraded" : "unknown";
}

function renderEventPanelRow(input: { event: SvgDashboardEvent; index: number; rowCount: number; hiddenCount: number; x: number; y: number; width: number; scale: number }): string {
  const { event, index, rowCount, hiddenCount, x, y, width, scale } = input;
  const s = (value: number) => value * scale;
  const rowY = y + s(7 + index * 54);
  const titleBaseline = rowY + s(19);
  const metaBaseline = rowY + s(42);
  const title = event.kind === "Incident" ? event.name : `${event.kind.toUpperCase()} · ${event.name}`;
  const meta = eventPanelMeta(event);
  const suffix = index === rowCount - 1 && hiddenCount ? ` · +${hiddenCount} more active events` : "";
  const maxChars = Math.max(8, Math.floor((width - s(42)) / s(11)));
  const accessibleName = `${event.kind}: ${event.name}${meta ? `, ${meta}` : ""}`;
  const glyph = svgHealthGlyph(x + s(12), rowY + s(22), s(17), eventPanelGlyphState(event));
  const titleText = `<text x="${x + s(28)}" y="${titleBaseline}" fill="#f4f7fb" font-size="${s(20)}" font-weight="700">${svgText(truncateText(title, maxChars))}</text>`;
  const metaText = `<text x="${x + s(28)}" y="${metaBaseline}" fill="${svgText(event.color)}" font-size="${s(15)}">${svgText(truncateText(`${meta}${suffix}`, maxChars))}</text>`;
  return `<g role="status" aria-label="${svgText(accessibleName)}">${glyph}${titleText}${metaText}</g>`;
}

export function svgEventPanel(input: { x: number; y: number; width: number; height: number; scale: number; events: SvgDashboardEvent[]; hiddenCount?: number }): string {
  const { x, y, width, height, scale, events, hiddenCount = 0 } = input;
  if (!events.length || width <= 0 || height <= 0) return "";
  const panel = `<rect x="${x}" y="${y}" width="${width}" height="${height}" rx="${scale * 10}" fill="${dashboardLayoutTokens.raised}"/>`;
  const rows = events.map((event, index) => renderEventPanelRow({ event, index, rowCount: events.length, hiddenCount, x, y, width, scale })).join("");
  return `${panel}${rows}`;
}

const historyPipPalette: Record<string, string> = { operational: "#20c997", degraded: "#f6c453", down: "#ff647c", maintenance: "#a78bfa", pending: "#60a5fa", unknown: "#94a3b8", stale: "#fb923c" };
const historyStateLabels: Record<string, string> = { operational: "Operational", degraded: "Degraded", down: "Down", maintenance: "Maintenance", pending: "Pending", unknown: "Unknown", stale: "Stale" };

function historyStateIsEmpty(state: HistoryPipState): boolean {
  return state === null || (typeof state === "object" && state.status === null);
}

function historyStateStatus(state: HistoryPipState): string {
  return typeof state === "string" ? state : state?.status ?? "unknown";
}

function historyWindowRange(index: number, hoursPerWindow: number): string {
  const from = Number((24 - (index + 1) * hoursPerWindow).toFixed(1));
  const to = Number((24 - index * hoursPerWindow).toFixed(1));
  return `${from}–${to} hours ago`;
}

function describeEmptyHistoryState(state: HistoryPipState, index: number, hoursPerWindow: number, hasBucketSummaries: boolean): string {
  const start = typeof state === "object" && state !== null && typeof state.start === "number" ? new Date(state.start).toISOString() : undefined;
  if (hasBucketSummaries) return start ? `No data in UTC bucket ${start} to ${new Date(Date.parse(start) + 2 * 60 * 60_000).toISOString()}` : "No data in UTC bucket";
  return `${historyWindowRange(index, hoursPerWindow)}: No data`;
}

function describeObservedHistoryState(state: HistoryPipState, index: number, hoursPerWindow: number): string {
  const label = historyStateLabels[historyStateStatus(state)] ?? "Unknown";
  if (typeof state === "object" && state !== null && state.observedCount < state.totalCount) {
    return `Partial data: ${state.observedCount} of ${state.totalCount} monitors observed, ${label}`;
  }
  if (typeof state === "object" && state !== null && typeof state.start === "number") {
    const start = new Date(state.start).toISOString();
    return `UTC bucket ${start} to ${new Date(state.start + 2 * 60 * 60_000).toISOString()}: ${label}`;
  }
  return `${historyWindowRange(index, hoursPerWindow)}: ${label}`;
}

function describeHistoryState(state: HistoryPipState, index: number, hoursPerWindow: number, hasBucketSummaries: boolean): string {
  return historyStateIsEmpty(state)
    ? describeEmptyHistoryState(state, index, hoursPerWindow, hasBucketSummaries)
    : describeObservedHistoryState(state, index, hoursPerWindow);
}

function renderHistoryPip(input: { state: HistoryPipState; index: number; x: number; y: number; width: number; height: number; scale: number; hoursPerWindow: number; hasBucketSummaries: boolean }): string {
  const { state, index, x, y, width, height, scale, hoursPerWindow, hasBucketSummaries } = input;
  const title = describeHistoryState(state, index, hoursPerWindow, hasBucketSummaries);
  if (historyStateIsEmpty(state)) return `<rect x="${x}" y="${y}" width="${width}" height="${height}" rx="${scale * 2}" data-state="no-data" fill="none" stroke="#cbd5e1" stroke-width="${Math.max(1, scale)}"><title>${svgText(title)}</title></rect>`;
  const status = historyStateStatus(state);
  const partial = typeof state === "object" && state !== null && state.observedCount < state.totalCount;
  const stroke = status === "unknown" ? ` stroke="#e2e8f0" stroke-width="${Math.max(1, scale)}"` : ' stroke="none" stroke-width="0"';
  const marker = partial ? `<path data-partial-marker="true" d="M ${x + Math.min(3, width / 4)} ${y + height - Math.min(2, height / 4)} L ${x + width - Math.min(3, width / 4)} ${y + Math.min(2, height / 4)}" stroke="#142238" stroke-width="${Math.max(1.5, scale * 2)}"/>` : "";
  return `<rect x="${x}" y="${y}" width="${width}" height="${height}" rx="${scale * 2}" data-state="${svgText(status)}" data-observed="true"${partial ? " data-partial=\"true\"" : ""} fill="${historyPipPalette[status] ?? historyPipPalette.unknown}"${stroke}><title>${svgText(title)}</title></rect>${marker}`;
}

/** Accessible, compact 24-hour status history shared by source group summaries. */
export function svgCheckHistory(input: { x: number; y: number; width: number; height: number; states: HistoryPipState[]; scale?: number; subject?: string }): string {
  const { x, y, width, height, states, scale = 1, subject } = input;
  if (!states.length) return "";
  const gap = scale * 2;
  const cellWidth = (width - gap * (states.length - 1)) / states.length;
  const hoursPerWindow = 24 / states.length;
  const windowSize = hoursPerWindow === 2 ? "two" : String(Number(hoursPerWindow.toFixed(1)));
  const hasBucketSummaries = states.some((state) => typeof state === "object" && state !== null);
  const describes = states.map((state, index) => describeHistoryState(state, index, hoursPerWindow, hasBucketSummaries));
  const edgeState = states.find((state) => typeof state === "object" && state !== null && typeof state.edgeAt === "number");
  const firstStart = states.find((state) => typeof state === "object" && state !== null && typeof state.start === "number");
  const edgeAt = edgeState && typeof edgeState === "object" ? new Date(edgeState.edgeAt!).toISOString() : undefined;
  const startAt = firstStart && typeof firstStart === "object" ? new Date(firstStart.start!).toISOString() : undefined;
  const historyDescription = hasBucketSummaries
    ? `${states.length} UTC-aligned 2-hour buckets${subject ? ` for ${subject}` : ""}${startAt && edgeAt ? ` from ${startAt} through source check ${edgeAt}; spans about 24–26 hours; first edge may include up to 2 hours before the 24-hour cutoff and the current bucket is partial` : "; source check edge unavailable"}. Direction: oldest to newest: ${describes.join("; ")}`
    : `${states.length} ${windowSize}-hour windows${subject ? ` for ${subject}` : ""}, oldest to newest: ${describes.join("; ")}`;
  const pips = states.map((state, index) => renderHistoryPip({ state, index, x: x + index * (cellWidth + gap), y, width: cellWidth, height, scale, hoursPerWindow, hasBucketSummaries })).join("");
  return `<g role="img" aria-label="${svgText(historyDescription)}"><title>${svgText(historyDescription)}</title>${pips}</g>`;
}

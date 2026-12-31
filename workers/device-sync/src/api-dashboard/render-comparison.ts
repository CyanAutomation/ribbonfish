import { healthLabel, type DashboardComparison, type DashboardSource, type Health } from "./model.ts";
import { dashboardColors } from "./render-health.ts";
import { dashboardLayoutTokens, shortRegionHeading, svgHealthGlyph, svgText, truncateText } from "./render-components.ts";

const cellSurface = dashboardLayoutTokens.raised;
const cellBorder = dashboardLayoutTokens.border;
const foreground = dashboardLayoutTokens.text;
const muted = dashboardLayoutTokens.muted;

function formatClock(value: string | null | undefined): string | undefined {
  if (!value || !Number.isFinite(Date.parse(value))) return undefined;
  return `${new Date(value).toISOString().slice(11, 16)} UTC`;
}

function sourceFreshness(source: DashboardSource): { label: string; color: string } {
  if (source.disabled) return { label: "Disabled", color: dashboardColors.unknown };
  if (source.freshness === "unavailable") return { label: "Feed unavailable", color: dashboardColors.stale };
  if (source.freshness === "stale") return { label: "Stale data", color: dashboardColors.stale };
  return { label: "Fresh", color: dashboardColors.operational };
}

function serviceComponent(source: DashboardSource, componentID: string) {
  return source.components.find((item) => item.id === componentID && !item.isGroup);
}

function staleCellState(component: ReturnType<typeof serviceComponent>) {
  const last = component ? ` · last: ${healthLabel[component.status] ?? healthLabel.unknown}` : "";
  return { label: `Unconfirmed${last}`, color: dashboardColors.stale, glyphState: "stale" };
}

function healthyCellState(component: NonNullable<ReturnType<typeof serviceComponent>>) {
  const status = component.status as Health;
  return { label: healthLabel[status] ?? healthLabel.unknown, color: dashboardColors[status] ?? dashboardColors.unknown, glyphState: status };
}

function cellState(source: DashboardSource, componentID: string | undefined) {
  if (!componentID) return { label: "Not mapped", color: dashboardColors.unknown, glyphState: "unknown" };
  if (source.disabled) return { label: "Disabled", color: dashboardColors.unknown, glyphState: "unknown" };
  if (source.freshness === "unavailable") return { label: "Feed unavailable", color: dashboardColors.stale, glyphState: "unavailable" };
  const component = serviceComponent(source, componentID);
  if (source.freshness === "stale") return staleCellState(component);
  if (!component) return { label: "Missing service", color: dashboardColors.unknown, glyphState: "unknown" };
  return healthyCellState(component);
}

function sourceTimestamp(source: DashboardSource): string | undefined {
  const values = [
    source.freshness === "fresh" ? source.fetchedAt : undefined,
    source.cache?.summary?.contentFetchedAt,
    source.cache?.statusPage?.contentFetchedAt,
    source.cache?.heartbeat?.contentFetchedAt,
  ].filter((value): value is string => typeof value === "string" && Number.isFinite(Date.parse(value)));
  return values.toSorted((a, b) => Date.parse(b) - Date.parse(a))[0];
}

function truncateAtWidth(value: string, width: number, fontSize: number): string {
  return truncateText(value, Math.max(8, Math.floor(width / (fontSize * 0.58))));
}

/** Render a mapped comparison matrix, or return undefined when the viewport is too dense. */
export function renderComparisonGrid(input: {
  sources: DashboardSource[];
  comparison: DashboardComparison;
  x: number;
  y: number;
  width: number;
  height: number;
  scale: number;
}): string | undefined {
  const { sources, comparison, x, y, width, height, scale } = input;
  if (sources.length < 2 || !comparison.groups.length || width <= 0 || height <= 0) return undefined;
  const mappedBySource = new Map<string, Set<string>>();
  for (const group of comparison.groups) for (const row of group.rows) {
    for (const [sourceID, componentID] of Object.entries(row.component_ids)) {
      const mapped = mappedBySource.get(sourceID) ?? new Set<string>();
      mapped.add(componentID);
      mappedBySource.set(sourceID, mapped);
    }
  }
  const extraGroups = sources.flatMap((source) => {
    const mapped = mappedBySource.get(source.id) ?? new Set<string>();
    const unmapped = source.components.filter((component) => !component.isGroup && !mapped.has(component.id))
      .toSorted((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    const byProviderGroup = new Map<string, { name: string; components: typeof unmapped }>();
    for (const component of unmapped) {
      const groupID = component.groupId ?? "ungrouped";
      const group = byProviderGroup.get(groupID) ?? { name: component.groupName || "Uncategorized services", components: [] };
      group.components.push(component);
      byProviderGroup.set(groupID, group);
    }
    return [...byProviderGroup].toSorted(([firstID, first], [secondID, second]) => first.name.localeCompare(second.name) || firstID.localeCompare(secondID))
      .map(([groupID, group]) => ({
        id: `unmapped-${source.id}-${groupID}`,
        name: `Other services · ${source.displayName} · ${group.name}`,
        rows: group.components.map((component) => ({ id: `unmapped-${source.id}-${component.id}`, label: component.name, component_ids: { [source.id]: component.id } })),
      }));
  });
  const groups = [...comparison.groups, ...extraGroups];
  const rows = groups.flatMap((group) => group.rows.map((row) => ({ group, row })));
  const groupRows = groups.length;
  const totalGridRows = rows.length + groupRows;
  const labelWidth = Math.max(190 * scale, width * 0.28);
  const sourceWidth = (width - labelWidth) / sources.length;
  const minimumSourceWidth = Math.max(126, 155 * scale);
  const headerHeight = Math.max(78 * scale, 62);
  const availablePerRow = (height - headerHeight) / Math.max(1, totalGridRows);
  const rowHeight = Math.min(160 * scale, availablePerRow, availablePerRow * 0.86);
  const minimumRowHeight = Math.max(30 * scale, 25);
  if (sourceWidth < minimumSourceWidth || rowHeight < minimumRowHeight) return undefined;

  const titleSize = Math.max(16, 19 * scale);
  const cellSize = Math.max(14, Math.min(32 * scale, rowHeight * 0.42));
  const groupSize = Math.max(14, Math.min(24 * scale, rowHeight * 0.32));
  const groupMetaSize = Math.max(12, Math.min(20 * scale, rowHeight * 0.26));
  const padX = 12 * scale;
  const top = y;
  let result = `<g role="group" aria-label="Comparison grid" data-layout="comparison">`;
  result += `<rect x="${x}" y="${top}" width="${width}" height="${headerHeight}" rx="${8 * scale}" fill="${dashboardLayoutTokens.panel}"/>`;
  result += `<text x="${x + padX}" y="${top + headerHeight * 0.68}" fill="${muted}" font-size="${titleSize}" font-weight="700">SERVICE</text>`;
  sources.forEach((source, index) => {
    const columnX = x + labelWidth + index * sourceWidth;
    const name = truncateAtWidth(shortRegionHeading(source.displayName), sourceWidth - padX * 2, titleSize);
    const freshness = sourceFreshness(source);
    const provider = source.provider === "uptime-kuma" ? "Uptime Kuma" : "Statuspage";
    const timestamp = formatClock(sourceTimestamp(source));
    const identitySize = Math.max(12, 14 * scale);
    const freshnessSize = Math.max(12, 13 * scale);
    result += `<text x="${columnX + padX}" y="${top + 22 * scale}" fill="${foreground}" font-size="${titleSize}" font-weight="700">${svgText(name)}</text>`;
    result += `<text x="${columnX + padX}" y="${top + 43 * scale}" fill="${muted}" font-size="${identitySize}">${svgText(provider)}</text>`;
    result += `<text x="${columnX + padX}" y="${top + 63 * scale}" fill="${freshness.color}" font-size="${freshnessSize}" font-weight="700">${svgText(freshness.label)}${timestamp ? ` · last success ${svgText(timestamp)}` : ""}</text>`;
  });

  let rowTop = top + headerHeight;
  let rowNumber = 0;
  const strokeWidth = Math.max(1, scale);
  groups.forEach((group) => {
    result += `<rect x="${x}" y="${rowTop}" width="${width}" height="${rowHeight}" fill="${dashboardLayoutTokens.group}"/>`;
    const groupBaseline = rowTop + rowHeight * 0.5 + groupSize * 0.35;
    result += `<text x="${x + padX}" y="${groupBaseline}" fill="${foreground}" font-size="${groupSize}" font-weight="700">${svgText(truncateAtWidth(group.name, labelWidth - padX * 2, groupSize))}</text>`;
    result += `<text x="${x + labelWidth - padX}" y="${rowTop + rowHeight * 0.5 + groupMetaSize * 0.35}" fill="${muted}" text-anchor="end" font-size="${groupMetaSize}">${group.rows.length} ${group.rows.length === 1 ? "service" : "services"}</text>`;
    result += `<path d="M ${x} ${rowTop + rowHeight} H ${x + width}" stroke="${cellBorder}" stroke-width="${strokeWidth}"/>`;
    rowTop += rowHeight;
    group.rows.forEach((row) => {
      const background = rowNumber++ % 2 === 0 ? cellSurface : dashboardLayoutTokens.rowAlternate;
      result += `<rect x="${x}" y="${rowTop}" width="${width}" height="${rowHeight}" fill="${background}"/>`;
      const cellBaseline = rowTop + rowHeight * 0.5 + cellSize * 0.35;
      result += `<text x="${x + padX}" y="${cellBaseline}" data-comparison-service-label="true" fill="${foreground}" font-size="${cellSize}">${svgText(truncateAtWidth(row.label, labelWidth - padX * 2, cellSize))}</text>`;
      sources.forEach((source, sourceIndex) => {
        const columnX = x + labelWidth + sourceIndex * sourceWidth;
        const componentID = Object.hasOwn(row.component_ids, source.id) ? row.component_ids[source.id] : undefined;
        const state = cellState(source, componentID);
        const iconSize = Math.max(16, Math.min(cellSize * 0.92, 26 * scale));
        const iconX = columnX + padX + iconSize / 2;
        const iconY = rowTop + rowHeight * 0.5;
        const cellTextX = columnX + padX + iconSize + 8 * scale;
        const cellTextWidth = sourceWidth - padX * 2 - iconSize - 8 * scale;
        const label = truncateAtWidth(state.label, cellTextWidth, cellSize);
        result += `<g data-comparison-status-glyph="${svgText(state.glyphState)}">${svgHealthGlyph(iconX, iconY, iconSize, state.glyphState)}</g>`;
        result += `<text x="${cellTextX}" y="${cellBaseline}" data-comparison-cell-status="true" fill="${state.color}" font-size="${cellSize}" font-weight="700">${svgText(label)}</text>`;
      });
      result += `<path d="M ${x} ${rowTop + rowHeight} H ${x + width}" stroke="${cellBorder}" stroke-width="${strokeWidth}"/>`;
      rowTop += rowHeight;
    });
  });
  for (let index = 0; index <= sources.length; index++) {
    const boundaryX = x + labelWidth + index * sourceWidth;
    result += `<path d="M ${boundaryX} ${top} V ${rowTop}" stroke="${cellBorder}" stroke-width="${strokeWidth}"/>`;
  }
  result += `<rect x="${x}" y="${top}" width="${width}" height="${rowTop - top}" rx="${8 * scale}" fill="none" stroke="${cellBorder}" stroke-width="${strokeWidth}"/>`;
  return `${result}</g>`;
}

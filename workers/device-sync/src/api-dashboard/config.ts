import type { DashboardComparison, DashboardComparisonGroup, DashboardComparisonRow, DashboardLayout, Provider } from "./model.ts";
import { DEFAULT_SOURCE_POLL_INTERVAL_SECONDS, SOURCE_POLL_INTERVAL_OPTIONS_SECONDS } from "./poll-policy.ts";

export type SourceConfig = {
  [key: string]: unknown;
  id: string;
  provider: Provider;
  display_name: string;
  enabled: boolean;
  hostname: string;
  slug?: string;
  poll_interval_seconds?: number;
};

export type ApiDashboardConfig = {
  sources: SourceConfig[];
  width: number;
  height: number;
  layout: DashboardLayout;
  comparison?: DashboardComparison;
};
export type SourceFieldName = "id" | "provider" | "display_name" | "enabled" | "hostname" | "slug" | "poll_interval_seconds";
export type SourceFieldErrors = Partial<Record<SourceFieldName, string>>;

const MAX_API_DASHBOARD_SOURCES = 30;
const MAX_COMPARISON_GROUPS = 20;
const MAX_COMPARISON_ROWS = 500;
const MAX_COMPARISON_LABEL_LENGTH = 100;

function comparisonText(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > MAX_COMPARISON_LABEL_LENGTH || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error(`${label} must be 1 to ${MAX_COMPARISON_LABEL_LENGTH} characters on one line.`);
  }
  return value.trim();
}

function comparisonID(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,62}$/.test(value)) {
    throw new Error(`${label} must use 1 to 63 letters, numbers, dots, underscores or hyphens.`);
  }
  return value;
}

type ComparisonParseState = {
  sourceIDs: Set<string>;
  groupIDs: Set<string>;
  rowIDs: Set<string>;
  componentIDs: Set<string>;
  rowCount: number;
};

function comparisonRowObject(rawRow: unknown, groupIndex: number, rowIndex: number): Record<string, unknown> {
  if (!rawRow || typeof rawRow !== "object" || Array.isArray(rawRow)) throw new Error(`Comparison row ${groupIndex + 1}.${rowIndex + 1} must be an object.`);
  return rawRow as Record<string, unknown>;
}

function parseComponentMapping(sourceID: string, value: unknown, rowID: string, state: ComparisonParseState): string {
  if (!state.sourceIDs.has(sourceID)) throw new Error(`Comparison row ${rowID} maps unknown source ${sourceID}.`);
  if (typeof value !== "string" || !value.trim() || value.length > 128 || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error(`Comparison row ${rowID} component ID for ${sourceID} must be 1 to 128 characters on one line.`);
  }
  const key = `${sourceID}\u0000${value}`;
  if (state.componentIDs.has(key)) throw new Error(`Component ${value} from source ${sourceID} is mapped more than once.`);
  state.componentIDs.add(key);
  return value;
}

function parseComponentMappings(value: unknown, rowID: string, state: ComparisonParseState): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Comparison row ${rowID} component_ids must map source IDs to component IDs.`);
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0) throw new Error(`Comparison row ${rowID} component_ids must include at least one source mapping.`);
  return Object.fromEntries(entries.map(([sourceID, componentID]) => [sourceID, parseComponentMapping(sourceID, componentID, rowID, state)]));
}

function parseComparisonRow(rawRow: unknown, groupIndex: number, rowIndex: number, state: ComparisonParseState): DashboardComparisonRow {
  const row = comparisonRowObject(rawRow, groupIndex, rowIndex);
  const rowID = comparisonID(row.id, `Comparison row ${groupIndex + 1}.${rowIndex + 1} ID`);
  if (state.rowIDs.has(rowID)) throw new Error(`Comparison row ID ${rowID} must be unique.`);
  state.rowIDs.add(rowID);
  return {
    id: rowID,
    label: comparisonText(row.label, `Comparison row ${rowID} label`),
    component_ids: parseComponentMappings(row.component_ids, rowID, state),
  };
}

function parseComparisonGroup(rawGroup: unknown, groupIndex: number, state: ComparisonParseState): DashboardComparisonGroup {
  if (!rawGroup || typeof rawGroup !== "object" || Array.isArray(rawGroup)) throw new Error(`Comparison group ${groupIndex + 1} must be an object.`);
  const group = rawGroup as Record<string, unknown>;
  const id = comparisonID(group.id, `Comparison group ${groupIndex + 1} ID`);
  if (state.groupIDs.has(id)) throw new Error(`Comparison group ID ${id} must be unique.`);
  state.groupIDs.add(id);
  const name = comparisonText(group.name, `Comparison group ${id} name`);
  if (!Array.isArray(group.rows) || group.rows.length < 1) throw new Error(`Comparison group ${id} must contain at least one service row.`);
  state.rowCount += group.rows.length;
  if (state.rowCount > MAX_COMPARISON_ROWS) throw new Error(`Comparison supports at most ${MAX_COMPARISON_ROWS} service rows.`);
  const rows = group.rows.map((rawRow, rowIndex) => parseComparisonRow(rawRow, groupIndex, rowIndex, state));
  return { id, name, rows };
}

function parseComparison(value: unknown, sourceIDs: Set<string>): DashboardComparison {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Comparison layout requires a comparison object.");
  const groups = (value as Record<string, unknown>).groups;
  if (!Array.isArray(groups) || groups.length < 1 || groups.length > MAX_COMPARISON_GROUPS) {
    throw new Error(`Comparison must have between 1 and ${MAX_COMPARISON_GROUPS} groups.`);
  }
  const state: ComparisonParseState = { sourceIDs, groupIDs: new Set(), rowIDs: new Set(), componentIDs: new Set(), rowCount: 0 };
  return { groups: groups.map((group, index) => parseComparisonGroup(group, index, state)) };
}

function parseSources(value: unknown): SourceConfig[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_API_DASHBOARD_SOURCES) {
    throw new Error("Dashboard must have between 1 and 30 sources.");
  }
  const sources = value.map((item, index) => {
    const errors = sourceConfigErrors(item);
    const first = Object.values(errors)[0];
    if (first) throw new Error(`Source ${index + 1}: ${first}`);
    const row = item as Record<string, unknown>;
    return { ...row, id: row.id as string, provider: row.provider as Provider, display_name: row.display_name as string,
      hostname: row.hostname as string, enabled: row.enabled as boolean,
      poll_interval_seconds: row.poll_interval_seconds === undefined ? DEFAULT_SOURCE_POLL_INTERVAL_SECONDS : row.poll_interval_seconds as number,
      ...(typeof row.slug === "string" ? { slug: row.slug } : {}) };
  });
  if (new Set(sources.map((source) => source.id)).size !== sources.length) throw new Error("Dashboard source IDs must be unique.");
  return sources;
}

function parseLayout(value: unknown): DashboardLayout {
  if (value !== undefined && value !== "cards" && value !== "comparison") throw new Error("Dashboard layout must be cards or comparison.");
  return value === "comparison" ? "comparison" : "cards";
}

function validViewportSize(width: unknown, height: unknown): boolean {
  const validDimension = (value: unknown, minimum: number, maximum: number) => Number.isSafeInteger(value) && Number(value) >= minimum && Number(value) <= maximum;
  return validDimension(width, 640, 3840) && validDimension(height, 360, 2160) && Number(width) * Number(height) <= 3840 * 2160;
}

function parseViewport(input: Record<string, unknown>): { width: number; height: number } {
  const width = input.width ?? 1920;
  const height = input.height ?? 1080;
  if (!validViewportSize(width, height)) throw new Error("Dashboard resolution is outside the supported range.");
  return { width: Number(width), height: Number(height) };
}

/** Shared source validation used by the management editor and Worker API. */
export function sourceConfigErrors(value: unknown): SourceFieldErrors {
  const errors: SourceFieldErrors = {};
  const row = value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const hostname = typeof row.hostname === "string" ? row.hostname : "";
  if (typeof row.id !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,62}$/.test(row.id)) errors.id = "Use 1 to 63 letters, numbers, dots, underscores or hyphens.";
  if (row.provider !== "uptime-kuma" && row.provider !== "atlassian-statuspage") errors.provider = "Choose a supported API provider.";
  if (typeof row.display_name !== "string" || !row.display_name.trim() || row.display_name.length > 100 || /[\u0000-\u001f\u007f]/.test(row.display_name)) errors.display_name = "Enter a display name from 1 to 100 characters.";
  if (typeof row.hostname !== "string" || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(hostname) || /^(?:\d{1,3}\.){3}\d{1,3}$/.test(hostname) || ["localhost", ".localhost", ".local", ".internal", ".test", ".invalid", ".onion", ".arpa"].some((suffix) => suffix.startsWith(".") ? hostname.endsWith(suffix) : hostname === suffix)) {
    errors.hostname = "Enter a public DNS hostname without a URL or path.";
  }
  if (typeof row.enabled !== "boolean") errors.enabled = "Choose whether this source is enabled.";
  if (row.provider === "uptime-kuma" && (typeof row.slug !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(row.slug))) errors.slug = "Enter the status-page slug using letters, numbers, underscores or hyphens.";
  if (row.poll_interval_seconds !== undefined && !SOURCE_POLL_INTERVAL_OPTIONS_SECONDS.includes(row.poll_interval_seconds as 60 | 300)) errors.poll_interval_seconds = "Choose a source polling interval of 60 or 300 seconds.";
  return errors;
}

export function parseApiDashboardConfig(value: unknown): ApiDashboardConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Dashboard configuration must be an object.");
  const input = value as Record<string, unknown>;
  const sources = parseSources(input.sources);
  const layout = parseLayout(input.layout);
  const comparison = input.comparison === undefined || input.comparison === null
    ? undefined
    : parseComparison(input.comparison, new Set(sources.map((source) => source.id)));
  if (layout === "comparison" && !comparison) throw new Error("Comparison layout requires explicit service mapping groups.");
  const { width, height } = parseViewport(input);
  return { sources, width, height, layout, ...(comparison ? { comparison } : {}) };
}

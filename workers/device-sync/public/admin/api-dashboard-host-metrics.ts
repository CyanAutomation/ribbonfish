import type { ApiHostRequestStats } from "../../src/api-dashboard/model.ts";
import { metricCard, node } from "./ui-primitives.ts";

/** Render bounded request-pressure summaries for each upstream hostname. */
export function createApiDashboardHostMetrics(
  stats: ApiHostRequestStats[],
  ownerDocument: Document = document,
): HTMLElement | null {
  if (!stats.length) return null;
  const section = node("section", undefined, "api-dashboard-host-metrics", ownerDocument);
  section.append(node("h4", "Per-host request pressure", undefined, ownerDocument));
  const grid = node("div", undefined, "api-dashboard-efficiency__grid", ownerDocument);
  for (const host of stats) {
    const details = [
      `${host.cacheHitCount} worker cache hits`,
      `${host.peakConcurrency} max in flight`,
      `${host.queuedRequestCount} queued`,
      `${host.queueWaitMs} ms limiter wait`,
      `${host.cooldownSkippedRequestCount} cooldown skips`,
    ].join(" · ");
    grid.append(metricCard(host.host, `${host.requestCount} requests`, details, ownerDocument));
  }
  section.append(grid);
  return section;
}

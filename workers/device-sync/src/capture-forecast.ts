export const CLOUDFLARE_FREE_BROWSER_DAILY_LIMIT_MS = 600_000;
const SECONDS_PER_DAY = 24 * 60 * 60;

export interface CaptureForecastTarget {
  capture_id: string;
  display_label: string;
  capture_interval_seconds: number;
  active_in_playlist: boolean;
  schedule_reviewed: boolean;
  average_browser_ms: number | null;
  browser_ms_samples: number;
  /** Historical Browser Run time totals within the sample window, grouped by source. */
  browser_ms_source_totals?: {
    response_header?: number;
    reserve?: number;
    unknown?: number;
  };
}

export interface CaptureForecastSourceProjection {
  response_header: number | null;
  reserve: number | null;
  unknown: number | null;
}

export type CaptureRuntimeSource = "site-history" | "fleet-history" | "unavailable";

export interface CaptureSiteForecast {
  capture_id: string;
  display_label: string;
  interval_seconds: number | null;
  captures_per_day: number | null;
  average_browser_ms: number | null;
  browser_ms_samples: number;
  runtime_source: CaptureRuntimeSource;
  estimated_browser_ms_per_day: number | null;
  estimated_browser_ms_per_day_by_source: CaptureForecastSourceProjection;
}

export interface DailyCaptureForecast {
  free_plan_limit_ms: number;
  worker_budget_ms: number;
  total_estimated_ms: number | null;
  known_estimated_ms: number;
  estimated_browser_ms_per_day_by_source: CaptureForecastSourceProjection | null;
  is_complete: boolean;
  sites: CaptureSiteForecast[];
}

export interface DailyCaptureForecastOptions {
  freePlanLimitMs?: number;
  workerBudgetMs?: number;
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function validRuntime(target: CaptureForecastTarget) {
  return target.browser_ms_samples > 0 && isFiniteNonNegative(target.average_browser_ms);
}

function sourceTotals(target: CaptureForecastTarget) {
  const samples = target.browser_ms_samples;
  const supplied = target.browser_ms_source_totals;
  if (supplied && samples > 0) {
    const safeValue = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
    return {
      response_header: safeValue(supplied.response_header),
      reserve: safeValue(supplied.reserve),
      unknown: safeValue(supplied.unknown),
    };
  }
  return {
    response_header: 0,
    reserve: 0,
    // Older callers only provide the blended average; preserve that estimate while
    // labeling its source honestly as unknown.
    unknown: validRuntime(target) ? (target.average_browser_ms ?? 0) * samples : 0,
  };
}

function addSourceTotals(
  left: { response_header: number; reserve: number; unknown: number },
  right: { response_header: number; reserve: number; unknown: number },
) {
  return {
    response_header: left.response_header + right.response_header,
    reserve: left.reserve + right.reserve,
    unknown: left.unknown + right.unknown,
  };
}

function dailySourceProjection(
  totals: { response_header: number; reserve: number; unknown: number },
  sampleCount: number,
  capturesPerDay: number | null,
): CaptureForecastSourceProjection {
  if (sampleCount <= 0 || capturesPerDay === null) {
    return { response_header: null, reserve: null, unknown: null };
  }
  return {
    response_header: totals.response_header / sampleCount * capturesPerDay,
    reserve: totals.reserve / sampleCount * capturesPerDay,
    unknown: totals.unknown / sampleCount * capturesPerDay,
  };
}

export function calculateDailyCaptureForecast(
  targets: CaptureForecastTarget[],
  intervalOverrides: ReadonlyMap<string, number> = new Map(),
  options: DailyCaptureForecastOptions = {},
): DailyCaptureForecast {
  const eligible = targets.filter((target) => target.active_in_playlist && target.schedule_reviewed);
  const sampled = eligible.filter(validRuntime);
  const sampleWeight = sampled.reduce((total, target) => total + target.browser_ms_samples, 0);
  const fleetSourceTotals = sampled.reduce((totals, target) => addSourceTotals(totals, sourceTotals(target)), {
    response_header: 0, reserve: 0, unknown: 0,
  });
  const fleetAverage = sampleWeight > 0
    ? sampled.reduce((total, target) => total + (target.average_browser_ms ?? 0) * target.browser_ms_samples, 0) / sampleWeight
    : null;

  let knownEstimatedMs = 0;
  let isComplete = eligible.length > 0;
  let sourceEstimatedMs = { response_header: 0, reserve: 0, unknown: 0 };
  const sites = eligible.map((target): CaptureSiteForecast => {
    const override = intervalOverrides.get(target.capture_id);
    const interval = Number.isSafeInteger(override) && Number(override) > 0
      ? Number(override) : target.capture_interval_seconds;
    const validInterval = Number.isSafeInteger(interval) && interval > 0;
    const capturesPerDay = validInterval ? SECONDS_PER_DAY / interval : null;
    const hasSiteRuntime = validRuntime(target);
    const averageBrowserMs = hasSiteRuntime ? target.average_browser_ms : fleetAverage;
    const runtimeSource: CaptureRuntimeSource = hasSiteRuntime
      ? "site-history" : averageBrowserMs === null ? "unavailable" : "fleet-history";
    const estimatedBrowserMsPerDay = averageBrowserMs !== null && capturesPerDay !== null
      ? averageBrowserMs * capturesPerDay : null;
    const localRuntimeSources = hasSiteRuntime ? sourceTotals(target) : fleetSourceTotals;
    const localSampleCount = hasSiteRuntime ? target.browser_ms_samples : sampleWeight;
    const sourceProjection = dailySourceProjection(localRuntimeSources, localSampleCount, capturesPerDay);

    if (estimatedBrowserMsPerDay === null) isComplete = false;
    else knownEstimatedMs += estimatedBrowserMsPerDay;
    if (sourceProjection.response_header === null || sourceProjection.reserve === null || sourceProjection.unknown === null) {
      isComplete = false;
    } else {
      sourceEstimatedMs = addSourceTotals(sourceEstimatedMs, {
        response_header: sourceProjection.response_header,
        reserve: sourceProjection.reserve,
        unknown: sourceProjection.unknown,
      });
    }

    return {
      capture_id: target.capture_id,
      display_label: target.display_label,
      interval_seconds: validInterval ? interval : null,
      captures_per_day: capturesPerDay,
      average_browser_ms: averageBrowserMs,
      browser_ms_samples: hasSiteRuntime ? target.browser_ms_samples : 0,
      runtime_source: validInterval ? runtimeSource : "unavailable",
      estimated_browser_ms_per_day: estimatedBrowserMsPerDay,
      estimated_browser_ms_per_day_by_source: sourceProjection,
    };
  });

  const limit = options.freePlanLimitMs ?? CLOUDFLARE_FREE_BROWSER_DAILY_LIMIT_MS;
  const budget = options.workerBudgetMs ?? limit;
  return {
    free_plan_limit_ms: isFiniteNonNegative(limit) ? limit : CLOUDFLARE_FREE_BROWSER_DAILY_LIMIT_MS,
    worker_budget_ms: isFiniteNonNegative(budget) ? budget : CLOUDFLARE_FREE_BROWSER_DAILY_LIMIT_MS,
    total_estimated_ms: isComplete ? knownEstimatedMs : null,
    known_estimated_ms: knownEstimatedMs,
    estimated_browser_ms_per_day_by_source: isComplete ? sourceEstimatedMs : null,
    is_complete: isComplete,
    sites,
  };
}

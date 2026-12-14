const MATURE_OUTCOME_AGE_MS = 48 * 60 * 60 * 1000;
const MIN_RECOMMENDATION_CONFIDENCE = 0.8;
const MIN_RISK_CONFIDENCE = 0.8;
const MAX_LOW_RISK_SCORE = 0.5;

const OBSERVED_RESULTS = ["changed", "unchanged", "validator_unchanged", "failed", "budget_deferred"] as const;
const DETERMINISTIC_REASONS = ["validator_only_reuse", "missing_screenshot", "invalid_schedule", "stale_screenshot", "missing_history", "unstable_screenshots", "capture_fault", "recommendation_not_qualified"] as const;
type ObservedResult = typeof OBSERVED_RESULTS[number];
type Quality = "complete" | "incomplete" | "uncertain";
type QualityReason = "loading" | "missing_content" | "authentication" | "layout" | "other";
type ReadinessMode = "domcontentloaded" | "selector";
type RuntimeSource = "response_header" | "reserve" | "unknown";
type BrowserHeaderStatus = "present" | "missing" | "invalid" | "unavailable" | "legacy_unknown";
type PlaylistReadinessStatus = "ready" | "review" | "blocked";

export interface CaptureIntelligenceDecisionRow {
  capture_id?: unknown;
  action?: unknown;
  assessed_at?: unknown;
  decision_json?: unknown;
  execution_status?: unknown;
  deterministic_reasons_json?: unknown;
  model?: unknown;
  observed_result?: unknown;
  policy_version?: unknown;
}

export interface CaptureIntelligenceDecisionSummary {
  candidate_opportunities: number;
  provider_failures: number;
  deterministic_ineligibility_reasons: Record<typeof DETERMINISTIC_REASONS[number], number>;
  recommendations: { capture_now: number; skip_once: number; other: number };
  assessment_count: number;
  observed_count: number;
  unobserved_count: number;
  mature_unobserved_count: number;
  policy_versions: Array<{ version: string; assessments: number }>;
  model_versions: Array<{ model: string; assessments: number }>;
  skip_suggestions: {
    /** All `skip_once` recommendations, independent of confidence gates and recorded actions. */
    total: number;
    /** Number of distinct targets represented; capture IDs are never returned in the summary. */
    distinct_targets: number;
    confidence_qualified: number;
    recorded_defer_actions: number;
    observed_count: number;
    changed: number;
    unchanged: number;
    failed: number;
    validator_unchanged: number;
    budget_deferred: number;
    unobserved: number;
    mature_unobserved: number;
    screenshot_outcome_count: number;
    unchanged_screenshot_rate: number | null;
  };
  automatic_schedule_actions: {
    pending: number;
    applied: number;
    cancelled: number;
  };
  on_demand_attempts: JevAssessmentAttemptSummary;
}

export interface JevAssessmentAttemptSummary {
  total: number;
  succeeded: number;
  failed: number;
  failure_rate: number | null;
}

export interface JevAssessmentAttemptRow {
  outcome?: unknown;
  count?: unknown;
}

export interface CaptureQualityReasonRow {
  quality?: unknown;
  reason?: unknown;
  count?: unknown;
}

export interface CaptureQualityReasonSummary {
  incomplete: Record<QualityReason | "unspecified", number>;
  incomplete_total: number;
}

export interface CaptureRuntimeSourceRow {
  browser_ms_source?: unknown;
  browser_ms_header_status?: unknown;
  readiness_mode?: unknown;
  outcome?: unknown;
  count?: unknown;
  browser_ms_total?: unknown;
  browser_run_elapsed_ms_total?: unknown;
}

export interface CaptureRuntimeSourceSummary {
  total_samples: number;
  measured_samples: number;
  measured_successful_samples: number;
  measured_failed_samples: number;
  reserve_estimated_samples: number;
  unknown_samples: number;
  measured_header_coverage: number;
  /** Sum of valid Browser Run response headers, including a valid zero. */
  provider_reported_browser_ms: number;
  /** Reserve fallback amounts are estimates, not provider measurements. */
  reserve_estimated_browser_ms: number;
  /** The response does not establish this amount. */
  unknown_browser_ms: null;
  /** Cloudflare billable usage must be reconciled separately. */
  billable_browser_ms: null;
  browser_run_elapsed_ms: number;
  browser_ms_header_status: Record<BrowserHeaderStatus, number>;
  readiness_modes: Record<ReadinessMode, { attempts: number; failed: number }>;
}

export interface CaptureReadinessOutcomeSummary {
  domcontentloaded: { attempts: number; failed: number; failure_rate: number };
  selector: { attempts: number; failed: number; failure_rate: number };
}

export interface PlaylistReadinessAssessmentRow {
  deterministic_status?: unknown;
  model?: unknown;
  count?: unknown;
}

export interface PlaylistReadinessAssessmentSummary {
  assessment_count: number;
  deterministic_status: Record<PlaylistReadinessStatus, number>;
  model_versions: Array<{ model: string; assessments: number }>;
  attempts: { total: number; succeeded: number; failed: number; failure_rate: number | null };
}

/** Summarize stored JEV advice separately from the deterministic action gate. */
export function summarizeCaptureIntelligenceDecisions(
  rows: readonly CaptureIntelligenceDecisionRow[],
  now = Date.now(),
  attemptRows: readonly JevAssessmentAttemptRow[] = [],
): CaptureIntelligenceDecisionSummary {
  let observedCount = 0;
  let unobservedCount = 0;
  let matureUnobservedCount = 0;
  let providerFailures = 0;
  const ineligibilityReasons = Object.fromEntries(DETERMINISTIC_REASONS.map((reason) => [reason, 0])) as Record<typeof DETERMINISTIC_REASONS[number], number>;
  const recommendations = { capture_now: 0, skip_once: 0, other: 0 };
  let confidenceQualified = 0;
  let recordedDeferActions = 0;
  let matureUnobservedSkipSuggestions = 0;
  const skipSuggestionTargets = new Set<string>();
  const automaticScheduleActions = { pending: 0, applied: 0, cancelled: 0 };
  const skipOutcomes = emptyOutcomeCounts();
  const policies = new Map<string, number>();
  const models = new Map<string, number>();

  for (const row of rows) {
    if (typeof row.deterministic_reasons_json === "string") {
      try {
        const reasons: unknown = JSON.parse(row.deterministic_reasons_json);
        if (Array.isArray(reasons)) for (const reason of reasons) {
          if (reason === "provider_failure") providerFailures += 1;
          else if (typeof reason === "string" && (DETERMINISTIC_REASONS as readonly string[]).includes(reason)) ineligibilityReasons[reason as typeof DETERMINISTIC_REASONS[number]] += 1;
        }
      } catch { /* Ignore malformed legacy reason metadata. */ }
    }
    if (row.execution_status === "pending" || row.execution_status === "applied" || row.execution_status === "cancelled") {
      automaticScheduleActions[row.execution_status] += 1;
    }
    const version = typeof row.policy_version === "string" && row.policy_version.trim()
      ? row.policy_version.slice(0, 80) : "legacy";
    increment(policies, version);
    if (typeof row.model === "string" && row.model.trim()) increment(models, row.model.slice(0, 120));

    const result = observedResult(row.observed_result);
    if (result) observedCount += 1;
    else {
      unobservedCount += 1;
      if (typeof row.assessed_at === "number" && Number.isFinite(row.assessed_at) && row.assessed_at <= now - MATURE_OUTCOME_AGE_MS) {
        matureUnobservedCount += 1;
      }
    }

    const answers = parseDecisionAnswers(row.decision_json);
    const recommendation = answers?.recommendation;
    const risk = answers?.risk;
    if (recommendation?.choice === "capture_now") recommendations.capture_now += 1;
    else if (recommendation?.choice === "skip_once") recommendations.skip_once += 1;
    else if (typeof recommendation?.choice === "string") recommendations.other += 1;
    if (recommendation?.choice !== "skip_once") continue;
    if (typeof row.capture_id === "string" && row.capture_id) skipSuggestionTargets.add(row.capture_id);
    if (row.action === "defer_once") recordedDeferActions += 1;
    if (isConfidence(recommendation.confidence, MIN_RECOMMENDATION_CONFIDENCE) &&
      isConfidence(risk?.confidence, MIN_RISK_CONFIDENCE) &&
      typeof risk?.score === "number" && Number.isFinite(risk.score) && risk.score >= 0 && risk.score <= MAX_LOW_RISK_SCORE) {
      confidenceQualified += 1;
    }
    if (result) skipOutcomes[result] += 1;
    else {
      skipOutcomes.unobserved += 1;
      if (typeof row.assessed_at === "number" && Number.isFinite(row.assessed_at) && row.assessed_at <= now - MATURE_OUTCOME_AGE_MS) {
        matureUnobservedSkipSuggestions += 1;
      }
    }
  }

  const screenshotOutcomeCount = skipOutcomes.changed + skipOutcomes.unchanged;
  return {
    candidate_opportunities: rows.length,
    provider_failures: providerFailures,
    deterministic_ineligibility_reasons: ineligibilityReasons,
    recommendations,
    assessment_count: rows.length,
    observed_count: observedCount,
    unobserved_count: unobservedCount,
    mature_unobserved_count: matureUnobservedCount,
    policy_versions: sortedCounts(policies, "version"),
    model_versions: sortedCounts(models, "model"),
    skip_suggestions: {
      total: recommendations.skip_once,
      distinct_targets: skipSuggestionTargets.size,
      confidence_qualified: confidenceQualified,
      recorded_defer_actions: recordedDeferActions,
      observed_count: OBSERVED_RESULTS.reduce((sum, result) => sum + skipOutcomes[result], 0),
      ...skipOutcomes,
      mature_unobserved: matureUnobservedSkipSuggestions,
      screenshot_outcome_count: screenshotOutcomeCount,
      unchanged_screenshot_rate: screenshotOutcomeCount ? skipOutcomes.unchanged / screenshotOutcomeCount : null,
    },
    automatic_schedule_actions: automaticScheduleActions,
    on_demand_attempts: summarizeJevAttempts(attemptRows),
  };
}

export function summarizeCaptureQualityReasons(rows: readonly CaptureQualityReasonRow[]): CaptureQualityReasonSummary {
  const incomplete: CaptureQualityReasonSummary["incomplete"] = {
    loading: 0,
    missing_content: 0,
    authentication: 0,
    layout: 0,
    other: 0,
    unspecified: 0,
  };
  for (const row of rows) {
    if (row.quality !== "incomplete") continue;
    const reason = isQualityReason(row.reason) ? row.reason : "unspecified";
    incomplete[reason] += safeCount(row.count);
  }
  return { incomplete, incomplete_total: Object.values(incomplete).reduce((sum, count) => sum + count, 0) };
}

export function summarizeCaptureRuntimeSources(rows: readonly CaptureRuntimeSourceRow[]): CaptureRuntimeSourceSummary {
  const sources: Record<RuntimeSource, number> = { response_header: 0, reserve: 0, unknown: 0 };
  const headerStatuses: Record<BrowserHeaderStatus, number> = {
    present: 0, missing: 0, invalid: 0, unavailable: 0, legacy_unknown: 0,
  };
  const modes: CaptureRuntimeSourceSummary["readiness_modes"] = {
    domcontentloaded: { attempts: 0, failed: 0 },
    selector: { attempts: 0, failed: 0 },
  };
  let providerReportedMs = 0;
  let reserveEstimatedMs = 0;
  let elapsedMs = 0;
  let measuredSuccessfulSamples = 0;
  let measuredFailedSamples = 0;
  for (const row of rows) {
    const count = safeCount(row.count);
    if (isRuntimeSource(row.browser_ms_source)) {
      sources[row.browser_ms_source] += count;
      const browserMs = safeCount(row.browser_ms_total);
      if (row.browser_ms_source === "response_header") providerReportedMs += browserMs;
      if (row.browser_ms_source === "reserve") reserveEstimatedMs += browserMs;
      if (row.browser_ms_source === "response_header" && row.outcome === "succeeded") measuredSuccessfulSamples += count;
      if (row.browser_ms_source === "response_header" && row.outcome === "failed") measuredFailedSamples += count;
    }
    elapsedMs += safeCount(row.browser_run_elapsed_ms_total);
    if (isBrowserHeaderStatus(row.browser_ms_header_status)) headerStatuses[row.browser_ms_header_status] += count;
    const mode = normalizeReadinessMode(row.readiness_mode);
    modes[mode].attempts += count;
    if (row.outcome === "failed") modes[mode].failed += count;
  }
  const total = sources.response_header + sources.reserve + sources.unknown;
  return {
    total_samples: total,
    measured_samples: sources.response_header,
    measured_successful_samples: measuredSuccessfulSamples,
    measured_failed_samples: measuredFailedSamples,
    reserve_estimated_samples: sources.reserve,
    unknown_samples: sources.unknown,
    measured_header_coverage: total ? sources.response_header / total : 0,
    provider_reported_browser_ms: providerReportedMs,
    reserve_estimated_browser_ms: reserveEstimatedMs,
    unknown_browser_ms: null,
    billable_browser_ms: null,
    browser_run_elapsed_ms: elapsedMs,
    browser_ms_header_status: headerStatuses,
    readiness_modes: modes,
  };
}

export function summarizeCaptureReadinessOutcomes(rows: readonly CaptureRuntimeSourceRow[]): CaptureReadinessOutcomeSummary {
  const modes: CaptureReadinessOutcomeSummary = {
    domcontentloaded: { attempts: 0, failed: 0, failure_rate: 0 },
    selector: { attempts: 0, failed: 0, failure_rate: 0 },
  };
  for (const row of rows) {
    const mode = normalizeReadinessMode(row.readiness_mode);
    const count = safeCount(row.count);
    modes[mode].attempts += count;
    if (row.outcome === "failed") modes[mode].failed += count;
  }
  for (const mode of Object.values(modes)) mode.failure_rate = mode.attempts ? mode.failed / mode.attempts : 0;
  return modes;
}

/** Summarize revision-bound JEV readiness advice without conflating it with deterministic activation checks. */
export function summarizePlaylistReadinessAssessments(
  rows: readonly PlaylistReadinessAssessmentRow[],
  attemptRows: readonly JevAssessmentAttemptRow[] = [],
): PlaylistReadinessAssessmentSummary {
  const deterministicStatus: Record<PlaylistReadinessStatus, number> = { ready: 0, review: 0, blocked: 0 };
  const models = new Map<string, number>();
  let assessmentCount = 0;
  const attempts = summarizeJevAttempts(attemptRows);
  for (const row of rows) {
    const count = safeCount(row.count);
    if (!isPlaylistReadinessStatus(row.deterministic_status)) continue;
    assessmentCount += count;
    deterministicStatus[row.deterministic_status] += count;
    if (typeof row.model === "string" && row.model.trim()) {
      const model = row.model.slice(0, 120);
      models.set(model, (models.get(model) ?? 0) + count);
    }
  }
  return {
    assessment_count: assessmentCount,
    deterministic_status: deterministicStatus,
    model_versions: sortedCounts(models, "model"),
    attempts,
  };
}

function summarizeJevAttempts(rows: readonly JevAssessmentAttemptRow[]): JevAssessmentAttemptSummary {
  const attempts = { total: 0, succeeded: 0, failed: 0 };
  for (const row of rows) {
    const count = safeCount(row.count);
    if (row.outcome === "succeeded") attempts.succeeded += count;
    else if (row.outcome === "failed") attempts.failed += count;
  }
  attempts.total = attempts.succeeded + attempts.failed;
  return {
    ...attempts,
    failure_rate: attempts.total ? attempts.failed / attempts.total : null,
  };
}

function emptyOutcomeCounts() {
  return { changed: 0, unchanged: 0, failed: 0, validator_unchanged: 0, budget_deferred: 0, unobserved: 0 };
}

function parseDecisionAnswers(value: unknown): Record<string, any> | null {
  if (typeof value !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const answers = (parsed as Record<string, unknown>).answers;
    return answers && typeof answers === "object" && !Array.isArray(answers) ? answers as Record<string, any> : null;
  } catch { return null; }
}

function observedResult(value: unknown): ObservedResult | null {
  return typeof value === "string" && (OBSERVED_RESULTS as readonly string[]).includes(value) ? value as ObservedResult : null;
}

function isConfidence(value: unknown, minimum: number) {
  return typeof value === "number" && Number.isFinite(value) && value >= minimum && value <= 1;
}

function isQualityReason(value: unknown): value is QualityReason {
  return value === "loading" || value === "missing_content" || value === "authentication" || value === "layout" || value === "other";
}

function isRuntimeSource(value: unknown): value is RuntimeSource {
  return value === "response_header" || value === "reserve" || value === "unknown";
}

function isBrowserHeaderStatus(value: unknown): value is BrowserHeaderStatus {
  return value === "present" || value === "missing" || value === "invalid" || value === "unavailable" || value === "legacy_unknown";
}

function isPlaylistReadinessStatus(value: unknown): value is PlaylistReadinessStatus {
  return value === "ready" || value === "review" || value === "blocked";
}

function normalizeReadinessMode(value: unknown): ReadinessMode {
  return value === "selector" ? "selector" : "domcontentloaded";
}

function safeCount(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function increment(map: Map<string, number>, key: string) {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function sortedCounts<T extends "version" | "model">(map: Map<string, number>, key: T) {
  return [...map.entries()].map(([label, assessments]) => ({ [key]: label, assessments }) as { [K in T]: string } & { assessments: number })
    .sort((left, right) => String(left[key]).localeCompare(String(right[key])));
}

import type { CaptureDurationSummary } from "./capture-duration.ts";

export interface CaptureAssessmentTarget {
  last_success_at: number | null;
  next_due_at: number;
  capture_interval_seconds: number;
  failure_count: number;
  job_status?: string | null;
  last_error?: string | null;
  wait_for_selector?: string | null;
  readiness_mode?: string | null;
  history?: { sha256: string | null; browser_ms: number; browser_ms_source: string | null }[];
  duration_summary?: CaptureDurationSummary;
}

export const captureAssessmentQuestions = Object.freeze({
  duration_review: {
    type: "choice",
    instructions: "Should the operator review this site's configured Browser Run accounting reserve based on the supplied duration evidence? Recommend review_overestimate only when measured p90 is at most half the configured reserve, or review_underestimate only when measured p90 exceeds the reserve, with sufficient measured sample count and coverage. The reserve is an accounting estimate, not a Browser Run timeout or screenshot wait. This question does not judge screenshot completeness or page readiness, and must never recommend an automatic change.",
    criteria: {
      keep_current: "Keep the current settings or evidence is insufficient",
      review_overestimate: "Measured p90 is at most half the reserve; recommend an operator review for possible excess reserve",
      review_underestimate: "Measured p90 exceeds the reserve; recommend an operator review for possible insufficient reserve",
    },
  },
  recommendation: {
    type: "choice",
    instructions: "Should this single screenshot opportunity stay due, or can it be skipped once? Use recent content changes and freshness signals. Recommend skip_once only when multiple recent screenshots are unchanged, the current image is fresh, and there are no failures or active jobs. Scheduled background advice may be applied automatically only by a deterministic server policy when both answer confidence values are at least 0.8 and all due-time safeguards still pass. On-demand assessments remain advisory until an operator confirms them. Never recommend changing the persistent interval, Browser Run reserve, selectors, playlist activation, or future capture opportunities.",
    criteria: {
      capture_now: "Keep the scheduled capture; freshness, errors, or missing history argue against skipping",
      skip_once: "Consider skipping one screenshot opportunity; the current screenshot appears sufficiently fresh and signals show low risk",
    },
  },
  risk: {
    type: "score",
    instructions: "Rate the risk of skipping this one screenshot opportunity. Consider stale or missing screenshots, recent content changes, failures, and active jobs. The score is the probability-weighted expected ordinal severity: 0 is Low, 1 is Moderate, and 2 is High, so fractional scores are expected. Scores at or below 0.5 are labeled Low; scores above 0.5 and below 1.5 are Moderate; scores at or above 1.5 are High.",
    criteria: ["Low", "Moderate", "High"],
  },
});

export const playlistReadinessQuestions = Object.freeze({
  assessment: {
    type: "choice",
    instructions: "Assess whether the supplied deterministic playlist readiness summary needs operator review. Never recommend activation or override a deterministic blocker. Use only the supplied item, missing asset, stale capture, disabled capture, unreviewed schedule, and affected device counts.",
    criteria: {
      ready: "No deterministic blocker or warning is present",
      review: "Deterministic checks have warnings that an operator should review",
      blocked: "Deterministic checks report a blocker; do not recommend activation",
    },
  },
  risk: {
    type: "score",
    instructions: "Rate the operational risk indicated by the deterministic readiness counts. Missing assets and disabled capture items are high risk; stale captures or unreviewed schedules require review; complete verified revisions with no warnings are low risk. The score is the probability-weighted expected ordinal severity: 0 is Low, 1 is Moderate, and 2 is High, so fractional scores are expected. Scores at or below 0.5 are labeled Low; scores above 0.5 and below 1.5 are Moderate; scores at or above 1.5 are High.",
    criteria: ["Low", "Moderate", "High"],
  },
});

export function riskLabelForScore(score: unknown) {
  if (typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > 2) return "Unknown";
  if (score <= 0.5) return "Low";
  return score < 1.5 ? "Moderate" : "High";
}

export function buildPlaylistReadinessState(readiness: {
  status: string;
  summary: {
    total_items: number;
    total_captures: number;
    fresh_captures: number;
    missing_assets: number;
    stale_captures: number;
    disabled_captures: number;
    unreviewed_schedules: number;
    devices_to_update: number;
  };
}) {
  const { summary } = readiness;
  return JSON.stringify({
    deterministic_status: readiness.status === "ready" || readiness.status === "review" || readiness.status === "blocked"
      ? readiness.status : "review",
    total_items: summary.total_items,
    total_captures: summary.total_captures,
    fresh_captures: summary.fresh_captures,
    missing_assets: summary.missing_assets,
    stale_captures: summary.stale_captures,
    disabled_captures: summary.disabled_captures,
    unreviewed_schedules: summary.unreviewed_schedules,
    devices_to_update: summary.devices_to_update,
  });
}

export function buildCaptureAssessmentState(target: CaptureAssessmentTarget, now = Date.now()) {
  const history = target.history ?? [];
  const lastSuccess = finiteTimestamp(target.last_success_at);
  const nextDue = finiteTimestamp(target.next_due_at) ?? now;
  const durations = measuredDurations(history);
  const medianBrowserMs = median(durations);
  const [recentContentChangeCount, unchangedCaptureStreak] = summarizeRecentHashes(history);
  return JSON.stringify({
    screenshot_age_seconds: lastSuccess === null ? null : Math.max(0, Math.floor((now - lastSuccess) / 1000)),
    configured_interval_seconds: Number.isSafeInteger(target.capture_interval_seconds) ? target.capture_interval_seconds : null,
    seconds_until_due: Math.max(0, Math.floor((nextDue - now) / 1000)),
    consecutive_failures: Number.isSafeInteger(target.failure_count) ? Math.max(0, target.failure_count) : 0,
    recent_job: (target.job_status === "queued" || target.job_status === "running") ? target.job_status : "none",
    recent_error_present: Boolean(target.last_error),
    recent_capture_count: history.length,
    browser_duration_sample_count: durations.length,
    median_browser_ms: medianBrowserMs,
    capture_duration: normalizeDurationSummary(target.duration_summary),
    readiness_mode: target.readiness_mode === "selector" || target.wait_for_selector ? "selector" : "domcontentloaded",
    recent_content_change_count: recentContentChangeCount,
    unchanged_capture_streak: unchangedCaptureStreak,
  });
}

function finiteTimestamp(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function measuredDurations(history: NonNullable<CaptureAssessmentTarget["history"]>) {
  return history.filter((item) => item.browser_ms_source === "response_header")
    .map((item) => item.browser_ms)
    .filter((value) => Number.isFinite(value) && value >= 0)
    .sort((a, b) => a - b);
}

function median(values: number[]) {
  if (!values.length) return null;
  const midpoint = Math.floor(values.length / 2);
  return values.length % 2 ? values[midpoint] : Math.round((values[midpoint - 1] + values[midpoint]) / 2);
}

function summarizeRecentHashes(history: NonNullable<CaptureAssessmentTarget["history"]>) {
  const hashes = history.slice(0, 10).map((item) => typeof item.sha256 === "string" ? item.sha256 : null);
  const changes = hashes.slice(1).filter((hash, index) => hash && hashes[index] && hash !== hashes[index]).length;
  let unchangedStreak = 0;
  if (hashes[0]) {
    for (let index = 1; index < hashes.length && hashes[index] === hashes[0]; index++) unchangedStreak += 1;
  }
  return [changes, unchangedStreak] as const;
}

function normalizeDurationSummary(summary: CaptureDurationSummary | undefined) {
  return {
    ...normalizeDurationCounts(summary),
    ...normalizeDurationRates(summary),
    ...normalizeDurationTimings(summary),
    reserve_review: normalizeReserveReview(summary?.reserve_review),
  };
}

function normalizeDurationCounts(summary: CaptureDurationSummary | undefined) {
  return {
    total_samples: safeCount(summary?.total_samples),
    measured_sample_count: safeCount(summary?.measured_sample_count),
    reserve_estimated_sample_count: safeCount(summary?.reserve_estimated_sample_count),
    unknown_sample_count: safeCount(summary?.unknown_sample_count),
    failed_attempt_count: safeCount(summary?.failed_attempt_count),
    retry_attempt_count: safeCount(summary?.retry_attempt_count),
    reserve_estimated_total_ms: safeCount(summary?.reserve_estimated_total_ms),
    configured_reserve_ms: safeCount(summary?.configured_reserve_ms, 60_000),
  };
}

function normalizeDurationRates(summary: CaptureDurationSummary | undefined) {
  return {
    capture_attempt_failure_rate: safeRatio(summary?.capture_attempt_failure_rate),
    retry_attempt_rate: safeRatio(summary?.retry_attempt_rate),
    measured_header_coverage: safeRatio(summary?.measured_header_coverage),
  };
}

function normalizeDurationTimings(summary: CaptureDurationSummary | undefined) {
  return {
    measured_p50_ms: safeDuration(summary?.measured_p50_ms),
    measured_p90_ms: safeDuration(summary?.measured_p90_ms),
    measured_average_ms: safeDuration(summary?.measured_average_ms),
    reserve_estimated_p50_ms: safeDuration(summary?.reserve_estimated_p50_ms),
    reserve_estimated_p90_ms: safeDuration(summary?.reserve_estimated_p90_ms),
  };
}

function normalizeReserveReview(value: unknown) {
  return value === "possible_overestimate" || value === "possible_underestimate" || value === "not_flagged"
    ? value : "insufficient_data";
}

export function durationReviewRecommendation(answers: unknown, durationSummary?: CaptureDurationSummary) {
  const review = durationSummary?.reserve_review;
  if (review === "insufficient_data" || !review) return "insufficient_data";
  const requiredChoice = review === "possible_overestimate" ? "review_overestimate"
    : review === "possible_underestimate" ? "review_underestimate" : null;
  if (!requiredChoice) return "keep_current";
  if (!answers || typeof answers !== "object") return "keep_current";
  const answer = (answers as Record<string, unknown>).duration_review;
  if (!answer || typeof answer !== "object") return "keep_current";
  const choice = (answer as Record<string, unknown>).choice;
  const confidence = (answer as Record<string, unknown>).confidence;
  return choice === requiredChoice && typeof confidence === "number" && Number.isFinite(confidence) && confidence >= 0.8
    ? requiredChoice : "keep_current";
}

function safeCount(value: unknown, fallback = 0) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

function safeRatio(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1 ? value : 0;
}

function safeDuration(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

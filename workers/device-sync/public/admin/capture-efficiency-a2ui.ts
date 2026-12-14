import type { CaptureDurationSummary } from "../../src/capture-duration.ts";
import type {
  CaptureIntelligenceDecisionSummary,
  CaptureQualityReasonSummary,
  CaptureReadinessOutcomeSummary,
  CaptureRuntimeSourceSummary,
  PlaylistReadinessAssessmentSummary,
} from "../../src/capture-intelligence-evaluation.ts";
import { formatRunTime } from "./capture-presentation.ts";
import {
  a2uiColumn,
  a2uiMetricCardComponents,
  type ManagementA2uiComponent,
} from "./a2ui-components.ts";
import { renderA2uiMessages } from "./fleet-overview.ts";

const SURFACE_ID = "captureEfficiency";
const CATALOG_ID = "https://ribbonfish.dev/a2ui/catalogs/management-v2.json";

type CountSummary = Partial<Record<string, number | null | undefined>>;

export interface CaptureEfficiencyA2uiTarget {
  capture_type?: string;
  duration_summary?: Pick<CaptureDurationSummary, "reserve_review"> | null;
}

export interface CaptureEfficiencyA2uiSummary {
  last_30_days?: {
    browser_run_ms?: { response_header?: number | null; reserve?: number | null };
    jev_shadow_assessments?: number | null;
    jev_candidate_deferrals?: number | null;
    jev_candidate_changed?: number | null;
    jev_candidate_unchanged?: number | null;
    jev_candidate_validator_unchanged?: number | null;
    jev_candidate_failed?: number | null;
    jev_candidate_budget_deferred?: number | null;
    jev_candidate_unobserved?: number | null;
    jev_candidate_quality_reviews?: CountSummary;
    screenshot_quality_reviews?: CountSummary;
    capture_intelligence?: {
      mode?: "automatic" | "shadow" | "disabled";
      decisions?: Partial<CaptureIntelligenceDecisionSummary>;
      quality_reasons?: Partial<CaptureQualityReasonSummary>;
      runtime_sources?: Partial<CaptureRuntimeSourceSummary>;
      readiness_outcomes?: Partial<CaptureReadinessOutcomeSummary>;
      playlist_readiness_assessments?: Partial<PlaylistReadinessAssessmentSummary>;
    };
  };
}

export interface CaptureEfficiencyA2uiMetric {
  label: string;
  value: string;
  detail: string;
}

export interface CaptureEfficiencyA2uiMessage {
  version: "1.0";
  createSurface: {
    surfaceId: string;
    catalogId: string;
    sendDataModel: false;
    components: ManagementA2uiComponent[];
    dataModel: { metrics: CaptureEfficiencyA2uiMetric[] };
  };
}

const count = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : 0;

function buildMetrics(targets: readonly CaptureEfficiencyA2uiTarget[], summary: CaptureEfficiencyA2uiSummary): CaptureEfficiencyA2uiMetric[] {
  const recent = summary.last_30_days ?? {};
  const browserRun = recent.browser_run_ms ?? {};
  const candidateReviews = recent.jev_candidate_quality_reviews ?? {};
  const screenshotReviews = recent.screenshot_quality_reviews ?? {};
  const intelligence = recent.capture_intelligence ?? {};
  const mode = intelligence.mode ?? "disabled";
  const decisions = intelligence.decisions ?? {};
  const onDemandAttempts = decisions.on_demand_attempts ?? {} as CaptureIntelligenceDecisionSummary["on_demand_attempts"];
  const skipSuggestions = decisions.skip_suggestions ?? {} as CaptureIntelligenceDecisionSummary["skip_suggestions"];
  const automaticActions = decisions.automatic_schedule_actions ?? { pending: 0, applied: 0, cancelled: 0 };
  const runtimeSources = intelligence.runtime_sources ?? {} as CaptureRuntimeSourceSummary;
  const headerStatus = runtimeSources.browser_ms_header_status ?? {} as CaptureRuntimeSourceSummary["browser_ms_header_status"];
  const readinessOutcomes = intelligence.readiness_outcomes ?? {} as CaptureReadinessOutcomeSummary;
  const qualityReasons = intelligence.quality_reasons?.incomplete ?? {} as CaptureQualityReasonSummary["incomplete"];
  const playlistReadiness = intelligence.playlist_readiness_assessments ?? {} as PlaylistReadinessAssessmentSummary;
  const readinessStatus = playlistReadiness.deterministic_status ?? { ready: 0, review: 0, blocked: 0 };
  const readinessModels = (playlistReadiness.model_versions ?? [])
    .map((item) => `${item.model}: ${count(item.assessments)}`)
    .join(" · ");
  const reviewedTotal = candidateReviews.total == null
    ? count(candidateReviews.complete) + count(candidateReviews.incomplete) + count(candidateReviews.uncertain)
    : count(candidateReviews.total);
  const reserveReviewCounts = targets.reduce((counts, target) => {
    if (target.capture_type === "api-dashboard") return counts;
    const state = target.duration_summary?.reserve_review;
    if (state === "possible_overestimate") counts.overestimate += 1;
    else if (state === "possible_underestimate") counts.underestimate += 1;
    else if (state === "not_flagged") counts.notFlagged += 1;
    else counts.insufficient += 1;
    return counts;
  }, { overestimate: 0, underestimate: 0, insufficient: 0, notFlagged: 0 });
  const policySummary = (decisions.policy_versions ?? [])
    .map((item) => `${item.version}: ${count(item.assessments)}`)
    .join(" · ") || "No policy version recorded";

  return [
    {
      label: "Browser Run time sources",
      value: `Measured ${formatRunTime(browserRun.response_header)} · reserve-estimated ${formatRunTime(browserRun.reserve)}`,
      detail: `Last 30 days: ${count(runtimeSources.measured_samples)} of ${count(runtimeSources.total_samples)} attempts include provider-reported usage (${Math.round((runtimeSources.measured_header_coverage ?? 0) * 100)}% header coverage): ${count(runtimeSources.measured_successful_samples)} successful · ${count(runtimeSources.measured_failed_samples)} failed. Reported ${formatRunTime(runtimeSources.provider_reported_browser_ms)} · reserve-estimated ${formatRunTime(runtimeSources.reserve_estimated_browser_ms)} · request elapsed ${formatRunTime(runtimeSources.browser_run_elapsed_ms)}. Billable usage: unknown from the response. Header present ${count(headerStatus.present)} · missing ${count(headerStatus.missing)} · invalid ${count(headerStatus.invalid)} · unavailable ${count(headerStatus.unavailable)} · older unclassified ${count(headerStatus.legacy_unknown)}. Reserve estimates are not treated as measurements.`,
    },
    {
      label: "JEV capture advice",
      value: `${count(decisions.assessment_count ?? recent.jev_shadow_assessments)} assessments · ${count(skipSuggestions.total)} skip suggestions · ${count(skipSuggestions.confidence_qualified)} pass the confidence gate`,
      detail: `One-off capture assessments: ${count(onDemandAttempts.succeeded)} succeeded · ${count(onDemandAttempts.failed)} failed${onDemandAttempts.failure_rate == null ? "" : ` (${Math.round(onDemandAttempts.failure_rate * 100)}% failure rate)`}. ${count(decisions.candidate_opportunities)} scheduled assessment opportunities · ${count(decisions.provider_failures)} provider failures. Recommendations: ${count(decisions.recommendations?.capture_now)} capture now · ${count(decisions.recommendations?.skip_once)} skip once · ${count(decisions.recommendations?.other)} other. Deterministic ineligibility: ${count(decisions.deterministic_ineligibility_reasons?.stale_screenshot)} stale screenshot · ${count(decisions.deterministic_ineligibility_reasons?.missing_history)} missing history · ${count(decisions.deterministic_ineligibility_reasons?.unstable_screenshots)} unstable · ${count(decisions.deterministic_ineligibility_reasons?.capture_fault)} capture fault · ${count(decisions.deterministic_ineligibility_reasons?.recommendation_not_qualified)} recommendation not qualified. Scheduled mode: ${mode}. Skip suggestions across ${count(skipSuggestions.distinct_targets)} targets: ${count(skipSuggestions.unchanged)} unchanged · ${count(skipSuggestions.changed)} changed · ${count(skipSuggestions.failed)} failed · ${count(skipSuggestions.budget_deferred)} budget-deferred · ${count(skipSuggestions.validator_unchanged)} validator-only · ${count(skipSuggestions.unobserved)} unobserved (${count(skipSuggestions.mature_unobserved)} older than 48 hours). Automatic one-time skips: ${count(automaticActions.applied)} applied · ${count(automaticActions.pending)} pending · ${count(automaticActions.cancelled)} cancelled. Persistent intervals and reserves remain operator-controlled. Overall ${count(decisions.unobserved_count)} outcomes pending; ${count(decisions.mature_unobserved_count)} older than 48 hours. Policies: ${policySummary}.`,
    },
    {
      label: "Reviewed JEV suggestions",
      value: reviewedTotal
        ? `${reviewedTotal} reviewed screenshot${reviewedTotal === 1 ? "" : "s"}`
        : "No reviewed screenshots from JEV skip suggestions yet",
      detail: `Complete ${count(candidateReviews.complete)} · incomplete ${count(candidateReviews.incomplete)} · uncertain ${count(candidateReviews.uncertain)}. These labels belong to screenshots captured for a JEV skip suggestion.`,
    },
    {
      label: "Screenshot quality reviews",
      value: `Complete ${count(screenshotReviews.complete)} · incomplete ${count(screenshotReviews.incomplete)} · uncertain ${count(screenshotReviews.uncertain)}`,
      detail: `Human reviews in the last 30 days. Incomplete reasons: ${count(qualityReasons.loading)} loading · ${count(qualityReasons.missing_content)} missing content · ${count(qualityReasons.authentication)} access screen · ${count(qualityReasons.layout)} layout · ${count(qualityReasons.other)} other · ${count(qualityReasons.unspecified)} unspecified.`,
    },
    {
      label: "Reserve review cues",
      value: `${reserveReviewCounts.overestimate} possible overestimate · ${reserveReviewCounts.underestimate} possible underestimate`,
      detail: `${reserveReviewCounts.insufficient} ${reserveReviewCounts.insufficient === 1 ? "site needs" : "sites need"} more measured data; ${reserveReviewCounts.notFlagged} ${reserveReviewCounts.notFlagged === 1 ? "site is" : "sites are"} not flagged. Selector waits failed ${count(readinessOutcomes.selector?.failed)}/${count(readinessOutcomes.selector?.attempts)} vs ${count(readinessOutcomes.domcontentloaded?.failed)}/${count(readinessOutcomes.domcontentloaded?.attempts)} default waits. Cues do not change settings.`,
    },
    {
      label: "JEV playlist readiness",
      value: `${count(playlistReadiness.assessment_count)} successful assessment${count(playlistReadiness.assessment_count) === 1 ? "" : "s"} · ${count(playlistReadiness.attempts?.total)} attempt${count(playlistReadiness.attempts?.total) === 1 ? "" : "s"}`,
      detail: count(playlistReadiness.attempts?.total)
        ? `Attempts: ${count(playlistReadiness.attempts?.succeeded)} succeeded · ${count(playlistReadiness.attempts?.failed)} failed${playlistReadiness.attempts?.failure_rate == null ? "" : ` (${Math.round(playlistReadiness.attempts.failure_rate * 100)}% failure rate)`}. Deterministic status at successful assessment: ${count(readinessStatus.ready)} ready · ${count(readinessStatus.review)} review · ${count(readinessStatus.blocked)} blocked. Models: ${readinessModels || "unreported"}. Advice is revision-bound and does not change activation checks.`
        : "No JEV playlist-readiness attempts in the last 30 days. Run a revision-bound shadow assessment for context; deterministic checks still decide activation.",
    },
  ];
}

function buildComponents(metricCount: number): ManagementA2uiComponent[] {
  const ids = ["runtime", "jev", "reviewedJev", "screenshotReviews", "reserve", "playlistReadiness"];
  const components: ManagementA2uiComponent[] = [
    a2uiColumn("root", ids.slice(0, metricCount).map((id) => `${id}Card`)),
  ];
  ids.slice(0, metricCount).forEach((id, index) => {
    components.push(...a2uiMetricCardComponents(id, index));
  });
  return components;
}

export function createCaptureEfficiencyA2uiMessage(
  targets: readonly CaptureEfficiencyA2uiTarget[] = [],
  summary: CaptureEfficiencyA2uiSummary = {},
): CaptureEfficiencyA2uiMessage {
  const metrics = buildMetrics(targets, summary);
  return {
    version: "1.0",
    createSurface: {
      surfaceId: SURFACE_ID,
      catalogId: CATALOG_ID,
      sendDataModel: false,
      components: buildComponents(metrics.length),
      dataModel: { metrics },
    },
  };
}

export function renderCaptureEfficiencyA2ui(
  container: HTMLElement,
  targets: readonly CaptureEfficiencyA2uiTarget[] = [],
  summary: CaptureEfficiencyA2uiSummary = {},
) {
  renderCaptureEfficiencyA2uiMessage(container, createCaptureEfficiencyA2uiMessage(targets, summary));
}

export function renderCaptureEfficiencyA2uiMessage(container: HTMLElement, message: CaptureEfficiencyA2uiMessage) {
  renderA2uiMessages(container, [message], { surfaceId: SURFACE_ID });
}

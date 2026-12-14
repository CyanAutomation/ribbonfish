import test from "node:test";
import assert from "node:assert/strict";
import {
  summarizeCaptureIntelligenceDecisions,
  summarizePlaylistReadinessAssessments,
  summarizeCaptureQualityReasons,
  summarizeCaptureReadinessOutcomes,
  summarizeCaptureRuntimeSources,
} from "./capture-intelligence-evaluation.ts";

const decision = (recommendation: string, recommendationConfidence: number, riskConfidence: number, riskScore: number) =>
  JSON.stringify({ answers: {
    recommendation: { choice: recommendation, confidence: recommendationConfidence },
    risk: { confidence: riskConfidence, score: riskScore },
  } });

test("capture intelligence evaluation separates suggestions, guarded actions, observed outcomes, and mature gaps", () => {
  const now = 10_000_000_000;
  const rows = [
    { capture_id: "target-a", action: "capture", execution_status: "pending", policy_version: "capture-policy-v2", model: "jev-2", assessed_at: now - 3_600_000,
      observed_result: "changed", decision_json: decision("skip_once", 0.75, 0.7, 0.4) },
    { capture_id: "target-a", action: "capture", execution_status: "applied", policy_version: "capture-policy-v2", model: "jev-2", assessed_at: now - 3_600_000,
      observed_result: "unchanged", decision_json: decision("skip_once", 0.91, 0.85, 0.2) },
    { capture_id: "target-b", action: "capture", execution_status: "cancelled", policy_version: "capture-policy-v2", model: "jev-2", assessed_at: now - 49 * 3_600_000,
      observed_result: null, decision_json: decision("skip_once", 0.95, 0.95, 0.2) },
    { action: "capture", policy_version: "legacy", model: "jev-1", assessed_at: now - 3_600_000,
      observed_result: "budget_deferred", decision_json: decision("capture_now", 0.99, 0.9, 1.4) },
    { action: "defer_once", policy_version: "legacy", model: "jev-1", assessed_at: now - 49 * 3_600_000,
      observed_result: null, decision_json: decision("skip_once", 0.64, 0.49, 0.33) },
  ];

  assert.deepEqual(summarizeCaptureIntelligenceDecisions(rows, now, [
    { outcome: "succeeded", count: 4 },
    { outcome: "failed", count: 1 },
  ]), {
    candidate_opportunities: 5,
    provider_failures: 0,
    deterministic_ineligibility_reasons: { validator_only_reuse: 0, missing_screenshot: 0, invalid_schedule: 0,
      stale_screenshot: 0, missing_history: 0, unstable_screenshots: 0, capture_fault: 0, recommendation_not_qualified: 0 },
    recommendations: { capture_now: 1, skip_once: 4, other: 0 },
    assessment_count: 5,
    observed_count: 3,
    unobserved_count: 2,
    mature_unobserved_count: 2,
    automatic_schedule_actions: { pending: 1, applied: 1, cancelled: 1 },
    on_demand_attempts: { total: 5, succeeded: 4, failed: 1, failure_rate: 0.2 },
    policy_versions: [
      { version: "capture-policy-v2", assessments: 3 },
      { version: "legacy", assessments: 2 },
    ],
    model_versions: [
      { model: "jev-1", assessments: 2 },
      { model: "jev-2", assessments: 3 },
    ],
    skip_suggestions: {
      total: 4,
      distinct_targets: 2,
      confidence_qualified: 2,
      recorded_defer_actions: 1,
      observed_count: 2,
      changed: 1,
      unchanged: 1,
      failed: 0,
      validator_unchanged: 0,
      budget_deferred: 0,
      unobserved: 2,
      mature_unobserved: 2,
      screenshot_outcome_count: 2,
      unchanged_screenshot_rate: 0.5,
    },
  });
  const summary = summarizeCaptureIntelligenceDecisions(rows, now);
  assert.equal(summary.skip_suggestions.total, summary.recommendations.skip_once,
    "total counts every skip_once recommendation, regardless of whether policy recorded a defer action");
  assert.equal(summary.skip_suggestions.recorded_defer_actions, 1,
    "recorded actions are reported separately from all skip suggestions");
});

test("confidence counts exclude malformed probabilities and negative risk scores", () => {
  const summary = summarizeCaptureIntelligenceDecisions([
    { action: "capture", assessed_at: 1_000, decision_json: decision("skip_once", 1.01, 0.9, 0.2) },
    { action: "capture", assessed_at: 1_000, decision_json: decision("skip_once", 0.9, 0.9, -0.01) },
  ], 2_000);

  assert.equal(summary.skip_suggestions.total, 2);
  assert.equal(summary.skip_suggestions.confidence_qualified, 0);
});

test("capture quality reason summary keeps unspecified labels visible and bounds categories", () => {
  assert.deepEqual(summarizeCaptureQualityReasons([
    { quality: "incomplete", reason: "loading", count: 3 },
    { quality: "incomplete", reason: "missing_content", count: 2 },
    { quality: "incomplete", reason: null, count: 1 },
    { quality: "complete", reason: null, count: 4 },
    { quality: "incomplete", reason: "unexpected_value", count: 99 },
  ]), {
    incomplete: { loading: 3, missing_content: 2, authentication: 0, layout: 0, other: 0, unspecified: 100 },
    incomplete_total: 105,
  });
});

test("playlist readiness summary separates successful statuses from call attempt outcomes", () => {
  assert.deepEqual(summarizePlaylistReadinessAssessments([
    { deterministic_status: "ready", model: "jev-2", count: 3 },
    { deterministic_status: "review", model: "jev-2", count: 2 },
    { deterministic_status: "blocked", model: "jev-1", count: 1 },
    { deterministic_status: "unexpected", model: null, count: 5 },
  ], [
    { outcome: "succeeded", count: 6 },
    { outcome: "failed", count: 2 },
    { outcome: "unexpected", count: 5 },
  ]), {
    assessment_count: 6,
    deterministic_status: { ready: 3, review: 2, blocked: 1 },
    model_versions: [
      { model: "jev-1", assessments: 1 },
      { model: "jev-2", assessments: 5 },
    ],
    attempts: { total: 8, succeeded: 6, failed: 2, failure_rate: 0.25 },
  });
});

test("capture runtime telemetry reports header coverage without treating reserves as measurements", () => {
  const summary = summarizeCaptureRuntimeSources([
    { browser_ms_source: "reserve", browser_ms_header_status: "missing", readiness_mode: "selector", outcome: "failed", count: 5, browser_ms_total: 300_000, browser_run_elapsed_ms_total: 40_000 },
    { browser_ms_source: "reserve", browser_ms_header_status: "invalid", readiness_mode: "domcontentloaded", outcome: "succeeded", count: 10, browser_ms_total: 600_000, browser_run_elapsed_ms_total: 120_000 },
    { browser_ms_source: "response_header", browser_ms_header_status: "present", readiness_mode: "domcontentloaded", outcome: "succeeded", count: 5, browser_ms_total: 0, browser_run_elapsed_ms_total: 5_000 },
    { browser_ms_source: "response_header", browser_ms_header_status: "present", readiness_mode: "selector", outcome: "failed", count: 2, browser_ms_total: 0, browser_run_elapsed_ms_total: 50_000 },
    { browser_ms_source: "unknown", browser_ms_header_status: "unavailable", readiness_mode: "selector", outcome: "succeeded", count: 2, browser_ms_total: 0, browser_run_elapsed_ms_total: 2_000 },
  ]);
  assert.deepEqual(summary, {
    total_samples: 24,
    measured_samples: 7,
    measured_successful_samples: 5,
    measured_failed_samples: 2,
    reserve_estimated_samples: 15,
    unknown_samples: 2,
    measured_header_coverage: 7 / 24,
    provider_reported_browser_ms: 0,
    reserve_estimated_browser_ms: 900_000,
    unknown_browser_ms: null,
    billable_browser_ms: null,
    browser_run_elapsed_ms: 217_000,
    browser_ms_header_status: { present: 7, missing: 5, invalid: 10, unavailable: 2, legacy_unknown: 0 },
    readiness_modes: {
      domcontentloaded: { attempts: 15, failed: 0 },
      selector: { attempts: 9, failed: 7 },
    },
  });
});

test("capture intelligence aggregates only redacted deterministic reasons and provider failures", () => {
  const summary = summarizeCaptureIntelligenceDecisions([
    { action: "error", assessed_at: 10, deterministic_reasons_json: '["missing_history","stale_screenshot","provider_failure"]' },
    { action: "capture", assessed_at: 20, deterministic_reasons_json: '["missing_history","capture_fault"]' },
    { action: "defer_once", assessed_at: 30, deterministic_reasons_json: "[]" },
  ], 100);
  assert.equal(summary.candidate_opportunities, 3);
  assert.equal(summary.provider_failures, 1);
  assert.deepEqual(summary.deterministic_ineligibility_reasons, {
    validator_only_reuse: 0, missing_screenshot: 0, invalid_schedule: 0, stale_screenshot: 1,
    missing_history: 2, unstable_screenshots: 0, capture_fault: 1, recommendation_not_qualified: 0,
  });
  assert.deepEqual(summary.recommendations, { capture_now: 0, skip_once: 0, other: 0 });
  assert.doesNotMatch(JSON.stringify(summary), /https?:|capture_id|screenshot\.png/);
});

test("capture readiness outcome summarizer handles empty and partial modes", () => {
  assert.deepEqual(summarizeCaptureReadinessOutcomes([
    { readiness_mode: "domcontentloaded", outcome: "succeeded", count: 99 },
    { readiness_mode: "selector", outcome: "failed", count: 5 },
  ]), {
    domcontentloaded: { attempts: 99, failed: 0, failure_rate: 0 },
    selector: { attempts: 5, failed: 5, failure_rate: 1 },
  });
});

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
    { action: "capture", execution_status: "pending", policy_version: "capture-policy-v2", model: "jev-2", assessed_at: now - 3_600_000,
      observed_result: "changed", decision_json: decision("skip_once", 0.75, 0.7, 0.4) },
    { action: "capture", execution_status: "applied", policy_version: "capture-policy-v2", model: "jev-2", assessed_at: now - 3_600_000,
      observed_result: "unchanged", decision_json: decision("skip_once", 0.91, 0.85, 0.2) },
    { action: "capture", execution_status: "cancelled", policy_version: "capture-policy-v2", model: "jev-2", assessed_at: now - 49 * 3_600_000,
      observed_result: null, decision_json: decision("skip_once", 0.95, 0.95, 0.2) },
    { action: "capture", policy_version: "legacy", model: "jev-1", assessed_at: now - 3_600_000,
      observed_result: "budget_deferred", decision_json: decision("capture_now", 0.99, 0.9, 1.4) },
    { action: "defer_once", policy_version: "legacy", model: "jev-1", assessed_at: now - 49 * 3_600_000,
      observed_result: null, decision_json: decision("skip_once", 0.64, 0.49, 0.33) },
  ];

  assert.deepEqual(summarizeCaptureIntelligenceDecisions(rows, now), {
    assessment_count: 5,
    observed_count: 3,
    unobserved_count: 2,
    mature_unobserved_count: 2,
    automatic_schedule_actions: { pending: 1, applied: 1, cancelled: 1 },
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
      confidence_qualified: 2,
      recorded_defer_actions: 1,
      observed_count: 2,
      changed: 1,
      unchanged: 1,
      failed: 0,
      validator_unchanged: 0,
      budget_deferred: 0,
      unobserved: 2,
      screenshot_outcome_count: 2,
      unchanged_screenshot_rate: 0.5,
    },
  });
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

test("playlist readiness assessment summary groups deterministic status and model cohorts", () => {
  assert.deepEqual(summarizePlaylistReadinessAssessments([
    { deterministic_status: "ready", model: "jev-2", count: 3 },
    { deterministic_status: "review", model: "jev-2", count: 2 },
    { deterministic_status: "blocked", model: "jev-1", count: 1 },
    { deterministic_status: "unexpected", model: null, count: 5 },
  ]), {
    assessment_count: 6,
    deterministic_status: { ready: 3, review: 2, blocked: 1 },
    model_versions: [
      { model: "jev-1", assessments: 1 },
      { model: "jev-2", assessments: 5 },
    ],
  });
});

test("capture runtime telemetry reports header coverage without treating reserves as measurements", () => {
  const summary = summarizeCaptureRuntimeSources([
    { browser_ms_source: "reserve", browser_ms_header_status: "missing", readiness_mode: "selector", outcome: "failed", count: 5 },
    { browser_ms_source: "reserve", browser_ms_header_status: "invalid", readiness_mode: "domcontentloaded", outcome: "succeeded", count: 10 },
    { browser_ms_source: "response_header", browser_ms_header_status: "present", readiness_mode: "domcontentloaded", outcome: "succeeded", count: 5 },
    { browser_ms_source: "unknown", browser_ms_header_status: "unavailable", readiness_mode: "selector", outcome: "succeeded", count: 2 },
  ]);
  assert.deepEqual(summary, {
    total_samples: 22,
    measured_samples: 5,
    reserve_estimated_samples: 15,
    unknown_samples: 2,
    measured_header_coverage: 5 / 22,
    browser_ms_header_status: { present: 5, missing: 5, invalid: 10, unavailable: 2, legacy_unknown: 0 },
    readiness_modes: {
      domcontentloaded: { attempts: 15, failed: 0 },
      selector: { attempts: 7, failed: 5 },
    },
  });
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

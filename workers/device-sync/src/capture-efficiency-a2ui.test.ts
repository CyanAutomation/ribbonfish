import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { a2uiMetricCardComponents } from "../public/admin/a2ui-components.ts";
import {
  createCaptureEfficiencyA2uiMessage,
  renderCaptureEfficiencyA2ui,
  renderCaptureEfficiencyA2uiMessage,
} from "../public/admin/capture-efficiency-a2ui.ts";

const efficiency = {
  last_30_days: {
    browser_run_ms: { response_header: 120_000, reserve: 60_000 },
    jev_shadow_assessments: 8,
    jev_candidate_deferrals: 3,
    jev_candidate_changed: 1,
    jev_candidate_unchanged: 1,
    jev_candidate_validator_unchanged: 1,
    jev_candidate_failed: 0,
    jev_candidate_budget_deferred: 0,
    jev_candidate_unobserved: 0,
    jev_candidate_quality_reviews: { complete: 1, incomplete: 1, uncertain: 0, total: 2 },
    screenshot_quality_reviews: { complete: 4, incomplete: 2, uncertain: 1 },
    capture_intelligence: {
      mode: "automatic" as const,
      decisions: {
        assessment_count: 8,
        observed_count: 6,
        unobserved_count: 2,
        mature_unobserved_count: 1,
        policy_versions: [{ version: "capture-policy-v3-auto-skip", assessments: 8 }],
        model_versions: [{ model: "jev-2", assessments: 8 }],
        automatic_schedule_actions: { pending: 1, applied: 2, cancelled: 3 },
        on_demand_attempts: { total: 5, succeeded: 4, failed: 1, failure_rate: 0.2 },
        skip_suggestions: {
          total: 3, distinct_targets: 2, confidence_qualified: 1, recorded_defer_actions: 0, observed_count: 2,
          changed: 1, unchanged: 1, failed: 0, validator_unchanged: 0, budget_deferred: 0,
          unobserved: 1, mature_unobserved: 1, screenshot_outcome_count: 2, unchanged_screenshot_rate: 0.5,
        },
      },
      quality_reasons: { incomplete: { loading: 1, missing_content: 1, authentication: 0, layout: 0, other: 0, unspecified: 0 }, incomplete_total: 2 },
      runtime_sources: {
        total_samples: 10, measured_samples: 4, measured_successful_samples: 3, measured_failed_samples: 1, reserve_estimated_samples: 5, unknown_samples: 1,
        measured_header_coverage: 0.4,
        browser_ms_header_status: { present: 4, missing: 4, invalid: 0, unavailable: 1, legacy_unknown: 1 },
        readiness_modes: { domcontentloaded: { attempts: 8, failed: 0 }, selector: { attempts: 2, failed: 1 } },
      },
      readiness_outcomes: {
        domcontentloaded: { attempts: 8, failed: 0, failure_rate: 0 },
        selector: { attempts: 2, failed: 1, failure_rate: 0.5 },
      },
      playlist_readiness_assessments: {
        assessment_count: 2,
        deterministic_status: { ready: 1, review: 1, blocked: 0 },
        model_versions: [{ model: "jev-2", assessments: 2 }],
        attempts: { total: 2, succeeded: 1, failed: 1, failure_rate: 0.5 },
      },
    },
  },
};

test("shared A2UI metric card primitive builds a bound, reusable card subtree", () => {
  assert.deepEqual(a2uiMetricCardComponents("runtime", 2), [
    { id: "runtimeCard", component: "Card", child: "runtimeContent" },
    { id: "runtimeContent", component: "Column", children: ["runtimeLabel", "runtimeValue", "runtimeDetail"] },
    { id: "runtimeLabel", component: "Text", variant: "caption", text: { "@path": "/metrics/2/label" } },
    { id: "runtimeValue", component: "Text", variant: "body", text: { "@path": "/metrics/2/value" } },
    { id: "runtimeDetail", component: "Text", variant: "caption", text: { "@path": "/metrics/2/detail" } },
  ]);
});

test("Capture Efficiency summarizes usage, JEV outcomes, reviewed candidate quality, and reserve cues", () => {
  const message = createCaptureEfficiencyA2uiMessage([
    { duration_summary: { reserve_review: "possible_overestimate" } },
    { duration_summary: { reserve_review: "possible_underestimate" } },
    { duration_summary: { reserve_review: "insufficient_data" } },
    { capture_type: "api-dashboard", duration_summary: { reserve_review: "possible_overestimate" } },
  ], efficiency);

  assert.equal(message.createSurface.surfaceId, "captureEfficiency");
  assert.equal(message.createSurface.sendDataModel, false);
  assert.deepEqual(message.createSurface.dataModel.metrics, [
    {
      label: "Browser Run time sources",
      value: "Measured 2m 0s · reserve-estimated 1m 0s",
      detail: "Last 30 days: 4 of 10 attempts include provider-reported usage (40% header coverage): 3 successful · 1 failed. Reported 0m 0s · reserve-estimated 0m 0s · request elapsed 0m 0s. Billable usage: unknown from the response. Header present 4 · missing 4 · invalid 0 · unavailable 1 · older unclassified 1. Reserve estimates are not treated as measurements.",
    },
    {
      label: "JEV capture advice",
      value: "8 assessments · 3 skip suggestions · 1 pass the confidence gate",
      detail: "One-off capture assessments: 4 succeeded · 1 failed (20% failure rate). 0 scheduled assessment opportunities · 0 provider failures. Recommendations: 0 capture now · 0 skip once · 0 other. Deterministic ineligibility: 0 stale screenshot · 0 missing history · 0 unstable · 0 capture fault · 0 recommendation not qualified. Scheduled mode: automatic. Skip suggestions across 2 targets: 1 unchanged · 1 changed · 0 failed · 0 budget-deferred · 0 validator-only · 1 unobserved (1 older than 48 hours). Automatic one-time skips: 2 applied · 1 pending · 3 cancelled. Persistent intervals and reserves remain operator-controlled. Overall 2 outcomes pending; 1 older than 48 hours. Policies: capture-policy-v3-auto-skip: 8.",
    },
    {
      label: "Reviewed JEV suggestions",
      value: "2 reviewed screenshots",
      detail: "Complete 1 · incomplete 1 · uncertain 0. These labels belong to screenshots captured for a JEV skip suggestion.",
    },
    {
      label: "Screenshot quality reviews",
      value: "Complete 4 · incomplete 2 · uncertain 1",
      detail: "Human reviews in the last 30 days. Incomplete reasons: 1 loading · 1 missing content · 0 access screen · 0 layout · 0 other · 0 unspecified.",
    },
    {
      label: "Reserve review cues",
      value: "1 possible overestimate · 1 possible underestimate",
      detail: "1 site needs more measured data; 0 sites are not flagged. Selector waits failed 1/2 vs 0/8 default waits. Cues do not change settings.",
    },
    {
      label: "JEV playlist readiness",
      value: "2 successful assessments · 2 attempts",
      detail: "Attempts: 1 succeeded · 1 failed (50% failure rate). Deterministic status at successful assessment: 1 ready · 1 review · 0 blocked. Models: jev-2: 2. Advice is revision-bound and does not change activation checks.",
    },
  ]);
  assert.equal(message.createSurface.components.filter((component) => component.component === "Card").length, 6);
});

test("Capture Efficiency honors an explicit zero reviewed total and falls back only when total is absent", () => {
  const explicitZero = createCaptureEfficiencyA2uiMessage([], {
    last_30_days: { jev_candidate_quality_reviews: { total: 0, complete: 1 } },
  }).createSurface.dataModel.metrics[2];
  const missingTotal = createCaptureEfficiencyA2uiMessage([], {
    last_30_days: { jev_candidate_quality_reviews: { complete: 1 } },
  }).createSurface.dataModel.metrics[2];

  assert.equal(explicitZero.value, "No reviewed screenshots from JEV skip suggestions yet");
  assert.equal(missingTotal.value, "1 reviewed screenshot");
});

test("Capture Efficiency A2UI renders as safe, read-only text and keeps an empty evidence state clear", () => {
  const dom = new JSDOM("<div id='summary'><p>previous</p></div>");
  const container = dom.window.document.querySelector<HTMLElement>("#summary");
  assert.ok(container);
  const message = createCaptureEfficiencyA2uiMessage([], {});
  message.createSurface.dataModel.metrics[1].detail = "<img src=x onerror=alert(1)>";

  renderCaptureEfficiencyA2ui(container, [], {});
  renderCaptureEfficiencyA2uiMessage(container, message);

  assert.equal(container.querySelector("img"), null);
  assert.match(container.textContent ?? "", /<img src=x onerror=alert\(1\)>/);
  assert.equal(container.querySelectorAll("button").length, 0);
  assert.match(container.textContent ?? "", /No reviewed screenshots from JEV skip suggestions yet/);
  assert.match(container.textContent ?? "", /No JEV playlist-readiness attempts in the last 30 days/);
  assert.match(container.querySelector(".capture-efficiency-a2ui")?.getAttribute("aria-label") ?? "", /capture efficiency/i);
  dom.window.close();
});

test("Capture Efficiency A2UI renderer preserves the existing panel when its surface contract is invalid", () => {
  const dom = new JSDOM("<div id='summary'><p>previous</p></div>");
  const container = dom.window.document.querySelector<HTMLElement>("#summary");
  assert.ok(container);
  const message = createCaptureEfficiencyA2uiMessage([], efficiency);
  message.createSurface.components.push({ id: "unsafe", component: "Button" });

  assert.throws(() => renderCaptureEfficiencyA2uiMessage(container, message), /unsupported component/i);
  assert.equal(container.textContent, "previous");
  dom.window.close();
});

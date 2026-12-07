import test from "node:test";
import assert from "node:assert/strict";
import { compareCaptureBaseline } from "./capture-baseline.ts";

const now = 1_000_000;
const intervalSeconds = 60;
const current = { sha256: "current", captured_at: now - 10_000 };
const stableHistory = ["current", "current", "current"];

test("freshness baseline distinguishes a stale real screenshot from validator-only reuse", () => {
  const stale = compareCaptureBaseline({ now, intervalSeconds, current: { ...current, captured_at: now - 120_001 }, history: stableHistory });
  assert.equal(stale.screenshot_comparison, "real_screenshot");
  assert.equal(stale.freshness, "stale");
  assert.deepEqual(stale.ineligibility_reasons, ["stale_screenshot"]);

  const validator = compareCaptureBaseline({ now, intervalSeconds, current: null, history: stableHistory, validatorOnlyReuse: true });
  assert.equal(validator.screenshot_comparison, "validator_only_reuse");
  assert.equal(validator.freshness, "unknown");
  assert.equal(validator.stability, "unknown");
  assert.deepEqual(validator.ineligibility_reasons, ["validator_only_reuse"]);
});

test("freshness baseline reports missing history as unknown and ineligible", () => {
  const result = compareCaptureBaseline({ now, intervalSeconds, current, history: [] });
  assert.equal(result.screenshot_comparison, "real_screenshot");
  assert.equal(result.freshness, "fresh");
  assert.equal(result.stability, "unknown");
  assert.deepEqual(result.ineligibility_reasons, ["missing_history"]);
});

test("fresh and stable screenshots produce a candidate without applying an action", () => {
  const result = compareCaptureBaseline({ now, intervalSeconds, current, history: stableHistory });
  assert.deepEqual(result, {
    candidate: true,
    screenshot_comparison: "real_screenshot",
    freshness: "fresh",
    stability: "stable",
    ineligibility_reasons: [],
  });
});

test("recent real screenshots with differing hashes are unstable", () => {
  const result = compareCaptureBaseline({ now, intervalSeconds, current, history: ["current", "older", "current"] });
  assert.equal(result.stability, "unstable");
  assert.deepEqual(result.ineligibility_reasons, ["unstable_screenshots"]);
});

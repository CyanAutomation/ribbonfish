/** Read-only screenshot freshness and stability comparison. It never changes scheduling or capture behavior. */
export type CaptureBaselineReason = "validator_only_reuse" | "missing_screenshot" | "invalid_schedule" | "stale_screenshot" | "missing_history" | "unstable_screenshots";

export interface CaptureBaselineInput {
  now: number;
  intervalSeconds: number;
  current: { sha256: string; captured_at: number } | null;
  history: readonly string[];
  validatorOnlyReuse?: boolean;
}

export interface CaptureBaseline {
  candidate: boolean;
  screenshot_comparison: "real_screenshot" | "validator_only_reuse" | "unavailable";
  freshness: "fresh" | "stale" | "unknown";
  stability: "stable" | "unstable" | "unknown";
  ineligibility_reasons: CaptureBaselineReason[];
}

export function compareCaptureBaseline(input: CaptureBaselineInput): CaptureBaseline {
  if (input.validatorOnlyReuse) return result("validator_only_reuse", "unknown", "unknown", ["validator_only_reuse"]);
  if (!input.current || typeof input.current.sha256 !== "string" || !input.current.sha256) {
    return result("unavailable", "unknown", "unknown", ["missing_screenshot"]);
  }
  if (!Number.isSafeInteger(input.now) || !Number.isSafeInteger(input.intervalSeconds) || input.intervalSeconds <= 0 ||
      !Number.isSafeInteger(input.current.captured_at) || input.current.captured_at > input.now) {
    return result("real_screenshot", "unknown", "unknown", ["invalid_schedule"]);
  }
  const freshness = input.now - input.current.captured_at > input.intervalSeconds * 2_000 ? "stale" : "fresh";
  const recent = input.history.slice(0, 3);
  const stability = recent.length < 3 ? "unknown" : recent.every((hash) => hash === input.current?.sha256) ? "stable" : "unstable";
  const reasons: CaptureBaselineReason[] = [];
  if (freshness === "stale") reasons.push("stale_screenshot");
  if (stability === "unknown") reasons.push("missing_history");
  if (stability === "unstable") reasons.push("unstable_screenshots");
  return result("real_screenshot", freshness, stability, reasons);
}

function result(
  screenshot_comparison: CaptureBaseline["screenshot_comparison"],
  freshness: CaptureBaseline["freshness"],
  stability: CaptureBaseline["stability"],
  ineligibility_reasons: CaptureBaselineReason[],
): CaptureBaseline {
  return { candidate: ineligibility_reasons.length === 0, screenshot_comparison, freshness, stability, ineligibility_reasons };
}

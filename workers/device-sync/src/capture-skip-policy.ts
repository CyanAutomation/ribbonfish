/** The due-time window in which a one-time skip approval can be consumed. */
export const CAPTURE_SKIP_APPROVAL_GRACE_MS = 5 * 60_000;

/** Stable actor ID used to distinguish bounded JEV actions from operator approvals. */
export const CAPTURE_AUTOMATION_ACTOR = "jev-automation";

/** Automatic JEV skips may execute only while the current management Worker is in automatic mode. */
export function isAutomaticCaptureMode(mode: unknown): boolean {
  return mode === "automatic";
}

export type CaptureDecisionExecutionStatus = "not_applicable" | "pending" | "applied" | "cancelled";

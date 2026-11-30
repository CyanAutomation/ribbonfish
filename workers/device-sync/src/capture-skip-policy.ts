/** The due-time window in which a one-time skip approval can be consumed. */
export const CAPTURE_SKIP_APPROVAL_GRACE_MS = 5 * 60_000;

/** Stable actor ID used to distinguish bounded JEV actions from operator approvals. */
export const CAPTURE_AUTOMATION_ACTOR = "jev-automation";

export type CaptureDecisionExecutionStatus = "not_applicable" | "pending" | "applied" | "cancelled";

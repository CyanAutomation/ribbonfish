// @typecheck-node-test
import assert from "node:assert/strict";
import test from "node:test";
import {
  decideCaptureNodeEnrollment,
  isCaptureNodeFreshAndAvailable,
  makeEnrollmentRequest,
  recordCaptureNodeHeartbeat,
  updateCaptureNodeStatus,
} from "./registry.ts";

function enrollment() {
  return makeEnrollmentRequest({
    requestID: "a".repeat(64), nodeID: "capture-office-1", publicKey: "B".repeat(43),
    fingerprint: "f00d-cafe-1234", softwareVersion: "1.0.0", now: 100, expiresAt: 1000,
  });
}

function requiredValue<T>(result: { ok: true; value: T } | { ok: false; reason: string }): T {
  if (!result.ok) throw new Error(result.reason);
  return result.value;
}

test("enrollment creates an approved capture-only identity only after operator approval", () => {
  const pending = requiredValue(enrollment());
  const expired = decideCaptureNodeEnrollment(pending, "approve", "operator@example.test", 1001);
  assert.equal(expired.ok ? null : expired.reason, "enrollment_not_pending");
  const approved = requiredValue(decideCaptureNodeEnrollment(pending, "approve", "operator@example.test", 200));
  assert.equal(approved.node?.role, "capture_node");
  assert.equal(approved.node?.available, false);
  assert.equal(approved.node?.approvedBy, "operator@example.test");
});

test("heartbeat reports an approved node as available only within its freshness window", () => {
  const approved = requiredValue(decideCaptureNodeEnrollment(requiredValue(enrollment()), "approve", "operator", 200));
  const heartbeat = requiredValue(recordCaptureNodeHeartbeat(approved.node!, {
    protocol_version: "v1", software_version: "1.0.1", available: true, active_job_id: null,
  }, 300));
  assert.equal(isCaptureNodeFreshAndAvailable(heartbeat, 350, 100), true);
  assert.equal(isCaptureNodeFreshAndAvailable(heartbeat, 401, 100), false);
});

test("pausing disables a node and resuming requires a new heartbeat", () => {
  const approved = requiredValue(decideCaptureNodeEnrollment(requiredValue(enrollment()), "approve", "operator", 200)).node!;
  const heartbeat = requiredValue(recordCaptureNodeHeartbeat(approved, {
    protocol_version: "v1", software_version: "1.0.1", available: true, active_job_id: null,
  }, 300));
  const paused = requiredValue(updateCaptureNodeStatus(heartbeat, "pause", "operator", 400));
  assert.equal(paused.status, "paused");
  assert.equal(paused.available, false);
  const resumed = requiredValue(updateCaptureNodeStatus(paused, "resume", "operator", 500));
  assert.equal(resumed.status, "approved");
  assert.equal(resumed.available, false);
  assert.equal(resumed.heartbeatAt, null);
});

test("revocation is terminal", () => {
  const approved = requiredValue(decideCaptureNodeEnrollment(requiredValue(enrollment()), "approve", "operator", 200)).node!;
  const revoked = requiredValue(updateCaptureNodeStatus(approved, "revoke", "operator", 500));
  assert.equal(revoked.status, "revoked");
  assert.equal(revoked.revokedBy, "operator");
  const resumed = updateCaptureNodeStatus(revoked, "resume", "operator", 600);
  assert.equal(resumed.ok ? null : resumed.reason, "node_revoked");
});

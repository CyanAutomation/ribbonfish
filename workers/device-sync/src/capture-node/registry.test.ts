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

test("enrollment creates an approved capture-only identity only after operator approval", () => {
  const pending = enrollment();
  assert.equal(pending.ok, true);
  if (!pending.ok) return;
  const expired = decideCaptureNodeEnrollment(pending.value, "approve", "operator@example.test", 1001);
  assert.equal(expired.ok ? null : expired.reason, "enrollment_not_pending");
  const approved = decideCaptureNodeEnrollment(pending.value, "approve", "operator@example.test", 200);
  assert.equal(approved.ok, true);
  if (!approved.ok) return;
  assert.equal(approved.value.node?.role, "capture_node");
  assert.equal(approved.value.node?.available, false);
  assert.equal(approved.value.node?.approvedBy, "operator@example.test");
});

test("pause, resume, revoke, and heartbeat states fail closed", () => {
  const pending = enrollment();
  assert.equal(pending.ok, true);
  if (!pending.ok) return;
  const approved = decideCaptureNodeEnrollment(pending.value, "approve", "operator", 200);
  assert.equal(approved.ok, true);
  if (!approved.ok || !approved.value.node) return;
  const heartbeat = recordCaptureNodeHeartbeat(approved.value.node, {
    protocol_version: "v1", software_version: "1.0.1", available: true, active_job_id: null,
  }, 300);
  assert.equal(heartbeat.ok, true);
  if (!heartbeat.ok) return;
  assert.equal(isCaptureNodeFreshAndAvailable(heartbeat.value, 350, 100), true);
  assert.equal(isCaptureNodeFreshAndAvailable(heartbeat.value, 401, 100), false);
  const paused = updateCaptureNodeStatus(heartbeat.value, "pause", "operator", 400);
  assert.equal(paused.ok && paused.value.available, false);
  assert.equal(paused.ok && updateCaptureNodeStatus(paused.value, "revoke", "operator", 500).ok, true);
  if (paused.ok) {
    const revoked = updateCaptureNodeStatus(paused.value, "revoke", "operator", 500);
    assert.equal(revoked.ok, true);
    if (revoked.ok) {
      const resumed = updateCaptureNodeStatus(revoked.value, "resume", "operator", 600);
      assert.equal(resumed.ok ? null : resumed.reason, "node_revoked");
    }
  }
});

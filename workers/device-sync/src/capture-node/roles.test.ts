// @typecheck-node-test
import assert from "node:assert/strict";
import test from "node:test";
import { canAccessAdmin, canClaimCapture, canPublishCapture } from "./roles.ts";

test("capture-node and display-device roles have disjoint capabilities", () => {
  const display = { role: "display_device" as const, status: "approved" as const, capabilities: ["playlist_sync"] };
  const capture = {
    role: "capture_node" as const,
    status: "approved" as const,
    capabilities: ["capture_claim", "capture_publish"],
  };

  assert.equal(canClaimCapture(display), false);
  assert.equal(canPublishCapture(display), false);
  assert.equal(canAccessAdmin(display), false);
  assert.equal(canClaimCapture(capture), true);
  assert.equal(canPublishCapture(capture), true);
  assert.equal(canAccessAdmin(capture), false);
});

test("paused, revoked, or incomplete capture nodes cannot execute capture operations", () => {
  for (const status of ["paused", "revoked"] as const) {
    const node = { role: "capture_node" as const, status, capabilities: ["capture_claim", "capture_publish"] };
    assert.equal(canClaimCapture(node), false);
    assert.equal(canPublishCapture(node), false);
  }
  assert.equal(canClaimCapture({ role: "capture_node", status: "approved", capabilities: ["capture_publish"] }), false);
  assert.equal(canPublishCapture({ role: "capture_node", status: "approved", capabilities: ["capture_claim"] }), false);
});

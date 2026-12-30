// @typecheck-node-test
import assert from "node:assert/strict";
import test from "node:test";
import { chooseCaptureNode, acquireGlobalCaptureSlot, validateFencedCompletion, nextCaptureNodeRetryAt } from "./lease.ts";

test("node assignment is deterministic and excludes unavailable or incapable nodes", () => {
  const nodes = [
    { nodeID: "z-node", status: "approved" as const, available: true, heartbeatAt: 990, capabilities: ["capture_claim", "capture_publish"] },
    { nodeID: "b-node", status: "approved" as const, available: true, heartbeatAt: 990, capabilities: ["capture_claim", "capture_publish"] },
    { nodeID: "a-paused", status: "paused" as const, available: true, heartbeatAt: 990, capabilities: ["capture_claim", "capture_publish"] },
    { nodeID: "c-stale", status: "approved" as const, available: true, heartbeatAt: 100, capabilities: ["capture_claim", "capture_publish"] },
  ];
  assert.equal(chooseCaptureNode("capture-1", nodes, 1000, 200)?.nodeID, "b-node");
  assert.equal(chooseCaptureNode("capture-1", nodes, 1000, 200)?.nodeID,
    chooseCaptureNode("capture-1", [...nodes].reverse(), 1000, 200)?.nodeID);
});

test("the shared slot serializes cloud and node attempts and fences expired or cross-node results", () => {
  const initial = { generation: 8, ownerType: "capture_node" as const, ownerID: "node-a", leaseUntil: 1200 };
  assert.equal(acquireGlobalCaptureSlot(initial, { ownerType: "cloudflare", ownerID: "queue" }, 1000, 500).acquired, false);
  const replacement = acquireGlobalCaptureSlot(initial, { ownerType: "capture_node", ownerID: "node-b" }, 1200, 500);
  assert.equal(replacement.acquired, true);
  assert.equal(replacement.slot?.generation, 9);
  assert.equal(validateFencedCompletion(replacement.slot!, { ownerType: "capture_node", ownerID: "node-a", generation: 8 }, 1201), false);
  assert.equal(validateFencedCompletion(replacement.slot!, { ownerType: "capture_node", ownerID: "node-b", generation: 9 }, 1201), true);
  assert.equal(validateFencedCompletion(replacement.slot!, { ownerType: "cloudflare", ownerID: "node-b", generation: 9 }, 1201), false);
  assert.equal(validateFencedCompletion(replacement.slot!, { ownerType: "capture_node", ownerID: "node-b", generation: 9 }, 1700), false);
  const cloudSlot = acquireGlobalCaptureSlot(replacement.slot, { ownerType: "cloudflare", ownerID: "browser-run" }, 1700, 500).slot!;
  assert.equal(validateFencedCompletion(cloudSlot, { ownerType: "cloudflare", ownerID: "browser-run", generation: 10 }, 1701), true);
});

test("node retry backoff is bounded and deterministic", () => {
  assert.equal(nextCaptureNodeRetryAt(1, 1000), 6000);
  assert.equal(nextCaptureNodeRetryAt(2, 1000), 31000);
  assert.equal(nextCaptureNodeRetryAt(20, 1000), 301000);
});

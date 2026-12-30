// @typecheck-node-test
import assert from "node:assert/strict";
import test from "node:test";
import {
  createCaptureNodeManagementApi,
  type CaptureNodeManagementStore,
  type CaptureProviderSelection,
} from "./management-api.ts";

const NOW = 1_730_000_000_000;

class MemoryManagementStore implements CaptureNodeManagementStore {
  readonly node = {
    node_id: "node-office", status: "approved" as const, fingerprint: "f00d-cafe-1234", software_version: "1.0.0",
    capabilities: ["capture_claim", "capture_publish"], available: true, last_heartbeat_at: NOW - 1000,
    last_capture_at: NOW - 2000, last_capture_outcome: "succeeded" as const, last_error_code: null,
  };
  readonly captureTypes = new Map([["browser-1", "browser-screenshot"], ["api-1", "api-dashboard"]]);
  readonly selections: Array<{ captureID: string; selection: CaptureProviderSelection; actorID: string }> = [];
  readonly transitions: Array<{ nodeID: string; action: string; actorID: string }> = [];
  readonly approvals: Array<{ requestID: string; actorID: string }> = [];
  async listPendingEnrollments() {
    return [{ request_id: "a".repeat(64), node_id: "node-pending", fingerprint: "dead-beef-1234",
      software_version: "1.0.1", expires_at: NOW + 1000 }];
  }
  async listNodes() { return [this.node]; }
  async decideEnrollment(requestID: string, decision: "approve" | "reject", actorID: string) {
    this.approvals.push({ requestID, actorID });
    return decision === "approve" ? "approved" as const : "rejected" as const;
  }
  async updateNodeStatus(nodeID: string, action: "pause" | "resume" | "revoke", actorID: string) {
    this.transitions.push({ nodeID, action, actorID });
    return "updated" as const;
  }
  async setCaptureProvider(captureID: string, selection: CaptureProviderSelection, actorID: string) {
    this.selections.push({ captureID, selection, actorID });
    if (!this.captureTypes.has(captureID)) return "capture_not_found" as const;
    if (this.captureTypes.get(captureID) !== "browser-screenshot" && selection.provider === "capture_node") return "api_dashboard" as const;
    if (selection.provider === "capture_node" && selection.node_id !== this.node.node_id) return "node_not_approved" as const;
    if (selection.provider === "capture_node" && !this.node.available) return "node_unavailable" as const;
    return "updated" as const;
  }
}

test("management controls stay default-off and preserve the Cloudflare Access identity boundary", async () => {
  const store = new MemoryManagementStore();
  let identityReads = 0;
  const disabled = createCaptureNodeManagementApi({ enabled: false, store,
    resolveAccessIdentity: async () => { identityReads += 1; return "operator@example.test"; }, now: () => NOW });
  assert.equal((await disabled(new Request("https://worker.example.test/admin/api/capture-nodes")))?.status, 404);
  assert.equal(identityReads, 0);
  const unauthenticated = createCaptureNodeManagementApi({ enabled: true, store, resolveAccessIdentity: async () => null, now: () => NOW });
  assert.equal((await unauthenticated(new Request("https://worker.example.test/admin/api/capture-nodes")))?.status, 401);
});

test("management middleware leaves unrelated paths containing provider text to the main router", async () => {
  const store = new MemoryManagementStore();
  let identityReads = 0;
  const api = createCaptureNodeManagementApi({ enabled: true, store,
    resolveAccessIdentity: async () => { identityReads += 1; return null; }, now: () => NOW });
  assert.equal(await api(new Request("https://worker.example.test/internal/provider-probe")), null);
  assert.equal(await api(new Request("https://worker.example.test/admin/api/captures/browser-1/provider-extra")), null);
  assert.equal(identityReads, 0);
});

test("authorized management API lists health and records approve, pause, resume, and revoke actions", async () => {
  const store = new MemoryManagementStore();
  const api = createCaptureNodeManagementApi({ enabled: true, store,
    resolveAccessIdentity: async () => "operator@example.test", now: () => NOW });
  const list = await api(new Request("https://worker.example.test/admin/api/capture-nodes"));
  assert.equal(list?.status, 200);
  assert.equal((await list?.json() as Array<{ available: boolean }>)[0].available, true);
  const pending = await api(new Request("https://worker.example.test/admin/api/capture-nodes/enrollment-requests"));
  assert.equal(pending?.status, 200);
  assert.equal((await pending?.json() as Array<{ node_id: string }>)[0].node_id, "node-pending");

  const emptyJSON = { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" };
  const requestID = "a".repeat(64);
  assert.equal((await api(new Request(`https://worker.example.test/admin/api/capture-nodes/enrollment-requests/${requestID}/approve`, emptyJSON)))?.status, 200);
  for (const action of ["pause", "resume", "revoke"]) {
    assert.equal((await api(new Request(`https://worker.example.test/admin/api/capture-nodes/node-office/${action}`, emptyJSON)))?.status, 200);
  }
  assert.deepEqual(store.approvals, [{ requestID, actorID: "operator@example.test" }]);
  assert.deepEqual(store.transitions.map(({ action }) => action), ["pause", "resume", "revoke"]);
  assert.ok(store.transitions.every(({ actorID }) => actorID === "operator@example.test"));
});

test("provider selection accepts only approved healthy nodes for browser screenshots", async () => {
  const store = new MemoryManagementStore();
  const api = createCaptureNodeManagementApi({ enabled: true, store,
    resolveAccessIdentity: async () => "operator@example.test", now: () => NOW });
  const patch = (captureID: string, body: unknown) => api(new Request(
    `https://worker.example.test/admin/api/captures/${captureID}/provider`,
    { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) },
  ));
  assert.equal((await patch("browser-1", { provider: "capture_node", node_id: "node-office" }))?.status, 200);
  assert.equal((await patch("browser-1", { provider: "capture_node", node_id: "unapproved" }))?.status, 409);
  assert.equal((await patch("api-1", { provider: "capture_node", node_id: "node-office" }))?.status, 400);
  assert.equal((await patch("browser-1", { provider: "cloudflare" }))?.status, 200);
  assert.equal((await patch("browser-1", { provider: "capture_node", node_id: "node-office", extra: true }))?.status, 400);
  assert.equal(store.selections[0].actorID, "operator@example.test");

  store.node.available = false;
  assert.equal((await patch("browser-1", { provider: "capture_node", node_id: "node-office" }))?.status, 409);
});

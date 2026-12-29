// @typecheck-node-test
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import test from "node:test";
import {
  createCaptureNodeManagementPanel,
  createCaptureProviderControl,
} from "../public/admin/capture-node-controls.ts";
import type { CaptureNodeManagementSummary } from "./capture-node/management-api.ts";

function registeredNode(overrides: Partial<CaptureNodeManagementSummary> = {}): CaptureNodeManagementSummary {
  return {
    node_id: "node-office", status: "approved", fingerprint: "f00d-cafe-1234", software_version: "1.0.0",
    capabilities: ["capture_claim", "capture_publish"], available: true, last_heartbeat_at: 1000,
    last_capture_at: 900, last_capture_outcome: "succeeded", last_error_code: null,
    ...overrides,
  };
}

test("provider selector is absent when disabled and for API dashboards", () => {
  const { document } = new JSDOM("<!doctype html><body></body>").window;
  assert.equal(createCaptureProviderControl({ ownerDocument: document, captureID: "browser-1", captureType: "browser-screenshot",
    enabled: false, provider: "cloudflare", nodeID: null, nodes: [] }), null);
  assert.equal(createCaptureProviderControl({ ownerDocument: document, captureID: "api-1", captureType: "api-dashboard",
    enabled: true, provider: "cloudflare", nodeID: null, nodes: [registeredNode()] }), null);
});

test("provider selector shows exact node health and keeps an offline assignment without fallback", () => {
  const { document } = new JSDOM("<!doctype html><body></body>").window;
  const offline = registeredNode({ available: false, last_capture_outcome: "failed" });
  const control = createCaptureProviderControl({ ownerDocument: document, captureID: "browser-1", captureType: "browser-screenshot",
    enabled: true, provider: "capture_node", nodeID: offline.node_id, nodes: [offline] });
  assert.ok(control);
  const select = control.querySelector("select");
  assert.ok(select);
  assert.equal(select.value, "capture_node:node-office");
  assert.equal(select.querySelector<HTMLOptionElement>("option[value='capture_node:node-office']")?.disabled, true);
  assert.match(control.textContent ?? "", /offline/i);
  assert.match(control.textContent ?? "", /no automatic Cloudflare fallback/i);
});

test("provider selector calls the documented management API when an approved node is selected", async () => {
  const { document } = new JSDOM("<!doctype html><body></body>").window;
  const requests: Array<{ path: string; body: unknown }> = [];
  const control = createCaptureProviderControl({ ownerDocument: document, captureID: "browser-1", captureType: "browser-screenshot",
    enabled: true, provider: "cloudflare", nodeID: null, nodes: [registeredNode()],
    update: async (path, init) => { requests.push({ path, body: JSON.parse(String(init.body)) }); return {}; },
  });
  assert.ok(control);
  const select = control.querySelector("select");
  assert.ok(select);
  assert.equal(select.getAttribute("aria-label"), "Screenshot provider");
  assert.match(select.querySelector("option[value='capture_node:node-office']")?.textContent ?? "", /Archerfish agent/);
  select.value = "capture_node:node-office";
  select.dispatchEvent(new document.defaultView!.Event("change"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(requests, [{ path: "/admin/api/captures/browser-1/provider", body: { provider: "capture_node", node_id: "node-office" } }]);
});

test("management panel has explicit empty state and uses approve, disable, enable, and revoke routes", async () => {
  const { document } = new JSDOM("<!doctype html><body></body>").window;
  const empty = createCaptureNodeManagementPanel({ ownerDocument: document, enabled: true, nodes: [], pendingEnrollments: [] });
  assert.match(empty.textContent ?? "", /No pending Archerfish agent enrollments/);
  assert.match(empty.textContent ?? "", /No Archerfish agents enrolled yet/);
  assert.equal(empty.getAttribute("aria-label"), "Archerfish agent management");

  const calls: string[] = [];
  const panel = createCaptureNodeManagementPanel({
    ownerDocument: document,
    enabled: true,
    nodes: [registeredNode(), registeredNode({ node_id: "node-paused", status: "paused", available: false })],
    pendingEnrollments: [{ request_id: "a".repeat(64), node_id: "node-pending", fingerprint: "dead-beef-1234", software_version: "1.0.1", expires_at: 2000 }],
    request: async (path) => { calls.push(path); return {}; },
    confirmRevoke: async () => true,
  });
  assert.match(panel.textContent ?? "", /succeeded/);
  const buttons = [...panel.querySelectorAll("button")];
  for (const label of ["Approve", "Disable agent", "Enable agent", "Revoke agent"]) {
    const actions = buttons.filter((item) => item.textContent === label);
    assert.ok(actions.length > 0, `${label} control exists`);
    for (const action of actions) action.click();
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls.sort(), [
    `/admin/api/capture-nodes/enrollment-requests/${"a".repeat(64)}/approve`,
    "/admin/api/capture-nodes/node-office/pause",
    "/admin/api/capture-nodes/node-office/revoke",
    "/admin/api/capture-nodes/node-paused/resume",
    "/admin/api/capture-nodes/node-paused/revoke",
  ].sort());
});

// @typecheck-node-test
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { test } from "node:test";
import { createApiDashboardHostMetrics } from "../public/admin/api-dashboard-host-metrics.ts";

test("host request metrics are a reusable accessible component with safe host text", () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  const metrics = createApiDashboardHostMetrics([{
    host: "<img src=x onerror=alert(1)>", requestCount: 4, cacheHitCount: 2, queuedRequestCount: 3,
    cooldownSkippedRequestCount: 1, queueWaitMs: 750, peakConcurrency: 1,
  }], dom.window.document);
  assert.ok(metrics);
  assert.equal(metrics.tagName, "SECTION");
  assert.match(metrics.textContent ?? "", /Per-host request pressure/);
  assert.match(metrics.textContent ?? "", /4 requests/);
  assert.match(metrics.textContent ?? "", /2 worker cache hits/);
  assert.match(metrics.textContent ?? "", /1 max in flight/);
  assert.match(metrics.textContent ?? "", /3 queued/);
  assert.match(metrics.textContent ?? "", /750 ms limiter wait/);
  assert.equal(metrics.querySelector("img"), null);
  assert.equal(createApiDashboardHostMetrics([], dom.window.document), null);
  dom.window.close();
});

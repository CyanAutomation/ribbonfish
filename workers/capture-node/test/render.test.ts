import assert from "node:assert/strict";
import test from "node:test";
import type { Browser } from "playwright";
import { CaptureNodeRenderError, renderAssignedCapture } from "../src/render.ts";
import type { AssignedCaptureJob } from "../../device-sync/src/capture-node/protocol.ts";

function job(): AssignedCaptureJob {
  return {
    protocol_version: "v1", job_id: "job-1", capture_id: "capture-1", generation: 7, lease_until: Date.now() + 30_000,
    provider_scope: "capture-node/node-test/v1",
    render: { url: "https://status.example.test/", allowed_hosts: ["status.example.test"],
      viewport: { width: 320, height: 240 }, wait_for_selector: "main", timeout_ms: 5000 },
  };
}

function png(): Uint8Array {
  return Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAUAAAADwAQAAAABZVoDGAAAAIElEQVR4nO3BgQAAAADDoPlTH+ECVQEAAAAAAAAAAMA3JnAAAUpU78EAAAAASUVORK5CYII=", "base64"));
}

function wrongDimensionPng(): Uint8Array {
  return Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAT8AAADwAQAAAABeFF7TAAAAIElEQVR4nO3BgQAAAADDoPlTH+ECVQEAAAAAAAAAAMA3JnAAAUpU78EAAAAASUVORK5CYII=", "base64"));
}

test("render uses a fresh sandboxed browser context, enforces per-request hosts, and validates PNG dimensions", async () => {
  type MockRoute = { request(): { url(): string }; abort(reason: string): Promise<void>; continue(): Promise<void> };
  type MockRouteHandler = (route: MockRoute) => Promise<void>;
  const observed: { launchOptions?: Record<string, unknown>; routeHandler?: MockRouteHandler } = {};
  let contextClosed = 0;
  let browserClosed = 0;
  let continued = 0;
  let aborted = 0;
  const fakeBrowser = {
    newContext: async (options: Record<string, unknown>) => {
      assert.deepEqual(options.viewport, { width: 320, height: 240 });
      assert.equal(options.serviceWorkers, "block");
      return {
        newPage: async () => ({
          route: async (_pattern: string, handler: MockRouteHandler) => { observed.routeHandler = handler; },
          goto: async (url: string) => {
            assert.equal(url, "https://status.example.test/");
            assert.ok(observed.routeHandler);
            await observed.routeHandler({ request: () => ({ url: () => url }), abort: async () => { aborted += 1; }, continue: async () => { continued += 1; } });
          },
          locator: (selector: string) => ({ waitFor: async (options: { state: string }) => {
            assert.equal(selector, "main"); assert.equal(options.state, "visible");
          } }),
          screenshot: async () => png(),
        }),
        close: async () => { contextClosed += 1; },
      };
    },
    close: async () => { browserClosed += 1; },
  } as unknown as Browser;
  const output = await renderAssignedCapture(job(), ["status.example.test"], "http://capture-egress:3128", async (options) => {
    observed.launchOptions = options as unknown as Record<string, unknown>;
    return fakeBrowser;
  });
  assert.deepEqual(output.png, png());
  assert.equal(output.width, 320);
  assert.equal(output.height, 240);
  assert.ok(output.elapsed_ms >= 0);
  assert.deepEqual(observed.launchOptions?.proxy, { server: "http://capture-egress:3128" });
  assert.equal(observed.launchOptions?.chromiumSandbox, true, "the production launch path must explicitly enable Chromium sandboxing");
  assert.equal((observed.launchOptions?.args as string[]).includes("--no-sandbox"), false);
  assert.equal((observed.launchOptions?.args as string[]).includes("--disable-setuid-sandbox"), false);
  assert.equal(continued, 1);
  assert.equal(aborted, 0);
  assert.equal(contextClosed, 1);
  assert.equal(browserClosed, 1);
  assert.ok(observed.routeHandler);
  await observed.routeHandler({ request: () => ({ url: () => "https://evil.example.test/" }), abort: async () => { aborted += 1; }, continue: async () => { continued += 1; } });
  assert.equal(aborted, 1);
  assert.equal(continued, 1);
});

test("render rejects invalid assignments before browser launch and wrong-sized PNG after capture", async () => {
  const source = job();
  const invalid = { ...source, render: { ...source.render, url: "http://status.example.test/" } };
  let launched = false;
  await assert.rejects(renderAssignedCapture(invalid, ["status.example.test"], "http://capture-egress:3128", async () => {
    launched = true;
    throw new Error("unexpected launch");
  }), (error: unknown) => error instanceof CaptureNodeRenderError && error.code === "egress_denied");
  assert.equal(launched, false);

  const fakeBrowser = {
    newContext: async () => ({
      newPage: async () => ({ route: async () => {}, goto: async () => {}, locator: () => ({ waitFor: async () => {} }),
        screenshot: async () => wrongDimensionPng() }),
      close: async () => {},
    }),
    close: async () => {},
  } as unknown as Browser;
  await assert.rejects(renderAssignedCapture(job(), ["status.example.test"], "http://capture-egress:3128", async () => fakeBrowser),
    (error: unknown) => error instanceof CaptureNodeRenderError && error.code === "payload_invalid");
});

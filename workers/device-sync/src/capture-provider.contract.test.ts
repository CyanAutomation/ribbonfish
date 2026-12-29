import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { CloudflareBrowserRunCaptureProvider } from "./cloudflare-browser-run-provider.ts";
import type { CaptureProvider, CaptureRenderSpec } from "./capture-provider.ts";

const png = new Uint8Array(await readFile(new URL("../../../agent/defaults/assets/service-health.png", import.meta.url)));

function readDimensions(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

const spec: CaptureRenderSpec = {
  url: "https://example.com/dashboard",
  allowed_hosts: ["example.com"],
  viewport: { width: 1280, height: 720 },
  wait_for_selector: "main .ready",
  timeout_ms: 45_000,
};

test("Cloudflare Browser Run implements the provider contract and preserves screenshot options and usage evidence", async () => {
  let call: { action: string; options: Record<string, unknown> } | undefined;
  const provider: CaptureProvider = new CloudflareBrowserRunCaptureProvider({
    async quickAction(action: string, options: Record<string, unknown>) {
      call = { action, options };
      return new Response(png, { headers: { "Content-Type": "image/png", "X-Browser-Ms-Used": "1234" } });
    },
  });

  const result = await provider.render(spec);

  assert.equal(call?.action, "screenshot");
  assert.deepEqual(call?.options, {
    url: spec.url,
    viewport: spec.viewport,
    screenshotOptions: { type: "png", fullPage: false },
    gotoOptions: { waitUntil: "domcontentloaded", timeout: spec.timeout_ms },
    waitForSelector: { selector: spec.wait_for_selector },
  });
  assert.deepEqual(result.png, png);
  assert.deepEqual({ width: result.width, height: result.height }, readDimensions(png));
  assert.equal(Number.isSafeInteger(result.elapsed_ms), true);
  assert.deepEqual(result.usage, {
    provider: "cloudflare-browser-run",
    milliseconds: 1234,
    header_status: "present",
  });
});

test("provider failures expose stable retry, status, started, timing, and usage evidence", async () => {
  const provider = new CloudflareBrowserRunCaptureProvider({
    async quickAction() { throw new Error("fixture transport failure"); },
  });

  await assert.rejects(provider.render(spec), (error) => {
    assert.equal(error.name, "CaptureProviderError");
    assert.equal(error.classification, "transport");
    assert.equal(error.retryable, true);
    assert.equal(error.status, null);
    assert.equal(error.started, true);
    assert.equal(Number.isSafeInteger(error.elapsed_ms), true);
    assert.deepEqual(error.usage, {
      provider: "cloudflare-browser-run",
      milliseconds: 0,
      header_status: "unavailable",
    });
    return true;
  });
});

test("an unavailable Browser Run binding is retryable but is not reported as started", async () => {
  const provider = new CloudflareBrowserRunCaptureProvider(undefined);

  await assert.rejects(provider.render(spec), (error) => {
    assert.equal(error.message, "Browser Run binding is unavailable.");
    assert.equal(error.classification, "unavailable");
    assert.equal(error.retryable, true);
    assert.equal(error.started, false);
    return true;
  });
});

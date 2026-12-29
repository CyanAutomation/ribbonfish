import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  captureScreenshot,
  parseBrowserUsageHeader,
  normalizeCaptureURL,
  validateCaptureTargetURL,
  validateCaptureSettings,
} from "./capture.ts";
import type { CaptureProvider, CaptureRenderSpec } from "./capture-provider.ts";

const png = new Uint8Array(await readFile(new URL("../../../agent/defaults/assets/service-health.png", import.meta.url)));

test("capture URLs require canonical public HTTPS hostnames", () => {
  assert.equal(normalizeCaptureURL("https://Example.com/dashboard#status"), "https://example.com/dashboard#status");
  for (const url of [
    "http://example.com",
    "https://user:pass@example.com/",
    "https://localhost/",
    "https://worker.local/",
    "https://127.0.0.1/",
    "https://169.254.169.254/latest/meta-data/",
    "https://[::1]/",
    "https://example.com:8443/",
  ]) {
    assert.throws(() => normalizeCaptureURL(url), /public HTTPS URL/i, url);
  }
});

test("capture host allowlist is optional and enforces exact hostnames when populated", () => {
  for (const allowedHosts of [undefined, "", "  ,  "]) {
    assert.equal(validateCaptureTargetURL("https://Example.com/page", allowedHosts), "https://example.com/page");
    assert.throws(() => validateCaptureTargetURL("https://127.0.0.1/", allowedHosts), /public HTTPS URL/i);
  }
  assert.equal(validateCaptureTargetURL("https://example.com/", " OTHER.example, Example.com "), "https://example.com/");
  assert.throws(() => validateCaptureTargetURL("https://www.example.com/", "example.com"), /allowlist/i);
});

test("capture settings accept only the supported capture intervals and bounded viewport", () => {
  assert.deepEqual(validateCaptureSettings({
    capture_interval_seconds: 900,
    viewport: { width: 1920, height: 1080 },
  }), {
    capture_interval_seconds: 900,
    viewport_width: 1920,
    viewport_height: 1080,
    wait_for_selector: null,
  });
  for (const capture_interval_seconds of [10800, 43200]) {
    assert.equal(validateCaptureSettings({
      capture_interval_seconds,
      viewport: { width: 1920, height: 1080 },
    }).capture_interval_seconds, capture_interval_seconds);
  }
  for (const input of [
    { capture_interval_seconds: 300, viewport: { width: 1920, height: 1080 } },
    { capture_interval_seconds: 900, viewport: { width: 0, height: 1080 } },
    { capture_interval_seconds: 4096, viewport: { width: 4096, height: 2160 } },
    { capture_interval_seconds: 60.5, viewport: { width: 1920, height: 1080 } },
  ]) {
    assert.throws(() => validateCaptureSettings(input));
  }
  assert.equal(validateCaptureSettings({
    capture_interval_seconds: 900,
    viewport: { width: 1920, height: 1080 },
    wait_for_selector: "  main .status-card  ",
  }).wait_for_selector, "main .status-card");
  assert.equal(validateCaptureSettings({
    capture_interval_seconds: 900,
    viewport: { width: 1920, height: 1080 },
    wait_for_selector: " ",
  }).wait_for_selector, null);
  for (const wait_for_selector of [42, "x".repeat(257), "main\nscript"]) {
    assert.throws(() => validateCaptureSettings({
      capture_interval_seconds: 900,
      viewport: { width: 1920, height: 1080 },
      wait_for_selector,
    }), /selector/i);
  }
});

test("Browser Run usage header parsing distinguishes missing, malformed, and measured zero values", () => {
  assert.deepEqual(parseBrowserUsageHeader("1234"), { milliseconds: 1234, status: "present" });
  assert.deepEqual(parseBrowserUsageHeader("0"), { milliseconds: 0, status: "present" });
  assert.deepEqual(parseBrowserUsageHeader(null), { milliseconds: 0, status: "missing" });
  assert.deepEqual(parseBrowserUsageHeader("unknown"), { milliseconds: 0, status: "invalid" });
  assert.deepEqual(parseBrowserUsageHeader("9007199254740992"), { milliseconds: 0, status: "invalid" });
});

test("browser capture validates its response and stores bytes through the shared asset path", async () => {
  const writes: { key: string; bytes: Uint8Array }[] = [];
  const env = {
    DB: undefined,
    CAPTURE_ALLOWED_HOSTS: "example.com",
    BROWSER: {
      async quickAction(action: string, options: { url: string; viewport: { width: number; height: number }; screenshotOptions: { type: string; fullPage: boolean }; waitForSelector: { selector: string } }) {
        assert.equal(action, "screenshot");
        assert.equal(options.url, "https://example.com/");
        assert.deepEqual(options.viewport, { width: 1280, height: 720 });
        assert.deepEqual(options.screenshotOptions, { type: "png", fullPage: false });
        assert.deepEqual(options.waitForSelector, { selector: "main .ready" });
        return new Response(png, {
          headers: { "Content-Type": "image/png", "X-Browser-Ms-Used": "1234" },
        });
      },
    },
    ASSETS: {
      async head() { return null; },
      async put(key: string, bytes: Uint8Array) { writes.push({ key, bytes: new Uint8Array(bytes) }); },
    },
  };

  const startedAt = Date.now();
  const result = await captureScreenshot({
    url: "https://example.com/",
    viewport_width: 1280,
    viewport_height: 720,
    wait_for_selector: "main .ready",
  }, env);

  assert.equal(result.size, png.byteLength);
  assert.equal(Number.isSafeInteger(result.captured_at), true);
  assert.equal(result.captured_at >= startedAt && result.captured_at <= Date.now(), true,
    "capture time is recorded after Browser Run returned the screenshot");
  assert.equal(result.browserMs, 1234);
  assert.equal(result.browserMsHeaderStatus, "present");
  assert.match(result.sha256, /^[a-f0-9]{64}$/);
  assert.equal(writes[0].key, `assets/${result.sha256}`);
  assert.deepEqual(writes[0].bytes, png);
});

test("an unavailable default Browser Run binding keeps precedence over selector validation", async () => {
  const env = {
    DB: undefined,
    CAPTURE_ALLOWED_HOSTS: "example.com",
    BROWSER: undefined,
    ASSETS: { async head() { return null; }, async put() {} },
  };

  await assert.rejects(captureScreenshot({
    url: "https://example.com/",
    viewport_width: 1280,
    viewport_height: 720,
    wait_for_selector: 42 as unknown as string,
  }, env), /Browser Run binding is unavailable/);
});

test("the common capture path validates before calling an injected provider and publishes its PNG through the shared asset store", async () => {
  const writes: { key: string; bytes: Uint8Array }[] = [];
  let observedSpec: CaptureRenderSpec | undefined;
  const provider: CaptureProvider = {
    async render(spec) {
      observedSpec = spec;
      const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
      return { png, width: view.getUint32(16), height: view.getUint32(20), elapsed_ms: 18 };
    },
  };
  const env = {
    DB: undefined,
    CAPTURE_ALLOWED_HOSTS: " Example.com, OTHER.example ",
    BROWSER: undefined,
    ASSETS: {
      async head() { return null; },
      async put(key: string, bytes: Uint8Array) { writes.push({ key, bytes: new Uint8Array(bytes) }); },
    },
  };

  const result = await captureScreenshot({
    url: "https://Example.com/dashboard",
    viewport_width: 1280,
    viewport_height: 720,
    wait_for_selector: " main .ready ",
  }, env, provider);

  assert.deepEqual(observedSpec, {
    url: "https://example.com/dashboard",
    allowed_hosts: ["example.com", "other.example"],
    viewport: { width: 1280, height: 720 },
    wait_for_selector: "main .ready",
    timeout_ms: 45_000,
  });
  assert.equal(result.size, png.byteLength);
  assert.equal(result.browserRunElapsedMs, 0);
  assert.equal(result.browserStarted, true);
  assert.equal(result.browserMsHeaderStatus, "unavailable");
  assert.equal(writes[0].key, `assets/${result.sha256}`);
  assert.deepEqual(writes[0].bytes, png);
});

test("the common capture path rejects provider metadata that disagrees with its PNG before publishing", async () => {
  let writes = 0;
  const provider: CaptureProvider = {
    async render() {
      return { png, width: 1, height: 1, elapsed_ms: 18 };
    },
  };
  const env = {
    DB: undefined,
    CAPTURE_ALLOWED_HOSTS: "example.com",
    BROWSER: undefined,
    ASSETS: {
      async head() { return null; },
      async put() { writes++; },
    },
  };

  await assert.rejects(captureScreenshot({
    url: "https://example.com/",
    viewport_width: 1280,
    viewport_height: 720,
  }, env, provider), /inconsistent PNG dimensions/);
  assert.equal(writes, 0);
});

test("browser capture rejects error and non-PNG responses without storing an asset", async () => {
  let writes = 0;
  const env = {
    DB: undefined,
    CAPTURE_ALLOWED_HOSTS: "example.com",
    BROWSER: { async quickAction() { return new Response("upstream failed", { status: 503 }); } },
    ASSETS: { async head() { return null; }, async put() { writes += 1; } },
  };
  await assert.rejects(
    captureScreenshot({ url: "https://example.com/", viewport_width: 1280, viewport_height: 720 }, env),
    (error) => error instanceof Error && /Browser Run.*503/i.test(error.message) && "browserStarted" in error && error.browserStarted === true,
  );
  env.BROWSER.quickAction = async () => new Response("not a png", { headers: { "Content-Type": "text/html" } });
  await assert.rejects(captureScreenshot({ url: "https://example.com/", viewport_width: 1280, viewport_height: 720 }, env), /PNG/i);
  assert.equal(writes, 0);
});

test("browser capture rejects oversized and invalid PNG bodies before shared asset publication", async () => {
  let writes = 0;
  const env = {
    DB: undefined,
    CAPTURE_ALLOWED_HOSTS: "example.com",
    BROWSER: {
      async quickAction() {
        return new Response(new Uint8Array([1]), {
          headers: { "Content-Type": "image/png", "Content-Length": String((32 << 20) + 1) },
        });
      },
    },
    ASSETS: { async head() { return null; }, async put() { writes += 1; } },
  };
  const target = { url: "https://example.com/", viewport_width: 1280, viewport_height: 720 };

  await assert.rejects(captureScreenshot(target, env), /Screenshot exceeds the configured image size limit/i);
  env.BROWSER.quickAction = async () => new Response("not a png", { headers: { "Content-Type": "image/png" } });
  await assert.rejects(captureScreenshot(target, env), /invalid PNG screenshot/i);
  assert.equal(writes, 0);
});

test("browser capture does not navigate to hosts outside the configured capture allowlist", async () => {
  let browserCalls = 0;
  const env = {
    DB: undefined,
    CAPTURE_ALLOWED_HOSTS: "example.com",
    BROWSER: { async quickAction() { browserCalls += 1; throw new Error("must not start browser"); } },
    ASSETS: { async head() { return null; }, async put() { throw new Error("must not store asset"); } },
  };

  await assert.rejects(
    captureScreenshot({ url: "https://attacker.example/", viewport_width: 1280, viewport_height: 720 }, env),
    /allowlist/i,
  );
  assert.equal(browserCalls, 0);
});

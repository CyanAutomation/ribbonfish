import { isPNG, MAX_ASSET_BYTES } from "./asset-store.ts";
import { CaptureProviderError, type BrowserRunUsageEvidence, type CaptureProvider, type CaptureRenderResult, type CaptureRenderSpec } from "./capture-provider.ts";
import { readBoundedStream } from "./read-bounded-stream.ts";

interface BrowserRunCaptureBinding {
  quickAction(action: "screenshot", options: {
    url: string;
    viewport: { width: number; height: number };
    screenshotOptions: { type: "png"; fullPage: false };
    gotoOptions: { waitUntil: "domcontentloaded"; timeout: number };
    waitForSelector?: { selector: string };
  }): Promise<Response>;
}

export class CloudflareBrowserRunCaptureProvider implements CaptureProvider {
  private readonly browser: BrowserRunCaptureBinding | null | undefined;

  constructor(browser: BrowserRunCaptureBinding | null | undefined) {
    this.browser = browser;
  }

  async render(spec: CaptureRenderSpec): Promise<CaptureRenderResult> {
    const { response, startedAt } = await requestScreenshot(this.browser, spec);
    const usage = readUsageEvidence(response);
    const completedRequest = {
      started: true,
      elapsed_ms: elapsedSince(startedAt),
      usage,
    };
    assertScreenshotResponse(response, completedRequest);
    const png = await readBoundedBody(response, MAX_ASSET_BYTES, completedRequest);
    if (!isPNG(png)) throw invalidScreenshotError("Browser Run returned an invalid PNG screenshot.", completedRequest);
    const dimensions = pngDimensions(png);
    return { png, ...dimensions, elapsed_ms: completedRequest.elapsed_ms, usage };
  }
}

async function requestScreenshot(browser: BrowserRunCaptureBinding | null | undefined, spec: CaptureRenderSpec) {
  if (!browser || typeof browser.quickAction !== "function") {
    throw new CaptureProviderError("Browser Run binding is unavailable.", {
      classification: "unavailable",
      retryable: true,
    });
  }
  const startedAt = performance.now();
  try {
    const response = await browser.quickAction("screenshot", {
      url: spec.url,
      viewport: { ...spec.viewport },
      screenshotOptions: { type: "png", fullPage: false },
      gotoOptions: { waitUntil: "domcontentloaded", timeout: spec.timeout_ms },
      ...(spec.wait_for_selector ? { waitForSelector: { selector: spec.wait_for_selector } } : {}),
    });
    return { response, startedAt };
  } catch (cause) {
    throw new CaptureProviderError("Browser Run screenshot request failed.", {
      classification: "transport",
      retryable: true,
      started: true,
      elapsed_ms: elapsedSince(startedAt),
      usage: usageEvidence({ milliseconds: 0, status: "unavailable" }),
      cause,
    });
  }
}

function readUsageEvidence(response: Response) {
  try {
    if (response?.headers && typeof response.headers.get === "function") {
      return usageEvidence(parseBrowserUsageHeader(response.headers.get("X-Browser-Ms-Used")));
    }
  } catch {}
  return usageEvidence({ milliseconds: 0, status: "unavailable" });
}

function assertScreenshotResponse(response: Response, details: {
  started: boolean;
  elapsed_ms: number;
  usage: BrowserRunUsageEvidence;
}): asserts response is Response {
  if (!response || typeof response.ok !== "boolean" || typeof response.headers?.get !== "function") {
    throw invalidScreenshotError("Browser Run returned an invalid response.", details);
  }
  if (!response.ok) {
    throw new CaptureProviderError(`Browser Run screenshot request returned ${response.status}.`, {
      classification: "http",
      retryable: response.status === 429 || response.status >= 500,
      status: response.status,
      ...details,
    });
  }
  if (response.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "image/png") {
    throw invalidScreenshotError("Browser Run did not return a PNG screenshot.", details);
  }
}

function invalidScreenshotError(message: string, details: {
  started: boolean;
  elapsed_ms: number;
  usage: BrowserRunUsageEvidence;
}) {
  return new CaptureProviderError(message, { classification: "invalid_response", retryable: false, ...details });
}

export function parseBrowserUsageHeader(value: string | null) {
  if (value === null) return { milliseconds: 0, status: "missing" as const };
  if (!/^\d+$/.test(value)) return { milliseconds: 0, status: "invalid" as const };
  const milliseconds = Number(value);
  return Number.isSafeInteger(milliseconds)
    ? { milliseconds, status: "present" as const }
    : { milliseconds: 0, status: "invalid" as const };
}

function usageEvidence(value: ReturnType<typeof parseBrowserUsageHeader> | { milliseconds: 0; status: "unavailable" }): BrowserRunUsageEvidence {
  return {
    provider: "cloudflare-browser-run",
    milliseconds: value.milliseconds,
    header_status: value.status,
  };
}

function elapsedSince(startedAt: number) {
  return Math.max(0, Math.round(performance.now() - startedAt));
}

function pngDimensions(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

async function readBoundedBody(response: Response, maxBytes: number, details: {
  started: boolean;
  elapsed_ms: number;
  usage: BrowserRunUsageEvidence;
}) {
  const length = Number(response.headers.get("Content-Length"));
  if (Number.isFinite(length) && length > maxBytes) {
    await response.body?.cancel();
    throw new CaptureProviderError("Screenshot exceeds the configured image size limit.", {
      classification: "invalid_response", retryable: false, ...details,
    });
  }
  if (!response.body) {
    throw new CaptureProviderError("Browser Run returned an empty screenshot.", {
      classification: "invalid_response", retryable: false, ...details,
    });
  }
  return readBoundedStream(response.body, maxBytes, () =>
    new CaptureProviderError("Screenshot exceeds the configured image size limit.", {
      classification: "invalid_response", retryable: false, ...details,
    }));
}

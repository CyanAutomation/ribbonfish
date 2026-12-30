import { isPNG, storePngAsset } from "./asset-store.ts";
import { ASSET_WRITE_LEASE_MS } from "./asset-registry.ts";
import { isSupportedCaptureInterval } from "./intervals.ts";
import { CloudflareBrowserRunCaptureProvider } from "./cloudflare-browser-run-provider.ts";
import { CaptureProviderError, type BrowserUsageHeaderStatus, type CaptureProvider, type CaptureRenderResult } from "./capture-provider.ts";

export type { BrowserUsageHeaderStatus } from "./capture-provider.ts";
export { parseBrowserUsageHeader } from "./cloudflare-browser-run-provider.ts";

const MAX_CAPTURE_TIMEOUT_MS = 45_000;
const MAX_CAPTURE_PIXELS = 3840 * 2160;

const MAX_URL_LENGTH = 2048;
const BLOCKED_SUFFIXES = [".localhost", ".local", ".internal", ".test", ".invalid", ".onion", ".arpa"];

interface CaptureErrorOptions {
  retryable?: boolean;
  status?: number | null;
  browserMs?: number;
  browserRunElapsedMs?: number;
  browserMsHeaderStatus?: BrowserUsageHeaderStatus;
  browserStarted?: boolean;
  stale?: boolean;
  cause?: unknown;
}

export interface CaptureTarget {
  url: string;
  viewport_width: number;
  viewport_height: number;
  wait_for_selector?: string | null;
}

class CaptureError extends Error {
  retryable: boolean;
  status: number | null;
  browserMs: number;
  browserRunElapsedMs: number;
  browserMsHeaderStatus: BrowserUsageHeaderStatus;
  browserStarted: boolean;
  stale: boolean;
  constructor(message: string, { retryable = false, status = null, browserMs = 0, browserRunElapsedMs = 0,
    browserMsHeaderStatus = "unavailable", browserStarted = false, stale = false, cause }: CaptureErrorOptions = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "CaptureError";
    this.retryable = retryable;
    this.status = status;
    this.browserMs = browserMs;
    this.browserRunElapsedMs = browserRunElapsedMs;
    this.browserMsHeaderStatus = browserMsHeaderStatus;
    this.browserStarted = browserStarted;
    this.stale = stale;
  }
}

export function normalizeCaptureURL(value: unknown) {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_URL_LENGTH) {
    throw new Error("Enter a public HTTPS URL no longer than 2048 characters.");
  }
  let url;
  try { url = new URL(value); } catch { throw new Error("Enter a valid public HTTPS URL."); }
  const hostname = url.hostname.toLowerCase();
  const isIPv4 = /^(?:\d{1,3}\.){3}\d{1,3}$/.test(hostname);
  const isIPv6 = hostname.startsWith("[") && hostname.endsWith("]");
  const isSingleLabel = !hostname.includes(".");
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443") ||
      isIPv4 || isIPv6 || isSingleLabel || BLOCKED_SUFFIXES.some((suffix) => hostname === suffix.slice(1) || hostname.endsWith(suffix))) {
    throw new Error("Enter a public HTTPS URL without credentials, private hosts, or a non-standard port.");
  }
  url.hostname = hostname;
  url.port = "";
  return url.toString();
}

export function validateCaptureTargetURL(value: unknown, allowedHosts: unknown) {
  const normalized = normalizeCaptureURL(value);
  const hostname = new URL(normalized).hostname.toLowerCase();
  const allowlist = new Set(captureAllowedHosts(allowedHosts));
  if (allowlist.size > 0 && !allowlist.has(hostname)) {
    throw new Error("The webpage host is not on the configured capture allowlist.");
  }
  return normalized;
}

function captureAllowedHosts(value: unknown) {
  return String(value ?? "").split(",").map((host) => host.trim().toLowerCase()).filter(Boolean);
}

function isValidCaptureViewport(width: number, height: number) {
  return [
    Number.isSafeInteger(width),
    Number.isSafeInteger(height),
    width >= 320,
    width <= 3840,
    height >= 240,
    height <= 2160,
    width * height <= MAX_CAPTURE_PIXELS,
  ].every(Boolean);
}

export function validateCaptureSettings(value: { capture_interval_seconds?: unknown; viewport?: { width?: unknown; height?: unknown } | null; wait_for_selector?: unknown } | null | undefined) {
  const interval = value?.capture_interval_seconds;
  const viewport = value?.viewport;
  if (!isSupportedCaptureInterval(interval)) {
    throw new Error("Capture interval must be one of the supported values: 15m, 30m, 1h, 3h, 6h, 12h, or 24h.");
  }
  if (!viewport || typeof viewport.width !== "number" || typeof viewport.height !== "number" || !Number.isSafeInteger(viewport.width) || !Number.isSafeInteger(viewport.height) ||
      viewport.width < 320 || viewport.width > 3840 || viewport.height < 240 || viewport.height > 2160 ||
      viewport.width * viewport.height > MAX_CAPTURE_PIXELS) {
    throw new Error("Viewport must be between 320×240 and 3840×2160, within the supported pixel limit.");
  }
  return {
    capture_interval_seconds: interval,
    viewport_width: viewport.width,
    viewport_height: viewport.height,
    wait_for_selector: normalizeCaptureSelector(value?.wait_for_selector),
  };
}

export function normalizeCaptureSelector(value: unknown) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new Error("Wait for selector must be text up to 256 characters.");
  const selector = value.trim();
  if (!selector) return null;
  if (selector.length > 256 || /[\u0000-\u001f\u007f]/.test(selector)) {
    throw new Error("Wait for selector must be text up to 256 characters without control characters.");
  }
  return selector;
}

export async function captureScreenshot(
  target: CaptureTarget,
  env: Pick<ManagementBindings, "CAPTURE_ALLOWED_HOSTS" | "BROWSER" | "ASSETS" | "DB">,
  provider?: CaptureProvider,
  leaseIsCurrent?: () => Promise<boolean>,
) {
  if (!provider && typeof env.BROWSER?.quickAction !== "function") {
    throw new CaptureError("Browser Run binding is unavailable.", { retryable: true });
  }
  const spec = createCaptureRenderSpec(target, env);
  const selectedProvider = provider ?? new CloudflareBrowserRunCaptureProvider(env.BROWSER);
  const rendered = await renderWithProvider(selectedProvider, spec);
  const completedRequest = completedCaptureRequest(rendered);
  if (leaseIsCurrent && !await leaseIsCurrent()) {
    throw new CaptureError("Capture attempt lease is stale.", { ...completedRequest, stale: true });
  }
  return await publishCaptureRenderResult(rendered, env);
}

export function createCaptureRenderSpec(
  target: CaptureTarget,
  env: Pick<ManagementBindings, "CAPTURE_ALLOWED_HOSTS">,
) {
  const url = validateCaptureTargetURL(target.url, env.CAPTURE_ALLOWED_HOSTS);
  const width = target.viewport_width;
  const height = target.viewport_height;
  if (!isValidCaptureViewport(width, height)) {
    throw new CaptureError("Stored capture viewport is invalid.");
  }
  const waitForSelector = normalizeCaptureSelector(target.wait_for_selector);
  return {
    url,
    allowed_hosts: captureAllowedHosts(env.CAPTURE_ALLOWED_HOSTS),
    viewport: { width, height },
    wait_for_selector: waitForSelector,
    timeout_ms: MAX_CAPTURE_TIMEOUT_MS,
  } as const;
}

export async function publishCaptureRenderResult(
  rendered: CaptureRenderResult,
  env: Pick<ManagementBindings, "ASSETS" | "DB">,
  options: { registerAsset?: boolean } = {},
) {
  const completedRequest = completedCaptureRequest(rendered);
  validateProviderRender(rendered, completedRequest);
  const capturedAt = Date.now();
  const asset = await publishCapturePNG(rendered.png, env, completedRequest, options.registerAsset !== false);
  return { sha256: asset.sha256, size: asset.size, captured_at: capturedAt, ...completedRequest, providerElapsedMs: rendered.elapsed_ms };
}

async function renderWithProvider(provider: CaptureProvider, spec: ReturnType<typeof createCaptureRenderSpec>) {
  try {
    return await provider.render(spec);
  } catch (error) {
    if (!(error instanceof CaptureProviderError)) throw error;
    throw new CaptureError(error.message, {
      retryable: error.retryable,
      status: error.status,
      browserMs: error.usage?.milliseconds ?? 0,
      browserMsHeaderStatus: error.usage?.header_status ?? "unavailable",
      browserStarted: error.started,
      browserRunElapsedMs: error.usage?.provider === "cloudflare-browser-run" ? error.elapsed_ms : 0,
      cause: error,
    });
  }
}

function completedCaptureRequest(rendered: Awaited<ReturnType<CaptureProvider["render"]>>) {
  return {
    browserMs: rendered.usage?.milliseconds ?? 0,
    browserMsHeaderStatus: rendered.usage?.header_status ?? "unavailable",
    browserStarted: true,
    browserRunElapsedMs: rendered.usage?.provider === "cloudflare-browser-run" ? rendered.elapsed_ms : 0,
  };
}

function validateProviderRender(
  rendered: Awaited<ReturnType<CaptureProvider["render"]>>,
  completedRequest: CaptureErrorOptions,
) {
  if (!isPNG(rendered.png)) throw new CaptureError("Capture provider returned an invalid PNG screenshot.", completedRequest);
  const pngView = new DataView(rendered.png.buffer, rendered.png.byteOffset, rendered.png.byteLength);
  if (rendered.width !== pngView.getUint32(16) || rendered.height !== pngView.getUint32(20)) {
    throw new CaptureError("Capture provider returned inconsistent PNG dimensions.", completedRequest);
  }
  if (!Number.isSafeInteger(rendered.elapsed_ms) || rendered.elapsed_ms < 0) {
    throw new CaptureError("Capture provider returned invalid timing evidence.", completedRequest);
  }
}

async function publishCapturePNG(png: Uint8Array, env: Pick<ManagementBindings, "ASSETS" | "DB">,
  completedRequest: CaptureErrorOptions, registerAsset = true) {
  try {
    return await storePngAsset(png, env.ASSETS, {
      ...(registerAsset ? { db: env.DB } : {}),
      stagingMs: ASSET_WRITE_LEASE_MS,
    });
  } catch (error) {
    throw new CaptureError("Screenshot could not be stored as an asset.", {
      retryable: true, ...completedRequest, cause: error,
    });
  }
}

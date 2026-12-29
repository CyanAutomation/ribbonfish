import { chromium, type Browser } from "playwright";
import type { CaptureRenderResult } from "../../device-sync/src/capture-provider.ts";
import { validateCaptureNavigation, validateCaptureRenderSpec } from "../../device-sync/src/capture-node/egress-policy.ts";
import { CAPTURE_NODE_MAX_PNG_BYTES, type AssignedCaptureJob, type CaptureNodeFailureCode } from "../../device-sync/src/capture-node/protocol.ts";
import { validateCapturePng } from "../../device-sync/src/capture-node/png-validation.ts";

export class CaptureNodeRenderError extends Error {
  readonly code: CaptureNodeFailureCode;
  constructor(code: CaptureNodeFailureCode) {
    super("capture_node_render_failed");
    this.code = code;
  }
}

const launchChromium: typeof chromium.launch = (options) => chromium.launch(options);

export function launchCaptureBrowser(proxyServer?: string, launch: typeof chromium.launch = launchChromium): Promise<Browser> {
  return launch({
    headless: true,
    chromiumSandbox: true,
    ...(proxyServer ? { proxy: { server: proxyServer } } : {}),
    timeout: 10_000,
    args: ["--disable-dev-shm-usage"],
  });
}

export async function renderAssignedCapture(
  job: AssignedCaptureJob,
  configuredHosts: readonly string[],
  proxyServer: string,
  launch: typeof chromium.launch = launchChromium,
): Promise<CaptureRenderResult> {
  if (job.protocol_version !== "v1" || !validateCaptureRenderSpec(job.render).ok ||
      job.render.allowed_hosts.some((host) => !configuredHosts.includes(host))) {
    throw new CaptureNodeRenderError("egress_denied");
  }
  if (!proxyServer.startsWith("http://")) throw new CaptureNodeRenderError("egress_denied");

  const startedAt = performance.now();
  let browser: Browser | null = null;
  try {
    browser = await launchCaptureBrowser(proxyServer, launch);
    const context = await browser.newContext({
      viewport: { width: job.render.viewport.width, height: job.render.viewport.height },
      serviceWorkers: "block",
      acceptDownloads: false,
    });
    try {
      const page = await context.newPage();
      await page.route("**/*", async (route) => {
        if (!validateCaptureNavigation(route.request().url(), job.render.allowed_hosts)) {
          await route.abort("blockedbyclient");
          return;
        }
        await route.continue();
      });
      await page.goto(job.render.url, { waitUntil: "domcontentloaded", timeout: job.render.timeout_ms });
      if (job.render.wait_for_selector) {
        try {
          await page.locator(job.render.wait_for_selector).waitFor({ state: "visible", timeout: job.render.timeout_ms });
        } catch {
          throw new CaptureNodeRenderError("selector_timeout");
        }
      }
      const bytes = new Uint8Array(await page.screenshot({ type: "png", fullPage: false, animations: "disabled", timeout: job.render.timeout_ms }));
      const validation = validateCapturePng(bytes, {
        width: job.render.viewport.width, height: job.render.viewport.height, maxBytes: CAPTURE_NODE_MAX_PNG_BYTES,
      });
      if (!validation.ok) throw new CaptureNodeRenderError("payload_invalid");
      return {
        png: bytes,
        width: job.render.viewport.width,
        height: job.render.viewport.height,
        elapsed_ms: Math.max(0, Math.round(performance.now() - startedAt)),
      };
    } finally {
      await context.close().catch(() => undefined);
    }
  } catch (error) {
    if (error instanceof CaptureNodeRenderError) throw error;
    if (error instanceof Error && /Timeout|timed out/i.test(error.message)) throw new CaptureNodeRenderError("capture_timeout");
    throw new CaptureNodeRenderError("navigation_failed");
  } finally {
    await browser?.close().catch(() => undefined);
  }
}

import assert from "node:assert/strict";
import { launchCaptureBrowser } from "../src/render.ts";

assert.equal(process.getuid?.(), 1000, "the Chromium smoke must run as the image's nonroot user");

const browser = await launchCaptureBrowser();
try {
  const session = await browser.newBrowserCDPSession();
  try {
    const commandLine = await session.send("Browser.getBrowserCommandLine") as { arguments?: unknown };
    assert.ok(Array.isArray(commandLine.arguments), "Chromium must expose its actual launch arguments");
    const args = commandLine.arguments.filter((value): value is string => typeof value === "string");
    const disabledSandboxArguments = new Set([
      "--no-sandbox", "--disable-setuid-sandbox", "--disable-namespace-sandbox", "--disable-seccomp-filter-sandbox",
    ]);
    assert.deepEqual(args.filter((argument) => disabledSandboxArguments.has(argument)), [],
      "the launched Chromium process must not disable any sandbox layer");
  } finally {
    await session.detach();
  }

  const sandboxPage = await browser.newPage();
  await sandboxPage.goto("chrome://sandbox/");
  const report = await sandboxPage.locator("body").innerText();
  assert.match(report, /Layer 1 Sandbox[:\s]+Namespace/i, "Chromium must report an active namespace sandbox");
  assert.match(report, /PID namespaces[:\s]+Yes/i, "Chromium must report active PID namespaces");
  assert.match(report, /Network namespaces[:\s]+Yes/i, "Chromium must report active network namespaces");
  assert.match(report, /Seccomp-BPF sandbox[:\s]+Yes/i, "Chromium must report active seccomp-BPF sandboxing");
  assert.match(report, /You are adequately sandboxed\./i, "Chromium must report a successful sandbox evaluation");

  const page = await browser.newPage({ viewport: { width: 320, height: 240 } });
  await page.setContent("<!doctype html><main>Archerfish offline sandbox smoke</main>");
  const png = await page.screenshot({ type: "png" });
  assert.equal(Buffer.from(png).subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(Buffer.from(png).readUInt32BE(16), 320);
  assert.equal(Buffer.from(png).readUInt32BE(20), 240);
} finally {
  await browser.close();
}

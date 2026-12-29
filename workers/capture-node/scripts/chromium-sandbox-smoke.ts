import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchCaptureBrowser } from "../src/render.ts";

assert.equal(process.getuid?.(), 1000, "the Chromium smoke must run as the image's nonroot user");

const processStatus = readFileSync("/proc/self/status", "utf8");
const effectiveCapabilities = processStatus.match(/^CapEff:\s+([0-9a-f]+)$/m)?.[1];
assert.ok(effectiveCapabilities, "the kernel must expose the smoke process effective capabilities");
assert.equal(BigInt(`0x${effectiveCapabilities}`), 0n, "the outer Archerfish process must have no effective capabilities");
assert.match(processStatus, /^NoNewPrivs:\s+1$/m, "no-new-privileges must be active for the outer process");
assert.match(processStatus, /^Seccomp:\s+2$/m, "the outer process must be running under seccomp-BPF");

const chroot = ["/usr/sbin/chroot", "/usr/bin/chroot"].find((path) => existsSync(path));
assert.ok(chroot, "the image must include the chroot utility for the capability negative check");
const chrootAttempt = spawnSync(chroot, ["/", "/bin/true"], { encoding: "utf8", timeout: 3000 });
assert.equal(chrootAttempt.error, undefined, "the chroot negative check must execute");
assert.notEqual(chrootAttempt.status, 0, "the outer process without CAP_SYS_CHROOT must not chroot");
assert.match(`${chrootAttempt.stdout ?? ""}\n${chrootAttempt.stderr ?? ""}`, /operation not permitted|permission denied/i,
  "the kernel must reject outer-process chroot after seccomp passes the call through");

const mountDirectory = mkdtempSync(join(tmpdir(), "archerfish-seccomp-"));
try {
  const mountAttempt = spawnSync("mount", ["-t", "tmpfs", "-o", "size=1m,nosuid,nodev", "tmpfs", mountDirectory],
    { encoding: "utf8", timeout: 3000 });
  assert.equal(mountAttempt.error, undefined, "the mount negative check must execute");
  if (mountAttempt.status === 0) {
    const unmountAttempt = spawnSync("umount", [mountDirectory], { encoding: "utf8", timeout: 3000 });
    assert.equal(unmountAttempt.status, 0, "unexpectedly successful test mount must be cleaned up");
  }
  assert.notEqual(mountAttempt.status, 0, "mount must remain unavailable without CAP_SYS_ADMIN");
  assert.match(`${mountAttempt.stdout ?? ""}\n${mountAttempt.stderr ?? ""}`, /operation not permitted|permission denied/i,
    "the kernel or CAP_SYS_ADMIN-gated seccomp rule must reject mount");
} finally {
  rmSync(mountDirectory, { recursive: true, force: true });
}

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

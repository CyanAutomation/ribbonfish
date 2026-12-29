import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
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
  const mountAttempt = spawnSync("unshare", ["--user", "--map-root-user", "--mount", "--propagation", "unchanged",
    "mount", "-t", "tmpfs", "-o", "size=1m,nosuid,nodev", "tmpfs", mountDirectory], { encoding: "utf8", timeout: 3000 });
  assert.equal(mountAttempt.error, undefined, "the nested user-namespace mount negative check must execute");
  const mountOutput = `${mountAttempt.stdout ?? ""}\n${mountAttempt.stderr ?? ""}`;
  assert.notEqual(mountAttempt.status, 0, "CAP_SYS_ADMIN in a nested user namespace must not bypass the seccomp gate");
  assert.match(mountOutput, /^mount: /m, "unshare must launch mount so the check exercises the protected syscall");
  assert.match(mountOutput, /operation not permitted|permission denied/i,
    "the CAP_SYS_ADMIN-gated seccomp rule must reject mount after the nested user namespace grants its local capability");
} finally {
  rmSync(mountDirectory, { recursive: true, force: true });
}

type ChromiumProcess = { pid: string; args: string[] };
function listChromiumProcesses(browserRoot: string): ChromiumProcess[] {
  const processes: ChromiumProcess[] = [];
  for (const entry of readdirSync("/proc", { withFileTypes: true })) {
    if (!/^\d+$/.test(entry.name)) continue;
    try {
      const executable = readlinkSync(`/proc/${entry.name}/exe`);
      if (!executable.startsWith(`${browserRoot}/`) || !/^(chrome|chromium|headless_shell)/i.test(basename(executable))) continue;
      const args = readFileSync(`/proc/${entry.name}/cmdline`).toString("utf8").split("\0").filter(Boolean);
      processes.push({ pid: entry.name, args });
    } catch {
      // Processes may exit between listing /proc and reading their command line.
    }
  }
  return processes;
}

const browser = await launchCaptureBrowser();
try {
  const browserRoot = process.env.PLAYWRIGHT_BROWSERS_PATH;
  assert.ok(browserRoot, "the image must declare the pinned Playwright browser directory");
  const chromiumProcesses = listChromiumProcesses(browserRoot);
  assert.ok(chromiumProcesses.length > 0, "the actual Playwright-launched Chromium process must be visible in /proc");
  const disabledSandboxArguments = new Set([
    "--no-sandbox", "--disable-setuid-sandbox", "--disable-namespace-sandbox", "--disable-seccomp-filter-sandbox",
  ]);
  const args = chromiumProcesses.flatMap(({ args: processArgs }) => processArgs);
  assert.deepEqual(args.filter((argument) => disabledSandboxArguments.has(argument)), [],
    "the launched Chromium processes must not disable any sandbox layer");

  const page = await browser.newPage({ viewport: { width: 320, height: 240 } });
  await page.setContent("<!doctype html><main>Archerfish offline sandbox smoke</main>");
  const processSession = await browser.newBrowserCDPSession();
  let rendererPID: number | undefined;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const processInfo = await processSession.send("SystemInfo.getProcessInfo") as {
      processInfo?: Array<{ id: number; type: string }>;
    };
    rendererPID = processInfo.processInfo?.find(({ type }) => type.toLowerCase() === "renderer")?.id;
    if (rendererPID !== undefined) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(rendererPID !== undefined, "Chromium must create a renderer process for the offline page");
  try {
    const rendererStatus = readFileSync(`/proc/${rendererPID}/status`, "utf8");
    assert.match(rendererStatus, /^NoNewPrivs:\s+1$/m, "Chromium's renderer must keep no-new-privileges active");
    assert.match(rendererStatus, /^Seccomp:\s+2$/m, "Chromium's renderer must run under seccomp-BPF");
    const outerFilterCount = Number(processStatus.match(/^Seccomp_filters:\s+(\d+)$/m)?.[1]);
    const rendererFilterCount = Number(rendererStatus.match(/^Seccomp_filters:\s+(\d+)$/m)?.[1]);
    assert.ok(Number.isInteger(outerFilterCount) && outerFilterCount > 0, "the kernel must report the container seccomp filter count");
    assert.ok(Number.isInteger(rendererFilterCount) && rendererFilterCount > outerFilterCount,
      "Chromium's renderer must add its seccomp-BPF filter to the container filter");
    for (const namespace of ["user", "pid", "net"]) {
      const outerNamespace = readlinkSync(`/proc/self/ns/${namespace}`);
      const rendererNamespace = readlinkSync(`/proc/${rendererPID}/ns/${namespace}`);
      assert.notEqual(rendererNamespace, outerNamespace, `Chromium's renderer must have a separate ${namespace} namespace`);
    }
  } finally {
    await processSession.detach();
  }

  const png = await page.screenshot({ type: "png" });
  assert.equal(Buffer.from(png).subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(Buffer.from(png).readUInt32BE(16), 320);
  assert.equal(Buffer.from(png).readUInt32BE(20), 240);
} finally {
  await browser.close();
}

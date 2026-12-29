import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildKumaHistoryCaptureSources, kumaHistoryStorageMeasurement } from "../src/api-dashboard/kuma-history-synthetic.ts";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const exampleRoot = resolve(packageRoot, "../../examples/api-dashboard");
const outputDirectory = join(exampleRoot, "visual-samples");
const wrangler = createRequire(import.meta.url).resolve("wrangler");
const userConfig = await mkdtemp(join(tmpdir(), "ribbonfish-kuma-history-worker-"));
const child = spawn(process.execPath, [wrangler, "dev", "--config", "wrangler.api-render-test.toml", "--local", "--ip", "127.0.0.1", "--port", "0"], {
  cwd: packageRoot,
  env: { ...process.env, CI: "1", XDG_CONFIG_HOME: userConfig, WRANGLER_SEND_METRICS: "false" },
  stdio: ["ignore", "pipe", "pipe"],
  detached: process.platform !== "win32",
});

let logs = "";
child.stdout?.on("data", (chunk) => { logs += chunk.toString(); });
child.stderr?.on("data", (chunk) => { logs += chunk.toString(); });
const workerURL = () => /Ready on (https?:\/\/\S+)/.exec(logs)?.[1];

async function stopWorker() {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  signalWorker("SIGTERM");
  await Promise.race([exited, new Promise((resolveExit) => setTimeout(resolveExit, 2_000))]);
  signalWorker("SIGKILL");
}

function signalWorker(signal: NodeJS.Signals): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform !== "win32" && child.pid) {
    try { process.kill(-child.pid, signal); return; } catch { child.kill(signal); return; }
  }
  child.kill(signal);
}

async function readyURL(): Promise<string> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Worker exited with code ${child.exitCode}: ${logs}`);
    const url = workerURL();
    if (url) return url;
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  throw new Error(`Worker did not become available:\n${logs}`);
}

async function render(url: string, payload: unknown, width: number, height: number, name: string) {
  const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload), signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`Worker rejected ${name}: ${response.status} ${await response.text()}\n${logs}`);
  assert.equal(response.headers.get("Content-Type"), "image/png");
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(bytes.toString("hex", 0, 8), "89504e470d0a1a0a");
  assert.equal(bytes.readUInt32BE(16), width);
  assert.equal(bytes.readUInt32BE(20), height);
  const path = join(outputDirectory, name);
  await writeFile(path, bytes);
  process.stdout.write(`${path} (${bytes.byteLength} bytes)\n`);
}

try {
  await mkdir(outputDirectory, { recursive: true });
  const scenarios = await buildKumaHistoryCaptureSources();
  const url = await readyURL();
  await render(url, { sources: scenarios.warmup, width: 1280, height: 720, display: { layout: "cards" } }, 1280, 720, "kuma-history-sparse-warmup-1280x720.png");
  await render(url, { sources: scenarios.healthy, width: 1920, height: 1080, display: { layout: "cards" } }, 1920, 1080, "kuma-history-healthy-51-9-1920x1080.png");
  await render(url, { sources: scenarios.populated, width: 1920, height: 1080, display: { layout: "cards" } }, 1920, 1080, "kuma-history-populated-51-9-1920x1080.png");
  await render(url, { sources: scenarios.populated, width: 1280, height: 720, display: { layout: "cards" } }, 1280, 720, "kuma-history-populated-51-9-1280x720.png");
  await render(url, { sources: scenarios.populated, width: 640, height: 360, display: { layout: "cards" } }, 640, 360, "kuma-history-populated-51-9-640x360.png");
  await render(url, { sources: scenarios.unavailable, width: 1280, height: 720, display: { layout: "cards" } }, 1280, 720, "kuma-history-unavailable-51-9-1280x720.png");
  process.stdout.write(`Adapter summary storage (UTF-8 JSON bytes): ${JSON.stringify(kumaHistoryStorageMeasurement(scenarios.populated))}\n`);
} finally {
  await stopWorker();
  await rm(userConfig, { recursive: true, force: true });
}

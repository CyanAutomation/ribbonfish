import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const root = fileURLToPath(new URL("../../", import.meta.url));
const wrangler = createRequire(import.meta.url).resolve("wrangler");

async function postWhenReady(child: ChildProcess, payload: unknown, workerURL: () => string | undefined, readLogs: () => string) {
  const deadline = Date.now() + 20_000;
  let lastError: unknown;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Worker exited with code ${child.exitCode}: ${readLogs()}`);
    }
    const url = workerURL();
    if (!url) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      continue;
    }
    try {
      return await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(1_000),
      });
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new Error(`Worker did not become available: ${String(lastError)}\n${readLogs()}`);
}

async function stopWorker(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  if (process.platform !== "win32" && child.pid) {
    try { process.kill(-child.pid, "SIGTERM"); } catch { child.kill("SIGTERM"); }
  } else {
    child.kill("SIGTERM");
  }
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 2_000))]);
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
}

async function renderWorkerPNG(input: {
  child: ChildProcess;
  payload: unknown;
  workerURL: () => string | undefined;
  logs: () => string;
  width: number;
  height: number;
  label: string;
}): Promise<Buffer> {
  const response = await postWhenReady(input.child, input.payload, input.workerURL, input.logs);
  if (response.status !== 200) throw new Error(`Unexpected ${input.label} render response ${response.status}: ${await response.text()}\n${input.logs()}`);
  assert.equal(response.headers.get("Content-Type"), "image/png");
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(bytes.toString("hex", 0, 8), "89504e470d0a1a0a", `${input.label} response is a PNG image`);
  assert.equal(bytes.readUInt32BE(16), input.width);
  assert.equal(bytes.readUInt32BE(20), input.height);
  return bytes;
}

test("Worker raster output is valid and changes when service health changes", { timeout: 30_000 }, async (t) => {
  const userConfig = await mkdtemp(join(tmpdir(), "ribbonfish-wrangler-config-"));
  const child = spawn(process.execPath, [wrangler, "dev", "--config", "wrangler.api-render-test.toml", "--local", "--ip", "127.0.0.1", "--port", "0"], {
    cwd: root,
    env: { ...process.env, CI: "1", XDG_CONFIG_HOME: userConfig, WRANGLER_SEND_METRICS: "false" },
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  let logs = "";
  child.stdout?.on("data", (chunk) => { logs += chunk.toString(); });
  child.stderr?.on("data", (chunk) => { logs += chunk.toString(); });
  const workerURL = () => /Ready on (https?:\/\/\S+)/.exec(logs)?.[1];
  t.after(async () => {
    await stopWorker(child);
    await rm(userConfig, { recursive: true, force: true });
  });

  const realistic = JSON.parse(await readFile(new URL("./fixtures/realistic-seven-source.json", import.meta.url), "utf8"));
  const operational = structuredClone(realistic);
  for (const source of operational.sources) {
    source.freshness = "fresh";
    source.status = "operational";
    source.error = undefined;
    source.incidents = [];
    source.maintenance = [];
    for (const component of source.components) if (!component.isGroup) component.status = "operational";
  }

  const outputs: Buffer[] = [];
  for (const scenario of [realistic, operational]) outputs.push(await renderWorkerPNG({
    child, payload: scenario, workerURL, logs: () => logs,
    width: scenario.width, height: scenario.height, label: "dashboard",
  }));

  assert.notDeepEqual(outputs[0], outputs[1], "the Worker image reflects service health instead of returning a fixed or blank image");

  const comparisonSources = operational.sources.slice(0, 2).map((source, index) => ({
    ...source,
    id: index === 0 ? "west" : "north",
    displayName: index === 0 ? "West region" : "North region",
    components: source.components.filter((component) => !component.isGroup).slice(0, 3),
  }));
  const comparison = {
    groups: [{ id: "office-services", name: "Office services", rows: [
      { id: "api", label: "Public API", component_ids: { west: comparisonSources[0].components[0].id, north: comparisonSources[1].components[0].id } },
      { id: "search", label: "Search", component_ids: { west: comparisonSources[0].components[1].id, north: comparisonSources[1].components[1].id } },
      { id: "notifications", label: "Notifications", component_ids: { west: comparisonSources[0].components[2].id, north: comparisonSources[1].components[2].id } },
    ] }],
  };
  const comparisonOutputs: Buffer[] = [];
  for (const [width, height] of [[1920, 1080], [1280, 720], [1600, 1200], [640, 480], [640, 360], [3840, 2160]]) {
    comparisonOutputs.push(await renderWorkerPNG({
      child, payload: { sources: comparisonSources, width, height, display: { layout: "comparison", comparison } },
      workerURL, logs: () => logs, width, height, label: "comparison",
    }));
  }
  assert.notDeepEqual(comparisonOutputs[0], outputs[1], "comparison layout is rasterized in the Worker renderer");
  assert.notDeepEqual(comparisonOutputs[1], outputs[1], "comparison layout stays visible at 1280×720");
});

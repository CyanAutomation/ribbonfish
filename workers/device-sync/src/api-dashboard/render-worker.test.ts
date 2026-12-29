import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { dashboardSVG } from "./render.ts";
import { buildKumaHistoryCaptureSources, kumaHistoryStorageMeasurement } from "./kuma-history-synthetic.ts";
import type { DashboardSource } from "./model.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const wrangler = createRequire(import.meta.url).resolve("wrangler");

const svgEntities: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": "\"", "&apos;": "'" };

function decodeSvgTextOnce(value: string): string {
  return value.replace(/&(amp|lt|gt|quot|apos);/g, (entity) => svgEntities[entity] ?? entity);
}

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

function inspectHistoryLayout(svg: string, width: number, height: number) {
  const scale = Math.max(0.5, width / 1920);
  const texts = [...svg.matchAll(/<text\b([^>]*)>([\s\S]*?)<\/text>/g)].map(([, attributes, rawText]) => {
    const attribute = (name: string) => new RegExp(`${name}="([^"]+)"`).exec(attributes)?.[1];
    const x = Number(attribute("x"));
    const y = Number(attribute("y"));
    const fontSize = Number(attribute("font-size"));
    const anchor = attribute("text-anchor") ?? "start";
    const text = decodeSvgTextOnce(rawText!);
    const estimatedWidth = text.length * fontSize * 0.58;
    return { text, y, left: anchor === "end" ? x - estimatedWidth : anchor === "middle" ? x - estimatedWidth / 2 : x,
      right: anchor === "end" ? x : anchor === "middle" ? x + estimatedWidth / 2 : x + estimatedWidth };
  });
  const pips = [...svg.matchAll(/<rect\b([^>]*data-state="(?:operational|degraded|down|maintenance|pending|unknown|stale|no-data)"[^>]*)>/g)].map(([, attributes]) => {
    const attribute = (name: string) => Number(new RegExp(`${name}="([\\d.]+)"`).exec(attributes)?.[1]);
    const x = attribute("x");
    const y = attribute("y");
    const w = attribute("width");
    const h = attribute("height");
    return { left: x, right: x + w, centerY: y + h / 2 };
  });
  const axis = texts.filter((node) => node.text.includes("oldest → source check") || node.text.includes("oldest → check"));
  const cardAxes = texts.filter((node) => node.text.includes("2h UTC ·") || node.text.includes("13 × 2h UTC ·"));
  assert.equal(axis.length, 1, `${width}x${height} has a single shared history axis`);
  assert.equal(cardAxes.length, width === 640 ? 0 : 2, `${width}x${height} uses one aligned axis per wide source strip`);
  assert.ok(pips.length > 0, `${width}x${height} has history markers`);
  assert.ok(pips.every((pip) => pip.left >= 0 && pip.right <= width), `${width}x${height} history markers stay inside the viewport`);
  for (const label of cardAxes) {
    const sameStrip = pips.filter((pip) => Math.abs(pip.right - label.right) < 0.01);
    assert.ok(sameStrip.length > 0, `${width}x${height} history axis ends at the right edge of its pips`);
    const firstMarker = Math.min(...sameStrip.map((pip) => pip.centerY));
    assert.ok(label.y < firstMarker && firstMarker - label.y <= 80 * scale,
      `${width}x${height} history axis sits just above the first pip row`);
  }
  for (const text of texts.filter((node) => node.text.startsWith("Synthetic service") || /^(?:\d+h|\d+m|since )/.test(node.text))) {
    const rowMarkers = pips.filter((pip) => Math.abs(pip.centerY - text.y) <= 12 * scale);
    for (const marker of rowMarkers) {
      assert.ok(text.right <= marker.left || marker.right <= text.left,
        `${width}x${height} text “${text.text}” clears its same-row history marker (${text.left}–${text.right}, ${marker.left}–${marker.right})`);
    }
    assert.ok(text.left >= 0 && text.right <= width, `${width}x${height} text “${text.text}” stays inside the viewport`);
  }
}

test("Worker render inspection decodes exactly one XML entity layer", () => {
  assert.equal(decodeSvgTextOnce("&amp;lt;literal&amp;gt; &amp;amp;"), "&lt;literal&gt; &amp;");
});

function syntheticRegion(id: string, provider: "uptime-kuma" | "atlassian-statuspage", count: number): DashboardSource {
  return {
    id,
    provider,
    displayName: `${provider === "uptime-kuma" ? "Kuma" : "Statuspage"} synthetic region ${id}`,
    hostname: `${id}.example.org`,
    fetchedAt: "2026-01-01T12:00:00.000Z",
    freshness: "fresh",
    status: "operational",
    statusDescription: "Synthetic healthy state",
    components: Array.from({ length: count }, (_, index) => ({
      id: `${id}-service-${index + 1}`,
      name: `Synthetic service ${index + 1}`,
      status: "operational",
      sampledAt: "2026-01-01T11:59:00.000Z",
      groupId: null,
      groupName: null,
      componentOrder: index,
    })),
    incidents: [],
    maintenance: [],
  };
}

function syntheticComparisonSource(id: string, provider: "uptime-kuma" | "atlassian-statuspage", names: string[]) {
  return {
    ...syntheticRegion(id, provider, 0),
    components: names.map((name, index) => ({
      id: `${id}-${name.toLowerCase().replaceAll(" ", "-")}`,
      name,
      status: "operational",
      sampledAt: "2026-01-01T11:59:00.000Z",
      groupId: null,
      groupName: null,
      componentOrder: index,
    })),
  };
}

test("Worker raster output is valid and renders adapter-built Kuma history at wallboard sizes", { timeout: 120_000 }, async (t) => {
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

  const denseRegion = syntheticRegion("dense-north", "uptime-kuma", 51);
  const smallRegion = syntheticRegion("small-west", "atlassian-statuspage", 9);
  const healthySources = [denseRegion, smallRegion];
  const cardOutputs: Buffer[] = [];
  for (const [width, height] of [[1920, 1080], [1280, 720], [640, 360]]) {
    cardOutputs.push(await renderWorkerPNG({
      child, payload: { sources: healthySources, width, height, display: { layout: "cards" } },
      workerURL, logs: () => logs, width, height, label: "synthetic regional cards",
    }));
  }

  const kumaPair: DashboardSource[] = structuredClone(healthySources).map((source) => ({ ...source, provider: "uptime-kuma" }));
  const kumaPairOutput = await renderWorkerPNG({
    child, payload: { sources: kumaPair, width: 1920, height: 1080, display: { layout: "cards" } },
    workerURL, logs: () => logs, width: 1920, height: 1080, label: "synthetic Kuma 51/9 pair",
  });
  assert.notDeepEqual(kumaPairOutput, cardOutputs[0], "the real Worker raster accepts two Kuma regions with 51 and 9 services");

  const comparisonNames = ["Search", "Public API", "Identity", "Billing", "Messaging", "Notifications"];
  const comparisonSources = [
    syntheticComparisonSource("west", "atlassian-statuspage", comparisonNames),
    syntheticComparisonSource("north", "uptime-kuma", [...comparisonNames].reverse()),
  ];
  const componentID = (source: typeof comparisonSources[number], name: string) => source.components.find((component) => component.name === name)!.id;
  const comparison = {
    groups: [{ id: "synthetic-services", name: "Synthetic shared services", rows: comparisonNames.map((label) => ({
      id: label.toLowerCase().replaceAll(" ", "-"), label,
      component_ids: { west: componentID(comparisonSources[0], label), north: componentID(comparisonSources[1], label) },
    })) }],
  };
  const comparisonOutputs: Buffer[] = [];
  for (const [width, height] of [[1920, 1080], [1280, 720], [640, 360]]) {
    comparisonOutputs.push(await renderWorkerPNG({
      child, payload: { sources: comparisonSources, width, height, display: { layout: "comparison", comparison } },
      workerURL, logs: () => logs, width, height, label: "comparison",
    }));
  }
  assert.notDeepEqual(comparisonOutputs[0], cardOutputs[0], "comparison layout is rasterized in the Worker renderer");
  assert.notDeepEqual(comparisonOutputs[1], cardOutputs[1], "comparison layout stays rendered at 1280×720");
  const statuspageComparisonSources = comparisonSources.map((source) => ({ ...source, provider: "atlassian-statuspage" as const }));
  const statuspageComparisonOutput = await renderWorkerPNG({
    child, payload: { sources: statuspageComparisonSources, width: 1920, height: 1080, display: { layout: "comparison", comparison } },
    workerURL, logs: () => logs, width: 1920, height: 1080, label: "explicitly mapped Statuspage-to-Statuspage comparison",
  });
  assert.notDeepEqual(statuspageComparisonOutput, comparisonOutputs[0], "the real Worker raster renders an explicit Statuspage comparison");
  const missingMapping = structuredClone(comparison);
  Reflect.deleteProperty(missingMapping.groups[0].rows[0].component_ids, "north");
  const missingMappingOutput = await renderWorkerPNG({
    child, payload: { sources: comparisonSources, width: 1280, height: 720, display: { layout: "comparison", comparison: missingMapping } },
    workerURL, logs: () => logs, width: 1280, height: 720, label: "explicitly unmapped synthetic service",
  });
  assert.notDeepEqual(missingMappingOutput, comparisonOutputs[1], "the real Worker image distinguishes a missing map entry");

  const stateCases = [
    { name: "degraded", mutate: (sources: ReturnType<typeof syntheticRegion>[]) => { sources[0].components[0].status = "degraded"; sources[0].status = "degraded"; } },
    { name: "down", mutate: (sources: ReturnType<typeof syntheticRegion>[]) => { sources[1].components[0].status = "down"; sources[1].status = "down"; } },
    { name: "unknown", mutate: (sources: ReturnType<typeof syntheticRegion>[]) => { sources[1].components[0].status = "unknown"; sources[1].status = "unknown"; } },
    { name: "stale", mutate: (sources: ReturnType<typeof syntheticRegion>[]) => { sources[0].freshness = "stale"; sources[0].status = "stale"; for (const component of sources[0].components) component.status = "stale"; } },
    { name: "unavailable", mutate: (sources: ReturnType<typeof syntheticRegion>[]) => { sources[1].freshness = "unavailable"; sources[1].status = "stale"; sources[1].error = "Synthetic source failure"; sources[1].components = []; } },
  ];
  for (const scenario of stateCases) {
    const sources = structuredClone(healthySources);
    scenario.mutate(sources);
    const output = await renderWorkerPNG({
      child, payload: { sources, width: 1280, height: 720, display: { layout: "cards" } },
      workerURL, logs: () => logs, width: 1280, height: 720, label: `${scenario.name} synthetic status`,
    });
    assert.notDeepEqual(output, cardOutputs[1], `${scenario.name} status is visible in generated Worker output`);
  }

  const mixedHistory = structuredClone(healthySources);
  const exceptionRegion = mixedHistory[0];
  exceptionRegion.components.forEach((component, index) => {
    component.status = index < 25 ? "down" : index < 40 ? "degraded" : index < 43 ? "unknown" : "operational";
    if (index < 8) component.history = [
      { at: "2026-01-01T11:00:00.000Z", status: component.status },
      { at: "2026-01-01T07:00:00.000Z", status: index % 2 ? "operational" : component.status },
    ];
  });
  exceptionRegion.status = "down";
  const exceptionHistoryOutput = await renderWorkerPNG({
    child, payload: { sources: mixedHistory, width: 1280, height: 720, display: { layout: "cards" } },
    workerURL, logs: () => logs, width: 1280, height: 720, label: "many exceptions with mixed synthetic history",
  });
  assert.notDeepEqual(exceptionHistoryOutput, cardOutputs[1], "the Worker raster includes beyond-capacity exceptions and observed/no-data history");

  const adapterScenarios = await buildKumaHistoryCaptureSources();
  assert.deepEqual(adapterScenarios.warmup.map((source) => source.components.length), [51, 9]);
  assert.deepEqual(adapterScenarios.populated.map((source) => source.components.length), [51, 9]);
  assert.ok(adapterScenarios.healthy.every((source) => source.freshness === "fresh" && source.components.every((component) => component.status === "operational")),
    "the all-operational source pair comes from adapter-built final heartbeat samples");
  assert.equal(adapterScenarios.unavailable[0]?.components.length, 51);
  assert.equal(adapterScenarios.unavailable[1]?.freshness, "unavailable");
  assert.equal(adapterScenarios.populated[0]?.freshness, "fresh");
  assert.equal(adapterScenarios.populated[1]?.freshness, "stale", "the nine-monitor feed is an adapter-generated stale cache");
  assert.ok(adapterScenarios.populated[0]!.components.some((component) => component.status === "down"),
    "the fresh 51-monitor region retains its live down exceptions while the second region is stale");
  assert.ok(adapterScenarios.populated[1]!.components.some((component) => component.status === "operational" && component.lastObservedStatus === "operational"),
    "the stale nine-monitor region visibly retains a verified last-known operational service");
  const states = new Set(adapterScenarios.populated.flatMap((source) => source.components.flatMap((component) => component.historyBuckets?.buckets.map((bucket) => bucket.status) ?? [])));
  for (const state of ["operational", "degraded", "down", "maintenance", "pending", "unknown"]) assert.ok(states.has(state), `synthetic adapter history contains ${state}`);
  assert.ok(adapterScenarios.populated[0]!.components.some((component) => !component.historyBuckets?.buckets.some((bucket) => bucket.start === Date.parse("2026-01-02T14:00:00.000Z"))),
    "the dense source keeps a real no-observation UTC bucket after the skipped feed window");
  assert.ok(adapterScenarios.populated[1]!.components.some((component) => !component.historyBuckets?.buckets.some((bucket) => bucket.start === Date.parse("2026-01-02T08:00:00.000Z"))),
    "the sparse source keeps per-monitor gaps visible");

  for (const [width, height] of [[1920, 1080], [1280, 720], [640, 360]]) {
    inspectHistoryLayout(dashboardSVG(adapterScenarios.populated, width, height), width, height);
  }

  const warmup = await renderWorkerPNG({ child, payload: { sources: adapterScenarios.warmup, width: 1280, height: 720, display: { layout: "cards" } },
    workerURL, logs: () => logs, width: 1280, height: 720, label: "sparse Kuma warmup" });
  const healthy = await renderWorkerPNG({ child, payload: { sources: adapterScenarios.healthy, width: 1920, height: 1080, display: { layout: "cards" } },
    workerURL, logs: () => logs, width: 1920, height: 1080, label: "healthy 51/9 adapter history" });
  const unavailable = await renderWorkerPNG({ child, payload: { sources: adapterScenarios.unavailable, width: 1280, height: 720, display: { layout: "cards" } },
    workerURL, logs: () => logs, width: 1280, height: 720, label: "unavailable source with retained synthetic region" });
  const historyRasters: Buffer[] = [];
  for (const [width, height] of [[1920, 1080], [1280, 720], [640, 360]]) {
    historyRasters.push(await renderWorkerPNG({ child, payload: { sources: adapterScenarios.populated, width, height, display: { layout: "cards" } },
      workerURL, logs: () => logs, width, height, label: `adapter-built Kuma history ${width}x${height}` }));
  }
  assert.notDeepEqual(warmup, historyRasters[1], "the 1280×720 Worker image changes from sparse warmup to populated and stale history");
  assert.notDeepEqual(healthy, historyRasters[0], "all-operational current status remains distinct from the mixed historical bucket strip");
  assert.notDeepEqual(unavailable, historyRasters[1], "the Worker renders an unavailable feed separately from a stale feed");
  assert.ok(historyRasters.every((output) => output.length > 10_000), "all three history viewport rasters contain complete dashboard layouts");
  assert.deepEqual(kumaHistoryStorageMeasurement(adapterScenarios.populated).map((measurement) => measurement.monitorCount), [51, 9]);
});

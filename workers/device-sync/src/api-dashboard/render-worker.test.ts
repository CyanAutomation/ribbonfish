import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { dashboardSVG } from "./render.ts";
import { buildKumaHistoryCaptureSources, kumaHistoryStorageMeasurement } from "./kuma-history-synthetic.ts";
import { sourcePublicAddress } from "./render-components.ts";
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
        signal: AbortSignal.timeout(10_000),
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
    return { text, y, fontSize, left: anchor === "end" ? x - estimatedWidth : anchor === "middle" ? x - estimatedWidth / 2 : x,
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
  const axis = texts.filter((node) => node.text.startsWith("History · 2h"));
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
  assertTalliesClearHistoryAxes(texts, cardAxes, width, height);
  assertStaleNoticeClearsHistoryAxis(svg, cardAxes, width, height);
  for (const text of texts.filter((node) => node.text.startsWith("Synthetic service") || /^(?:\d+h|\d+m|since )/.test(node.text))) {
    const rowMarkers = pips.filter((pip) => Math.abs(pip.centerY - text.y) <= 12 * scale);
    for (const marker of rowMarkers) {
      assert.ok(text.right <= marker.left || marker.right <= text.left,
        `${width}x${height} text “${text.text}” clears its same-row history marker (${text.left}–${text.right}, ${marker.left}–${marker.right})`);
    }
    assert.ok(text.left >= 0 && text.right <= width, `${width}x${height} text “${text.text}” stays inside the viewport`);
  }
}

type SvgTextBounds = { text: string; y: number; fontSize: number; left: number; right: number };

function assertTalliesClearHistoryAxes(texts: SvgTextBounds[], axes: SvgTextBounds[], width: number, height: number): void {
  const overlaps = texts.filter((node) => /^\d+\/\d+ operational(?: ·|$)/.test(node.text)).some((tally) =>
    axes.some((axis) => tally.left < axis.right && axis.left < tally.right
      && tally.y - tally.fontSize < axis.y && axis.y - axis.fontSize < tally.y));
  assert.ok(!overlaps, `${width}x${height} history axis clears current status counts`);
}

function assertStaleNoticeClearsHistoryAxis(svg: string, axes: SvgTextBounds[], width: number, height: number): void {
  const staleBanner = /<g role="status" aria-label="Service data is stale; health unconfirmed"><rect x="([\d.]+)" y="([\d.]+)" width="([\d.]+)" height="([\d.]+)"/.exec(svg);
  if (!staleBanner) return;
  const right = Number(staleBanner[1]) + Number(staleBanner[3]);
  const bottom = Number(staleBanner[2]) + Number(staleBanner[4]);
  const axis = axes.find((node) => node.right > right - Number(staleBanner[3]) * 0.6);
  assert.ok(axis && axis.y - axis.fontSize >= bottom,
    `${width}x${height} history axis clears the stale-source banner`);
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
    ...(provider === "uptime-kuma" ? { slug: "synthetic-status" } : {}),
    fetchedAt: "2026-01-01T12:00:00.000Z",
    freshness: "fresh",
    status: "operational",
    statusDescription: "Synthetic healthy state",
    components: Array.from({ length: count }, (_, index) => ({
      id: `${id}-service-${index + 1}`,
      name: id === "small-west" && index === 0
        ? "North America flight planning and dispatch coordination service with an intentionally long synthetic label"
        : `Synthetic service ${index + 1}`,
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

type WorkerRasterRuntime = { child: ChildProcess; workerURL: () => string | undefined; logs: () => string };
const wallboardSizes = [[1920, 1080], [1280, 720], [640, 360]] as const;

async function saveCapturePreview(label: string, image: Buffer): Promise<void> {
  const directory = process.env.RIBBONFISH_CAPTURE_PREVIEW_DIR;
  if (!directory) return;
  await mkdir(directory, { recursive: true });
  const safeName = label.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  await writeFile(join(directory, `${safeName}.png`), image);
}

function assertWallboardCardTextFits(sources: DashboardSource[], width: number, height: number): void {
  const svg = dashboardSVG(sources, width, height);
  const scale = Math.max(0.5, width / 1920);
  const serviceRows = [...svg.matchAll(/<g role="img" data-service-row="true"[^>]*>[\s\S]*?<text x="([\d.]+)" y="([\d.]+)"[^>]*font-size="([\d.]+)"[^>]*>([\s\S]*?)<\/text>/g)].map(([, xText, yText, fontText, labelText]) => {
    assert.ok(labelText !== undefined, `${width}x${height} service row has a visible label`);
    const x = Number(xText);
    const y = Number(yText);
    const fontSize = Number(fontText);
    const text = decodeSvgTextOnce(labelText);
    const estimatedRight = x + text.length * fontSize * 0.58;
    assert.ok(x >= 0 && estimatedRight <= width, `${width}x${height} service name “${text}” stays inside the viewport`);
    return { y, fontSize };
  });
  for (let index = 1; index < serviceRows.length; index++) {
    const prior = serviceRows[index - 1]!;
    const current = serviceRows[index]!;
    if (current.y <= prior.y || Math.abs(current.y - prior.y) < 2 * scale) continue;
    assert.ok(current.y - prior.y >= Math.min(prior.fontSize, current.fontSize) * 0.9,
      `${width}x${height} service rows do not overlap vertically`);
  }
}

function assertSourceAddresses(sources: DashboardSource[], svg: string, width: number, height: number): void {
  const addresses = [...svg.matchAll(/<text data-source-address="true" aria-label="Public source address: ([^"]+)" x="([\d.]+)" y="([\d.]+)" text-anchor="(start|end)" fill="#[0-9a-f]+" font-size="([\d.]+)">([^<]*)<\/text>/g)]
    .map(([, label, xText, yText, anchor, sizeText, text]) => ({ label: decodeSvgTextOnce(label!), x: Number(xText), y: Number(yText), anchor, size: Number(sizeText), text: decodeSvgTextOnce(text!) }));
  const expected = sources.map(sourcePublicAddress).filter((address): address is string => Boolean(address));
  assert.equal(addresses.length, expected.length, `${width}x${height} renders one safe address for each configured public source`);
  assert.deepEqual(addresses.map((address) => address.label.replace("Public source address: ", "")).toSorted(), expected.toSorted(),
    `${width}x${height} keeps each source's exact distinct public address in its accessible label`);
  for (const address of addresses) {
    const estimatedWidth = address.text.length * address.size * 0.58;
    const estimatedLeft = address.anchor === "end" ? address.x - estimatedWidth : address.x;
    const estimatedRight = address.anchor === "end" ? address.x : address.x + estimatedWidth;
    assert.ok(address.text.length > 0 && estimatedLeft >= 0 && estimatedRight <= width,
      `${width}x${height} displays the source address within the raster bounds`);
    assert.ok(address.size >= 11, `${width}x${height} keeps the source address at a legible minimum font size`);
    assert.doesNotMatch(address.label, /\/api\/|token=|#/, "source identity excludes provider APIs and sensitive URL parts");
  }
}

function svgGroupAt(svg: string, start: number): string {
  const tags = /<g\b[^>]*>|<\/g>/g;
  tags.lastIndex = start;
  let depth = 0;
  let match: RegExpExecArray | null;
  while ((match = tags.exec(svg))) {
    if (match[0] === "</g>") depth--;
    else depth++;
    if (depth === 0) return svg.slice(start, tags.lastIndex);
  }
  throw new Error("SVG group is not closed");
}

function glyphVerticalBounds(group: string): { top: number; bottom: number } {
  const transform = /<g data-health-glyph="[^"]+"[^>]*transform="translate\(([\d.]+) ([\d.]+)\) scale\(([\d.]+)\)"/.exec(group);
  assert.ok(transform, "status label and service row expose their actual SVG glyph transform");
  const top = Number(transform[2]);
  return { top, bottom: top + 16 * Number(transform[3]) };
}

function svgGroupHorizontalBounds(group: string): { left: number; right: number } {
  const textBounds = [...group.matchAll(/<text\b([^>]*)>([^<]*)<\/text>/g)].map(([, attributes, content]) => {
    const x = Number(/x="([\d.]+)"/.exec(attributes!)?.[1]);
    const fontSize = Number(/font-size="([\d.]+)"/.exec(attributes!)?.[1]);
    const text = decodeSvgTextOnce(content!);
    const width = text.length * fontSize * 0.58;
    return /text-anchor="end"/.test(attributes!) ? { left: x - width, right: x } : { left: x, right: x + width };
  });
  const glyphBounds = [...group.matchAll(/<g data-health-glyph="[^"]+" aria-hidden="true" transform="translate\(([\d.]+) ([\d.]+)\) scale\(([\d.]+)\)"/g)]
    .map(([, xText, _yText, scaleText]) => {
      const left = Number(xText);
      return { left, right: left + Number(scaleText) * 16 };
    });
  const bounds = [...textBounds, ...glyphBounds];
  assert.ok(bounds.length, "header visual exposes SVG text or glyph geometry");
  return { left: Math.min(...bounds.map((bound) => bound.left)), right: Math.max(...bounds.map((bound) => bound.right)) };
}

function svgGroupVerticalBounds(group: string): { top: number; bottom: number } {
  const textBounds = [...group.matchAll(/<text\b([^>]*)>([^<]*)<\/text>/g)].map(([, attributes]) => {
    const y = Number(/y="([\d.]+)"/.exec(attributes!)?.[1]);
    const fontSize = Number(/font-size="([\d.]+)"/.exec(attributes!)?.[1]);
    return { top: y - fontSize * 0.8, bottom: y + fontSize * 0.25 };
  });
  const glyphBounds = [...group.matchAll(/<g data-health-glyph="[^"]+" aria-hidden="true" transform="translate\(([\d.]+) ([\d.]+)\) scale\(([\d.]+)\)"/g)]
    .map(([, _xText, yText, scaleText]) => {
      const top = Number(yText);
      return { top, bottom: top + Number(scaleText) * 16 };
    });
  const bounds = [...textBounds, ...glyphBounds];
  assert.ok(bounds.length, "header visual exposes SVG text or glyph geometry");
  return { top: Math.min(...bounds.map((bound) => bound.top)), bottom: Math.max(...bounds.map((bound) => bound.bottom)) };
}

function assertCompactIncidentClearsLongTally(svg: string, width: number, height: number): void {
  const incidentStart = svg.indexOf('<g role="status" aria-label="Incident:');
  const tallyStart = svg.indexOf('<g data-status-label="source"');
  assert.ok(incidentStart >= 0 && tallyStart >= 0, `${width}x${height} renders compact incident and long source tally`);
  const incidentGroup = svgGroupAt(svg, incidentStart);
  const tallyGroup = svgGroupAt(svg, tallyStart);
  const incident = svgGroupHorizontalBounds(incidentGroup);
  const tally = svgGroupHorizontalBounds(tallyGroup);
  const incidentVertical = svgGroupVerticalBounds(incidentGroup);
  const tallyVertical = svgGroupVerticalBounds(tallyGroup);
  const horizontalOverlap = Math.min(incident.right, tally.right) - Math.max(incident.left, tally.left);
  const gap = horizontalOverlap >= 0
    ? Math.max(tallyVertical.top - incidentVertical.bottom, incidentVertical.top - tallyVertical.bottom)
    : Math.max(tally.left - incident.right, incident.left - tally.right);
  assert.ok(gap >= Math.max(6, width / 320),
    `${width}x${height} compact incident cue and long tally leave a visible gap in SVG glyph/text bounds (measured ${gap}px)`);
}

function assertTallyRowClearance(svg: string, width: number, height: number, scenario: string): void {
  const statusIndex = svg.indexOf('<g data-status-label="source"');
  const rowIndex = svg.indexOf('<g role="img" data-service-row="true"');
  assert.ok(statusIndex >= 0 && rowIndex > statusIndex, `${scenario} renders its source tally before its first service row`);
  const statusGroup = svgGroupAt(svg, statusIndex);
  const rowGroup = svgGroupAt(svg, rowIndex);
  const statusText = /<text\b([^>]*)>[^<]*<\/text>/.exec(statusGroup)?.[1];
  const rowText = /<text\b([^>]*)>[^<]*<\/text>/.exec(rowGroup)?.[1];
  assert.ok(statusText && rowText, `${scenario} exposes tally and first-row text geometry`);
  const fontSize = (attributes: string) => Number(/font-size="([\d.]+)"/.exec(attributes)?.[1]);
  const baseline = (attributes: string) => Number(/y="([\d.]+)"/.exec(attributes)?.[1]);
  const statusGlyph = glyphVerticalBounds(statusGroup);
  const rowGlyph = glyphVerticalBounds(rowGroup);
  const headerBottom = Math.max(statusGlyph.bottom, baseline(statusText) + fontSize(statusText) * 0.25);
  const rowTop = Math.min(rowGlyph.top, baseline(rowText) - fontSize(rowText) * 0.8);
  const gap = rowTop - headerBottom;
  assert.ok(gap >= 8 * Math.max(0.5, width / 1920), `${width}x${height} ${scenario} leaves an 8px scaled gap between tally ink and first service glyph/text (measured ${gap}px)`);
}

function assertStaleKumaNoticeClearance(svg: string, width: number, height: number, scenario: string): void {
  const provider = /<text data-provider-label="true" x="[\d.]+" y="([\d.]+)" fill="#f5f8fc" font-size="([\d.]+)" font-weight="700">Uptime Kuma<\/text>/.exec(svg);
  const notice = /<g role="status" aria-label="Service data is stale; health unconfirmed[^"]*"><rect x="[\d.]+" y="([\d.]+)" width="[\d.]+" height="[\d.]+"/.exec(svg);
  assert.ok(provider && notice, `${scenario} renders the Kuma provider and stale notice geometry (provider=${provider?.[0] ?? "missing"}; notice=${notice?.[0] ?? "missing"})`);
  const providerBottom = Number(provider[1]) + Number(provider[2]) * 0.25;
  const gap = Number(notice[1]) - providerBottom;
  assert.ok(gap >= 8 * Math.max(0.5, width / 1920), `${width}x${height} ${scenario} leaves an 8px scaled gap between provider text and stale notice border (measured ${gap}px)`);
}

function assertFullCardHeaderClearance(source: DashboardSource, svg: string, width: number, height: number, scenario: string): void {
  if (source.freshness === "fresh" && svg.includes('<g role="img" data-service-row="true"')) assertTallyRowClearance(svg, width, height, scenario);
  if (source.provider === "uptime-kuma" && source.freshness === "stale") assertStaleKumaNoticeClearance(svg, width, height, scenario);
}

function assertHeaderClearanceForScenario(sources: DashboardSource[], width: number, height: number, scenario: string): void {
  if (![640, 1280, 1920].includes(width) || !["healthy", "down", "unknown", "stale"].includes(scenario)) return;
  for (const source of sources) assertFullCardHeaderClearance(source, dashboardSVG([source], width, height), width, height, scenario);
}

function svgTextGeometry(svg: string): Array<{ text: string; x: number; y: number; fontSize: number; anchor: string; attributes: string }> {
  return [...svg.matchAll(/<text\b([^>]*)>([\s\S]*?)<\/text>/g)].map(([, attributes, rawText]) => {
    const value = (name: string) => Number(new RegExp(`${name}="([\\d.]+)"`).exec(attributes!)?.[1]);
    const anchor = /text-anchor="(start|end)"/.exec(attributes!)?.[1] ?? "start";
    return { text: decodeSvgTextOnce(rawText!), x: value("x"), y: value("y"), fontSize: value("font-size"), anchor, attributes: attributes! };
  });
}

type SvgTextGeometry = ReturnType<typeof svgTextGeometry>[number];

function assertTitleAddressGap(title: SvgTextGeometry, address: SvgTextGeometry | undefined, width: number, height: number, scenario: string): void {
  if (!address) return;
  const scale = Math.max(0.5, width / 1920);
  const titleAddressGap = address.y - address.fontSize * 0.8 - (title.y + title.fontSize * 0.25);
  const titleAddressMin = Math.max(6, 12 * scale);
  const titleAddressMax = Math.max(8, 16 * scale);
  assert.ok(titleAddressGap >= titleAddressMin && titleAddressGap <= titleAddressMax,
    `${width}x${height} ${scenario} title ink and public URL ink have ${titleAddressMin}–${titleAddressMax}px scaled spacing (measured ${titleAddressGap}px)`);
}

function assertAddressProviderGap(anchor: SvgTextGeometry, provider: SvgTextGeometry, width: number, height: number, scenario: string): void {
  const scale = Math.max(0.5, width / 1920);
  const gap = provider.y - provider.fontSize * 0.8 - (anchor.y + anchor.fontSize * 0.25);
  assert.ok(gap >= Math.max(5, 8 * scale),
    `${width}x${height} ${scenario} public URL and provider ink have a legible gap (measured ${gap}px)`);
}

function assertCompactHeaderGeometry(svg: string, title: SvgTextGeometry, width: number, height: number, scenario: string): void {
  const scale = Math.max(0.5, width / 1920);
  const statusStart = svg.indexOf('<g data-status-label="source"');
  assert.ok(statusStart >= 0, `${width}x${height} ${scenario} compact card keeps a source tally`);
  const statusGroup = svgGroupAt(svg, statusStart);
  const statusTextMatch = /<text\b([^>]*)>([^<]*)<\/text>/.exec(statusGroup);
  const glyph = /<g data-health-glyph="[^"]+" aria-hidden="true" transform="translate\(([-\d.]+) ([-\d.]+)\) scale\(([-\d.]+)\)">/.exec(statusGroup);
  assert.ok(statusTextMatch && glyph, `${width}x${height} ${scenario} compact tally has measurable text and glyph bounds`);
  const statusText = decodeSvgTextOnce(statusTextMatch[2]!);
  const textX = Number(/x="([\d.]+)"/.exec(statusTextMatch[1]!)?.[1]);
  const statusSize = Number(/font-size="([\d.]+)"/.exec(statusTextMatch[1]!)?.[1]);
  const statusTextLeft = /text-anchor="end"/.test(statusTextMatch[1]!) ? textX - statusText.length * statusSize * 0.58 : textX;
  const glyphLeft = Number(glyph[1]);
  const statusLeft = Math.min(statusTextLeft, glyphLeft);
  const titleRight = title.x + title.text.length * title.fontSize * 0.58;
  assert.ok(titleRight + Math.max(4, scale * 6) <= statusLeft,
    `${width}x${height} ${scenario} compact heading clears the right-aligned tally (heading ends ${titleRight}px; tally starts ${statusLeft}px)`);
}

function assertHeaderTypographySpacing(source: DashboardSource, svg: string, width: number, height: number, scenario: string): void {
  const texts = svgTextGeometry(svg);
  const headingPrefix = source.provider === "uptime-kuma" ? "Kuma synthetic region" : "synthetic region";
  const title = texts.find((entry) => entry.text.startsWith(headingPrefix));
  const address = texts.find((entry) => entry.attributes.includes('data-source-address="true"'));
  assert.ok(title, `${width}x${height} ${scenario} source title exposes SVG text geometry`);
  assert.equal(Boolean(address), Boolean(sourcePublicAddress(source)), `${width}x${height} ${scenario} source URL geometry matches the safe configured address`);
  assertTitleAddressGap(title, address, width, height, scenario);
  const providerName = source.provider === "uptime-kuma" ? "Uptime Kuma" : "Statuspage";
  const provider = texts.find((entry) => entry.text === providerName && entry.attributes.includes('font-weight="700"'));
  if (provider) assertAddressProviderGap(address ?? title, provider, width, height, scenario);
  else {
    if (svg.includes('<g role="img" data-service-row="true"')) assertTallyRowClearance(svg, width, height, scenario);
    else assert.ok(/(?:\d+ services omitted|more operational|service health unconfirmed|cached services|total unknown)/i.test(svg),
      `${width}x${height} ${scenario} summarizes services or reports that none are available`);
    assertCompactHeaderGeometry(svg, title, width, height, scenario);
  }
}

type ServiceRowGeometry = { state: string; status: string; ariaLabel: string; y: number; fontSize: number; name: string };

function wallboardServiceRowGeometry(svg: string): ServiceRowGeometry[] {
  return [...svg.matchAll(/<g role="img" data-service-row="true" data-service-state="([^"]+)" data-service-status="([^"]*)" aria-label="([^"]+)"[^>]*>[\s\S]*?<text x="[\d.]+" y="([\d.]+)" fill="#f4f7fa" font-size="([\d.]+)"[^>]*>([\s\S]*?)<\/text>/g)]
    .map(([, state, status, ariaLabel, y, fontSize, rawName]) => ({
      state: state!, status: decodeSvgTextOnce(status!), ariaLabel: decodeSvgTextOnce(ariaLabel!),
      y: Number(y), fontSize: Number(fontSize), name: decodeSvgTextOnce(rawName!),
    }));
}

function assertServiceRowsHaveIconClearance(svg: string, width: number, height: number, predicate: (row: ServiceRowGeometry) => boolean, scenario: string): void {
  const scale = Math.max(0.5, width / 1920);
  const rows = wallboardServiceRowGeometry(svg).filter(predicate);
  const minimumGap = Math.max(24, 36 * scale);
  for (let index = 1; index < rows.length; index++) {
    assert.ok(rows[index]!.y - rows[index - 1]!.y >= minimumGap,
      `${width}x${height} ${scenario} service rows have ${minimumGap}px minimum icon clearance (${rows[index - 1]!.name} → ${rows[index]!.name})`);
  }
}

async function renderCardViewports(runtime: WorkerRasterRuntime, sources: DashboardSource[]): Promise<Buffer[]> {
  const outputs: Buffer[] = [];
  for (const [width, height] of wallboardSizes) {
    const output = await renderWorkerPNG({ ...runtime, payload: { sources, width, height, display: { layout: "cards" } },
      width, height, label: "synthetic regional cards" });
    outputs.push(output);
    await saveCapturePreview(`wallboard-healthy-${width}x${height}`, output);
    assertSourceAddresses(sources, dashboardSVG(sources, width, height), width, height);
    assertWallboardCardTextFits(sources, width, height);
  }
  const kumaPair = sources.map((source) => ({ ...source, provider: "uptime-kuma" as const }));
  const kuma = await renderWorkerPNG({ ...runtime, payload: { sources: kumaPair, width: 1920, height: 1080, display: { layout: "cards" } },
    width: 1920, height: 1080, label: "synthetic Kuma 51/9 pair" });
  assert.notDeepEqual(kuma, outputs[0], "the real Worker raster accepts two Kuma regions with 51 and 9 services");
  return outputs;
}

function buildComparisonFixture() {
  const names = ["Search", "Public API", "Identity", "Billing", "Messaging", "Notifications"];
  const sources = [
    syntheticComparisonSource("west", "atlassian-statuspage", names),
    syntheticComparisonSource("north", "uptime-kuma", [...names].reverse()),
  ];
  const componentID = (source: typeof sources[number], name: string) => source.components.find((component) => component.name === name)!.id;
  const comparison = { groups: [{ id: "synthetic-services", name: "Synthetic shared services", rows: names.map((label) => ({
    id: label.toLowerCase().replaceAll(" ", "-"), label,
    component_ids: { west: componentID(sources[0], label), north: componentID(sources[1], label) },
  })) }] };
  return { names, sources, comparison };
}

async function renderComparisonViewports(runtime: WorkerRasterRuntime, cardOutputs: Buffer[]): Promise<void> {
  const { sources, comparison } = buildComparisonFixture();
  const outputs: Buffer[] = [];
  for (const [width, height] of wallboardSizes) {
    const output = await renderWorkerPNG({ ...runtime, payload: { sources, width, height, display: { layout: "comparison", comparison } },
      width, height, label: "comparison" });
    outputs.push(output);
    assertSourceAddresses(sources, dashboardSVG(sources, width, height, { layout: "comparison", comparison }), width, height);
    if (width === 1280) await saveCapturePreview("wallboard-comparison-healthy-1280x720", output);
  }
  assert.notDeepEqual(outputs[0], cardOutputs[0], "comparison layout is rasterized in the Worker renderer");
  assert.notDeepEqual(outputs[1], cardOutputs[1], "comparison layout stays rendered at 1280×720");
  const statuspageSources = sources.map((source) => ({ ...source, provider: "atlassian-statuspage" as const }));
  const statuspage = await renderWorkerPNG({ ...runtime, payload: { sources: statuspageSources, width: 1920, height: 1080, display: { layout: "comparison", comparison } },
    width: 1920, height: 1080, label: "explicitly mapped Statuspage-to-Statuspage comparison" });
  assert.notDeepEqual(statuspage, outputs[0], "the real Worker raster renders an explicit Statuspage comparison");
  const missing = structuredClone(comparison);
  Reflect.deleteProperty(missing.groups[0].rows[0].component_ids, "north");
  const unmapped = await renderWorkerPNG({ ...runtime, payload: { sources, width: 1280, height: 720, display: { layout: "comparison", comparison: missing } },
    width: 1280, height: 720, label: "explicitly unmapped synthetic service" });
  assert.notDeepEqual(unmapped, outputs[1], "the real Worker image distinguishes a missing map entry");
}

type WallboardStatusCase = { name: string; mutate: (sources: DashboardSource[]) => void };

const wallboardStatusCases: WallboardStatusCase[] = [
  { name: "degraded", mutate: (sources) => { sources[0]!.components[0]!.status = "degraded"; sources[0]!.status = "degraded"; } },
  { name: "pending", mutate: (sources) => { sources[0]!.components[0]!.status = "pending"; sources[0]!.status = "pending"; } },
  { name: "down", mutate: (sources) => { sources[1]!.components[0]!.status = "down"; sources[1]!.status = "down"; } },
  { name: "maintenance", mutate: (sources) => { sources[0]!.components[0]!.status = "maintenance"; sources[0]!.status = "maintenance"; } },
  { name: "unknown", mutate: (sources) => { sources[1]!.components[0]!.status = "unknown"; sources[1]!.status = "unknown"; } },
  { name: "stale", mutate: (sources) => { sources[0]!.freshness = "stale"; sources[0]!.status = "stale"; for (const component of sources[0]!.components) component.status = "stale"; } },
  { name: "unavailable", mutate: (sources) => { sources[1]!.freshness = "unavailable"; sources[1]!.status = "stale"; sources[1]!.error = "Synthetic source failure"; sources[1]!.components = []; } },
];

async function renderStandardStatusCases(runtime: WorkerRasterRuntime, healthySources: DashboardSource[], reference: Buffer): Promise<void> {
  for (const scenario of wallboardStatusCases) {
    const sources = structuredClone(healthySources);
    scenario.mutate(sources);
    for (const [width, height] of wallboardSizes) {
      const output = await renderWorkerPNG({ ...runtime, payload: { sources, width, height, display: { layout: "cards" } },
        width, height, label: `${scenario.name} synthetic status` });
      assert.notDeepEqual(output, reference, `${scenario.name} status is visible in generated Worker output at ${width}x${height}`);
      await saveCapturePreview(`wallboard-${scenario.name}-${width}x${height}`, output);
      assertWallboardCardTextFits(sources, width, height);
      const svg = dashboardSVG(sources, width, height);
      assertSourceAddresses(sources, svg, width, height);
      for (const source of sources) assertHeaderTypographySpacing(source, dashboardSVG([source], width, height), width, height, scenario.name);
      assertHeaderClearanceForScenario(sources, width, height, scenario.name);
      if (scenario.name === "stale") {
        assertServiceRowsHaveIconClearance(svg, width, height, (row) => row.ariaLabel.includes("source data stale and unconfirmed"), "stale");
      }
      if (scenario.name === "unknown") {
        assertServiceRowsHaveIconClearance(svg, width, height, (row) => row.state === "unknown", "unknown");
      }
    }
  }
}

function syntheticMixedIncident(): DashboardSource[] {
  const mixed = [syntheticRegion("mixed-kuma", "uptime-kuma", 51), syntheticRegion("mixed-statuspage", "atlassian-statuspage", 51)];
  mixed[1]!.groups = [{ id: "mixed-flight", name: "Flight services", order: 0 }, { id: "mixed-services", name: "Services", order: 1 }];
  mixed[1]!.components.forEach((component, index) => {
    component.groupId = index < 26 ? "mixed-flight" : "mixed-services";
    component.groupName = index < 26 ? "Flight services" : "Services";
    component.status = index === 50 ? "down" : index === 0 ? "degraded" : index === 1 ? "unknown" : "operational";
    if (index === 50) component.name = "Z OData (synthetic)";
    if (index < 8) component.history = [
      { at: "2026-01-01T11:00:00.000Z", status: component.status },
      { at: "2026-01-01T07:00:00.000Z", status: index % 2 ? "operational" : component.status },
    ];
  });
  mixed[1]!.status = "down";
  return mixed;
}

function syntheticCompactIncidentSources(): DashboardSource[] {
  const statuspage = syntheticRegion("event-statuspage", "atlassian-statuspage", 51);
  statuspage.groups = [{ id: "event-flight", name: "Flight services", order: 0 }, { id: "event-services", name: "Services", order: 1 }];
  statuspage.components.forEach((component, index) => {
    component.groupId = index < 26 ? "event-flight" : "event-services";
    component.groupName = index < 26 ? "Flight services" : "Services";
    component.status = index === 0 ? "down" : index === 1 ? "degraded" : index === 2 ? "unknown" : "operational";
  });
  statuspage.status = "down";
  statuspage.incidents = [{ id: "synthetic-long-tally-incident", name: "Synthetic regional incident", status: "investigating",
    impact: "major", updatedAt: "2026-01-01T11:30:00.000Z" }];
  return [statuspage, syntheticRegion("event-kuma", "uptime-kuma", 51)];
}

async function renderMixedIncident(runtime: WorkerRasterRuntime, reference: Buffer): Promise<void> {
  const mixed = syntheticMixedIncident();
  for (const [width, height] of [[1920, 1080], [1280, 720], [640, 360]] as const) {
    const output = await renderWorkerPNG({ ...runtime, payload: { sources: mixed, width, height, display: { layout: "cards" } },
      width, height, label: `mixed synthetic incident ${width}x${height}` });
    assert.notDeepEqual(output, reference, `mixed incident is rendered in the real Worker raster at ${width}x${height}`);
    const svg = dashboardSVG(mixed, width, height);
    assertSourceAddresses(mixed, svg, width, height);
    assertWallboardCardTextFits(mixed, width, height);
    for (const source of mixed) assertHeaderTypographySpacing(source, dashboardSVG([source], width, height), width, height, "mixed incident");
    assertServiceRowsHaveIconClearance(svg, width, height,
      (row) => row.status === "Down" || row.status === "Degraded" || row.status === "Unknown", "mixed incident");
    if (width === 640) {
      const odata = wallboardServiceRowGeometry(svg).find((row) => row.name === "Z OData (synthetic)");
      assert.ok(odata?.state === "down" && odata.status === "Down",
        "the compact mixed incident keeps the affected OData service name and down status visible");
      await saveCapturePreview("wallboard-down-640x360", output);
    } else {
      await saveCapturePreview(`wallboard-mixed-incident-${width}x${height}`, output);
    }
  }
}

async function renderCompactIncidentLongTally(runtime: WorkerRasterRuntime): Promise<void> {
  const sources = syntheticCompactIncidentSources();
  const width = 640;
  const height = 360;
  const svg = dashboardSVG(sources, width, height);
  assertCompactIncidentClearsLongTally(svg, width, height);
  const output = await renderWorkerPNG({ ...runtime, payload: { sources, width, height, display: { layout: "cards" } },
    width, height, label: "compact incident with long source tally" });
  await saveCapturePreview("wallboard-compact-incident-long-tally-640x360", output);
}

function syntheticLongAddressSources() {
  const longHost = `${Array.from({ length: 6 }, (_, index) => `synthetic-long-region-${index}-example`).join(".")}.example.org`;
  return [
    { ...syntheticRegion("long-statuspage", "atlassian-statuspage", 1), displayName: "Statuspage synthetic region with an intentionally long region heading", hostname: longHost },
    { ...syntheticRegion("long-kuma", "uptime-kuma", 1), displayName: "Kuma synthetic region with an intentionally long region heading",
      hostname: longHost, slug: "long-public-status-page-0123456789-abcdefghijklmnopqrstuvwxyz-0123456789" },
  ];
}

async function renderLongAddressCases(runtime: WorkerRasterRuntime, reference: Buffer): Promise<void> {
  const longSources = syntheticLongAddressSources();
  for (const [width, height] of [[1920, 1080], [1280, 720], [640, 360]] as const) {
    const output = await renderWorkerPNG({ ...runtime, payload: { sources: longSources, width, height, display: { layout: "cards" } },
      width, height, label: `long synthetic public source address ${width}x${height}` });
    assert.notDeepEqual(output, reference, `long public addresses render through the Worker at ${width}x${height}`);
    assertSourceAddresses(longSources, dashboardSVG(longSources, width, height), width, height);
    for (const source of longSources) assertHeaderTypographySpacing(source, dashboardSVG([source], width, height), width, height, "long heading");
  }
}

async function renderStatusVariants(runtime: WorkerRasterRuntime, healthySources: DashboardSource[], reference: Buffer): Promise<void> {
  await renderStandardStatusCases(runtime, healthySources, reference);
  await renderMixedIncident(runtime, reference);
  await renderCompactIncidentLongTally(runtime);
  await renderLongAddressCases(runtime, reference);
}

function assertAdapterSourceScenarios(scenarios: Awaited<ReturnType<typeof buildKumaHistoryCaptureSources>>): void {
  assert.deepEqual(scenarios.warmup.map((source) => source.components.length), [51, 9]);
  assert.deepEqual(scenarios.populated.map((source) => source.components.length), [51, 9]);
  assert.ok(scenarios.healthy.every((source) => source.freshness === "fresh" && source.components.every((component) => component.status === "operational")),
    "the all-operational source pair comes from adapter-built final heartbeat samples");
  assert.equal(scenarios.unavailable[0]?.components.length, 51);
  assert.equal(scenarios.unavailable[1]?.freshness, "unavailable");
  assert.equal(scenarios.populated[0]?.freshness, "fresh");
  assert.equal(scenarios.populated[1]?.freshness, "stale", "the nine-monitor feed is an adapter-generated stale cache");
  assert.ok(scenarios.populated[0]!.components.some((component) => component.status === "down"),
    "the fresh 51-monitor region retains its live down exceptions while the second region is stale");
  assert.ok(scenarios.populated[1]!.components.some((component) => component.status === "operational" && component.lastObservedStatus === "operational"),
    "the stale nine-monitor region visibly retains a verified last-known operational service");
  const states = new Set(scenarios.populated.flatMap((source) => source.components.flatMap((component) => component.historyBuckets?.buckets.map((bucket) => bucket.status) ?? [])));
  for (const state of ["operational", "degraded", "down", "maintenance", "pending", "unknown"]) assert.ok(states.has(state), `synthetic adapter history contains ${state}`);
  assert.ok(scenarios.populated[0]!.components.some((component) => !component.historyBuckets?.buckets.some((bucket) => bucket.start === Date.parse("2026-01-02T14:00:00.000Z"))),
    "the dense source keeps a real no-observation UTC bucket after the skipped feed window");
  assert.ok(scenarios.populated[1]!.components.some((component) => !component.historyBuckets?.buckets.some((bucket) => bucket.start === Date.parse("2026-01-02T08:00:00.000Z"))),
    "the sparse source keeps per-monitor gaps visible");
}

async function renderAdapterHistoryRasters(runtime: WorkerRasterRuntime, scenarios: Awaited<ReturnType<typeof buildKumaHistoryCaptureSources>>) {
  const warmup = await renderWorkerPNG({ ...runtime, payload: { sources: scenarios.warmup, width: 1280, height: 720, display: { layout: "cards" } },
    width: 1280, height: 720, label: "sparse Kuma warmup" });
  const healthy = await renderWorkerPNG({ ...runtime, payload: { sources: scenarios.healthy, width: 1920, height: 1080, display: { layout: "cards" } },
    width: 1920, height: 1080, label: "healthy 51/9 adapter history" });
  const unavailable = await renderWorkerPNG({ ...runtime, payload: { sources: scenarios.unavailable, width: 1280, height: 720, display: { layout: "cards" } },
    width: 1280, height: 720, label: "unavailable source with retained synthetic region" });
  const history: Buffer[] = [];
  for (const [width, height] of wallboardSizes) {
    history.push(await renderWorkerPNG({ ...runtime, payload: { sources: scenarios.populated, width, height, display: { layout: "cards" } },
      width, height, label: `adapter-built Kuma history ${width}x${height}` }));
  }
  return { warmup, healthy, unavailable, history };
}

test("Worker raster output is valid and renders adapter-built Kuma history at wallboard sizes", { timeout: 240_000 }, async (t) => {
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

  const runtime = { child, workerURL, logs: () => logs };
  const ordinarySources = [syntheticRegion("ordinary-north", "uptime-kuma", 6), syntheticRegion("ordinary-south", "atlassian-statuspage", 6)];
  for (const [width, height] of [[1920, 1080], [1280, 720]] as const) {
    const output = await renderWorkerPNG({ ...runtime, payload: { sources: ordinarySources, width, height, display: { layout: "cards" } },
      width, height, label: `ordinary six service regions ${width}x${height}` });
    await saveCapturePreview(`wallboard-ordinary-healthy-${width}x${height}`, output);
  }
  for (const [width, height] of wallboardSizes) {
    for (const source of ordinarySources) assertHeaderTypographySpacing(source, dashboardSVG([source], width, height), width, height, "ordinary healthy");
  }
  const healthySources = [syntheticRegion("dense-north", "uptime-kuma", 51), syntheticRegion("small-west", "atlassian-statuspage", 9)];
  const cardOutputs = await renderCardViewports(runtime, healthySources);
  await renderComparisonViewports(runtime, cardOutputs);
  await renderStatusVariants(runtime, healthySources, cardOutputs[1]!);

  const adapterScenarios = await buildKumaHistoryCaptureSources();
  assertAdapterSourceScenarios(adapterScenarios);
  for (const [width, height] of wallboardSizes) inspectHistoryLayout(dashboardSVG(adapterScenarios.populated, width, height), width, height);
  const captures = await renderAdapterHistoryRasters(runtime, adapterScenarios);
  assert.notDeepEqual(captures.warmup, captures.history[1], "the 1280×720 Worker image changes from sparse warmup to populated and stale history");
  assert.notDeepEqual(captures.healthy, captures.history[0], "all-operational current status remains distinct from the mixed historical bucket strip");
  assert.notDeepEqual(captures.unavailable, captures.history[1], "the Worker renders an unavailable feed separately from a stale feed");
  assert.ok(captures.history.every((output) => output.length > 10_000), "all three history viewport rasters contain complete dashboard layouts");
  assert.deepEqual(kumaHistoryStorageMeasurement(adapterScenarios.populated).map((measurement) => measurement.monitorCount), [51, 9]);
});

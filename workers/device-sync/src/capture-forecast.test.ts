import test from "node:test";
import assert from "node:assert/strict";
import { calculateDailyCaptureForecast, type CaptureForecastTarget } from "./capture-forecast.ts";

function target(overrides: Partial<CaptureForecastTarget> = {}): CaptureForecastTarget {
  return {
    capture_id: "site-a",
    display_label: "Site A",
    capture_interval_seconds: 3600,
    active_in_playlist: true,
    schedule_reviewed: true,
    average_browser_ms: 2000,
    browser_ms_samples: 4,
    ...overrides,
  };
}

test("daily capture forecast multiplies active reviewed cadence by measured runtime", () => {
  const forecast = calculateDailyCaptureForecast([
    target(),
    target({
      capture_id: "site-b",
      display_label: "Site B",
      capture_interval_seconds: 6 * 60 * 60,
      average_browser_ms: 3000,
      browser_ms_samples: 2,
    }),
  ]);

  assert.equal(forecast.total_estimated_ms, 60_000);
  assert.equal(forecast.is_complete, true);
  assert.deepEqual(forecast.sites.map((site) => [site.capture_id, site.captures_per_day, site.estimated_browser_ms_per_day]), [
    ["site-a", 24, 48_000],
    ["site-b", 4, 12_000],
  ]);
});

test("changing one site's draft interval immediately changes its forecast", () => {
  const targets = [target()];
  const before = calculateDailyCaptureForecast(targets);
  const after = calculateDailyCaptureForecast(targets, new Map([["site-a", 6 * 60 * 60]]));

  assert.equal(before.total_estimated_ms, 48_000);
  assert.equal(after.total_estimated_ms, 8_000);
  assert.equal(after.sites[0].interval_seconds, 6 * 60 * 60);
});

test("inactive and unreviewed sites do not contribute to recurring daily forecast", () => {
  const forecast = calculateDailyCaptureForecast([
    target(),
    target({ capture_id: "staged", active_in_playlist: false }),
    target({ capture_id: "unreviewed", schedule_reviewed: false }),
  ]);

  assert.equal(forecast.total_estimated_ms, 48_000);
  assert.deepEqual(forecast.sites.map((site) => site.capture_id), ["site-a"]);
});

test("forecast is incomplete when there are no eligible active reviewed sites", () => {
  const targetSets = [
    [],
    [target({ active_in_playlist: false })],
    [target({ schedule_reviewed: false })],
  ];

  for (const targets of targetSets) {
    const forecast = calculateDailyCaptureForecast(targets);

    assert.equal(forecast.is_complete, false);
    assert.equal(forecast.total_estimated_ms, null);
    assert.equal(forecast.known_estimated_ms, 0);
    assert.deepEqual(forecast.sites, []);
  }
});

test("new sites use the active-site measured average and identify that estimate", () => {
  const forecast = calculateDailyCaptureForecast([
    target({ browser_ms_samples: 1, average_browser_ms: 1000 }),
    target({
      capture_id: "new-site",
      capture_interval_seconds: 6 * 60 * 60,
      average_browser_ms: null,
      browser_ms_samples: 0,
    }),
  ]);

  assert.equal(forecast.sites[1].average_browser_ms, 1000);
  assert.equal(forecast.sites[1].runtime_source, "fleet-history");
  assert.equal(forecast.total_estimated_ms, 28_000);
  assert.equal(forecast.is_complete, true);
});

test("daily forecast separates response-header, reserve, and unclassified runtime", () => {
  const forecast = calculateDailyCaptureForecast([
    target({
      average_browser_ms: 1000,
      browser_ms_samples: 2,
      browser_ms_source_totals: { response_header: 1000, reserve: 1000, unknown: 0 },
    }),
    target({
      capture_id: "new-site",
      capture_interval_seconds: 6 * 60 * 60,
      average_browser_ms: null,
      browser_ms_samples: 0,
    }),
  ]);

  assert.deepEqual(forecast.sites[0].estimated_browser_ms_per_day_by_source, {
    response_header: 12_000,
    reserve: 12_000,
    unknown: 0,
  });
  assert.deepEqual(forecast.sites[1].estimated_browser_ms_per_day_by_source, {
    response_header: 2000,
    reserve: 2000,
    unknown: 0,
  });
  assert.deepEqual(forecast.estimated_browser_ms_per_day_by_source, {
    response_header: 14_000,
    reserve: 14_000,
    unknown: 0,
  });
  assert.equal(forecast.total_estimated_ms, 28_000);
});

test("legacy forecast inputs are explicitly assigned to the unclassified source", () => {
  const forecast = calculateDailyCaptureForecast([target()]);
  assert.deepEqual(forecast.sites[0].estimated_browser_ms_per_day_by_source, {
    response_header: 0,
    reserve: 0,
    unknown: 48_000,
  });
  assert.deepEqual(forecast.estimated_browser_ms_per_day_by_source, {
    response_header: 0,
    reserve: 0,
    unknown: 48_000,
  });
});

test("forecast remains explicitly incomplete until any browser runtime has been observed", () => {
  const forecast = calculateDailyCaptureForecast([
    target({ average_browser_ms: null, browser_ms_samples: 0 }),
  ]);

  assert.equal(forecast.total_estimated_ms, null);
  assert.equal(forecast.is_complete, false);
  assert.equal(forecast.sites[0].estimated_browser_ms_per_day, null);
  assert.equal(forecast.sites[0].runtime_source, "unavailable");
});

test("forecast reports the Cloudflare Free allowance and app safety budget independently", () => {
  const forecast = calculateDailyCaptureForecast([target()], new Map(), {
    freePlanLimitMs: 600_000,
    workerBudgetMs: 540_000,
  });

  assert.equal(forecast.free_plan_limit_ms, 600_000);
  assert.equal(forecast.worker_budget_ms, 540_000);
  assert.equal(forecast.total_estimated_ms, 48_000);
});

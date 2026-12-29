import test from "node:test";
import assert from "node:assert/strict";
import { cloudflareBrowserRunAccounting } from "./cloudflare-browser-run-accounting.ts";

const now = Date.UTC(2025, 0, 2, 12);
const today = "2025-01-02";
const unsetValues: Array<[string, unknown]> = [["undefined", undefined], ["null", null], ["empty", ""]];

function testEnv(settings: Record<string, unknown>, usage = {
  usage_day: today,
  browser_ms: 0,
  last_started_at: null as number | null,
}) {
  const db = {
    prepare() {
      return {
        bind() { return this; },
        async first() { return usage; },
        async run() { return { meta: { changes: 1 } }; },
      };
    },
    async batch() { return []; },
  };
  return { ...settings, DB: db } as unknown as ManagementBindings;
}

function reserveObservation() {
  return {
    browserMs: 0,
    browserMsHeaderStatus: "missing" as const,
    browserRunElapsedMs: 0,
    browserStarted: true,
  };
}

for (const [label, value] of unsetValues) {
  test(`Browser Run request-gap default applies to ${label} configuration`, async () => {
    const env = testEnv({
      CAPTURE_MIN_REQUEST_GAP_MS: value,
      DAILY_BROWSER_BUDGET_MS: "0",
      CAPTURE_BUDGET_RESERVE_MS: "0",
    }, { usage_day: today, browser_ms: 0, last_started_at: now - 1_000 });

    assert.deepEqual(await cloudflareBrowserRunAccounting.defer(env, now), {
      at: now + 9_000,
      reason: "Browser Run request rate limit.",
    });
  });

  test(`Browser Run daily-budget default applies to ${label} configuration`, async () => {
    const env = testEnv({
      CAPTURE_MIN_REQUEST_GAP_MS: "0",
      DAILY_BROWSER_BUDGET_MS: value,
      CAPTURE_BUDGET_RESERVE_MS: "60000",
    }, { usage_day: today, browser_ms: 600_000, last_started_at: null });

    assert.deepEqual(await cloudflareBrowserRunAccounting.defer(env, now), {
      at: Date.UTC(2025, 0, 3),
      reason: "Daily Browser Run time budget reached.",
    });
  });

  test(`Browser Run reserve default applies to ${label} configuration`, async () => {
    const usage = await cloudflareBrowserRunAccounting.accountAttempt(
      testEnv({ CAPTURE_BUDGET_RESERVE_MS: value }),
      { jobID: "job", at: now, outcome: "succeeded", observation: reserveObservation() },
    );

    assert.equal(usage.browserMs, 60_000);
    assert.equal(usage.reserveMs, 60_000);
  });
}

test("explicit zero disables each Browser Run gap, budget, and reserve", async () => {
  const gap = await cloudflareBrowserRunAccounting.defer(testEnv({
    CAPTURE_MIN_REQUEST_GAP_MS: "0",
    DAILY_BROWSER_BUDGET_MS: "0",
    CAPTURE_BUDGET_RESERVE_MS: "0",
  }, { usage_day: today, browser_ms: 600_000, last_started_at: now - 1_000 }), now);
  assert.equal(gap, null);

  const budget = await cloudflareBrowserRunAccounting.defer(testEnv({
    CAPTURE_MIN_REQUEST_GAP_MS: "0",
    DAILY_BROWSER_BUDGET_MS: "0",
    CAPTURE_BUDGET_RESERVE_MS: "60000",
  }, { usage_day: today, browser_ms: 600_000, last_started_at: null }), now);
  assert.equal(budget, null);

  const reserve = await cloudflareBrowserRunAccounting.accountAttempt(
    testEnv({ CAPTURE_BUDGET_RESERVE_MS: "0" }),
    { jobID: "job", at: now, outcome: "succeeded", observation: reserveObservation() },
  );
  assert.equal(reserve.browserMs, 0);
  assert.equal(reserve.reserveMs, 0);
});

test("Browser Run accounting accepts valid values and defaults invalid values", async () => {
  const validGap = await cloudflareBrowserRunAccounting.defer(testEnv({
    CAPTURE_MIN_REQUEST_GAP_MS: "2500",
    DAILY_BROWSER_BUDGET_MS: "0",
    CAPTURE_BUDGET_RESERVE_MS: "0",
  }, { usage_day: today, browser_ms: 0, last_started_at: now - 1_000 }), now);
  assert.deepEqual(validGap, { at: now + 1_500, reason: "Browser Run request rate limit." });

  const invalidGap = await cloudflareBrowserRunAccounting.defer(testEnv({
    CAPTURE_MIN_REQUEST_GAP_MS: "1.5",
    DAILY_BROWSER_BUDGET_MS: "0",
    CAPTURE_BUDGET_RESERVE_MS: "0",
  }, { usage_day: today, browser_ms: 0, last_started_at: now - 1_000 }), now);
  assert.deepEqual(invalidGap, { at: now + 9_000, reason: "Browser Run request rate limit." });

  const validBudget = await cloudflareBrowserRunAccounting.defer(testEnv({
    CAPTURE_MIN_REQUEST_GAP_MS: "0",
    DAILY_BROWSER_BUDGET_MS: "700000",
    CAPTURE_BUDGET_RESERVE_MS: "60000",
  }, { usage_day: today, browser_ms: 600_000, last_started_at: null }), now);
  assert.equal(validBudget, null);

  const invalidBudget = await cloudflareBrowserRunAccounting.defer(testEnv({
    CAPTURE_MIN_REQUEST_GAP_MS: "0",
    DAILY_BROWSER_BUDGET_MS: "-1",
    CAPTURE_BUDGET_RESERVE_MS: "60000",
  }, { usage_day: today, browser_ms: 600_000, last_started_at: null }), now);
  assert.deepEqual(invalidBudget, { at: Date.UTC(2025, 0, 3), reason: "Daily Browser Run time budget reached." });

  const validReserve = await cloudflareBrowserRunAccounting.accountAttempt(
    testEnv({ CAPTURE_BUDGET_RESERVE_MS: "2400" }),
    { jobID: "job", at: now, outcome: "succeeded", observation: reserveObservation() },
  );
  assert.equal(validReserve.browserMs, 2_400);
  assert.equal(validReserve.reserveMs, 2_400);

  const invalidReserve = await cloudflareBrowserRunAccounting.accountAttempt(
    testEnv({ CAPTURE_BUDGET_RESERVE_MS: "bad" }),
    { jobID: "job", at: now, outcome: "succeeded", observation: reserveObservation() },
  );
  assert.equal(invalidReserve.browserMs, 60_000);
  assert.equal(invalidReserve.reserveMs, 60_000);
});

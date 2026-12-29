import type { CaptureProviderAccounting, CaptureAccountingObservation, AccountedCaptureUsage } from "./capture-accounting.ts";

const DEFAULT_DAILY_BUDGET_MS = 600_000;
const DEFAULT_BUDGET_RESERVE_MS = 60_000;
const DEFAULT_REQUEST_GAP_MS = 10_000;

export const cloudflareBrowserRunAccounting: CaptureProviderAccounting = {
  async defer(env, now) {
    const minGap = nonNegativeInteger(env.CAPTURE_MIN_REQUEST_GAP_MS, DEFAULT_REQUEST_GAP_MS);
    const budget = nonNegativeInteger(env.DAILY_BROWSER_BUDGET_MS, DEFAULT_DAILY_BUDGET_MS);
    const reserve = nonNegativeInteger(env.CAPTURE_BUDGET_RESERVE_MS, DEFAULT_BUDGET_RESERVE_MS);
    const usage = await env.DB.prepare(
      "SELECT usage_day, browser_ms, last_started_at FROM capture_usage WHERE singleton = 1",
    ).first<{ usage_day: string; browser_ms: number; last_started_at: number | null }>();
    if (usage?.last_started_at && minGap > 0 && now - usage.last_started_at < minGap) {
      return { at: usage.last_started_at + minGap, reason: "Browser Run request rate limit." };
    }
    const day = new Date(now).toISOString().slice(0, 10);
    const used = usage?.usage_day === day ? usage.browser_ms : 0;
    if (budget > 0 && used + reserve > budget) {
      const nextDay = Date.parse(`${day}T00:00:00.000Z`) + 24 * 60 * 60 * 1000;
      return { at: nextDay, reason: "Daily Browser Run time budget reached." };
    }
    return null;
  },

  async markStarted(env, now) {
    const day = new Date(now).toISOString().slice(0, 10);
    await env.DB.prepare(
      "INSERT INTO capture_usage (singleton, usage_day, browser_ms, last_started_at) VALUES (1, ?, 0, ?) " +
      "ON CONFLICT(singleton) DO UPDATE SET usage_day = excluded.usage_day, " +
      "browser_ms = CASE WHEN capture_usage.usage_day = excluded.usage_day THEN capture_usage.browser_ms ELSE 0 END, " +
      "last_started_at = excluded.last_started_at",
    ).bind(day, now).run();
  },

  async accountAttempt(env, { jobID, at, outcome, observation }) {
    const reserveMs = nonNegativeInteger(env.CAPTURE_BUDGET_RESERVE_MS, DEFAULT_BUDGET_RESERVE_MS);
    const usage = resolveAccountedUsage(outcome, observation, reserveMs);
    if (usage.browserMs) await recordAccountedUsage(env, jobID, at, usage.browserMs, usage.browserMsSource);
    return { ...observation, ...usage, reserveMs } satisfies AccountedCaptureUsage;
  },
};

function resolveAccountedUsage(
  outcome: "succeeded" | "failed",
  observation: CaptureAccountingObservation,
  reserveMs: number,
) {
  const measured = observation.browserMsHeaderStatus === "present";
  const browserMs = outcome === "succeeded"
    ? measured ? observation.browserMs : reserveMs
    : measured && Number.isSafeInteger(observation.browserMs) && observation.browserMs >= 0
      ? observation.browserMs
      : observation.browserStarted ? reserveMs : 0;
  return { browserMs, browserMsSource: measured ? "response_header" as const : "reserve" as const };
}

async function recordAccountedUsage(
  env: ManagementBindings,
  jobID: string,
  at: number,
  browserMs: number,
  browserMsSource: "response_header" | "reserve",
) {
  const day = new Date(at).toISOString().slice(0, 10);
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO capture_usage (singleton, usage_day, browser_ms, last_started_at) VALUES (1, ?, ?, NULL) " +
      "ON CONFLICT(singleton) DO UPDATE SET browser_ms = " +
      "CASE WHEN capture_usage.usage_day = excluded.usage_day THEN capture_usage.browser_ms + excluded.browser_ms ELSE excluded.browser_ms END, " +
      "usage_day = excluded.usage_day",
    ).bind(day, browserMs),
    env.DB.prepare(
      "UPDATE capture_jobs SET browser_ms_total = COALESCE(browser_ms_total, 0) + ?, " +
      "browser_ms_response_header = COALESCE(browser_ms_response_header, 0) + ?, " +
      "browser_ms_reserve = COALESCE(browser_ms_reserve, 0) + ? WHERE job_id = ?",
    ).bind(browserMs, browserMsSource === "response_header" ? browserMs : 0,
      browserMsSource === "reserve" ? browserMs : 0, jobID),
  ]);
}

function nonNegativeInteger(value: unknown, fallback: number) {
  if (value === undefined || value === null || value === "") return fallback;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

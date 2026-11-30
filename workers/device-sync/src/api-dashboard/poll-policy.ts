export const DEFAULT_SOURCE_POLL_INTERVAL_SECONDS = 60;
export const SOURCE_POLL_INTERVAL_OPTIONS_SECONDS = [60, 300] as const;
export const KUMA_STATUS_PAGE_CACHE_TTL_MS = 15 * 60_000;
const RETRY_DELAYS_SECONDS = [60, 180, 300] as const;

export function sourcePollIntervalSeconds(value: unknown): number {
  return SOURCE_POLL_INTERVAL_OPTIONS_SECONDS.includes(value as 60 | 300)
    ? value as number
    : DEFAULT_SOURCE_POLL_INTERVAL_SECONDS;
}

export function isSourcePollDue(lastAttemptAt: string | undefined, now: Date, intervalSeconds: number): boolean {
  if (!lastAttemptAt || !Number.isFinite(Date.parse(lastAttemptAt))) return true;
  return now.getTime() - Date.parse(lastAttemptAt) >= intervalSeconds * 1000;
}

export function canReuseCachedEndpoint(cacheControl: string | undefined, ageMs: number, maximumAgeMs: number): boolean {
  const directives = cacheControl ?? "";
  if (/(?:^|,)\s*(?:no-store|no-cache)\b/i.test(directives)) return false;
  const maxAge = /(?:^|,)\s*max-age\s*=\s*(\d+)/i.exec(directives);
  const sharedMaxAge = /(?:^|,)\s*s-maxage\s*=\s*(\d+)/i.exec(directives);
  const revalidate = /(?:^|,)\s*(?:must-revalidate|proxy-revalidate)\b/i.test(directives);
  const explicitLifetime = sharedMaxAge ?? maxAge;
  if (!explicitLifetime && revalidate) return false;
  const lifetimeMs = explicitLifetime ? Math.min(maximumAgeMs, Number(explicitLifetime[1]) * 1000) : maximumAgeMs;
  return ageMs >= 0 && ageMs < lifetimeMs;
}

export function retryAfter(failureCount: number, now: Date, retryable: boolean): string {
  const delaySeconds = retryable
    ? RETRY_DELAYS_SECONDS[Math.min(Math.max(0, failureCount - 1), RETRY_DELAYS_SECONDS.length - 1)]
    : 900;
  return new Date(now.getTime() + delaySeconds * 1000).toISOString();
}

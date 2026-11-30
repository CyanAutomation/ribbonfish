export const DEFAULT_SOURCE_POLL_INTERVAL_SECONDS = 60;
export const SOURCE_POLL_INTERVAL_OPTIONS_SECONDS = [60, 300] as const;
export const KUMA_STATUS_PAGE_CACHE_TTL_MS = 15 * 60_000;
const RETRY_DELAYS_SECONDS = [60, 180, 300] as const;
const MAX_RETRY_AFTER_MS = 24 * 60 * 60_000;

export function sourcePollIntervalSeconds(value: unknown): number {
  return SOURCE_POLL_INTERVAL_OPTIONS_SECONDS.includes(value as 60 | 300)
    ? value as number
    : DEFAULT_SOURCE_POLL_INTERVAL_SECONDS;
}

export function sourcePollPhaseDelaySeconds(sourceKey: string, intervalSeconds: number, captureIntervalSeconds: number): number {
  const interval = sourcePollIntervalSeconds(intervalSeconds);
  const captureInterval = captureIntervalSeconds === 300 ? 300 : 60;
  const slotCount = Math.max(1, Math.ceil(interval / captureInterval));
  if (slotCount === 1) return 0;
  let hash = 2_166_136_261;
  for (let index = 0; index < sourceKey.length; index += 1) {
    hash = Math.imul(hash ^ sourceKey.charCodeAt(index), 16_777_619);
  }
  return ((hash >>> 0) % slotCount) * captureInterval;
}

export function isSourcePollDue(
  lastAttemptAt: string | undefined,
  now: Date,
  intervalSeconds: number,
  phaseDelaySeconds = 0,
  captureIntervalSeconds = 60,
): boolean {
  const interval = sourcePollIntervalSeconds(intervalSeconds);
  const captureInterval = captureIntervalSeconds === 300 ? 300 : 60;
  const slots = Math.max(1, Math.ceil(interval / captureInterval));
  const phaseSlot = Math.min(slots - 1, Math.max(0, Math.floor(phaseDelaySeconds / captureInterval)));
  const currentSlot = Math.floor(now.getTime() / (captureInterval * 1000)) % slots;
  if (currentSlot !== phaseSlot) return false;
  if (!lastAttemptAt || !Number.isFinite(Date.parse(lastAttemptAt))) return true;
  return now.getTime() - Date.parse(lastAttemptAt) >= interval * 1000;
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

export function parseRetryAfterAt(value: string | null | undefined, now: Date): string | undefined {
  const directive = value?.trim();
  if (!directive) return undefined;
  const delayMs = /^\d+$/.test(directive)
    ? Math.min(MAX_RETRY_AFTER_MS, Number(directive) * 1000)
    : Date.parse(directive) - now.getTime();
  if (Number.isNaN(delayMs)) return undefined;
  return new Date(now.getTime() + Math.min(MAX_RETRY_AFTER_MS, Math.max(0, delayMs))).toISOString();
}

export function retryAfter(failureCount: number, now: Date, retryable: boolean, upstreamRetryAfterAt?: string): string {
  const delaySeconds = retryable
    ? RETRY_DELAYS_SECONDS[Math.min(Math.max(0, failureCount - 1), RETRY_DELAYS_SECONDS.length - 1)]
    : 900;
  const localRetryAt = now.getTime() + delaySeconds * 1000;
  const upstreamRetryAt = upstreamRetryAfterAt ? Date.parse(upstreamRetryAfterAt) : Number.NaN;
  return new Date(Number.isFinite(upstreamRetryAt) ? Math.max(localRetryAt, upstreamRetryAt) : localRetryAt).toISOString();
}

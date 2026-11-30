import assert from "node:assert/strict";
import { test } from "node:test";
import { canReuseCachedEndpoint, isSourcePollDue, parseRetryAfterAt, retryAfter, sourcePollIntervalSeconds, sourcePollPhaseDelaySeconds } from "./poll-policy.ts";

test("source poll intervals use the supported 60 and 300 second choices", () => {
  assert.equal(sourcePollIntervalSeconds(undefined), 60);
  assert.equal(sourcePollIntervalSeconds(300), 300);
  assert.equal(sourcePollIntervalSeconds(120), 60);
  assert.equal(isSourcePollDue("2026-01-02T03:05:00.000Z", new Date("2026-01-02T03:05:59Z"), 60), false);
  assert.equal(isSourcePollDue("2026-01-02T03:05:00.000Z", new Date("2026-01-02T03:06:00Z"), 60), true);
});

test("same-host source poll slots are stable and spread five-minute polling across minute captures", () => {
  const sources = Array.from({ length: 50 }, (_, index) => `page-${index}`);
  const slots = sources.map((source) => sourcePollPhaseDelaySeconds(`uptime-kuma|status.example.org|${source}`, 300, 60));
  assert.deepEqual([...new Set(slots)].sort((a, b) => a - b), [0, 60, 120, 180, 240]);
  assert.equal(sourcePollPhaseDelaySeconds("uptime-kuma|status.example.org|page-0", 300, 60), slots[0]);
  assert.equal(sourcePollPhaseDelaySeconds("uptime-kuma|status.example.org|page-a", 300, 300), 0);
  const lastAttempt = "2026-01-02T03:05:00.000Z";
  assert.equal(isSourcePollDue(lastAttempt, new Date("2026-01-02T03:10:00Z"), 300, 120), false);
  assert.equal(isSourcePollDue(lastAttempt, new Date("2026-01-02T03:12:00Z"), 300, 120), true);
});

test("retry cooldowns back off after repeated transient errors and hold non-retryable schema errors", () => {
  const now = new Date("2026-01-02T03:05:00Z");
  assert.equal(retryAfter(1, now, true), "2026-01-02T03:06:00.000Z");
  assert.equal(retryAfter(2, now, true), "2026-01-02T03:08:00.000Z");
  assert.equal(retryAfter(99, now, true), "2026-01-02T03:10:00.000Z");
  assert.equal(retryAfter(1, now, false), "2026-01-02T03:20:00.000Z");
  assert.equal(parseRetryAfterAt("120", now), "2026-01-02T03:07:00.000Z");
  assert.equal(parseRetryAfterAt("Fri, 02 Jan 2026 03:08:00 GMT", now), "2026-01-02T03:08:00.000Z");
  assert.equal(parseRetryAfterAt("999999999999999999999999", now), "2026-01-03T03:05:00.000Z");
  assert.equal(parseRetryAfterAt("not a date", now), undefined);
  assert.equal(retryAfter(1, now, true, "2026-01-02T03:08:00.000Z"), "2026-01-02T03:08:00.000Z");
});

test("upstream cache directives constrain worker cache reuse", () => {
  assert.equal(canReuseCachedEndpoint(undefined, 60_000, 900_000), true);
  assert.equal(canReuseCachedEndpoint("public, max-age=30", 20_000, 900_000), true);
  assert.equal(canReuseCachedEndpoint("public, max-age=30", 30_000, 900_000), false);
  assert.equal(canReuseCachedEndpoint("max-age=30, must-revalidate", 20_000, 900_000), true);
  assert.equal(canReuseCachedEndpoint("max-age=30, proxy-revalidate", 30_000, 900_000), false);
  assert.equal(canReuseCachedEndpoint("s-maxage=10, max-age=300", 9_000, 900_000), true);
  assert.equal(canReuseCachedEndpoint("s-maxage=10, max-age=300", 10_000, 900_000), false);
  assert.equal(canReuseCachedEndpoint("must-revalidate", 1_000, 900_000), false);
  for (const directive of ["no-store", "no-cache", "must-revalidate", "max-age=0, must-revalidate"]) {
    assert.equal(canReuseCachedEndpoint(directive, 1_000, 900_000), false, directive);
  }
});

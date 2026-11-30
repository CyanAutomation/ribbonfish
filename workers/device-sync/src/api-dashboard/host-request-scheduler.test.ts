// @typecheck-node-test
import assert from "node:assert/strict";
import { test } from "node:test";
import { createHostRequestScheduler, HostRequestPausedError } from "./host-request-scheduler.ts";

function fakeClock() {
  let current = 1_000;
  return {
    now: () => current,
    sleep: async (milliseconds: number) => { current += milliseconds; },
  };
}

test("same-origin requests have one in flight and respect the minimum start gap", async () => {
  const clock = fakeClock();
  const scheduler = createHostRequestScheduler({ minimumRequestIntervalMs: 250, now: clock.now, sleep: clock.sleep });
  let active = 0;
  let peak = 0;
  const startedAt: number[] = [];
  await Promise.all([0, 1, 2].map((index) => scheduler.run(new URL(`https://status.example.org/${index}`), async () => {
    startedAt.push(clock.now());
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active -= 1;
    return new Response(null, { status: 200 });
  })));

  assert.equal(peak, 1);
  assert.deepEqual(startedAt, [1_000, 1_250, 1_500]);
  assert.deepEqual(scheduler.snapshot(), [{
    host: "status.example.org", requestCount: 3, cacheHitCount: 0, queuedRequestCount: 2,
    cooldownSkippedRequestCount: 0, queueWaitMs: 750, peakConcurrency: 1,
  }]);
});

test("different origins remain parallel", async () => {
  const scheduler = createHostRequestScheduler({ minimumRequestIntervalMs: 250, ...fakeClock() });
  let active = 0;
  let peak = 0;
  let releaseBoth!: () => void;
  let readyCount = 0;
  const bothReady = new Promise<void>((resolve) => { releaseBoth = resolve; });
  const fetch = (host: string) => scheduler.run(new URL(`https://${host}/api`), async () => {
    peak = Math.max(peak, ++active);
    if (++readyCount === 2) releaseBoth();
    await bothReady;
    active -= 1;
    return new Response(null, { status: 200 });
  });

  await Promise.all([fetch("one.example.org"), fetch("two.example.org")]);
  assert.equal(peak, 2);
  assert.deepEqual(scheduler.snapshot().map((host) => host.peakConcurrency), [1, 1]);
});

test("429 Retry-After pauses later requests to the same origin", async () => {
  const clock = fakeClock();
  const scheduler = createHostRequestScheduler({ minimumRequestIntervalMs: 0, now: clock.now, sleep: clock.sleep });
  const url = new URL("https://status.example.org/api/first");
  await scheduler.run(url, async () => new Response(null, { status: 429, headers: { "Retry-After": "120" } }));

  let sent = false;
  await assert.rejects(scheduler.run(new URL("https://status.example.org/api/second"), async () => {
    sent = true;
    return new Response(null, { status: 200 });
  }), (error: unknown) => {
    assert.ok(error instanceof HostRequestPausedError);
    assert.equal(error.retryAfterAt, new Date(121_000).toISOString());
    return true;
  });
  assert.equal(sent, false);
  assert.deepEqual(scheduler.snapshot(), [{
    host: "status.example.org", requestCount: 1, cacheHitCount: 0, queuedRequestCount: 0,
    cooldownSkippedRequestCount: 1, queueWaitMs: 0, peakConcurrency: 1,
  }]);
});

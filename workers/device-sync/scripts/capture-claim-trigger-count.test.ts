import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const packageRoot = fileURLToPath(new URL("../", import.meta.url));
const wrangler = createRequire(import.meta.url).resolve("wrangler");

type ClaimRow = { job_id: string };
type ClaimResult = { results?: ClaimRow[]; meta?: { changes?: number } };
type ClaimDatabase = {
  prepare(query: string): {
    bind(...values: unknown[]): {
      run(): Promise<ClaimResult>;
      all<T>(): Promise<{ results?: T[]; meta?: { changes?: number } }>;
    };
  };
};
type CaptureTestEnvironment = { DB: ClaimDatabase };

test("local Wrangler D1 reports trigger side effects in meta.changes while RETURNING witnesses one exact claim", async (t) => {
  const persistTo = await mkdtemp(join(tmpdir(), "ribbonfish-claim-trigger-count-"));
  t.after(() => rm(persistTo, { recursive: true, force: true }));
  const initialized = spawnSync(process.execPath, [wrangler, "d1", "execute", "ribbonfish-devices", "--local",
    "--persist-to", persistTo, "--config", "wrangler.management.toml", "--file", "schema.sql"], {
    cwd: packageRoot,
    env: { ...process.env, CI: "1", XDG_CONFIG_HOME: join(persistTo, "wrangler-config"), WRANGLER_HIDE_BANNER: "true" },
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.ifError(initialized.error);
  assert.equal(initialized.status, 0, `${initialized.stdout}\n${initialized.stderr}`);
  assert.match(initialized.stdout, /Resource location: local/);

  const priorConfigHome = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = join(persistTo, "wrangler-config");
  const { getPlatformProxy } = await import("wrangler");
  const platform = await getPlatformProxy<CaptureTestEnvironment>({
    configPath: join(packageRoot, "wrangler.management.toml"),
    persist: { path: join(persistTo, "v3") },
    remoteBindings: false,
  });
  try {
    const now = Date.now();
    const db = platform.env.DB;
    const nodeID = "local-archerfish";
    await db.prepare(
      "INSERT INTO capture_nodes (node_id, public_key, fingerprint, status, software_version, created_at, approved_at, " +
      "approved_by, last_heartbeat_at, available) VALUES (?, ?, ?, 'approved', 'test', ?, ?, 'test', ?, 1)",
    ).bind(nodeID, "local-public-key", "local-fingerprint", now, now, now).run();

    const claims = [
      { jobID: "local-cloud-claim", captureID: "local-cloud-site", provider: "cloudflare", enabled: 0, changes: 3 },
      { jobID: "local-node-claim", captureID: "local-node-site", provider: "capture_node", enabled: 1, changes: 4 },
    ];
    for (const claim of claims) {
      await db.prepare(
        "INSERT INTO capture_targets (capture_id, variant_key, url, capture_interval_seconds, viewport_width, viewport_height, " +
        "placeholder_sha256, placeholder_size, created_at, next_due_at, capture_provider, capture_node_id, capture_provider_scope) " +
        "VALUES (?, ?, 'https://example.com/status', 900, 1280, 720, ?, 1, ?, ?, ?, ?, ?)",
      ).bind(claim.captureID, claim.captureID, "a".repeat(64), now, now, claim.provider,
        claim.provider === "capture_node" ? nodeID : null,
        claim.provider === "capture_node" ? `capture-node/${nodeID}/v1` : "cloudflare-browser-run/v1").run();
      await db.prepare(
        "INSERT INTO capture_jobs (job_id, capture_id, status, created_at) VALUES (?, ?, 'queued', ?)",
      ).bind(claim.jobID, claim.captureID, now).run();
    }

    for (const [index, claim] of claims.entries()) {
      const result = await db.prepare(
        "UPDATE capture_jobs SET status = 'running', attempts = attempts + 1, retry_cycle_attempts = retry_cycle_attempts + 1, " +
        "retry_after_at = NULL, queue_dispatch_after_at = NULL, queue_dispatch_lease_until = NULL, started_at = ?, lease_until = ?, error = NULL " +
        "WHERE job_id = ? AND (status = 'queued' OR (status = 'running' AND lease_until <= ?)) " +
        "AND EXISTS (SELECT 1 FROM capture_execution_slot s WHERE s.singleton = 1 AND (s.owner_id IS NULL OR s.lease_until <= ?)) " +
        "AND EXISTS (SELECT 1 FROM capture_targets t WHERE t.capture_id = capture_jobs.capture_id AND " +
        "(t.capture_provider = 'cloudflare' OR (? = 1 AND t.capture_provider = 'capture_node' AND EXISTS (" +
        "SELECT 1 FROM capture_nodes n WHERE n.node_id = t.capture_node_id AND n.status = 'approved' AND n.available = 1 " +
        "AND n.last_heartbeat_at >= ? AND json_array_length(n.capabilities_json) = 2 " +
        "AND EXISTS (SELECT 1 FROM json_each(n.capabilities_json) WHERE value = 'capture_claim') " +
        "AND EXISTS (SELECT 1 FROM json_each(n.capabilities_json) WHERE value = 'capture_publish'))))) RETURNING job_id",
      ).bind(now, now + 180_000, claim.jobID, now, now, claim.enabled, now - 120_000).all<ClaimRow>();
      assert.deepEqual(result.results, [{ job_id: claim.jobID }]);
      assert.equal(result.meta?.changes, claim.changes,
        `${claim.provider} meta.changes includes its trigger writes, so it is not the exact-row CAS witness`);
      const state = await db.prepare(
        "SELECT j.status, j.execution_generation, s.owner_type, s.owner_id, s.generation " +
        "FROM capture_jobs j JOIN capture_execution_slot s ON s.singleton = 1 WHERE j.job_id = ?",
      ).bind(claim.jobID).all<{ status: string; execution_generation: number; owner_type: string; owner_id: string; generation: number }>();
      const generation = index + 1;
      assert.deepEqual(state.results, [{ status: "running", execution_generation: generation,
        owner_type: claim.provider, owner_id: claim.jobID, generation }]);
      if (index === 0) {
        await db.prepare("UPDATE capture_jobs SET status = 'succeeded', finished_at = ?, lease_until = NULL WHERE job_id = ?")
          .bind(now + 1, claim.jobID).run();
      }
    }
  } finally {
    await platform.dispose();
    if (priorConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = priorConfigHome;
  }
});

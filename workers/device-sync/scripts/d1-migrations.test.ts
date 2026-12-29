import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { withoutCaptureNodeExecutionTriggers } from "./migration-fixtures.ts";

const packageRoot = fileURLToPath(new URL("../", import.meta.url));
const wrangler = createRequire(import.meta.url).resolve("wrangler");

// Local migrations use Wrangler D1; production migration sequencing is documented in ../README.md.
test("interval defaults migration executes on an isolated local D1 database", async (t) => {
  const persistTo = await mkdtemp(join(tmpdir(), "ribbonfish-local-d1-"));
  t.after(() => rm(persistTo, { recursive: true, force: true }));
  const migration = await readFile(join(packageRoot, "migrations/0011_interval_defaults.sql"), "utf8");
  const fixture = join(persistTo, "interval-defaults.sql");
  await writeFile(fixture, `
    PRAGMA foreign_keys = ON;
    CREATE TABLE capture_targets (capture_id TEXT PRIMARY KEY, capture_interval_seconds INTEGER NOT NULL,
      next_due_at INTEGER NOT NULL, created_at INTEGER NOT NULL, last_success_at INTEGER);
    CREATE TABLE playlists (playlist_id TEXT NOT NULL, revision TEXT NOT NULL, rotation_interval TEXT NOT NULL,
      created_at INTEGER NOT NULL, PRIMARY KEY (playlist_id, revision));
    CREATE TABLE playlist_assets (playlist_id TEXT NOT NULL, revision TEXT NOT NULL, position INTEGER NOT NULL,
      sha256 TEXT NOT NULL, size INTEGER NOT NULL, PRIMARY KEY (playlist_id, revision, position));
    CREATE TABLE playlist_capture_items (playlist_id TEXT NOT NULL, revision TEXT NOT NULL, position INTEGER NOT NULL,
      capture_id TEXT NOT NULL, PRIMARY KEY (playlist_id, revision, position),
      FOREIGN KEY (playlist_id, revision) REFERENCES playlists(playlist_id, revision),
      FOREIGN KEY (capture_id) REFERENCES capture_targets(capture_id));
    CREATE TABLE active_playlist (singleton INTEGER PRIMARY KEY, playlist_id TEXT NOT NULL, revision TEXT NOT NULL);
    INSERT INTO capture_targets VALUES ('capture-1', 300, 20, 10, 15);
    INSERT INTO playlists VALUES ('welcome', 'old-active', '15s', 10);
    INSERT INTO playlist_assets VALUES ('welcome', 'old-active', 0, 'digest', 4);
    INSERT INTO playlist_capture_items VALUES ('welcome', 'old-active', 1, 'capture-1');
    INSERT INTO active_playlist VALUES (1, 'welcome', 'old-active');
    ${migration}
  `);

  const result = spawnSync(process.execPath, [
    wrangler,
    "d1",
    "execute",
    "ribbonfish-devices",
    "--local",
    "--persist-to",
    persistTo,
    "--config",
    "wrangler.management.toml",
    "--file",
    fixture,
  ], {
    cwd: packageRoot,
    env: { ...process.env, CI: "1" },
    encoding: "utf8",
    timeout: 30_000,
  });

  assert.ifError(result.error);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /Resource location: local/);
});

test("capture interval migration preserves D1 relationships and accepts the new values", async (t) => {
  const persistTo = await mkdtemp(join(tmpdir(), "ribbonfish-local-d1-"));
  t.after(() => rm(persistTo, { recursive: true, force: true }));
  const schema = withoutCaptureNodeExecutionTriggers(await readFile(join(packageRoot, "schema.sql"), "utf8"));
  const previousSchema = schema.replace(
    "CHECK (capture_interval_seconds IN (60, 300, 900, 1800, 3600, 10800, 21600, 43200, 86400))",
    "CHECK (capture_interval_seconds IN (900, 1800, 3600, 21600, 86400))",
  );
  assert.notEqual(previousSchema, schema, "fixture must start with the old interval constraint");
  const migration = await readFile(join(packageRoot, "migrations/0016_capture_intervals.sql"), "utf8");
  const fixture = join(persistTo, "capture-intervals.sql");
  await writeFile(fixture, `
    PRAGMA foreign_keys = ON;
    ${previousSchema}
    INSERT INTO capture_targets (capture_id, variant_key, url, capture_interval_seconds, viewport_width, viewport_height,
      placeholder_sha256, placeholder_size, created_at, next_due_at)
    VALUES ('capture-1', 'example:1920x1080', 'https://example.com/', 900, 1920, 1080, '${"a".repeat(64)}', 4, 10, 50);
    INSERT INTO playlists (playlist_id, revision, rotation_interval, created_at) VALUES ('ops', 'revision-1', '90s', 10);
    INSERT INTO playlist_capture_items (playlist_id, revision, position, capture_id) VALUES ('ops', 'revision-1', 0, 'capture-1');
    INSERT INTO capture_jobs (job_id, capture_id, status, created_at) VALUES ('job-1', 'capture-1', 'succeeded', 20);
    INSERT INTO capture_history (capture_id, job_id, sha256, size, captured_at)
      VALUES ('capture-1', 'job-1', '${"c".repeat(64)}', 4, 30);
    INSERT INTO capture_duration_samples (sample_id, capture_id, job_id, attempt, sampled_at, browser_ms,
      browser_ms_source, reserve_ms, browser_run_elapsed_ms, capture_elapsed_ms, outcome, readiness_mode)
      VALUES ('sample-1', 'capture-1', 'job-1', 1, 30, 500, 'response_header', 100, 600, 700, 'succeeded', 'domcontentloaded');
    INSERT INTO capture_decisions (capture_id, due_at, assessed_at, action, reason)
      VALUES ('capture-1', 40, 40, 'capture', 'keep current schedule');
    INSERT INTO capture_skip_approvals (capture_id, due_at, expires_at, actor_id, created_at)
      VALUES ('capture-1', 40, 50, 'operator', 40);
    ${migration}
    INSERT INTO capture_targets (capture_id, variant_key, url, capture_interval_seconds, viewport_width, viewport_height,
      placeholder_sha256, placeholder_size, created_at, next_due_at)
    VALUES ('capture-3h', '3h:1920x1080', 'https://example.com/', 10800, 1920, 1080, '${"b".repeat(64)}', 4, 60, 60);
    INSERT INTO capture_targets (capture_id, variant_key, url, capture_interval_seconds, viewport_width, viewport_height,
      placeholder_sha256, placeholder_size, created_at, next_due_at)
    VALUES ('capture-12h', '12h:1920x1080', 'https://example.com/', 43200, 1920, 1080, '${"d".repeat(64)}', 4, 60, 60);
    CREATE TABLE capture_interval_migration_assertions (passed INTEGER NOT NULL CHECK (passed = 1));
    INSERT INTO capture_interval_migration_assertions
    SELECT CASE WHEN
      (SELECT COUNT(*) FROM capture_targets) = 3 AND
      (SELECT COUNT(*) FROM playlist_capture_items) = 1 AND
      (SELECT COUNT(*) FROM capture_jobs) = 1 AND
      (SELECT COUNT(*) FROM capture_history) = 1 AND
      (SELECT COUNT(*) FROM capture_duration_samples) = 1 AND
      (SELECT COUNT(*) FROM capture_decisions) = 1 AND
      (SELECT COUNT(*) FROM capture_skip_approvals) = 1
    THEN 1 ELSE 0 END;
  `);

  const result = spawnSync(process.execPath, [
    wrangler,
    "d1",
    "execute",
    "ribbonfish-devices",
    "--local",
    "--persist-to",
    persistTo,
    "--config",
    "wrangler.management.toml",
    "--file",
    fixture,
  ], {
    cwd: packageRoot,
    env: { ...process.env, CI: "1" },
    encoding: "utf8",
    timeout: 30_000,
  });

  assert.ifError(result.error);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /Resource location: local/);
});

test("playlist readiness migration stores bounded shadow decisions by playlist revision", async (t) => {
  const persistTo = await mkdtemp(join(tmpdir(), "ribbonfish-local-d1-"));
  t.after(() => rm(persistTo, { recursive: true, force: true }));
  const migration = await readFile(join(packageRoot, "migrations/0021_playlist_readiness_assessments.sql"), "utf8");
  const fixture = join(persistTo, "playlist-readiness.sql");
  await writeFile(fixture, `
    PRAGMA foreign_keys = ON;
    CREATE TABLE playlists (playlist_id TEXT NOT NULL, revision TEXT NOT NULL, PRIMARY KEY (playlist_id, revision));
    INSERT INTO playlists VALUES ('office', 'rev-1');
    ${migration}
    INSERT INTO playlist_readiness_assessments VALUES ('assessment-1', 'office', 'rev-1', 100, 'review', '{"assessment":"review"}', 'jev-test');
    CREATE TABLE readiness_migration_assertions (passed INTEGER NOT NULL CHECK (passed = 1));
    INSERT INTO readiness_migration_assertions
    SELECT CASE WHEN
      (SELECT COUNT(*) FROM playlist_readiness_assessments WHERE playlist_id = 'office' AND revision = 'rev-1') = 1 AND
      (SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = 'playlist_readiness_assessments_latest_idx') = 1
    THEN 1 ELSE 0 END;
  `);

  const result = spawnSync(process.execPath, [
    wrangler, "d1", "execute", "ribbonfish-devices", "--local", "--persist-to", persistTo,
    "--config", "wrangler.management.toml", "--file", fixture,
  ], {
    cwd: packageRoot,
    env: { ...process.env, CI: "1" },
    encoding: "utf8",
    timeout: 30_000,
  });

  assert.ifError(result.error);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /Resource location: local/);
});

test("screenshot quality review migration binds review labels to retained capture history", async (t) => {
  const persistTo = await mkdtemp(join(tmpdir(), "ribbonfish-local-d1-"));
  t.after(() => rm(persistTo, { recursive: true, force: true }));
  const migration = await readFile(join(packageRoot, "migrations/0022_capture_quality_reviews.sql"), "utf8");
  const fixture = join(persistTo, "capture-quality-reviews.sql");
  await writeFile(fixture, `
    PRAGMA foreign_keys = ON;
    CREATE TABLE capture_targets (capture_id TEXT PRIMARY KEY);
    CREATE TABLE capture_jobs (job_id TEXT PRIMARY KEY);
    CREATE TABLE capture_history (
      capture_id TEXT NOT NULL,
      job_id TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      size INTEGER NOT NULL,
      captured_at INTEGER NOT NULL,
      PRIMARY KEY (capture_id, job_id),
      FOREIGN KEY (capture_id) REFERENCES capture_targets(capture_id),
      FOREIGN KEY (job_id) REFERENCES capture_jobs(job_id)
    );
    INSERT INTO capture_targets VALUES ('capture-1');
    INSERT INTO capture_jobs VALUES ('job-1');
    INSERT INTO capture_history VALUES ('capture-1', 'job-1', '${"a".repeat(64)}', 4, 100);
    ${migration}
    INSERT INTO capture_quality_reviews (capture_id, job_id, quality, reviewer, reviewed_at)
      VALUES ('capture-1', 'job-1', 'complete', 'operator@example.test', 200);
    UPDATE capture_quality_reviews SET quality = 'uncertain', reviewed_at = 300
      WHERE capture_id = 'capture-1' AND job_id = 'job-1';
    CREATE TABLE quality_migration_assertions (passed INTEGER NOT NULL CHECK (passed = 1));
    INSERT INTO quality_migration_assertions
    SELECT CASE WHEN
      (SELECT COUNT(*) FROM capture_quality_reviews WHERE capture_id = 'capture-1' AND job_id = 'job-1') = 1 AND
      (SELECT quality FROM capture_quality_reviews WHERE capture_id = 'capture-1' AND job_id = 'job-1') = 'uncertain' AND
      (SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = 'capture_quality_reviews_reviewed_idx') = 1
    THEN 1 ELSE 0 END;
    DELETE FROM capture_history WHERE capture_id = 'capture-1' AND job_id = 'job-1';
    CREATE TABLE quality_cascade_assertions (passed INTEGER NOT NULL CHECK (passed = 1));
    INSERT INTO quality_cascade_assertions
    SELECT CASE WHEN (SELECT COUNT(*) FROM capture_quality_reviews) = 0 THEN 1 ELSE 0 END;
  `);

  const result = spawnSync(process.execPath, [
    wrangler, "d1", "execute", "ribbonfish-devices", "--local", "--persist-to", persistTo,
    "--config", "wrangler.management.toml", "--file", fixture,
  ], {
    cwd: packageRoot,
    env: { ...process.env, CI: "1" },
    encoding: "utf8",
    timeout: 30_000,
  });

  assert.ifError(result.error);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /Resource location: local/);
});

test("device health timestamp migration removes the poll-only last-seen column and preserves devices", async (t) => {
  const persistTo = await mkdtemp(join(tmpdir(), "ribbonfish-local-d1-"));
  t.after(() => rm(persistTo, { recursive: true, force: true }));
  const migration = await readFile(join(packageRoot, "migrations/0023_device_health_last_seen.sql"), "utf8");
  const fixture = join(persistTo, "device-health-last-seen.sql");
  await writeFile(fixture, `
    CREATE TABLE devices (
      device_id TEXT PRIMARY KEY,
      token_hash TEXT,
      public_key TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      last_seen_at INTEGER,
      CHECK ((token_hash IS NOT NULL AND public_key IS NULL) OR (token_hash IS NULL AND public_key IS NOT NULL))
    );
    INSERT INTO devices (device_id, token_hash, enabled, created_at, last_seen_at)
      VALUES ('pi-office', 'token-hash', 1, 100, 200);
    ${migration}
    CREATE TABLE device_health_migration_assertions (passed INTEGER NOT NULL CHECK (passed = 1));
    INSERT INTO device_health_migration_assertions
    SELECT CASE WHEN
      NOT EXISTS (SELECT 1 FROM pragma_table_info('devices') WHERE name = 'last_seen_at') AND
      (SELECT token_hash FROM devices WHERE device_id = 'pi-office') = 'token-hash' AND
      (SELECT created_at FROM devices WHERE device_id = 'pi-office') = 100
    THEN 1 ELSE 0 END;
  `);

  const result = spawnSync(process.execPath, [
    wrangler, "d1", "execute", "ribbonfish-devices", "--local", "--persist-to", persistTo,
    "--config", "wrangler.management.toml", "--file", fixture,
  ], {
    cwd: packageRoot,
    env: { ...process.env, CI: "1" },
    encoding: "utf8",
    timeout: 30_000,
  });

  assert.ifError(result.error);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /Resource location: local/);
});

test("capture intelligence evaluation migration versions decisions and adds structured incomplete reasons", async (t) => {
  const persistTo = await mkdtemp(join(tmpdir(), "ribbonfish-local-d1-"));
  t.after(() => rm(persistTo, { recursive: true, force: true }));
  const migration = await readFile(join(packageRoot, "migrations/0024_capture_intelligence_evaluation.sql"), "utf8");
  const fixture = join(persistTo, "capture-intelligence-evaluation.sql");
  await writeFile(fixture, `
    CREATE TABLE capture_decisions (capture_id TEXT NOT NULL, due_at INTEGER NOT NULL, action TEXT NOT NULL, reason TEXT NOT NULL,
      PRIMARY KEY (capture_id, due_at));
    INSERT INTO capture_decisions VALUES ('capture-1', 1, 'capture', 'keep schedule');
    CREATE TABLE capture_quality_reviews (capture_id TEXT NOT NULL, job_id TEXT NOT NULL, quality TEXT NOT NULL,
      reviewer TEXT NOT NULL, reviewed_at INTEGER NOT NULL, PRIMARY KEY (capture_id, job_id));
    INSERT INTO capture_quality_reviews VALUES ('capture-1', 'job-1', 'incomplete', 'operator', 1);
    CREATE TABLE capture_duration_samples (sample_id TEXT PRIMARY KEY, browser_ms_source TEXT NOT NULL);
    INSERT INTO capture_duration_samples VALUES ('sample-1', 'reserve');
    ${migration}
    INSERT INTO capture_quality_reviews (capture_id, job_id, quality, reviewer, reviewed_at, reason)
      VALUES ('capture-1', 'job-2', 'incomplete', 'operator', 2, 'loading');
    INSERT INTO capture_decisions (capture_id, due_at, action, reason, policy_version)
      VALUES ('capture-1', 2, 'capture', 'keep schedule', 'capture-policy-v2');
    CREATE TABLE capture_intelligence_migration_assertions (passed INTEGER NOT NULL CHECK (passed = 1));
    INSERT INTO capture_intelligence_migration_assertions
    SELECT CASE WHEN
      (SELECT policy_version FROM capture_decisions WHERE due_at = 1) = 'legacy' AND
      (SELECT policy_version FROM capture_decisions WHERE due_at = 2) = 'capture-policy-v2' AND
      (SELECT reason FROM capture_quality_reviews WHERE job_id = 'job-1') IS NULL AND
      (SELECT reason FROM capture_quality_reviews WHERE job_id = 'job-2') = 'loading' AND
      (SELECT browser_ms_header_status FROM capture_duration_samples WHERE sample_id = 'sample-1') = 'legacy_unknown'
    THEN 1 ELSE 0 END;
  `);

  const result = spawnSync(process.execPath, [
    wrangler, "d1", "execute", "ribbonfish-devices", "--local", "--persist-to", persistTo,
    "--config", "wrangler.management.toml", "--file", fixture,
  ], {
    cwd: packageRoot,
    env: { ...process.env, CI: "1" },
    encoding: "utf8",
    timeout: 30_000,
  });

  assert.ifError(result.error);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /Resource location: local/);
});

test("automatic schedule action migration gives old decisions a safe default and stores execution state", async (t) => {
  const persistTo = await mkdtemp(join(tmpdir(), "ribbonfish-local-d1-"));
  t.after(() => rm(persistTo, { recursive: true, force: true }));
  const migration = await readFile(join(packageRoot, "migrations/0025_capture_automatic_schedule_actions.sql"), "utf8");
  const fixture = join(persistTo, "automatic-schedule-actions.sql");
  await writeFile(fixture, `
    CREATE TABLE capture_decisions (
      capture_id TEXT NOT NULL, due_at INTEGER NOT NULL, assessed_at INTEGER NOT NULL, action TEXT NOT NULL, reason TEXT NOT NULL,
      PRIMARY KEY (capture_id, due_at)
    );
    INSERT INTO capture_decisions VALUES ('capture-1', 100, 90, 'capture', 'legacy assessment');
    ${migration}
    UPDATE capture_decisions SET execution_status = 'pending', action_next_due_at = 200 WHERE capture_id = 'capture-1';
    UPDATE capture_decisions SET execution_status = 'applied', executed_at = 150,
      execution_reason = 'One due opportunity skipped.' WHERE capture_id = 'capture-1';
    INSERT INTO capture_decisions (capture_id, due_at, assessed_at, action, reason)
      VALUES ('capture-2', 100, 90, 'capture', 'legacy assessment');
    CREATE TABLE automatic_schedule_migration_assertions (passed INTEGER NOT NULL CHECK (passed = 1));
    INSERT INTO automatic_schedule_migration_assertions
    SELECT CASE WHEN
      (SELECT execution_status FROM capture_decisions WHERE due_at = 100) = 'applied' AND
      (SELECT action_next_due_at FROM capture_decisions WHERE due_at = 100) = 200 AND
      (SELECT executed_at FROM capture_decisions WHERE due_at = 100) = 150 AND
      (SELECT execution_reason FROM capture_decisions WHERE due_at = 100) = 'One due opportunity skipped.' AND
      (SELECT execution_status FROM capture_decisions WHERE capture_id = 'capture-2') = 'not_applicable' AND
      (SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = 'capture_decisions_execution_status_idx') = 1
    THEN 1 ELSE 0 END;
  `);

  const result = spawnSync(process.execPath, [
    wrangler, "d1", "execute", "ribbonfish-devices", "--local", "--persist-to", persistTo,
    "--config", "wrangler.management.toml", "--file", fixture,
  ], {
    cwd: packageRoot,
    env: { ...process.env, CI: "1" },
    encoding: "utf8",
    timeout: 30_000,
  });

  assert.ifError(result.error);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /Resource location: local/);
});

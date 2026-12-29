import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { withoutCaptureNodeExecutionTriggers } from "./migration-fixtures.ts";

const packageRoot = fileURLToPath(new URL("../", import.meta.url));
const wrangler = createRequire(import.meta.url).resolve("wrangler");

test("0030-0033 apply one at a time through Wrangler and record ordered local D1 ledger entries", async (t) => {
  const persistTo = await mkdtemp(join(tmpdir(), "ribbonfish-capture-node-sequence-"));
  t.after(() => rm(persistTo, { recursive: true, force: true }));
  const operatorRoot = join(persistTo, "operator");
  const migrationDir = join(operatorRoot, "migrations");
  const config = join(operatorRoot, "wrangler.toml");
  await mkdir(migrationDir, { recursive: true });
  await writeFile(config, `[[d1_databases]]\nbinding = "DB"\ndatabase_name = "ribbonfish-devices"\n` +
    `database_id = "f17f5835-614a-4896-bb4c-12edc1b3546a"\nmigrations_dir = "migrations"\n`);
  const base = join(persistTo, "base.sql");
  await writeFile(base, `
    PRAGMA foreign_keys = ON;
    CREATE TABLE capture_targets (
      capture_id TEXT PRIMARY KEY, capture_type TEXT NOT NULL DEFAULT 'browser-screenshot', variant_key TEXT NOT NULL,
      url TEXT NOT NULL, capture_interval_seconds INTEGER NOT NULL DEFAULT 900, viewport_width INTEGER NOT NULL DEFAULT 1280,
      viewport_height INTEGER NOT NULL DEFAULT 720, wait_for_selector TEXT, enabled INTEGER NOT NULL DEFAULT 1,
      validator_etag TEXT, validator_last_modified TEXT, current_sha256 TEXT, current_size INTEGER,
      created_at INTEGER NOT NULL, next_due_at INTEGER NOT NULL, last_attempt_at INTEGER, last_success_at INTEGER,
      last_error TEXT, failure_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE capture_jobs (
      job_id TEXT PRIMARY KEY, capture_id TEXT NOT NULL REFERENCES capture_targets(capture_id),
      status TEXT NOT NULL CHECK (status IN ('queued','running','succeeded','failed','deferred')),
      attempts INTEGER NOT NULL DEFAULT 0, retry_cycle_attempts INTEGER NOT NULL DEFAULT 0,
      recovery_attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, started_at INTEGER,
      lease_until INTEGER, finished_at INTEGER, retry_after_at INTEGER, result_kind TEXT NOT NULL DEFAULT 'screenshot', error TEXT,
      queue_dispatch_attempts INTEGER NOT NULL DEFAULT 0, queue_dispatch_after_at INTEGER, queue_dispatch_lease_until INTEGER,
      scheduled_due_at INTEGER
    );
    CREATE TABLE capture_history (
      capture_id TEXT NOT NULL REFERENCES capture_targets(capture_id), job_id TEXT NOT NULL REFERENCES capture_jobs(job_id),
      sha256 TEXT NOT NULL, size INTEGER NOT NULL, captured_at INTEGER NOT NULL,
      browser_ms INTEGER NOT NULL DEFAULT 0, browser_ms_source TEXT NOT NULL DEFAULT 'unknown',
      PRIMARY KEY (capture_id, job_id)
    );
    INSERT INTO capture_targets (capture_id, variant_key, url, created_at, next_due_at)
      VALUES ('legacy-site', 'legacy-v1', 'https://status.example.test/', 10, 20);
    INSERT INTO capture_jobs (job_id, capture_id, status, created_at, finished_at)
      VALUES ('legacy-job', 'legacy-site', 'succeeded', 10, 20);
    INSERT INTO capture_history (capture_id, job_id, sha256, size, captured_at, browser_ms, browser_ms_source)
      VALUES ('legacy-site', 'legacy-job', '${"a".repeat(64)}', 10, 20, 600, 'response_header');
  `);
  const run = (args: string[]) => spawnSync(process.execPath, [wrangler, ...args], {
    cwd: packageRoot,
    env: { ...process.env, CI: "1", XDG_CONFIG_HOME: join(persistTo, "config-home"), WRANGLER_HIDE_BANNER: "true" },
    encoding: "utf8",
    timeout: 30_000,
  });
  const initialized = run(["d1", "execute", "ribbonfish-devices", "--local", "--persist-to", persistTo,
    "--config", config, "--file", base]);
  assert.ifError(initialized.error);
  assert.equal(initialized.status, 0, `${initialized.stdout}\n${initialized.stderr}`);

  const names = ["0030_capture_admission_hold.sql", "0031_capture_nodes.sql",
    "0032_capture_node_completion_witness.sql", "0033_capture_node_failure_witness.sql"];
  for (let index = 0; index < names.length; index += 1) {
    const name = names[index];
    await rm(migrationDir, { recursive: true, force: true });
    await mkdir(migrationDir, { recursive: true });
    await writeFile(join(migrationDir, name), await readFile(join(packageRoot, "migrations", name), "utf8"));
    const applied = run(["d1", "migrations", "apply", "ribbonfish-devices", "--local", "--persist-to", persistTo,
      "--config", config, "--force"]);
    assert.ifError(applied.error);
    assert.equal(applied.status, 0, `${name}: ${applied.stdout}\n${applied.stderr}`);
    assert.match(applied.stdout, new RegExp(name.replaceAll(".", "\\.")));
    const ledger = run(["d1", "execute", "ribbonfish-devices", "--local", "--persist-to", persistTo,
      "--config", config, "--command", "SELECT name FROM d1_migrations ORDER BY id", "--json"]);
    assert.ifError(ledger.error);
    assert.equal(ledger.status, 0, `${ledger.stdout}\n${ledger.stderr}`);
    for (const expected of names.slice(0, index + 1)) assert.ok(ledger.stdout.includes(expected), `${name} ledger must contain ${expected}`);
    assert.ok(!ledger.stdout.includes(names[index + 1] ?? "never-a-migration.sql"), `${name} must not apply later migrations`);
  }
  const final = run(["d1", "execute", "ribbonfish-devices", "--local", "--persist-to", persistTo,
    "--config", config, "--command", `SELECT CASE WHEN
      (SELECT paused FROM capture_admission_control WHERE singleton = 1) = 0 AND
      (SELECT capture_provider FROM capture_targets WHERE capture_id = 'legacy-site') = 'cloudflare' AND
      (SELECT browser_ms FROM capture_history WHERE job_id = 'legacy-job') = 600 AND
      (SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'capture_jobs_admission_%') = 3
      THEN 1 ELSE 0 END AS safe_defaults`, "--json"]);
  assert.ifError(final.error);
  assert.equal(final.status, 0, `${final.stdout}\n${final.stderr}`);
  assert.match(final.stdout, /"safe_defaults": 1/);
});

test("0030 admission hold and 0031-0033 Archerfish migrations preserve cloud rows, guards, and recovered work in local D1", async (t) => {
  const persistTo = await mkdtemp(join(tmpdir(), "ribbonfish-capture-node-d1-"));
  t.after(() => rm(persistTo, { recursive: true, force: true }));
  const [admissionMigration, ...migrations] = await Promise.all(["0030_capture_admission_hold.sql", "0031_capture_nodes.sql",
    "0032_capture_node_completion_witness.sql", "0033_capture_node_failure_witness.sql"]
    .map((name) => readFile(join(packageRoot, "migrations", name), "utf8")));
  const fixture = join(persistTo, "capture-node-phase2.sql");
  await writeFile(fixture, `
    PRAGMA foreign_keys = ON;
    CREATE TABLE capture_targets (
      capture_id TEXT PRIMARY KEY, capture_type TEXT NOT NULL DEFAULT 'browser-screenshot',
      variant_key TEXT NOT NULL, url TEXT NOT NULL, capture_interval_seconds INTEGER NOT NULL DEFAULT 900,
      viewport_width INTEGER NOT NULL DEFAULT 1280, viewport_height INTEGER NOT NULL DEFAULT 720,
      wait_for_selector TEXT, enabled INTEGER NOT NULL DEFAULT 1, validator_etag TEXT, validator_last_modified TEXT,
      current_sha256 TEXT, current_size INTEGER, created_at INTEGER NOT NULL, next_due_at INTEGER NOT NULL,
      last_attempt_at INTEGER, last_success_at INTEGER, last_error TEXT, failure_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE capture_jobs (
      job_id TEXT PRIMARY KEY, capture_id TEXT NOT NULL REFERENCES capture_targets(capture_id),
      status TEXT NOT NULL CHECK (status IN ('queued','running','succeeded','failed','deferred')),
      attempts INTEGER NOT NULL DEFAULT 0, retry_cycle_attempts INTEGER NOT NULL DEFAULT 0,
      recovery_attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, started_at INTEGER,
      lease_until INTEGER, finished_at INTEGER, retry_after_at INTEGER, result_kind TEXT NOT NULL DEFAULT 'screenshot', error TEXT
    );
    CREATE TABLE capture_history (
      capture_id TEXT NOT NULL REFERENCES capture_targets(capture_id), job_id TEXT NOT NULL REFERENCES capture_jobs(job_id),
      sha256 TEXT NOT NULL, size INTEGER NOT NULL, captured_at INTEGER NOT NULL,
      browser_ms INTEGER NOT NULL DEFAULT 0, browser_ms_source TEXT NOT NULL DEFAULT 'unknown',
      PRIMARY KEY (capture_id, job_id)
    );
    INSERT INTO capture_targets (capture_id, variant_key, url, created_at, next_due_at) VALUES ('cloud-site', 'old-v1', 'https://status.example.test/', 10, 10);
    INSERT INTO capture_targets (capture_id, variant_key, url, created_at, next_due_at) VALUES ('local-site', 'local-v1', 'https://status.example.test/local', 1000, 1000);
    INSERT INTO capture_jobs (job_id, capture_id, status, created_at, finished_at) VALUES ('cloud-job', 'cloud-site', 'succeeded', 10, 20);
    INSERT INTO capture_history (capture_id, job_id, sha256, size, captured_at, browser_ms, browser_ms_source)
      VALUES ('cloud-site', 'cloud-job', '${"a".repeat(64)}', 12, 20, 600, 'response_header');
    ${admissionMigration}
    ${migrations.join("\n")}
    INSERT INTO capture_nodes (node_id, public_key, fingerprint, status, software_version, created_at, approved_at,
      approved_by, last_heartbeat_at, available) VALUES ('node-one', 'key-one', 'fingerprint-one', 'approved', '1.0.0', 1000, 1000,
      'operator', 1000, 1);
    INSERT INTO capture_jobs (job_id, capture_id, status, created_at) VALUES ('local-job', 'local-site', 'queued', 1000);
    UPDATE capture_targets SET capture_provider = 'capture_node', capture_node_id = 'node-one',
      capture_provider_scope = 'capture-node/node-one/v1' WHERE capture_id = 'local-site';
    UPDATE capture_jobs SET status = 'running', started_at = 1000, lease_until = 200000 WHERE job_id = 'local-job';
    UPDATE capture_nodes SET status = 'paused' WHERE node_id = 'node-one';
    UPDATE capture_nodes SET status = 'approved', available = 1, last_heartbeat_at = 1002 WHERE node_id = 'node-one';
    UPDATE capture_jobs SET status = 'queued', lease_until = NULL WHERE job_id = 'local-job';
    UPDATE capture_jobs SET status = 'running', started_at = 1002, lease_until = 200002 WHERE job_id = 'local-job';
    UPDATE capture_node_job_leases SET status = 'completed', finished_at = 1003,
      completion_attempt_id = 'completion-one', completion_sha256 = '${"b".repeat(64)}' WHERE job_id = 'local-job';
    UPDATE capture_jobs SET status = 'succeeded', finished_at = 1003, lease_until = NULL WHERE job_id = 'local-job';
    INSERT INTO capture_history (capture_id, job_id, sha256, size, captured_at, capture_provider, capture_node_id,
      capture_provider_scope, provider_elapsed_ms, provider_elapsed_source)
      VALUES ('local-site', 'local-job', '${"b".repeat(64)}', 12, 1003, 'capture_node', 'node-one',
        'capture-node/node-one/v1', 1234, 'capture_node');
    UPDATE capture_targets SET current_sha256 = '${"b".repeat(64)}', current_size = 12 WHERE capture_id = 'local-site';
    INSERT INTO capture_targets (capture_id, variant_key, url, created_at, next_due_at)
      VALUES ('failure-site', 'failure-v1', 'https://status.example.test/failure', 1004, 1004);
    UPDATE capture_targets SET capture_provider = 'capture_node', capture_node_id = 'node-one',
      capture_provider_scope = 'capture-node/node-one/v1' WHERE capture_id = 'failure-site';
    INSERT INTO capture_jobs (job_id, capture_id, status, created_at, retry_cycle_attempts)
      VALUES ('failure-job', 'failure-site', 'queued', 1004, 1);
    UPDATE capture_jobs SET status = 'running', started_at = 1004, lease_until = 200004 WHERE job_id = 'failure-job';
    CREATE TABLE capture_node_migration_assertions (passed INTEGER NOT NULL CHECK (passed = 1));
    INSERT INTO capture_node_migration_assertions
    SELECT CASE WHEN
      (SELECT capture_provider FROM capture_targets WHERE capture_id = 'cloud-site') = 'cloudflare' AND
      (SELECT capture_provider_scope FROM capture_targets WHERE capture_id = 'cloud-site') = 'cloudflare-browser-run/v1' AND
      (SELECT capture_provider FROM capture_targets WHERE capture_id = 'local-site' AND capture_provider_scope = 'capture-node/node-one/v1') = 'capture_node' AND
      (SELECT capture_provider FROM capture_history WHERE job_id = 'cloud-job') = 'cloudflare' AND
      (SELECT provider_elapsed_ms FROM capture_history WHERE job_id = 'cloud-job') = 0 AND
      (SELECT browser_ms FROM capture_history WHERE job_id = 'cloud-job') = 600 AND
      (SELECT result_kind FROM capture_jobs WHERE job_id = 'local-job') = 'screenshot' AND
      (SELECT generation FROM capture_node_job_leases WHERE job_id = 'local-job') = 2 AND
      (SELECT status FROM capture_node_job_leases WHERE job_id = 'local-job') = 'completed' AND
      (SELECT current_sha256 FROM capture_targets WHERE capture_id = 'local-site') = '${"b".repeat(64)}' AND
      (SELECT owner_id FROM capture_execution_slot WHERE singleton = 1) = 'failure-job' AND
      (SELECT generation FROM capture_node_job_leases WHERE job_id = 'failure-job') = 3
    THEN 1 ELSE 0 END;
    DELETE FROM capture_history WHERE job_id IN ('cloud-job', 'local-job');
  `);

  const run = (args: string[]) => spawnSync(process.execPath, [wrangler, ...args], {
    cwd: packageRoot, env: { ...process.env, CI: "1", XDG_CONFIG_HOME: join(persistTo, "config"), WRANGLER_HIDE_BANNER: "true" },
    encoding: "utf8", timeout: 30_000,
  });
  const runAsync = (args: string[]) => new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [wrangler, ...args], {
      cwd: packageRoot, env: { ...process.env, CI: "1", XDG_CONFIG_HOME: join(persistTo, "config"), WRANGLER_HIDE_BANNER: "true" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    const timer = setTimeout(() => child.kill("SIGTERM"), 30_000);
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
  const applied = run(["d1", "execute", "ribbonfish-devices", "--local", "--persist-to", persistTo,
    "--config", "wrangler.management.toml", "--file", fixture]);
  assert.ifError(applied.error);
  assert.equal(applied.status, 0, `${applied.stdout}\n${applied.stderr}`);
  assert.match(applied.stdout, /Resource location: local/);

  const executeSql = async (name: string, sql: string) => {
    const path = join(persistTo, `${name}.sql`);
    await writeFile(path, sql);
    const result = run(["d1", "execute", "ribbonfish-devices", "--local", "--persist-to", persistTo,
      "--config", "wrangler.management.toml", "--file", path]);
    assert.ifError(result.error);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  };
  const expectRejectedSql = async (name: string, sql: string, reason: string) => {
    const path = join(persistTo, `${name}.sql`);
    await writeFile(path, sql);
    const result = run(["d1", "execute", "ribbonfish-devices", "--local", "--persist-to", persistTo,
      "--config", "wrangler.management.toml", "--file", path]);
    assert.ifError(result.error);
    assert.notEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(`${result.stdout}\n${result.stderr}`, new RegExp(reason));
  };

  await executeSql("admission-open-compatibility", `
    CREATE TABLE admission_migration_assertions (passed INTEGER NOT NULL CHECK (passed = 1));
    INSERT INTO admission_migration_assertions SELECT CASE WHEN
      (SELECT paused FROM capture_admission_control WHERE singleton = 1) = 0 AND
      (SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'capture_jobs_admission_%') = 3 AND
      (SELECT capture_provider FROM capture_targets WHERE capture_id = 'cloud-site') = 'cloudflare'
    THEN 1 ELSE 0 END;
    INSERT OR IGNORE INTO capture_jobs (job_id, capture_id, status, created_at)
      VALUES ('legacy-worker-after-all-migrations', 'cloud-site', 'queued', 2000);
  `);
  await executeSql("admission-hold-drains-accepted", `
    INSERT OR IGNORE INTO capture_jobs (job_id, capture_id, status, created_at)
      VALUES ('accepted-before-local-hold', 'cloud-site', 'queued', 2001);
    UPDATE capture_admission_control SET paused = 1, changed_at = 2002, changed_by = 'test-operator' WHERE singleton = 1;
    UPDATE capture_jobs SET status = 'succeeded', finished_at = 2004, lease_until = NULL WHERE job_id = 'accepted-before-local-hold';
  `);
  await expectRejectedSql("admission-held-old-worker-insert",
    "INSERT OR IGNORE INTO capture_jobs (job_id, capture_id, status, created_at) VALUES ('blocked-by-hold', 'cloud-site', 'queued', 2005);",
    "capture_admission_paused");
  await executeSql("admission-remove-control", "DELETE FROM capture_admission_control WHERE singleton = 1;");
  await expectRejectedSql("admission-missing-old-worker-insert",
    "INSERT OR IGNORE INTO capture_jobs (job_id, capture_id, status, created_at) VALUES ('blocked-missing-control', 'cloud-site', 'queued', 2006);",
    "capture_admission_control_missing");
  await executeSql("admission-invalid-control", `
    INSERT INTO capture_admission_control (singleton, paused, changed_at, changed_by) VALUES (1, 0, 0, 'recovery');
    PRAGMA ignore_check_constraints = ON;
    UPDATE capture_admission_control SET changed_at = 'invalid' WHERE singleton = 1;
  `);
  await expectRejectedSql("admission-invalid-old-worker-insert",
    "INSERT OR IGNORE INTO capture_jobs (job_id, capture_id, status, created_at) VALUES ('blocked-invalid-control', 'cloud-site', 'queued', 2007);",
    "capture_admission_control_invalid");
  await executeSql("admission-restore-control", `
    DELETE FROM capture_admission_control WHERE singleton = 1;
    INSERT INTO capture_admission_control (singleton, paused, changed_at, changed_by) VALUES (1, 0, 0, 'recovery');
    CREATE TABLE admission_drain_assertions (passed INTEGER NOT NULL CHECK (passed = 1));
    INSERT INTO admission_drain_assertions SELECT CASE WHEN
      (SELECT status FROM capture_jobs WHERE job_id = 'accepted-before-local-hold') = 'succeeded' AND
      (SELECT status FROM capture_jobs WHERE job_id = 'legacy-worker-after-all-migrations') = 'queued' AND
      (SELECT COUNT(*) FROM capture_jobs WHERE job_id IN ('blocked-by-hold', 'blocked-missing-control', 'blocked-invalid-control')) = 0
    THEN 1 ELSE 0 END;
  `);

  const raceSql = async (name: string, sql: string) => {
    const path = join(persistTo, `${name}.sql`);
    await writeFile(path, sql);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const result = await runAsync(["d1", "execute", "ribbonfish-devices", "--local", "--persist-to", persistTo,
        "--config", "wrangler.management.toml", "--file", path]);
      if (result.status === 0) return;
      const transientSQLiteBusy = /database is locked: SQLITE_BUSY(?:_SNAPSHOT)?/.test(`${result.stdout}\n${result.stderr}`);
      assert.ok(transientSQLiteBusy && attempt < 4, `${result.stdout}\n${result.stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
    }
    assert.fail(`local D1 contention did not settle for ${name}`);
  };
  const firstFailureBatch = (code: "internal_error" | "egress_denied", token: string, finishedAt: number, generation: number) => `
    UPDATE capture_node_job_leases SET status = 'failed', finished_at = ${finishedAt}, failure_code = '${code}', failure_attempt_id = '${token}'
      WHERE job_id = 'failure-job' AND node_id = 'node-one' AND generation = ${generation} AND status = 'leased'
      AND lease_until > ${finishedAt} AND EXISTS (
        SELECT 1 FROM capture_jobs j JOIN capture_nodes n ON n.node_id = capture_node_job_leases.node_id
        JOIN capture_targets t ON t.capture_id = j.capture_id JOIN capture_execution_slot s ON s.singleton = 1
        WHERE j.job_id = capture_node_job_leases.job_id AND j.status = 'running' AND j.execution_generation = capture_node_job_leases.generation
          AND j.lease_until > ${finishedAt} AND n.status = 'approved' AND t.capture_provider = 'capture_node'
          AND t.capture_node_id = capture_node_job_leases.node_id AND s.owner_type = 'capture_node'
          AND s.owner_id = j.job_id AND s.generation = j.execution_generation AND s.lease_until > ${finishedAt});
    UPDATE capture_jobs SET status = '${code === "egress_denied" ? "failed" : "queued"}',
      finished_at = ${code === "egress_denied" ? finishedAt : "NULL"}, lease_until = NULL,
      retry_after_at = ${code === "egress_denied" ? "NULL" : finishedAt + 60_000}, error = 'Capture node failure: ${code}'
      WHERE job_id = 'failure-job' AND status = 'running' AND execution_generation = ${generation} AND lease_until > ${finishedAt}
      AND EXISTS (SELECT 1 FROM capture_node_job_leases l JOIN capture_nodes n ON n.node_id = l.node_id
        JOIN capture_execution_slot s ON s.singleton = 1 JOIN capture_targets t ON t.capture_id = capture_jobs.capture_id
        WHERE l.job_id = capture_jobs.job_id AND l.node_id = 'node-one' AND l.generation = capture_jobs.execution_generation
          AND l.status = 'failed' AND l.failure_attempt_id = '${token}' AND l.failure_code = '${code}'
          AND l.finished_at = ${finishedAt} AND l.lease_until > ${finishedAt} AND n.status = 'approved'
          AND s.owner_type = 'capture_node' AND s.owner_id = capture_jobs.job_id AND s.generation = capture_jobs.execution_generation
          AND s.lease_until > ${finishedAt} AND t.capture_provider = 'capture_node' AND t.capture_node_id = l.node_id);
    UPDATE capture_targets SET last_attempt_at = ${finishedAt}, last_error = 'Capture node failure: ${code}',
      failure_count = failure_count + ${code === "egress_denied" ? 1 : 0},
      next_due_at = CASE WHEN ${code === "egress_denied" ? 0 : 1} = 1 THEN next_due_at ELSE ${finishedAt + 900_000} END
      WHERE capture_id = 'failure-site' AND EXISTS (SELECT 1 FROM capture_jobs j JOIN capture_node_job_leases l ON l.job_id = j.job_id
        WHERE j.job_id = 'failure-job' AND j.status = '${code === "egress_denied" ? "failed" : "queued"}'
          AND j.execution_generation = ${generation} AND j.error = 'Capture node failure: ${code}'
          AND l.node_id = 'node-one' AND l.generation = j.execution_generation AND l.status = 'failed'
          AND l.failure_attempt_id = '${token}' AND l.failure_code = '${code}' AND l.finished_at = ${finishedAt});
  `;
  await Promise.all([
    raceSql("failure-same-one", firstFailureBatch("internal_error", "same-one", 1005, 3)),
    raceSql("failure-same-two", firstFailureBatch("internal_error", "same-two", 1005, 3)),
  ]);
  await executeSql("failure-same-assertions", `
    CREATE TABLE capture_node_failure_same_assertions (passed INTEGER NOT NULL CHECK (passed = 1));
    INSERT INTO capture_node_failure_same_assertions SELECT CASE WHEN
      (SELECT status FROM capture_jobs WHERE job_id = 'failure-job') = 'queued' AND
      (SELECT failure_attempt_id FROM capture_node_job_leases WHERE job_id = 'failure-job') IN ('same-one', 'same-two') AND
      (SELECT failure_code FROM capture_node_job_leases WHERE job_id = 'failure-job') = 'internal_error' AND
      (SELECT failure_count FROM capture_targets WHERE capture_id = 'failure-site') = 0 AND
      (SELECT last_error FROM capture_targets WHERE capture_id = 'failure-site') = 'Capture node failure: internal_error'
    THEN 1 ELSE 0 END;
  `);
  await executeSql("failure-generation-retry", "UPDATE capture_jobs SET status = 'running', started_at = 1007, lease_until = 200007 WHERE job_id = 'failure-job';");
  await Promise.all([
    raceSql("failure-different-terminal", firstFailureBatch("egress_denied", "terminal-attempt", 1008, 4)),
    raceSql("failure-different-retry", firstFailureBatch("internal_error", "retry-attempt", 1008, 4)),
  ]);
  await executeSql("failure-different-assertions", `
    CREATE TABLE capture_node_failure_different_assertions (passed INTEGER NOT NULL CHECK (passed = 1));
    INSERT INTO capture_node_failure_different_assertions SELECT CASE WHEN
      (SELECT status FROM capture_jobs WHERE job_id = 'failure-job') IN ('queued', 'failed') AND
      ((SELECT status FROM capture_jobs WHERE job_id = 'failure-job') = 'failed') =
        ((SELECT failure_attempt_id FROM capture_node_job_leases WHERE job_id = 'failure-job') = 'terminal-attempt') AND
      ((SELECT status FROM capture_jobs WHERE job_id = 'failure-job') = 'queued') =
        ((SELECT failure_attempt_id FROM capture_node_job_leases WHERE job_id = 'failure-job') = 'retry-attempt') AND
      ((SELECT status FROM capture_jobs WHERE job_id = 'failure-job') = 'failed') =
        ((SELECT failure_code FROM capture_node_job_leases WHERE job_id = 'failure-job') = 'egress_denied') AND
      (SELECT failure_count FROM capture_targets WHERE capture_id = 'failure-site') =
        CASE WHEN (SELECT status FROM capture_jobs WHERE job_id = 'failure-job') = 'failed' THEN 1 ELSE 0 END AND
      (SELECT last_error FROM capture_targets WHERE capture_id = 'failure-site') =
        CASE WHEN (SELECT status FROM capture_jobs WHERE job_id = 'failure-job') = 'failed'
          THEN 'Capture node failure: egress_denied' ELSE 'Capture node failure: internal_error' END
    THEN 1 ELSE 0 END;
  `);

  for (const sql of ["DELETE FROM capture_jobs WHERE job_id = 'local-job'", "DELETE FROM capture_targets WHERE capture_id = 'local-site'"]) {
    const deletion = run(["d1", "execute", "ribbonfish-devices", "--local", "--persist-to", persistTo,
      "--config", "wrangler.management.toml", "--command", sql]);
    assert.ifError(deletion.error);
    assert.notEqual(deletion.status, 0, `${sql} must remain protected by durable capture references`);
  }
  const retained = join(persistTo, "retention-assertions.sql");
  await writeFile(retained, `
    CREATE TABLE capture_node_retention_assertions (passed INTEGER NOT NULL CHECK (passed = 1));
    INSERT INTO capture_node_retention_assertions SELECT CASE WHEN
      (SELECT COUNT(*) FROM capture_history) = 0 AND
      (SELECT COUNT(*) FROM capture_jobs WHERE job_id = 'local-job' AND status = 'succeeded') = 1 AND
      (SELECT COUNT(*) FROM capture_node_job_leases WHERE job_id = 'local-job' AND status = 'completed') = 1 AND
      (SELECT COUNT(*) FROM capture_targets WHERE capture_id = 'local-site') = 1 AND
      (SELECT capture_provider FROM capture_targets WHERE capture_id = 'cloud-site') = 'cloudflare'
    THEN 1 ELSE 0 END;
  `);
  const checked = run(["d1", "execute", "ribbonfish-devices", "--local", "--persist-to", persistTo,
    "--config", "wrangler.management.toml", "--file", retained]);
  assert.ifError(checked.error);
  assert.equal(checked.status, 0, `${checked.stdout}\n${checked.stderr}`);
});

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

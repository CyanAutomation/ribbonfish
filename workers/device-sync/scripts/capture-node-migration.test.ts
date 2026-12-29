import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

const admissionMigration = await readFile(new URL("../migrations/0030_capture_admission_hold.sql", import.meta.url), "utf8");
const migration = await readFile(new URL("../migrations/0031_capture_nodes.sql", import.meta.url), "utf8");
const completionMigration = await readFile(new URL("../migrations/0032_capture_node_completion_witness.sql", import.meta.url), "utf8");
const failureMigration = await readFile(new URL("../migrations/0033_capture_node_failure_witness.sql", import.meta.url), "utf8");

test("Archerfish migrations follow the admission hold with unique sequential numbers", async () => {
  const names = (await readdir(new URL("../migrations/", import.meta.url))).sort();
  assert.deepEqual(names.filter((name) => /^003[0-3]_/.test(name)), [
    "0030_capture_admission_hold.sql",
    "0031_capture_nodes.sql",
    "0032_capture_node_completion_witness.sql",
    "0033_capture_node_failure_witness.sql",
  ]);
});

function migrationDatabase() {
  const database = new DatabaseSync(":memory:");
  database.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE capture_targets (
      capture_id TEXT PRIMARY KEY, capture_type TEXT NOT NULL DEFAULT 'browser-screenshot',
      variant_key TEXT NOT NULL, url TEXT NOT NULL, capture_interval_seconds INTEGER NOT NULL DEFAULT 900,
      viewport_width INTEGER NOT NULL DEFAULT 1280, viewport_height INTEGER NOT NULL DEFAULT 720,
      wait_for_selector TEXT, enabled INTEGER NOT NULL DEFAULT 1, validator_etag TEXT, validator_last_modified TEXT
    );
    CREATE TABLE capture_history (
      capture_id TEXT NOT NULL, job_id TEXT NOT NULL, sha256 TEXT NOT NULL, size INTEGER NOT NULL, captured_at INTEGER NOT NULL,
      PRIMARY KEY (capture_id, job_id), FOREIGN KEY (capture_id) REFERENCES capture_targets(capture_id)
    );
    CREATE TABLE capture_jobs (
      job_id TEXT PRIMARY KEY, capture_id TEXT NOT NULL REFERENCES capture_targets(capture_id),
      status TEXT NOT NULL DEFAULT 'queued', attempts INTEGER NOT NULL DEFAULT 0,
      retry_cycle_attempts INTEGER NOT NULL DEFAULT 0, recovery_attempts INTEGER NOT NULL DEFAULT 0,
      started_at INTEGER, lease_until INTEGER, finished_at INTEGER, error TEXT
    );
    INSERT INTO capture_targets (capture_id, capture_type, variant_key, url) VALUES ('browser-1', 'browser-screenshot', 'v1', 'https://status.example.test/');
    INSERT INTO capture_targets (capture_id, capture_type, variant_key, url) VALUES ('api-1', 'api-dashboard', 'v2', 'https://status.example.test/');
    INSERT INTO capture_jobs (job_id, capture_id) VALUES ('job-1', 'browser-1');
    INSERT INTO capture_history VALUES ('browser-1', 'job-1', 'a', 10, 20);
    ${admissionMigration}
    ${migration}
    ${completionMigration}
    ${failureMigration}
  `);
  database.prepare(`INSERT INTO capture_nodes (node_id, public_key, fingerprint, status, software_version,
    created_at, approved_at, approved_by, last_heartbeat_at, available) VALUES (?, ?, ?, 'approved', ?, ?, ?, ?, ?, 1)`).run(
    "node-1", "pubkey", "fingerprint", "1.0.0", 10, 10, "operator", 1000,
  );
  return database;
}

function selectCaptureNode(database: DatabaseSync, captureID = "browser-1") {
  database.prepare("UPDATE capture_targets SET capture_provider = 'capture_node', capture_node_id = ?, capture_provider_scope = ? WHERE capture_id = ?")
    .run("node-1", "capture-node/node-1/v1", captureID);
}

test("capture-node migration keeps legacy Cloudflare defaults and creates a free global slot", () => {
  const database = migrationDatabase();
  try {
    const columns = database.prepare("SELECT name FROM pragma_table_info('capture_targets')").all().map((row) => row.name);
    for (const column of ["capture_provider", "capture_node_id", "capture_provider_scope"]) assert.ok(columns.includes(column));
    const historyColumns = database.prepare("SELECT name FROM pragma_table_info('capture_history')").all().map((row) => row.name);
    assert.ok(historyColumns.includes("provider_elapsed_ms"));
    assert.equal(database.prepare("SELECT capture_provider, capture_node_id, provider_elapsed_ms, provider_elapsed_source FROM capture_history")
      .get()?.capture_provider, "cloudflare");
    assert.equal(database.prepare("SELECT capture_provider FROM capture_targets WHERE capture_id = 'browser-1'").get()?.capture_provider, "cloudflare");
    assert.equal(database.prepare("SELECT capture_provider FROM capture_targets WHERE capture_id = 'api-1'").get()?.capture_provider, "cloudflare");
    assert.equal(database.prepare("SELECT generation, owner_type FROM capture_execution_slot WHERE singleton = 1").get()?.generation, 0);
    assert.equal(database.prepare("SELECT paused FROM capture_admission_control WHERE singleton = 1").get()?.paused, 0);
    assert.equal(database.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'capture_jobs_admission_%'").get()?.count, 3);
    database.prepare("INSERT OR IGNORE INTO capture_jobs (job_id, capture_id) VALUES ('legacy-worker-job', 'browser-1')").run();
    assert.equal(database.prepare("SELECT status FROM capture_jobs WHERE job_id = 'legacy-worker-job'").get()?.status, "queued");
  } finally { database.close(); }
});

test("Archerfish migrations preserve default-open, fail-closed admission guards, and drain accepted work", () => {
  const database = migrationDatabase();
  try {
    database.prepare("INSERT OR IGNORE INTO capture_jobs (job_id, capture_id) VALUES ('accepted-before-hold', 'browser-1')").run();
    database.prepare("UPDATE capture_admission_control SET paused = 1, changed_at = 10, changed_by = 'operator' WHERE singleton = 1").run();
    assert.throws(() => database.prepare("INSERT OR IGNORE INTO capture_jobs (job_id, capture_id) VALUES ('blocked', 'browser-1')").run(),
      /capture_admission_paused/);
    database.prepare("UPDATE capture_jobs SET status = 'running', started_at = 11, lease_until = 100 WHERE job_id = 'accepted-before-hold'").run();
    database.prepare("UPDATE capture_jobs SET status = 'succeeded', finished_at = 12, lease_until = NULL WHERE job_id = 'accepted-before-hold'").run();
    assert.equal(database.prepare("SELECT status FROM capture_jobs WHERE job_id = 'accepted-before-hold'").get()?.status, "succeeded");

    database.prepare("DELETE FROM capture_admission_control WHERE singleton = 1").run();
    assert.throws(() => database.prepare("INSERT OR IGNORE INTO capture_jobs (job_id, capture_id) VALUES ('missing-state', 'browser-1')").run(),
      /capture_admission_control_missing/);
    database.prepare("INSERT INTO capture_admission_control (singleton, paused, changed_at, changed_by) VALUES (1, 0, 0, 'recovery')").run();
    database.exec("PRAGMA ignore_check_constraints = ON;");
    database.prepare("UPDATE capture_admission_control SET changed_at = 'invalid' WHERE singleton = 1").run();
    assert.throws(() => database.prepare("INSERT OR IGNORE INTO capture_jobs (job_id, capture_id) VALUES ('invalid-state', 'browser-1')").run(),
      /capture_admission_control_invalid/);
  } finally { database.close(); }
});

test("capture target provider scope stays bound to one approved screenshot node", () => {
  const database = migrationDatabase();
  try {
    selectCaptureNode(database);
    assert.throws(() => selectCaptureNode(database, "api-1"), /invalid capture provider assignment/);
    assert.throws(() => database.prepare("UPDATE capture_targets SET capture_provider_scope = 'capture-node/other/v1' WHERE capture_id = 'browser-1'").run(),
      /invalid capture provider assignment/);
  } finally { database.close(); }
});

test("capture history keeps provider elapsed time separate and validates provider scope", () => {
  const database = migrationDatabase();
  try {
    database.prepare(`UPDATE capture_history SET capture_provider = 'capture_node', capture_node_id = ?,
      capture_provider_scope = 'capture-node/node-1/v1', provider_elapsed_ms = 1234,
      provider_elapsed_source = 'capture_node' WHERE capture_id = 'browser-1'`).run("node-1");
    const history = database.prepare("SELECT capture_provider, capture_node_id, provider_elapsed_ms, provider_elapsed_source FROM capture_history").get();
    assert.equal(history?.capture_provider, "capture_node");
    assert.equal(history?.capture_node_id, "node-1");
    assert.equal(history?.provider_elapsed_ms, 1234);
    assert.equal(history?.provider_elapsed_source, "capture_node");
    assert.throws(() => database.prepare("UPDATE capture_history SET capture_provider_scope = 'capture-node/other/v1'").run(),
      /invalid capture provider history/);
    assert.throws(() => database.prepare("UPDATE capture_history SET capture_provider = 'capture_node', capture_node_id = NULL").run(),
      /invalid capture provider history/);
    assert.throws(() => database.prepare("UPDATE capture_history SET capture_provider = 'cloudflare', capture_node_id = NULL").run(),
      /invalid capture provider history/);
  } finally { database.close(); }
});

test("capture-node migration persists the global slot and fences stale node leases", () => {
  const database = migrationDatabase();
  try {
    selectCaptureNode(database);
    database.prepare("INSERT INTO capture_jobs (job_id, capture_id) VALUES ('job-3', 'browser-1')").run();
    database.prepare("UPDATE capture_jobs SET status = 'running', started_at = 1000, lease_until = 200000 WHERE job_id = 'job-3'").run();
    const assigned = { ...database.prepare("SELECT generation, node_id, status FROM capture_node_job_leases WHERE job_id = 'job-3'").get() };
    assert.deepEqual(assigned, { generation: 1, node_id: "node-1", status: "leased" });
    assert.equal(database.prepare("SELECT execution_generation FROM capture_jobs WHERE job_id = 'job-3'").get()?.execution_generation, 1);

    database.prepare("INSERT INTO capture_jobs (job_id, capture_id) VALUES ('job-4', 'api-1')").run();
    assert.throws(() => database.prepare("UPDATE capture_jobs SET status = 'running', started_at = 1001, lease_until = 200001 WHERE job_id = 'job-4'").run(),
      /capture execution slot is held/);
    assert.equal(database.prepare("SELECT status FROM capture_jobs WHERE job_id = 'job-4'").get()?.status, "queued");

    database.prepare("UPDATE capture_jobs SET lease_until = 900 WHERE job_id = 'job-3'").run();
    database.prepare("UPDATE capture_execution_slot SET lease_until = 900 WHERE owner_id = 'job-3'").run();
    database.prepare("UPDATE capture_jobs SET status = 'running', started_at = 1001, lease_until = 200001 WHERE job_id = 'job-4'").run();
    assert.equal(database.prepare("SELECT owner_type, owner_id, generation FROM capture_execution_slot WHERE singleton = 1").get()?.generation, 2);

    database.prepare("UPDATE capture_nodes SET status = 'paused' WHERE node_id = 'node-1'").run();
    assert.equal(database.prepare("SELECT status FROM capture_node_job_leases WHERE job_id = 'job-3'").get()?.status, "expired");
    assert.equal(database.prepare("SELECT lease_until FROM capture_jobs WHERE job_id = 'job-3'").get()?.lease_until, 0);
    assert.equal(database.prepare("SELECT owner_id FROM capture_execution_slot WHERE singleton = 1").get()?.owner_id, "job-4");
  } finally { database.close(); }
});

test("capture-node completion witness is one-shot and cleared only for a new lease generation", () => {
  const database = migrationDatabase();
  try {
    selectCaptureNode(database);
    database.prepare("UPDATE capture_nodes SET available = 1, last_heartbeat_at = 1000 WHERE node_id = 'node-1'").run();
    database.prepare("UPDATE capture_jobs SET status = 'running', started_at = 1000, lease_until = 200000 WHERE job_id = 'job-1'").run();
    database.prepare("UPDATE capture_node_job_leases SET status = 'completed', finished_at = 1001, completion_attempt_id = 'attempt-1', completion_sha256 = ? WHERE job_id = 'job-1'")
      .run("a".repeat(64));
    assert.equal(database.prepare("SELECT completion_attempt_id FROM capture_node_job_leases WHERE job_id = 'job-1'").get()?.completion_attempt_id, "attempt-1");
    database.prepare("UPDATE capture_jobs SET status = 'queued', lease_until = NULL WHERE job_id = 'job-1'").run();
    database.prepare("UPDATE capture_jobs SET status = 'running', started_at = 1002, lease_until = 200002 WHERE job_id = 'job-1'").run();
    const lease = database.prepare("SELECT generation, status, completion_attempt_id, completion_sha256, failure_attempt_id FROM capture_node_job_leases WHERE job_id = 'job-1'").get();
    assert.deepEqual({ ...lease }, {
      generation: 2, status: "leased", completion_attempt_id: null, completion_sha256: null, failure_attempt_id: null,
    });
  } finally { database.close(); }
});

test("capture-node failure witness is a unique one-shot and clears only on a new generation", () => {
  const database = migrationDatabase();
  try {
    selectCaptureNode(database);
    database.prepare("UPDATE capture_nodes SET available = 1, last_heartbeat_at = 1000 WHERE node_id = 'node-1'").run();
    database.prepare("UPDATE capture_jobs SET status = 'running', started_at = 1000, lease_until = 200000 WHERE job_id = 'job-1'").run();
    database.prepare("UPDATE capture_node_job_leases SET status = 'failed', finished_at = 1001, failure_code = 'internal_error', failure_attempt_id = 'failure-1' WHERE job_id = 'job-1'").run();
    database.prepare("INSERT INTO capture_jobs (job_id, capture_id) VALUES ('job-2', 'browser-1')").run();
    assert.throws(() => database.prepare("INSERT INTO capture_node_job_leases (job_id, capture_id, node_id, generation, status, assigned_at, lease_until, finished_at, failure_code, failure_attempt_id) " +
      "VALUES ('job-2', 'browser-1', 'node-1', 1, 'failed', 1000, 200000, 1001, 'internal_error', 'failure-1')").run(),
      /UNIQUE constraint failed/);
    database.prepare("UPDATE capture_jobs SET status = 'queued', lease_until = NULL WHERE job_id = 'job-1'").run();
    database.prepare("UPDATE capture_jobs SET status = 'running', started_at = 1002, lease_until = 200002 WHERE job_id = 'job-1'").run();
    const lease = database.prepare("SELECT status, failure_code, failure_attempt_id FROM capture_node_job_leases WHERE job_id = 'job-1'").get();
    assert.deepEqual({ ...lease }, { status: "leased", failure_code: null, failure_attempt_id: null });
  } finally { database.close(); }
});

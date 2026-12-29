import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

const migration = await readFile(new URL("../migrations/0030_capture_nodes.sql", import.meta.url), "utf8");

test("capture-node migration is additive, defaults old targets to Cloudflare, and guards provider eligibility", () => {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE capture_targets (
        capture_id TEXT PRIMARY KEY, capture_type TEXT NOT NULL DEFAULT 'browser-screenshot',
        variant_key TEXT NOT NULL, url TEXT NOT NULL
      );
      CREATE TABLE capture_history (
        capture_id TEXT NOT NULL, job_id TEXT NOT NULL, sha256 TEXT NOT NULL, size INTEGER NOT NULL, captured_at INTEGER NOT NULL,
        PRIMARY KEY (capture_id, job_id), FOREIGN KEY (capture_id) REFERENCES capture_targets(capture_id)
      );
      CREATE TABLE capture_jobs (job_id TEXT PRIMARY KEY, capture_id TEXT NOT NULL REFERENCES capture_targets(capture_id));
      INSERT INTO capture_targets VALUES ('browser-1', 'browser-screenshot', 'v1', 'https://status.example.test/');
      INSERT INTO capture_targets VALUES ('api-1', 'api-dashboard', 'v2', 'https://status.example.test/');
      INSERT INTO capture_jobs VALUES ('job-1', 'browser-1');
      INSERT INTO capture_history VALUES ('browser-1', 'job-1', 'a', 10, 20);
      ${migration}
    `);
    const columns = database.prepare("SELECT name FROM pragma_table_info('capture_targets')").all().map((row) => row.name);
    assert.ok(columns.includes("capture_provider"));
    assert.ok(columns.includes("capture_node_id"));
    const historyColumns = database.prepare("SELECT name FROM pragma_table_info('capture_history')").all().map((row) => row.name);
    assert.ok(historyColumns.includes("capture_provider"));
    assert.ok(historyColumns.includes("capture_node_id"));
    assert.ok(historyColumns.includes("provider_elapsed_ms"));
    assert.ok(historyColumns.includes("provider_elapsed_source"));
    assert.equal(database.prepare("SELECT capture_provider, capture_node_id, provider_elapsed_ms, provider_elapsed_source FROM capture_history")
      .get()?.capture_provider, "cloudflare");
    assert.equal(database.prepare("SELECT capture_provider FROM capture_targets WHERE capture_id = 'browser-1'").get()?.capture_provider,
      "cloudflare");
    assert.equal(database.prepare("SELECT capture_provider FROM capture_targets WHERE capture_id = 'api-1'").get()?.capture_provider,
      "cloudflare");
    assert.equal(database.prepare("SELECT generation, owner_type FROM capture_execution_slot WHERE singleton = 1").get()?.generation, 0);

    database.prepare(`INSERT INTO capture_nodes (node_id, public_key, fingerprint, status, software_version,
      created_at, approved_at, approved_by) VALUES (?, ?, ?, 'approved', ?, ?, ?, ?)`).run(
      "node-1", "pubkey", "fingerprint", "1.0.0", 10, 10, "operator");
    database.prepare("UPDATE capture_targets SET capture_provider = 'capture_node', capture_node_id = ? WHERE capture_id = ?")
      .run("node-1", "browser-1");
    assert.throws(() => database.prepare("UPDATE capture_targets SET capture_provider = 'capture_node', capture_node_id = ? WHERE capture_id = ?")
      .run("node-1", "api-1"), /invalid capture provider assignment/);
    assert.equal(database.prepare("SELECT capture_provider, capture_node_id FROM capture_targets WHERE capture_id = 'browser-1'").get()?.capture_node_id,
      "node-1");
    database.prepare(`UPDATE capture_history SET capture_provider = 'capture_node', capture_node_id = ?,
      provider_elapsed_ms = 1234, provider_elapsed_source = 'capture_node' WHERE capture_id = 'browser-1'`).run("node-1");
    const history = database.prepare("SELECT capture_provider, capture_node_id, provider_elapsed_ms, provider_elapsed_source FROM capture_history").get();
    assert.equal(history?.capture_provider, "capture_node");
    assert.equal(history?.capture_node_id, "node-1");
    assert.equal(history?.provider_elapsed_ms, 1234);
    assert.equal(history?.provider_elapsed_source, "capture_node");
    assert.throws(() => database.prepare("UPDATE capture_history SET capture_provider = 'capture_node', capture_node_id = NULL")
      .run(), /invalid capture provider history/);
    assert.throws(() => database.prepare("UPDATE capture_history SET capture_provider = 'cloudflare', capture_node_id = NULL")
      .run(), /invalid capture provider history/);
    database.prepare("INSERT INTO capture_jobs VALUES ('job-2', 'api-1')").run();
    database.prepare("INSERT INTO capture_history (capture_id, job_id, sha256, size, captured_at) VALUES ('api-1', 'job-2', 'b', 10, 30)").run();
    assert.throws(() => database.prepare("UPDATE capture_history SET provider_elapsed_ms = 42 WHERE job_id = 'job-2'")
      .run(), /invalid capture provider history/);
    assert.equal(database.prepare("SELECT COUNT(*) AS count FROM capture_node_job_leases").get()?.count, 0);
  } finally {
    database.close();
  }
});

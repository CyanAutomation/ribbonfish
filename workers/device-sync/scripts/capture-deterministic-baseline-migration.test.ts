import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";

const baselineMigration = await readFile(new URL("../migrations/0028_capture_deterministic_baseline.sql", import.meta.url), "utf8");
const decisionsMigration = await readFile(new URL("../migrations/0010_capture_decisions.sql", import.meta.url), "utf8");

test("capture baseline migration adds backward-compatible reason storage", () => {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec("CREATE TABLE capture_targets (capture_id TEXT PRIMARY KEY); INSERT INTO capture_targets VALUES ('existing');");
    database.exec(decisionsMigration);
    database.exec(baselineMigration);
    const oldRow = database.prepare("SELECT deterministic_reasons_json FROM capture_decisions").get();
    assert.equal(oldRow, undefined);
    database.prepare("INSERT INTO capture_decisions (capture_id, due_at, assessed_at, action, reason) VALUES (?, ?, ?, ?, ?)")
      .run("existing", 100, 50, "capture", "keep schedule");
    assert.equal(database.prepare("SELECT deterministic_reasons_json FROM capture_decisions").get()?.deterministic_reasons_json, "[]");
  } finally { database.close(); }
});

import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";

const migration = await readFile(new URL("../migrations/0029_jev_assessment_attempts.sql", import.meta.url), "utf8");

test("JEV attempt telemetry stores only bounded outcome metadata", () => {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec(migration);
    database.prepare("INSERT INTO jev_assessment_attempts VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run("success", "playlist_readiness", 100, "succeeded", 27, "typesafe/jev-test", null);
    database.prepare("INSERT INTO jev_assessment_attempts VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run("failure", "playlist_readiness", 200, "failed", 41, null, 502);

    assert.equal(database.prepare("SELECT COUNT(*) AS count FROM jev_assessment_attempts").get()?.count, 2);
    assert.throws(() => database.prepare("INSERT INTO jev_assessment_attempts VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run("bad-success", "playlist_readiness", 300, "succeeded", 1, "model", 502), /CHECK constraint failed/);
    assert.throws(() => database.prepare("INSERT INTO jev_assessment_attempts VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run("bad-type", "private_subject", 300, "succeeded", 1, "model", null), /CHECK constraint failed/);
  } finally {
    database.close();
  }
});

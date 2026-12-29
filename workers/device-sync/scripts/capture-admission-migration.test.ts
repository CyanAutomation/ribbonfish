import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const packageRoot = fileURLToPath(new URL("../", import.meta.url));
const wrangler = createRequire(import.meta.url).resolve("wrangler");

function executeLocalD1(persistTo: string, fixture: string) {
  return spawnSync(process.execPath, [
    wrangler, "d1", "execute", "ribbonfish-devices", "--local", "--persist-to", persistTo,
    "--config", "wrangler.management.toml", "--file", fixture,
  ], {
    cwd: packageRoot,
    env: { ...process.env, CI: "1", XDG_CONFIG_HOME: "/tmp/ribbonfish-maintenance-wrangler-config", WRANGLER_HIDE_BANNER: "true" },
    encoding: "utf8",
    timeout: 30_000,
  });
}

function executeLocalD1Concurrently(persistTo: string, fixture: string) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [
      wrangler, "d1", "execute", "ribbonfish-devices", "--local", "--persist-to", persistTo,
      "--config", "wrangler.management.toml", "--file", fixture,
    ], {
      cwd: packageRoot,
      env: { ...process.env, CI: "1", XDG_CONFIG_HOME: "/tmp/ribbonfish-maintenance-wrangler-config", WRANGLER_HIDE_BANNER: "true" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timeout = setTimeout(() => child.kill("SIGKILL"), 30_000);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (status) => {
      clearTimeout(timeout);
      resolve({ status, stdout, stderr });
    });
  });
}

test("migration 0030 installs a default-open singleton and atomically guards old Worker inserts in local D1", async (t) => {
  const persistTo = await mkdtemp(join(tmpdir(), "ribbonfish-capture-admission-"));
  t.after(() => rm(persistTo, { recursive: true, force: true }));
  const names = (await readdir(join(packageRoot, "migrations"))).filter((name) => /^\d{4}_.*\.sql$/.test(name)).sort();
  assert.equal(names.at(-2)?.slice(0, 4), "0029", "admission hold follows the last existing migration");
  assert.equal(names.at(-1), "0030_capture_admission_hold.sql", "this additive prerequisite owns migration 0030");

  const migration = await readFile(join(packageRoot, "migrations/0030_capture_admission_hold.sql"), "utf8");
  const setup = join(persistTo, "capture-admission-setup.sql");
  await writeFile(setup, `
    PRAGMA foreign_keys = ON;
    CREATE TABLE capture_jobs (job_id TEXT PRIMARY KEY, status TEXT NOT NULL);
    INSERT INTO capture_jobs VALUES ('accepted-before-migration', 'queued');
    ${migration}
    INSERT OR IGNORE INTO capture_jobs VALUES ('old-worker-open-insert', 'queued');
    CREATE TABLE admission_default_assertions (passed INTEGER NOT NULL CHECK (passed = 1));
    INSERT INTO admission_default_assertions
    SELECT CASE WHEN
      (SELECT paused FROM capture_admission_control WHERE singleton = 1) = 0 AND
      (SELECT COUNT(*) FROM capture_jobs) = 2 AND
      (SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'capture_jobs_admission_%') = 3
    THEN 1 ELSE 0 END;
  `);
  const setupResult = executeLocalD1(persistTo, setup);
  assert.ifError(setupResult.error);
  assert.equal(setupResult.status, 0, `${setupResult.stdout}\n${setupResult.stderr}`);
  assert.match(setupResult.stdout, /Resource location: local/);

  const concurrentPause = join(persistTo, "capture-admission-race-pause.sql");
  const concurrentInsert = join(persistTo, "capture-admission-race-insert.sql");
  await writeFile(concurrentPause, "UPDATE capture_admission_control SET paused = 1 WHERE singleton = 1;");
  await writeFile(concurrentInsert, "INSERT OR IGNORE INTO capture_jobs VALUES ('activation-race-job', 'queued');");
  const [pauseRace, insertRace] = await Promise.all([
    executeLocalD1Concurrently(persistTo, concurrentPause),
    executeLocalD1Concurrently(persistTo, concurrentInsert),
  ]);
  assert.equal(pauseRace.status, 0, `${pauseRace.stdout}\n${pauseRace.stderr}`);
  assert.ok(insertRace.status === 0 || `${insertRace.stdout}\n${insertRace.stderr}`.includes("capture_admission_paused"),
    `${insertRace.stdout}\n${insertRace.stderr}`);
  const raceInvariant = join(persistTo, "capture-admission-race-assert.sql");
  await writeFile(raceInvariant, `
    CREATE TABLE admission_race_assertions (passed INTEGER NOT NULL CHECK (passed = 1));
    INSERT INTO admission_race_assertions SELECT CASE WHEN
      (SELECT paused FROM capture_admission_control WHERE singleton = 1) = 1 AND
      (SELECT COUNT(*) FROM capture_jobs WHERE job_id = 'activation-race-job') IN (0, 1)
    THEN 1 ELSE 0 END;
  `);
  const raceInvariantResult = executeLocalD1(persistTo, raceInvariant);
  assert.ifError(raceInvariantResult.error);
  assert.equal(raceInvariantResult.status, 0, `${raceInvariantResult.stdout}\n${raceInvariantResult.stderr}`);

  const pause = join(persistTo, "capture-admission-pause.sql");
  await writeFile(pause, `
    UPDATE capture_admission_control SET paused = 1 WHERE singleton = 1;
    UPDATE capture_jobs SET status = 'succeeded' WHERE job_id = 'accepted-before-migration';
  `);
  const pauseResult = executeLocalD1(persistTo, pause);
  assert.ifError(pauseResult.error);
  assert.equal(pauseResult.status, 0, `${pauseResult.stdout}\n${pauseResult.stderr}`);

  const heldInsert = join(persistTo, "capture-admission-held-insert.sql");
  await writeFile(heldInsert, `
    INSERT OR IGNORE INTO capture_jobs VALUES ('old-worker-held-insert', 'queued');
  `);
  const pausedResult = executeLocalD1(persistTo, heldInsert);
  assert.ifError(pausedResult.error);
  assert.notEqual(pausedResult.status, 0, `${pausedResult.stdout}\n${pausedResult.stderr}`);
  assert.match(`${pausedResult.stdout}\n${pausedResult.stderr}`, /capture_admission_paused/);

  const missingState = join(persistTo, "capture-admission-missing-state.sql");
  await writeFile(missingState, `
    DELETE FROM capture_admission_control WHERE singleton = 1;
  `);
  const deleteStateResult = executeLocalD1(persistTo, missingState);
  assert.ifError(deleteStateResult.error);
  assert.equal(deleteStateResult.status, 0, `${deleteStateResult.stdout}\n${deleteStateResult.stderr}`);

  const missingInsert = join(persistTo, "capture-admission-missing-insert.sql");
  await writeFile(missingInsert, `
    INSERT OR IGNORE INTO capture_jobs VALUES ('old-worker-missing-state-insert', 'queued');
  `);
  const missingResult = executeLocalD1(persistTo, missingInsert);
  assert.ifError(missingResult.error);
  assert.notEqual(missingResult.status, 0, `${missingResult.stdout}\n${missingResult.stderr}`);
  assert.match(`${missingResult.stdout}\n${missingResult.stderr}`, /capture_admission_control_missing/);

  const invalidState = join(persistTo, "capture-admission-invalid-state.sql");
  await writeFile(invalidState, `
    INSERT INTO capture_admission_control (singleton, paused, changed_at, changed_by) VALUES (1, 0, 0, 'recovery');
    PRAGMA ignore_check_constraints = ON;
    UPDATE capture_admission_control SET changed_at = 'invalid' WHERE singleton = 1;
  `);
  const invalidStateResult = executeLocalD1(persistTo, invalidState);
  assert.ifError(invalidStateResult.error);
  assert.equal(invalidStateResult.status, 0, `${invalidStateResult.stdout}\n${invalidStateResult.stderr}`);
  const invalidInsert = join(persistTo, "capture-admission-invalid-insert.sql");
  await writeFile(invalidInsert, "INSERT OR IGNORE INTO capture_jobs VALUES ('old-worker-invalid-state-insert', 'queued');");
  const invalidResult = executeLocalD1(persistTo, invalidInsert);
  assert.ifError(invalidResult.error);
  assert.notEqual(invalidResult.status, 0, `${invalidResult.stdout}\n${invalidResult.stderr}`);
  assert.match(`${invalidResult.stdout}\n${invalidResult.stderr}`, /capture_admission_control_invalid/);

  const resume = join(persistTo, "capture-admission-resume.sql");
  await writeFile(resume, `
    DELETE FROM capture_admission_control WHERE singleton = 1;
    INSERT INTO capture_admission_control (singleton, paused, changed_at, changed_by) VALUES (1, 0, 0, 'recovery');
    INSERT OR IGNORE INTO capture_jobs VALUES ('old-worker-resumed-insert', 'queued');
    CREATE TABLE admission_resume_assertions (passed INTEGER NOT NULL CHECK (passed = 1));
    INSERT INTO admission_resume_assertions SELECT CASE WHEN
      (SELECT status FROM capture_jobs WHERE job_id = 'accepted-before-migration') = 'succeeded' AND
      (SELECT status FROM capture_jobs WHERE job_id = 'old-worker-open-insert') = 'queued' AND
      (SELECT COUNT(*) FROM capture_jobs WHERE job_id = 'old-worker-resumed-insert') = 1
    THEN 1 ELSE 0 END;
  `);
  const resumeResult = executeLocalD1(persistTo, resume);
  assert.ifError(resumeResult.error);
  assert.equal(resumeResult.status, 0, `${resumeResult.stdout}\n${resumeResult.stderr}`);
  assert.match(resumeResult.stdout, /Resource location: local/);
});

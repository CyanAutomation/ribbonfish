import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const packageRoot = fileURLToPath(new URL("../", import.meta.url));
const wrangler = createRequire(import.meta.url).resolve("wrangler");

type LocalD1Database = {
  prepare(query: string): { run(): Promise<unknown> };
};

type AdmissionTestEnv = { DB: LocalD1Database };

type D1Outcome = { ok: true } | { ok: false; error: string };

async function withTimeout<T>(promise: Promise<T>, timeoutMs = 30_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Local D1 operation exceeded ${timeoutMs}ms.`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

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

async function executeD1Statement(db: LocalD1Database, query: string): Promise<D1Outcome> {
  try {
    await db.prepare(query).run();
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function withLocalD1<T>(persistTo: string, run: (db: LocalD1Database) => Promise<T>): Promise<T> {
  const originalConfigHome = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = join(persistTo, "wrangler-config");
  try {
    const { getPlatformProxy } = await import("wrangler");
    const platform = await getPlatformProxy<AdmissionTestEnv>({
      configPath: join(packageRoot, "wrangler.management.toml"),
      persist: { path: join(persistTo, "v3") },
      remoteBindings: false,
    });
    try {
      return await run(platform.env.DB);
    } finally {
      await platform.dispose();
    }
  } finally {
    if (originalConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = originalConfigHome;
  }
}

test("migration 0030 installs a default-open singleton and atomically guards old Worker inserts in local D1", async (t) => {
  const persistTo = await mkdtemp(join(tmpdir(), "ribbonfish-capture-admission-"));
  t.after(() => rm(persistTo, { recursive: true, force: true }));
  const names = (await readdir(join(packageRoot, "migrations"))).filter((name) => /^\d{4}_.*\.sql$/.test(name)).sort();
  const admissionMigrationIndex = names.indexOf("0030_capture_admission_hold.sql");
  assert.notEqual(admissionMigrationIndex, -1, "this additive prerequisite owns migration 0030");
  assert.equal(names[admissionMigrationIndex - 1]?.slice(0, 4), "0029", "admission hold follows migration 0029 while later migrations remain allowed");
  assert.deepEqual(names.slice(admissionMigrationIndex, admissionMigrationIndex + 4), [
    "0030_capture_admission_hold.sql",
    "0031_capture_nodes.sql",
    "0032_capture_node_completion_witness.sql",
    "0033_capture_node_failure_witness.sql",
  ], "Archerfish migration numbering follows the already-applied hold without a collision");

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
      (SELECT COUNT(*) FROM capture_jobs WHERE job_id = 'old-worker-open-insert') = 1 AND
      (SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'capture_jobs_admission_%') = 3
    THEN 1 ELSE 0 END;
  `);
  const setupResult = executeLocalD1(persistTo, setup);
  assert.ifError(setupResult.error);
  assert.equal(setupResult.status, 0, `${setupResult.stdout}\n${setupResult.stderr}`);
  assert.match(setupResult.stdout, /Resource location: local/);

  await withLocalD1(persistTo, async (db) => {
    // Dispatch both writes through one Wrangler-configured Miniflare D1 binding.
    const [pause, insert] = await Promise.all([
      withTimeout(executeD1Statement(db, "UPDATE capture_admission_control SET paused = 1 WHERE singleton = 1;")),
      withTimeout(executeD1Statement(db, "INSERT OR IGNORE INTO capture_jobs VALUES ('activation-race-job', 'queued');")),
    ]);
    assert.equal(pause.ok, true, pause.ok ? "" : pause.error);
    assert.ok(insert.ok || insert.error.includes("capture_admission_paused"), insert.ok ? "" : insert.error);
    const racedInsertCount = insert.ok ? 1 : 0;
    await db.prepare("CREATE TABLE admission_race_assertions (passed INTEGER NOT NULL CHECK (passed = 1));").run();
    await db.prepare(`
      INSERT INTO admission_race_assertions SELECT CASE WHEN
        (SELECT paused FROM capture_admission_control WHERE singleton = 1) = 1 AND
        (SELECT COUNT(*) FROM capture_jobs WHERE job_id = 'activation-race-job') = ${racedInsertCount}
      THEN 1 ELSE 0 END;
    `).run();
  });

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
  assert.doesNotMatch(`${pausedResult.stdout}\n${pausedResult.stderr}`, /SQLITE_BUSY/);
  const heldInsertAssertion = join(persistTo, "capture-admission-held-insert-assert.sql");
  await writeFile(heldInsertAssertion, `
    CREATE TABLE admission_held_insert_assertions (passed INTEGER NOT NULL CHECK (passed = 1));
    INSERT INTO admission_held_insert_assertions SELECT CASE WHEN
      (SELECT paused FROM capture_admission_control WHERE singleton = 1) = 1 AND
      (SELECT COUNT(*) FROM capture_jobs WHERE job_id = 'old-worker-held-insert') = 0
    THEN 1 ELSE 0 END;
  `);
  const heldInsertAssertionResult = executeLocalD1(persistTo, heldInsertAssertion);
  assert.ifError(heldInsertAssertionResult.error);
  assert.equal(heldInsertAssertionResult.status, 0, `${heldInsertAssertionResult.stdout}\n${heldInsertAssertionResult.stderr}`);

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

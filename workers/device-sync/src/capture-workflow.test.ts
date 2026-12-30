import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { cleanupExpiredCaptures, dispatchCaptureOutbox, dispatchDueCaptures, enqueueCapture, handleCaptureQueue } from "./capture-workflow.ts";
import {
  CaptureAdmissionControlInvalidError,
  CaptureAdmissionControlMissingError,
  CaptureAdmissionControlReadError,
  CaptureAdmissionPausedError,
  CaptureAdmissionUpdateIndeterminateError,
} from "./capture-admission.ts";
import worker, { fetchHandler, queueHandler, scheduledHandler } from "./index.ts";
import { handleAdminRequest } from "./admin.ts";
import { dashboardSVG, renderDashboardPNG } from "./api-dashboard/render.ts";
import { D1CaptureNodeStore } from "./capture-node/store.ts";

const placeholder = new Uint8Array(await readFile(new URL("../public/admin/capture-pending.png", import.meta.url)));
const screenshot = new Uint8Array(await readFile(new URL("../../../agent/defaults/assets/service-health.png", import.meta.url)));
const originalFetch = globalThis.fetch;

before(() => {
  globalThis.fetch = async () => new Response(null, { status: 200 });
});

after(() => {
  globalThis.fetch = originalFetch;
});

function sqliteD1(sqlite) {
  let batchQueue = Promise.resolve();
  function statement(sql, values = []) {
    return {
      bind(...bound) { return statement(sql, bound); },
      async first() { return sqlite.prepare(sql).get(...values) ?? null; },
      async all() { return { results: sqlite.prepare(sql).all(...values) }; },
      async run() {
        if (/^\s*SELECT\b/i.test(sql)) return { results: sqlite.prepare(sql).all(...values), meta: { changes: 0 } };
        const before = Number(sqlite.prepare("SELECT total_changes() AS changes").get().changes);
        const rows = /\bRETURNING\b/i.test(sql) ? sqlite.prepare(sql).all(...values) : undefined;
        if (!rows) sqlite.prepare(sql).run(...values);
        const after = Number(sqlite.prepare("SELECT total_changes() AS changes").get().changes);
        return { ...(rows ? { results: rows } : {}), meta: { changes: after - before } };
      },
      sql,
      values,
    };
  }
  return {
    prepare(sql) { return statement(sql); },
    async batch(statements) {
      const runBatch = batchQueue.then(async () => {
        sqlite.exec("BEGIN");
        try {
          const results = [];
          for (const item of statements) results.push(await item.run());
          sqlite.exec("COMMIT");
          return results;
        } catch (error) {
          sqlite.exec("ROLLBACK");
          throw error;
        }
      });
      batchQueue = runBatch.then(() => undefined, () => undefined);
      return runBatch;
    },
  };
}

function environment(sqlite, { quickAction } = {}) {
  const objects = new Map([["admin/capture-pending.png", placeholder]]);
  const messages = [];
  const DB = sqliteD1(sqlite);
  return {
    objects,
    messages,
    DB,
    env: {
      DB,
      ADMIN_ENABLED: "true",
      ADMIN_ACCESS_REQUIRED: "false",
      DAILY_BROWSER_BUDGET_MS: "600000",
      CAPTURE_MIN_REQUEST_GAP_MS: "0",
      ASSET_RECONCILIATION_INTERVAL_SECONDS: "900",
      CAPTURE_ALLOWED_HOSTS: "example.com",
      CAPTURE_QUEUE: { async send(body) { messages.push(body); } },
      BROWSER: { async quickAction(...args) {
        if (!quickAction) throw new Error("Browser Run not configured");
        return quickAction(...args);
      } },
      ASSETS: {
        async get(key) {
          const bytes = objects.get(key);
          return bytes ? {
            size: bytes.byteLength,
            body: new Response(bytes).body,
            async arrayBuffer() { return bytes.slice().buffer; },
          } : null;
        },
        async head(key) {
          const bytes = objects.get(key);
          return bytes ? { size: bytes.byteLength } : null;
        },
        async put(key, value) { objects.set(key, new Uint8Array(value)); },
        async delete(keys) { for (const key of Array.isArray(keys) ? keys : [keys]) objects.delete(key); },
        async list({ prefix = "", cursor, limit = 1000 } = {}) {
          const keys = [...objects.keys()].filter((key) => key.startsWith(prefix)).sort();
          const remaining = cursor ? keys.filter((key) => key > cursor) : keys;
          const page = remaining.slice(0, limit);
          const truncated = remaining.length > page.length;
          return {
            objects: page.map((key) => ({ key, size: objects.get(key).byteLength, uploaded: new Date() })),
            truncated,
            ...(truncated ? { cursor: page.at(-1) } : {}),
          };
        },
      },
    },
  };
}

async function request(path, { method = "GET", body, headers = {} } = {}) {
  return new Request(`https://worker.test${path}`, {
    method,
    headers: body === undefined ? headers : { "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function freshDatabase() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON");
  sqlite.exec(await readFile(new URL("../schema.sql", import.meta.url), "utf8"));
  sqlite.exec(await readFile(new URL("../migrations/0005_webpage_capture.sql", import.meta.url), "utf8"));
  sqlite.exec(await readFile(new URL("../migrations/0009_capture_skip_approvals.sql", import.meta.url), "utf8"));
  sqlite.exec(await readFile(new URL("../migrations/0021_playlist_readiness_assessments.sql", import.meta.url), "utf8"));
  return sqlite;
}

async function prepareCaptureNodeAssignment(sqlite) {
  const { env, messages, objects } = environment(sqlite, {
    async quickAction() { throw new Error("local capture must not use Browser Run"); },
  });
  env.CAPTURE_NODE_ENABLED = "true";
  env.CAPTURE_ALLOWED_HOSTS = "example.com";
  const nodeID = "capture-node-fence";
  const now = Date.now();
  sqlite.prepare(
    "INSERT INTO capture_nodes (node_id, public_key, fingerprint, status, software_version, created_at, approved_at, approved_by, last_heartbeat_at, available) " +
    "VALUES (?, ?, ?, 'approved', '1.2.3', ?, ?, 'operator@example.test', ?, 1)",
  ).run(nodeID, "test-public-key", "test-fingerprint", now, now, now);
  const created = await createCapturePlaylist(env, "https://example.com/local-fence");
  const captureID = created.body.captures[0].capture_id;
  const jobID = messages.shift().job_id;
  sqlite.prepare("UPDATE capture_targets SET viewport_width = 800, viewport_height = 450 WHERE capture_id = ?").run(captureID);
  const store = new D1CaptureNodeStore(env);
  assert.equal(await store.setCaptureProvider(captureID, { provider: "capture_node", node_id: nodeID }, "operator@example.test", now), "updated");
  await handleCaptureQueue({ messages: [{ body: { job_id: jobID }, ack() {} }] }, env, now);
  const assignment = await store.claimNextJob(nodeID, Date.now());
  assert.ok(assignment);
  return { env, store, nodeID, captureID, jobID, assignment, objects };
}

test("a confirmed screenshot skip is bound to one due time and consumed once", async () => {
  const sqlite = await freshDatabase();
  try {
    const { env, messages } = environment(sqlite);
    env.CAPTURE_ANALYSIS_MODE = "shadow";
    const created = await createCapturePlaylist(env);
    const captureID = created.body.captures[0].capture_id;
    const initialJob = messages.shift();
    sqlite.prepare("UPDATE capture_jobs SET status = 'succeeded' WHERE job_id = ?").run(initialJob.job_id);
    const dueAt = Date.now() + 5_000;
    const interval = sqlite.prepare("SELECT capture_interval_seconds FROM capture_targets WHERE capture_id = ?")
      .get(captureID).capture_interval_seconds;
    sqlite.prepare(
      "UPDATE capture_targets SET current_sha256 = ?, current_size = 1, last_success_at = ?, next_due_at = ?, failure_count = 0, last_error = NULL WHERE capture_id = ?",
    ).run("a".repeat(64), Date.now(), dueAt, captureID);
    env.ASSETS.put(`assets/${"a".repeat(64)}`, new Uint8Array([1]));
    for (let index = 0; index < 3; index++) {
      const jobID = crypto.randomUUID();
      const capturedAt = Date.now() - index * 1000;
      sqlite.prepare("INSERT INTO capture_jobs (job_id, capture_id, status, attempts, created_at) VALUES (?, ?, 'succeeded', 0, ?)")
        .run(jobID, captureID, capturedAt);
      sqlite.prepare("INSERT INTO capture_history (capture_id, job_id, sha256, size, captured_at, browser_ms) VALUES (?, ?, ?, 1, ?, 100)")
        .run(captureID, jobID, "a".repeat(64), capturedAt);
    }
    sqlite.prepare("INSERT OR IGNORE INTO active_playlist (singleton, playlist_id, revision) VALUES (1, 'operations', ?)")
      .run(created.body.revision);

    const confirmed = await handleAdminRequest(await request(`/admin/api/captures/${captureID.toUpperCase()}/skip-once`, {
      method: "POST", body: { due_at: dueAt },
    }), env);
    assert.equal(confirmed.status, 202, await confirmed.clone().text());
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM capture_skip_approvals WHERE capture_id = ?")
      .get(captureID).count, 1);

    const dispatch = await dispatchDueCaptures(env, dueAt + 1);
    assert.equal(dispatch.enqueued, 0);
    assert.equal(messages.length, 0, "confirmed skip avoids Browser Run queue use");
    assert.equal(sqlite.prepare("SELECT next_due_at FROM capture_targets WHERE capture_id = ?")
      .get(captureID).next_due_at, dueAt + interval * 1000);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM capture_skip_approvals WHERE capture_id = ?")
      .get(captureID).count, 0);
    const skipEvents = sqlite.prepare("SELECT event_type FROM audit_events WHERE subject_id = ? AND event_type LIKE 'capture.skip_once_%' ORDER BY occurred_at").all(captureID);
    assert.deepEqual(skipEvents.map((row) => row.event_type), ["capture.skip_once_confirmed", "capture.skip_once_applied"]);

    await dispatchDueCaptures(env, dueAt + interval * 1000 + 1);
    assert.equal(messages.length, 1, "the following scheduled capture is not skipped");
  } finally {
    sqlite.close();
  }
});

async function stageAutomaticJevSkip(env, messages, sqlite, now = Date.now()) {
  const { assessUpcomingCaptures } = await import('./capture-intelligence.ts');
  env.CAPTURE_ANALYSIS_MODE = "automatic";
  const created = await createCapturePlaylist(env);
  const captureID = created.body.captures[0].capture_id;
  const initialJob = messages.shift();
  sqlite.prepare("UPDATE capture_jobs SET status = 'succeeded' WHERE job_id = ?").run(initialJob.job_id);
  const dueAt = now + 1_000;
  const interval = sqlite.prepare("SELECT capture_interval_seconds FROM capture_targets WHERE capture_id = ?")
    .get(captureID).capture_interval_seconds;
  const stableHash = "a".repeat(64);
  sqlite.prepare("UPDATE capture_targets SET current_sha256 = ?, current_size = 1, last_success_at = ?, next_due_at = ?, failure_count = 0, last_error = NULL WHERE capture_id = ?")
    .run(stableHash, now - 1_000, dueAt, captureID);
  await env.ASSETS.put(`assets/${stableHash}`, new Uint8Array([1]));
  for (let index = 0; index < 3; index++) {
    const jobID = crypto.randomUUID();
    sqlite.prepare("INSERT INTO capture_jobs (job_id, capture_id, status, attempts, created_at) VALUES (?, ?, 'succeeded', 0, ?)")
      .run(jobID, captureID, now - index - 1);
    sqlite.prepare("INSERT INTO capture_history (capture_id, job_id, sha256, size, captured_at) VALUES (?, ?, ?, 1, ?)")
      .run(captureID, jobID, stableHash, now - index - 1);
  }
  sqlite.prepare("INSERT INTO active_playlist (singleton, playlist_id, revision) VALUES (1, 'operations', ?)")
    .run(created.body.revision);
  await assessUpcomingCaptures(env, now, async () => ({ model: "test-model", answers: {
    recommendation: { choice: "skip_once", confidence: 0.95 },
    risk: { score: 0.2, confidence: 0.95 },
  } }));
  return { captureID, dueAt, interval };
}

test('automatic JEV skips staged in automatic mode are cancelled when execution mode is not automatic', async () => {
  for (const mode of ["shadow", undefined, "invalid"]) {
    const sqlite = await freshDatabase();
    try {
      const { env, messages } = environment(sqlite);
      const { captureID, dueAt, interval } = await stageAutomaticJevSkip(env, messages, sqlite);
      if (mode === undefined) delete env.CAPTURE_ANALYSIS_MODE;
      else env.CAPTURE_ANALYSIS_MODE = mode;

      assert.equal(sqlite.prepare("SELECT actor_id FROM capture_skip_approvals WHERE capture_id = ?").get(captureID).actor_id,
        "jev-automation", `mode ${mode ?? "unset"} starts with an automatic approval`);
      assert.deepEqual(await dispatchDueCaptures(env, dueAt), { enqueued: 1, skipped: false },
        `mode ${mode ?? "unset"} keeps the screenshot eligible`);
      const decision = sqlite.prepare("SELECT execution_status, execution_reason FROM capture_decisions WHERE capture_id = ? AND due_at = ?")
        .get(captureID, dueAt);
      assert.equal(decision.execution_status, "cancelled");
      assert.match(decision.execution_reason, /CAPTURE_ANALYSIS_MODE.*not automatic/i);
      assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM capture_skip_approvals WHERE capture_id = ?").get(captureID).count, 0);
      const cancellation = sqlite.prepare("SELECT event_type, metadata_json FROM audit_events WHERE subject_id = ? AND event_type = 'capture.skip_once_automatically_cancelled'")
        .get(captureID);
      assert.ok(cancellation);
      assert.match(JSON.parse(cancellation.metadata_json).reason, /CAPTURE_ANALYSIS_MODE.*not automatic/i);
      assert.equal(sqlite.prepare("SELECT next_due_at FROM capture_targets WHERE capture_id = ?").get(captureID).next_due_at,
        dueAt + interval * 1000, "normal scheduled dispatch advances the existing cadence");

      assert.deepEqual(await dispatchDueCaptures(env, dueAt), { enqueued: 0, skipped: false }, "repeat tick does not queue another job");
      assert.equal(messages.length, 1);
      assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM capture_jobs WHERE capture_id = ? AND status = 'queued'").get(captureID).count, 1);

      env.CAPTURE_ANALYSIS_MODE = "automatic";
      sqlite.prepare("UPDATE capture_jobs SET status = 'succeeded' WHERE capture_id = ? AND status = 'queued'").run(captureID);
      sqlite.prepare("UPDATE capture_targets SET next_due_at = ? WHERE capture_id = ?").run(dueAt, captureID);
      assert.equal((await dispatchDueCaptures(env, dueAt)).enqueued, 1, "a later normal due dispatch runs after mode is restored");
      assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM capture_skip_approvals WHERE capture_id = ?").get(captureID).count, 0,
        "the cancelled automatic approval cannot be reused");
      assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM audit_events WHERE subject_id = ? AND event_type = 'capture.skip_once_automatically_cancelled'").get(captureID).count, 1);
    } finally { sqlite.close(); }
  }
});

test("manual capture run normalizes uppercase UUIDs before the database lookup", async () => {
  const sqlite = await freshDatabase();
  try {
    const { env } = environment(sqlite);
    const created = await createCapturePlaylist(env);
    const captureID = created.body.captures[0].capture_id;
    const response = await handleAdminRequest(await request(`/admin/api/captures/${captureID.toUpperCase()}/run`, {
      method: "POST", body: {},
    }), env);
    assert.equal(response.status, 202, await response.clone().text());
    assert.equal((await response.json()).status, "queued");
  } finally {
    sqlite.close();
  }
});

test("capture admission hold blocks new manual and scheduled jobs while queued work still drains", async () => {
  const sqlite = await freshDatabase();
  try {
    const { env, messages } = environment(sqlite, {
      async quickAction() {
        return new Response(screenshot, { headers: { "Content-Type": "image/png" } });
      },
    });
    const created = await createCapturePlaylist(env);
    const captureID = created.body.captures[0].capture_id;
    const accepted = messages[0];
    const activation = await handleAdminRequest(await request("/admin/api/active-playlist", {
      method: "PUT", body: { playlist_id: "operations", revision: created.body.revision },
    }), env);
    assert.equal(activation.status, 200);
    const dueAt = Date.now() - 1;
    sqlite.prepare("UPDATE capture_jobs SET queue_dispatch_after_at = NULL WHERE job_id = ?").run(accepted.job_id);
    sqlite.prepare("UPDATE capture_targets SET next_due_at = ? WHERE capture_id = ?").run(dueAt, captureID);
    messages.length = 0;
    sqlite.prepare("UPDATE capture_admission_control SET paused = 1, changed_at = ?, changed_by = 'operator@example.test' WHERE singleton = 1")
      .run(Date.now());

    await assert.rejects(enqueueCapture(captureID, env), CaptureAdmissionPausedError);
    const manual = await handleAdminRequest(await request(`/admin/api/captures/${captureID}/run`, {
      method: "POST", body: {},
    }), env);
    assert.equal(manual.status, 503);
    assert.deepEqual(await manual.json(), {
      error: "capture_admission_paused",
      message: "Capture admission is paused for maintenance; existing capture jobs continue to drain.",
    });

    const scheduled = await dispatchDueCaptures(env, dueAt + 1);
    assert.deepEqual(scheduled, { enqueued: 0, skipped: true, reason: "capture_admission_paused" });
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM capture_jobs WHERE capture_id = ?").get(captureID).count, 1,
      "a held tick does not create another durable job");
    assert.equal(messages.length, 0, "scheduled admission does not publish a new queue message while held");

    const outbox = await dispatchCaptureOutbox(env, dueAt + 1);
    assert.equal(outbox.enqueued, 1, "the durable outbox continues publishing previously accepted work");
    assert.deepEqual(messages, [accepted]);

    const message = { body: accepted, acked: false, ack() { this.acked = true; }, retry() { throw new Error("accepted work should drain"); } };
    await handleCaptureQueue({ messages: [message] }, env);
    assert.equal(message.acked, true, "accepted queue work remains consumable while new admissions are held");
    assert.equal(sqlite.prepare("SELECT status FROM capture_jobs WHERE job_id = ?").get(accepted.job_id).status, "succeeded");

    sqlite.prepare("UPDATE capture_targets SET next_due_at = ? WHERE capture_id = ?").run(dueAt + 2, captureID);
    sqlite.prepare("UPDATE capture_admission_control SET paused = 0, changed_at = ?, changed_by = 'operator@example.test' WHERE singleton = 1")
      .run(Date.now());
    const resumed = await dispatchDueCaptures(env, dueAt + 2);
    assert.deepEqual(resumed, { enqueued: 1, skipped: false });
    assert.equal(messages.length, 2, "due work is admitted again after the hold is released");
  } finally {
    sqlite.close();
  }
});

test("capture admission control API is Access protected, durable, idempotent, and audited only for transitions", async () => {
  const sqlite = await freshDatabase();
  try {
    const { env } = environment(sqlite);
    env.ADMIN_ACCESS_REQUIRED = "true";
    env.ADMIN_ALLOWED_EMAILS = "operator@example.test,second-operator@example.test";
    const path = "/admin/api/capture-admission";
    const anonymous = await handleAdminRequest(await request(path), env);
    assert.equal(anonymous.status, 401);

    const ctx = { access: { async getIdentity() { return { email: "operator@example.test" }; } } };
    const initial = await handleAdminRequest(await request(path), env, ctx);
    assert.equal(initial.status, 200, await initial.clone().text());
    assert.equal((await initial.json()).paused, false, "migration defaults to normal admission");

    const pause = await handleAdminRequest(await request(path, { method: "PATCH", body: { paused: true } }), env, ctx);
    assert.equal(pause.status, 200, await pause.clone().text());
    assert.deepEqual(await pause.json(), {
      paused: true,
      changed: true,
      changed_at: sqlite.prepare("SELECT changed_at FROM capture_admission_control WHERE singleton = 1").get().changed_at,
      changed_by: "operator@example.test",
    });
    const secondCtx = { access: { async getIdentity() { return { email: "second-operator@example.test" }; } } };
    const repeated = await handleAdminRequest(await request(path, { method: "PATCH", body: { paused: true } }), env, secondCtx);
    assert.equal((await repeated.json()).changed, false);
    assert.equal(sqlite.prepare("SELECT changed_by FROM capture_admission_control WHERE singleton = 1").get().changed_by,
      "operator@example.test", "an idempotent request from another authorized actor does not rewrite state attribution");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM audit_events WHERE event_type = 'capture.admission_paused'").get().count, 1);

    const [concurrentResume, concurrentPause] = await Promise.all([
      handleAdminRequest(await request(path, { method: "PATCH", body: { paused: false } }), env, secondCtx),
      handleAdminRequest(await request(path, { method: "PATCH", body: { paused: true } }), env, ctx),
    ]);
    const transitionStates = await Promise.all([concurrentResume.json(), concurrentPause.json()]);
    assert.ok(transitionStates.every((state) => typeof state.changed === "boolean"));
    const finalState = sqlite.prepare("SELECT paused, changed_by FROM capture_admission_control WHERE singleton = 1").get();
    assert.ok(transitionStates.some((state) => finalState.paused === (state.paused ? 1 : 0) && finalState.changed_by === state.changed_by),
      "the final row matches one serialized response snapshot");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM audit_events WHERE event_type IN ('capture.admission_paused', 'capture.admission_resumed')").get().count,
      1 + transitionStates.filter((state) => state.changed).length,
      "concurrent pause/resume adds one audit event only for each actual serialized transition");

    const invalid = await handleAdminRequest(await request(path, { method: "PATCH", body: { paused: true, extra: true } }), env, ctx);
    assert.equal(invalid.status, 400);
  } finally {
    sqlite.close();
  }
});

test("capture admission distinguishes missing, invalid, and unreadable control state without exposing D1 details", async () => {
  const sqlite = await freshDatabase();
  try {
    const { env } = environment(sqlite);
    sqlite.prepare("DELETE FROM capture_admission_control WHERE singleton = 1").run();
    const response = await handleAdminRequest(await request("/admin/api/capture-admission"), env);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), {
      error: "capture_admission_control_missing",
      message: "Capture admission control is missing; new capture requests are blocked.",
    });
    const site = await registerCaptureSite(env, "https://example.com/held-without-control", 900);
    await assert.rejects(enqueueCapture(site.body.capture_id, env), CaptureAdmissionControlMissingError);
    const manual = await handleAdminRequest(await request(`/admin/api/captures/${site.body.capture_id}/run`, {
      method: "POST", body: {},
    }), env);
    assert.equal(manual.status, 503);
    assert.deepEqual(await manual.json(), {
      error: "capture_admission_control_missing",
      message: "Capture admission control is missing; new capture requests are blocked.",
    });
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM capture_jobs").get().count, 0);

    sqlite.exec("INSERT INTO capture_admission_control (singleton, paused, changed_at, changed_by) VALUES (1, 0, 0, 'migration'); PRAGMA ignore_check_constraints = ON;");
    sqlite.prepare("UPDATE capture_admission_control SET paused = 'invalid' WHERE singleton = 1").run();
    const malformed = await handleAdminRequest(await request("/admin/api/capture-admission"), env);
    assert.equal(malformed.status, 503);
    assert.deepEqual(await malformed.json(), {
      error: "capture_admission_control_invalid",
      message: "Capture admission control is invalid; new capture requests are blocked.",
    });
    await assert.rejects(enqueueCapture(site.body.capture_id, env), CaptureAdmissionControlInvalidError);
    const malformedManual = await handleAdminRequest(await request(`/admin/api/captures/${site.body.capture_id}/run`, {
      method: "POST", body: {},
    }), env);
    assert.equal(malformedManual.status, 503);
    assert.equal((await malformedManual.json()).error, "capture_admission_control_invalid");

    sqlite.prepare("UPDATE capture_admission_control SET paused = 0, changed_at = 'invalid' WHERE singleton = 1").run();
    assert.equal((await (await handleAdminRequest(await request("/admin/api/capture-admission"), env)).json()).error,
      "capture_admission_control_invalid", "a non-integer changed_at is rejected too");
    sqlite.prepare("UPDATE capture_admission_control SET changed_at = 0, changed_by = '' WHERE singleton = 1").run();
    assert.equal((await (await handleAdminRequest(await request("/admin/api/capture-admission"), env)).json()).error,
      "capture_admission_control_invalid", "a non-text actor is rejected too");

    const failingEnv = { ...env, DB: { prepare() { return { first() { throw new Error("private D1 payload and credentials"); } }; } } };
    const unreadable = await handleAdminRequest(await request("/admin/api/capture-admission"), failingEnv);
    assert.equal(unreadable.status, 503);
    const unreadableBody = await unreadable.json();
    assert.deepEqual(unreadableBody, {
      error: "capture_admission_read_failed",
      message: "Capture admission state could not be read; new capture requests are blocked.",
    });
    assert.doesNotMatch(JSON.stringify(unreadableBody), /private D1 payload|credentials/);
    await assert.rejects(import("./capture-admission.ts").then(({ readCaptureAdmissionState }) => readCaptureAdmissionState(failingEnv)), CaptureAdmissionControlReadError);
    assert.deepEqual(await dispatchDueCaptures(failingEnv), {
      enqueued: 0,
      skipped: true,
      reason: "capture_admission_read_failed",
    });
  } finally {
    sqlite.close();
  }
});

test("scheduled dispatch reports an unavailable capture queue separately from admission state", async () => {
  const sqlite = await freshDatabase();
  try {
    const { env, messages } = environment(sqlite);
    delete env.CAPTURE_QUEUE;
    assert.deepEqual(await dispatchDueCaptures(env), {
      enqueued: 0,
      skipped: true,
      reason: "capture_queue_unavailable",
    });
    assert.equal(messages.length, 0);
  } finally {
    sqlite.close();
  }
});

test("a hold activated during approved-skip dispatch preserves its approval and due time", async () => {
  const sqlite = await freshDatabase();
  try {
    const { env, messages } = environment(sqlite);
    const { captureID, dueAt } = await stageAutomaticJevSkip(env, messages, sqlite);
    const originalBatch = env.DB.batch.bind(env.DB);
    let activated = false;
    env.DB.batch = async (statements) => {
      if (!activated && statements[0]?.sql.includes("UPDATE capture_targets SET next_due_at") &&
          statements[0]?.sql.includes("capture_skip_approvals")) {
        activated = true;
        sqlite.prepare("UPDATE capture_admission_control SET paused = 1 WHERE singleton = 1").run();
      }
      return originalBatch(statements);
    };

    const result = await dispatchDueCaptures(env, dueAt);
    assert.equal(result.enqueued, 0);
    assert.equal(activated, true, "the test activates the hold after dispatch preflight and before skip mutation");
    assert.equal(sqlite.prepare("SELECT next_due_at FROM capture_targets WHERE capture_id = ?").get(captureID).next_due_at,
      dueAt, "a blocked admission cannot advance the schedule");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM capture_skip_approvals WHERE capture_id = ?").get(captureID).count,
      1, "a blocked admission cannot consume a pending skip approval");
    assert.equal(sqlite.prepare("SELECT execution_status FROM capture_decisions WHERE capture_id = ? AND due_at = ?")
      .get(captureID, dueAt).execution_status, "pending");
    assert.equal(messages.length, 0);
  } finally {
    sqlite.close();
  }
});

test("admission PATCH returns its in-batch snapshot and marks transport ambiguity for GET-before-retry", async () => {
  const sqlite = await freshDatabase();
  try {
    const { env } = environment(sqlite);
    env.ADMIN_ACCESS_REQUIRED = "true";
    env.ADMIN_ALLOWED_EMAILS = "operator@example.test";
    const ctx = { access: { async getIdentity() { return { email: "operator@example.test" }; } } };
    const batchSQL = [];
    let admissionReads = 0;
    const originalPrepare = env.DB.prepare.bind(env.DB);
    env.DB.prepare = (sql) => {
      const statement = originalPrepare(sql);
      return {
        ...statement,
        async first() {
          if (sql.startsWith("SELECT paused, changed_at, changed_by")) admissionReads += 1;
          return statement.first();
        },
      };
    };
    const originalBatch = env.DB.batch.bind(env.DB);
    env.DB.batch = async (statements) => {
      batchSQL.push(statements.map((statement) => statement.sql));
      return originalBatch(statements);
    };
    const changed = await handleAdminRequest(await request("/admin/api/capture-admission", {
      method: "PATCH", body: { paused: true },
    }), env, ctx);
    assert.equal(changed.status, 200, await changed.clone().text());
    assert.match(batchSQL[0].at(-1), /^SELECT paused, changed_at, changed_by/);
    assert.equal(admissionReads, 1, "only the preflight is a standalone read; returned state comes from the same D1 batch");

    const ambiguousEnv = { ...env, DB: { ...env.DB, async batch(statements) {
      await originalBatch(statements);
      throw new Error("transient transport detail must not reach client");
    } } };
    const ambiguous = await handleAdminRequest(await request("/admin/api/capture-admission", {
      method: "PATCH", body: { paused: false },
    }), ambiguousEnv, ctx);
    assert.equal(ambiguous.status, 503);
    const ambiguousBody = await ambiguous.json();
    assert.deepEqual(ambiguousBody, {
      error: "capture_admission_update_indeterminate",
      message: "The change outcome is unknown. Read the current state before retrying this PATCH.",
    });
    assert.doesNotMatch(JSON.stringify(ambiguousBody), /transient transport detail/);
    const current = await handleAdminRequest(await request("/admin/api/capture-admission"), env, ctx);
    assert.equal((await current.json()).paused, false, "a caller can resolve the ambiguous outcome with GET without replaying PATCH");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM audit_events WHERE event_type = 'capture.admission_resumed'").get().count, 1);
    assert.equal(new CaptureAdmissionUpdateIndeterminateError().name, "CaptureAdmissionUpdateIndeterminateError");
  } finally {
    sqlite.close();
  }
});

test("playlist-triggered initial capture dispatch respects the durable admission hold", async () => {
  const sqlite = await freshDatabase();
  try {
    const { env, messages } = environment(sqlite);
    const site = await registerCaptureSite(env, "https://example.com/held-playlist", 900);
    assert.equal(site.response.status, 200);
    sqlite.prepare("UPDATE capture_admission_control SET paused = 1 WHERE singleton = 1").run();
    const playlist = await handleAdminRequest(await request("/admin/api/playlists", {
      method: "POST",
      body: { id: "held-operations", rotation_interval: "90s", assets: [], captures: [{ capture_id: site.body.capture_id }] },
    }), env);
    assert.equal(playlist.status, 201, await playlist.clone().text());
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM capture_jobs").get().count, 0,
      "saving the playlist does not admit its initial capture while the hold is active");
    assert.equal(messages.length, 0, "playlist dispatch does not publish a new Queue message");
  } finally {
    sqlite.close();
  }
});

test("scheduled recovery restages expired capture leases and dispatches the same job to the capture queue", async () => {
  const sqlite = await freshDatabase();
  try {
    let captureCalls = 0;
    const { env, messages } = environment(sqlite, {
      async quickAction() {
        captureCalls += 1;
        return new Response(screenshot, { headers: { "Content-Type": "image/png" } });
      },
    });
    const created = await createCapturePlaylist(env);
    const original = messages.shift();
    const now = Date.now();
    sqlite.prepare(
      "UPDATE capture_jobs SET status = 'running', attempts = 3, retry_cycle_attempts = 3, started_at = ?, lease_until = ? WHERE job_id = ?",
    ).run(now - 240_000, now - 1, original.job_id);
    const scheduledDueAt = sqlite.prepare("SELECT next_due_at FROM capture_targets WHERE capture_id = ?")
      .get(created.body.captures[0].capture_id).next_due_at;

    await scheduledHandler({ scheduledTime: now }, env);

    const staged = sqlite.prepare(
      "SELECT status, attempts, retry_cycle_attempts, recovery_attempts, retry_after_at, lease_until FROM capture_jobs WHERE job_id = ?",
    ).get(original.job_id);
    assert.deepEqual({ ...staged }, {
      status: "queued", attempts: 3, retry_cycle_attempts: 0, recovery_attempts: 1,
      retry_after_at: now + 60_000, lease_until: null,
    });
    assert.equal(messages.length, 0, "a recovery backoff is durable before queue publication");
    assert.equal(sqlite.prepare("SELECT next_due_at FROM capture_targets WHERE capture_id = ?")
      .get(created.body.captures[0].capture_id).next_due_at, scheduledDueAt);

    await scheduledHandler({ scheduledTime: now + 60_000 }, env);

    assert.deepEqual(messages, [{ job_id: original.job_id }], "recovery returns the original job to the sole capture queue");
    assert.equal(sqlite.prepare("SELECT retry_after_at FROM capture_jobs WHERE job_id = ?").get(original.job_id).retry_after_at, null);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM capture_jobs WHERE capture_id = ? AND status IN ('queued', 'running')")
      .get(created.body.captures[0].capture_id).count, 1);

    let acked = false;
    await queueHandler({ queue: "ribbonfish-captures", messages: [{ body: messages.shift(), ack() { acked = true; }, retry() { throw new Error("unexpected retry"); } }] }, env);
    assert.equal(acked, true);
    assert.equal(captureCalls, 1, "only delivery on the main capture queue executes the capture");
    assert.equal(sqlite.prepare("SELECT status FROM capture_jobs WHERE job_id = ?").get(original.job_id).status, "succeeded");
    assert.equal(sqlite.prepare("SELECT last_error FROM capture_targets WHERE capture_id = ?")
      .get(created.body.captures[0].capture_id).last_error, null);
  } finally {
    sqlite.close();
  }
});

test("scheduled dispatch republishes an orphaned queued job without a retry timestamp", async () => {
  const sqlite = await freshDatabase();
  try {
    const { env, messages } = environment(sqlite);
    const created = await createCapturePlaylist(env);
    const orphaned = messages.shift();
    const captureID = created.body.captures[0].capture_id;
    sqlite.prepare("UPDATE capture_jobs SET queue_dispatch_after_at = NULL WHERE job_id = ?").run(orphaned.job_id);

    assert.deepEqual({ ...sqlite.prepare(
      "SELECT status, attempts, retry_after_at FROM capture_jobs WHERE job_id = ?",
    ).get(orphaned.job_id) }, { status: "queued", attempts: 0, retry_after_at: null });

    const dispatch = await scheduledHandler({ scheduledTime: Date.now() }, env);

    assert.equal(dispatch.dispatched_capture_jobs, 1);
    assert.deepEqual(messages, [{ job_id: orphaned.job_id }], "the same durable job is republished");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM capture_jobs WHERE capture_id = ? AND status IN ('queued', 'running')")
      .get(captureID).count, 1, "recovery does not create another job for the target");
  } finally {
    sqlite.close();
  }
});

test("scheduled dispatch republishes unclaimed queue messages after the delivery grace period", async () => {
  const sqlite = await freshDatabase();
  try {
    const { env, messages } = environment(sqlite);
    await createCapturePlaylist(env);
    const original = messages.shift();
    const firstRepublishAt = sqlite.prepare("SELECT queue_dispatch_after_at FROM capture_jobs WHERE job_id = ?")
      .get(original.job_id).queue_dispatch_after_at;

    const beforeGrace = await scheduledHandler({ scheduledTime: firstRepublishAt - 1 }, env);
    assert.equal(beforeGrace.dispatched_capture_jobs, 0);
    assert.equal(messages.length, 0, "a healthy queue has five minutes to claim the message");

    const afterGrace = await scheduledHandler({ scheduledTime: firstRepublishAt }, env);
    assert.equal(afterGrace.dispatched_capture_jobs, 1);
    assert.deepEqual(messages, [{ job_id: original.job_id }], "a stale delivery reuses the original job ID");

    const leaseNow = firstRepublishAt + 1;
    sqlite.prepare("UPDATE capture_jobs SET queue_dispatch_after_at = ?, queue_dispatch_lease_until = ? WHERE job_id = ?")
      .run(leaseNow - 1, leaseNow + 30_000, original.job_id);
    const leased = await scheduledHandler({ scheduledTime: leaseNow }, env);
    assert.equal(leased.dispatched_capture_jobs, 0);
    assert.equal(messages.length, 1, "an active publisher lease prevents concurrent sends");

    const expiredLease = await scheduledHandler({ scheduledTime: leaseNow + 30_001 }, env);
    assert.equal(expiredLease.dispatched_capture_jobs, 1);
    assert.deepEqual(messages, [{ job_id: original.job_id }, { job_id: original.job_id }]);
  } finally {
    sqlite.close();
  }
});

test("a D1 publish checkpoint failure is logged separately from a queue send failure", async () => {
  const sqlite = await freshDatabase();
  try {
    const { env, messages } = environment(sqlite);
    await createCapturePlaylist(env);
    const original = messages.shift();
    const now = Date.now() + 1;
    sqlite.prepare("UPDATE capture_jobs SET queue_dispatch_after_at = NULL WHERE job_id = ?").run(original.job_id);

    const database = env.DB;
    env.DB = {
      prepare(sql) {
        if (sql.startsWith("UPDATE capture_jobs SET retry_after_at = NULL, queue_dispatch_after_at = ?")) {
          return { bind() { return { async run() { throw new Error("D1 checkpoint unavailable"); } }; } };
        }
        return database.prepare(sql);
      },
      batch(statements) { return database.batch(statements); },
    };
    const errors = [];
    const originalConsoleError = console.error;
    console.error = (line) => errors.push(JSON.parse(line));
    let dispatch;
    try {
      dispatch = await dispatchCaptureOutbox(env, now);
    } finally {
      console.error = originalConsoleError;
    }

    assert.equal(dispatch.enqueued, 1, "the queue send succeeded even though its D1 checkpoint failed");
    assert.deepEqual(messages, [{ job_id: original.job_id }]);
    assert.deepEqual(errors.map((entry) => entry.event), ["capture_queue_checkpoint_failed"]);
    assert.deepEqual({ ...sqlite.prepare(
      "SELECT status, queue_dispatch_after_at, queue_dispatch_lease_until FROM capture_jobs WHERE job_id = ?",
    ).get(original.job_id) }, {
      status: "queued", queue_dispatch_after_at: null, queue_dispatch_lease_until: now + 30_000,
    }, "the persisted lease prevents another send until it expires");
  } finally {
    sqlite.close();
  }
});

test("dead-letter messages stage bounded recovery and never execute captures", async () => {
  const sqlite = await freshDatabase();
  try {
    const { env, messages } = environment(sqlite);
    const created = await createCapturePlaylist(env);
    const original = messages.shift();
    const now = Date.now();
    sqlite.prepare("UPDATE capture_admission_control SET paused = 1 WHERE singleton = 1").run();
    sqlite.prepare(
      "UPDATE capture_jobs SET status = 'queued', attempts = 3, retry_cycle_attempts = 3, lease_until = NULL WHERE job_id = ?",
    ).run(original.job_id);
    let acked = false;
    let retried = false;

    await queueHandler({
      queue: "ribbonfish-capture-dead-letter",
      messages: [{ body: original, ack() { acked = true; }, retry() { retried = true; } }],
    }, env);

    assert.equal(acked, true);
    assert.equal(retried, false);
    assert.equal(messages.length, 0, "dead-letter handling stages work instead of running or directly publishing it");
    const retryAt = sqlite.prepare("SELECT retry_after_at FROM capture_jobs WHERE job_id = ?").get(original.job_id).retry_after_at;
    assert.deepEqual({ ...sqlite.prepare(
      "SELECT status, attempts, retry_cycle_attempts, recovery_attempts, retry_after_at FROM capture_jobs WHERE job_id = ?",
    ).get(original.job_id) }, {
      status: "queued", attempts: 3, retry_cycle_attempts: 0, recovery_attempts: 1, retry_after_at: retryAt,
    });
    assert.ok(retryAt >= now + 60_000 && retryAt <= now + 61_000);

    const scheduled = await scheduledHandler({ scheduledTime: retryAt }, env);
    assert.deepEqual(messages, [{ job_id: original.job_id }]);
    assert.equal(scheduled.dispatched_capture_jobs, 1, "the D1 outbox drains an already accepted retry while admission is held");
    assert.equal(scheduled.reason, "capture_admission_paused", "new scheduled admission remains blocked during the drain");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM capture_jobs").get().count, 1,
      "dead-letter recovery reuses its durable job instead of admitting another one");
  } finally {
    sqlite.close();
  }
});

test("a dead-lettered duplicate preserves its pending retry and the D1 outbox republishes it when due", async () => {
  const sqlite = await freshDatabase();
  try {
    const { env, messages } = environment(sqlite);
    await createCapturePlaylist(env);
    const original = messages.shift();
    const now = Date.now();
    const retryAt = now + 60_000;
    sqlite.prepare(
      "UPDATE capture_jobs SET status = 'queued', retry_after_at = ?, queue_dispatch_after_at = NULL, " +
      "queue_dispatch_lease_until = NULL, recovery_attempts = 0 WHERE job_id = ?",
    ).run(retryAt, original.job_id);
    let acked = false;

    await queueHandler({
      queue: "ribbonfish-capture-dead-letter",
      messages: [{ body: original, ack() { acked = true; }, retry() { throw new Error("unexpected retry"); } }],
    }, env);

    assert.equal(acked, true);
    assert.deepEqual({ ...sqlite.prepare(
      "SELECT status, retry_after_at, recovery_attempts FROM capture_jobs WHERE job_id = ?",
    ).get(original.job_id) }, { status: "queued", retry_after_at: retryAt, recovery_attempts: 0 });

    const dispatch = await scheduledHandler({ scheduledTime: retryAt }, env);

    assert.equal(dispatch.dispatched_capture_jobs, 1);
    assert.deepEqual(messages, [{ job_id: original.job_id }], "the scheduled outbox recovers the same job when its retry is due");
    assert.equal(sqlite.prepare("SELECT retry_after_at FROM capture_jobs WHERE job_id = ?").get(original.job_id).retry_after_at, null);
  } finally {
    sqlite.close();
  }
});

test("a failed recovery publish remains due and is retried on a later scheduled tick", async () => {
  const sqlite = await freshDatabase();
  try {
    const { env, messages } = environment(sqlite);
    const created = await createCapturePlaylist(env);
    const original = messages.shift();
    const now = Date.now();
    const retryAt = now + 60_000;
    sqlite.prepare(
      "UPDATE capture_jobs SET status = 'queued', retry_cycle_attempts = 0, recovery_attempts = 1, retry_after_at = ?, " +
      "queue_dispatch_after_at = NULL, queue_dispatch_lease_until = NULL WHERE job_id = ?",
    ).run(retryAt, original.job_id);
    env.CAPTURE_QUEUE = { async send() { throw new Error("queue unavailable"); } };

    await scheduledHandler({ scheduledTime: retryAt }, env);

    assert.equal(messages.length, 0);
    assert.equal(sqlite.prepare("SELECT retry_after_at FROM capture_jobs WHERE job_id = ?").get(original.job_id).retry_after_at, retryAt,
      "the D1 outbox remains due when queue publication fails");
    assert.equal(sqlite.prepare("SELECT queue_dispatch_after_at FROM capture_jobs WHERE job_id = ?")
      .get(original.job_id).queue_dispatch_after_at, retryAt + 60_000, "queue failure backoff is durable in D1");

    env.CAPTURE_QUEUE = { async send(body) { messages.push(body); } };
    await scheduledHandler({ scheduledTime: retryAt + 60_000 }, env);

    assert.deepEqual(messages, [{ job_id: original.job_id }]);
    assert.equal(sqlite.prepare("SELECT retry_after_at FROM capture_jobs WHERE job_id = ?").get(original.job_id).retry_after_at, null);
  } finally {
    sqlite.close();
  }
});

test("expired jobs stop recovering after the configured bounded recovery cycles", async () => {
  const sqlite = await freshDatabase();
  try {
    const { env, messages } = environment(sqlite);
    const created = await createCapturePlaylist(env);
    const original = messages.shift();
    const now = Date.now();
    const captureID = created.body.captures[0].capture_id;
    sqlite.prepare(
      "UPDATE capture_jobs SET status = 'running', attempts = 9, retry_cycle_attempts = 3, recovery_attempts = 3, started_at = ?, lease_until = ? WHERE job_id = ?",
    ).run(now - 240_000, now - 1, original.job_id);

    await scheduledHandler({ scheduledTime: now }, env);

    assert.equal(sqlite.prepare("SELECT status FROM capture_jobs WHERE job_id = ?").get(original.job_id).status, "failed");
    const target = sqlite.prepare("SELECT last_error, failure_count, next_due_at FROM capture_targets WHERE capture_id = ?").get(captureID);
    assert.match(target.last_error, /recovery limit/i);
    assert.equal(target.failure_count, 1);
    assert.ok(target.next_due_at > now, "the normal schedule remains available after this job exhausts recovery");
  } finally {
    sqlite.close();
  }
});

test("capture interval API updates a stored target, next due time, and audit record", async () => {
  const sqlite = await freshDatabase();
  try {
    const { env } = environment(sqlite);
    const created = await createCapturePlaylist(env);
    const captureID = created.body.captures[0].capture_id;
    sqlite.prepare("UPDATE capture_targets SET last_success_at = ? WHERE capture_id = ?").run(Date.now() - 1000, captureID);
    const response = await handleAdminRequest(await request(`/admin/api/captures/${captureID}`, {
      method: "PATCH", body: { capture_interval_seconds: 21600 },
    }), env);
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(await response.json(), { capture_id: captureID, capture_interval_seconds: 21600 });
    const target = sqlite.prepare("SELECT capture_interval_seconds, next_due_at FROM capture_targets WHERE capture_id = ?")
      .get(captureID);
    assert.equal(target.capture_interval_seconds, 21600);
    assert.ok(target.next_due_at >= Date.now() + 21_590_000);
    const event = sqlite.prepare("SELECT event_type, metadata_json FROM audit_events WHERE subject_id = ? ORDER BY occurred_at DESC, rowid DESC LIMIT 1")
      .get(captureID);
    assert.equal(event.event_type, "capture.interval_updated");
    assert.deepEqual(JSON.parse(event.metadata_json), { capture_interval_seconds: 21600 });
  } finally {
    sqlite.close();
  }
});

test("a skip approval for a stale due time cannot suppress a screenshot", async () => {
  const sqlite = await freshDatabase();
  try {
    const { env, messages } = environment(sqlite);
    const created = await createCapturePlaylist(env);
    const captureID = created.body.captures[0].capture_id;
    sqlite.prepare("UPDATE capture_jobs SET status = 'succeeded' WHERE capture_id = ?").run(captureID);
    messages.length = 0;
    const dueAt = Date.now() + 5_000;
    sqlite.prepare("UPDATE capture_targets SET current_sha256 = ?, current_size = 1, last_success_at = ?, next_due_at = ? WHERE capture_id = ?")
      .run("a".repeat(64), Date.now(), dueAt, captureID);
    env.ASSETS.put(`assets/${"a".repeat(64)}`, new Uint8Array([1]));
    const unconfirmed = await handleAdminRequest(await request(`/admin/api/captures/${captureID}/skip-once`, {
      method: "POST", body: { due_at: dueAt },
    }), env);
    assert.equal(unconfirmed.status, 409, "unstable or insufficient screenshot history cannot be approved");
    sqlite.prepare("INSERT INTO capture_skip_approvals (capture_id, due_at, expires_at, actor_id, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(captureID, dueAt - 1, dueAt + 60_000, "admin@example.com", Date.now());
    sqlite.prepare("INSERT OR IGNORE INTO active_playlist (singleton, playlist_id, revision) VALUES (1, 'operations', ?)")
      .run(created.body.revision);

    await dispatchDueCaptures(env, dueAt + 1);
    assert.equal(messages.length, 1, "mismatched due-time approval falls through to normal capture");
  } finally {
    sqlite.close();
  }
});

async function createCapturePlaylist(env, url = "https://example.com/status", ctx, captureInterval = 900) {
  const siteResult = await registerCaptureSite(env, url, captureInterval, ctx);
  if (!siteResult.response.ok) return siteResult;
  const response = await handleAdminRequest(await request("/admin/api/playlists", {
    method: "POST",
    body: {
      id: "operations",
      rotation_interval: "90s",
      assets: [],
      captures: [{ capture_id: siteResult.body.capture_id }],
    },
  }), env, ctx);
  return { response, body: await response.json() };
}

async function registerCaptureSite(env, url, captureInterval = 900, ctx) {
  const response = await handleAdminRequest(await request("/admin/api/capture-sites", {
    method: "POST",
    body: { url, viewport: { width: 1280, height: 720 } },
  }), env, ctx);
  const site = await response.json();
  if (!response.ok) return { response, body: site };
  const review = await handleAdminRequest(await request(`/admin/api/captures/${site.capture_id}`, {
    method: "PATCH", body: { capture_interval_seconds: captureInterval ?? 86400 },
  }), env, ctx);
  return { response: review, body: await review.json() };
}

test("reviewed sites do not schedule captures until a playlist uses them", async () => {
  const sqlite = await freshDatabase();
  try {
    const { env, messages } = environment(sqlite);
    const site = await registerCaptureSite(env, "https://example.com/library-only", 900);
    assert.equal(site.response.status, 200);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM capture_jobs").get().count, 0);
    const result = await scheduledHandler({ scheduledTime: Date.now() }, env);
    assert.equal(result.enqueued, 0);
    assert.equal(messages.length, 0);
  } finally {
    sqlite.close();
  }
});

test("scheduled Worker event waits for a due capture to enter the queue", async () => {
  const sqlite = await freshDatabase();
  let releaseQueue;
  const dispatchGate = new Promise((resolve) => { releaseQueue = resolve; });
  let signalQueueStarted;
  const queueStarted = new Promise((resolve) => { signalQueueStarted = resolve; });
  try {
    const { env, messages } = environment(sqlite);
    const created = await createCapturePlaylist(env);
    const captureID = created.body.captures[0].capture_id;
    await handleAdminRequest(await request("/admin/api/active-playlist", {
      method: "PUT", body: { playlist_id: "operations", revision: created.body.revision },
    }), env);
    messages.length = 0;
    sqlite.prepare("UPDATE capture_jobs SET status = 'succeeded', finished_at = ? WHERE capture_id = ?")
      .run(Date.now(), captureID);
    sqlite.prepare("UPDATE capture_targets SET next_due_at = ? WHERE capture_id = ?")
      .run(Date.now() - 1, captureID);
    env.CAPTURE_QUEUE = { async send(body) {
      signalQueueStarted();
      await dispatchGate;
      messages.push(body);
    } };

    const scheduledTask = worker.scheduled({ scheduledTime: Date.now() }, env);
    await queueStarted;
    assert.equal(typeof scheduledTask?.then, "function", "the scheduled entry point must return its work promise");
    let scheduledTaskSettled = false;
    scheduledTask.then(() => { scheduledTaskSettled = true; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(scheduledTaskSettled, false, "scheduled work must remain pending until queue dispatch completes");

    releaseQueue();
    await scheduledTask;
    assert.equal(messages.length, 1);
    assert.equal(sqlite.prepare("SELECT status FROM capture_jobs WHERE capture_id = ? ORDER BY created_at DESC LIMIT 1")
      .get(captureID).status, "queued");
  } finally {
    releaseQueue?.();
    await new Promise((resolve) => setImmediate(resolve));
    sqlite.close();
  }
});

test("capture site registration returns 201 only for a new site", async () => {
  const sqlite = await freshDatabase();
  try {
    const { env } = environment(sqlite);
    const body = { url: "https://example.com/pending", viewport: { width: 1280, height: 720 } };
    const first = await handleAdminRequest(await request("/admin/api/capture-sites", { method: "POST", body }), env);
    const firstSite = await first.json();
    assert.equal(first.status, 201);
    assert.equal(firstSite.schedule_reviewed, false);

    const duplicate = await handleAdminRequest(await request("/admin/api/capture-sites", { method: "POST", body }), env);
    const duplicateSite = await duplicate.json();
    assert.equal(duplicate.status, 200);
    assert.equal(duplicateSite.capture_id, firstSite.capture_id);
    assert.equal(duplicateSite.schedule_reviewed, false);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM capture_targets").get().count, 1);
  } finally {
    sqlite.close();
  }
});

test("capture readiness selectors are optional, bounded, audited and used for later screenshots", async () => {
  const sqlite = await freshDatabase();
  try {
    const calls = [];
    const { env, messages } = environment(sqlite, {
      async quickAction(action, options) {
        calls.push({ action, options });
        return new Response(screenshot, {
          headers: { "Content-Type": "image/png", "X-Browser-Ms-Used": "1234" },
        });
      },
    });
    const created = await handleAdminRequest(await request("/admin/api/capture-sites", {
      method: "POST", body: { url: "https://example.com/ready", viewport: { width: 1280, height: 720 } },
    }), env);
    const site = await created.json();
    const originalDueAt = sqlite.prepare("SELECT next_due_at FROM capture_targets WHERE capture_id = ?")
      .get(site.capture_id).next_due_at;
    const configured = await handleAdminRequest(await request(`/admin/api/captures/${site.capture_id}/readiness`, {
      method: "PATCH", body: { wait_for_selector: " main .ready " },
    }), env);
    assert.equal(configured.status, 200, await configured.clone().text());
    assert.deepEqual(await configured.json(), { capture_id: site.capture_id, wait_for_selector: "main .ready" });
    assert.equal(messages.length, 0, "readiness configuration does not enqueue captures");

    const invalid = await handleAdminRequest(await request(`/admin/api/captures/${site.capture_id}/readiness`, {
      method: "PATCH", body: { wait_for_selector: "x".repeat(257) },
    }), env);
    assert.equal(invalid.status, 400);
    assert.equal(sqlite.prepare("SELECT wait_for_selector FROM capture_targets WHERE capture_id = ?")
      .get(site.capture_id).wait_for_selector, "main .ready");
    assert.equal(sqlite.prepare("SELECT next_due_at FROM capture_targets WHERE capture_id = ?")
      .get(site.capture_id).next_due_at, originalDueAt, "readiness configuration leaves the scheduled due time unchanged");

    const capture = await enqueueCapture(site.capture_id, env);
    const message = { body: { job_id: capture.job_id }, ack() {}, retry() { throw new Error("unexpected retry"); } };
    await queueHandler({ messages: [message] }, env);
    assert.deepEqual(calls[0].options.waitForSelector, { selector: "main .ready" });

    const overview = await handleAdminRequest(await request("/admin/api/overview"), env);
    assert.equal((await overview.json()).capture_targets[0].wait_for_selector, "main .ready");
    const audit = sqlite.prepare("SELECT event_type, metadata_json FROM audit_events WHERE subject_id = ? ORDER BY rowid DESC LIMIT 1")
      .get(site.capture_id);
    assert.equal(audit.event_type, "capture.readiness_updated");
    assert.deepEqual(JSON.parse(audit.metadata_json), { wait_for_selector: "main .ready" });
  } finally {
    sqlite.close();
  }
});

function addDevice(sqlite) {
  const token = "device-token-for-capture-workflow-test";
  const tokenHash = createHash("sha256").update(token).digest("hex");
  sqlite.prepare("INSERT INTO devices (device_id, token_hash, enabled, created_at) VALUES (?, ?, 1, ?)")
    .run("pi-office", tokenHash, Date.now());
  return token;
}

test("saving a staged webpage queues its first capture and activation serves the captured image", async () => {
  const sqlite = await freshDatabase();
  try {
    const { env, messages } = environment(sqlite, {
      async quickAction() {
        return new Response(screenshot, {
          headers: { "Content-Type": "image/png", "X-Browser-Ms-Used": "1234" },
        });
      },
    });
    const created = await createCapturePlaylist(env, undefined, undefined, null);
    assert.equal(created.response.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.capture_count, 1);
    assert.equal(sqlite.prepare("SELECT capture_interval_seconds FROM capture_targets").get().capture_interval_seconds, 86400);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM playlist_capture_items").get().count, 1);
    assert.deepEqual(sqlite.prepare("SELECT event_type FROM audit_events ORDER BY occurred_at, rowid").all().map((row) => row.event_type), [
      "capture.site_created", "capture.schedule_reviewed", "playlist.revision_created",
    ]);
    assert.equal(messages.length, 1, "saving a playlist should queue the initial capture before activation");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM active_playlist").get().count, 0);

    const message = {
      body: messages[0],
      acked: false,
      ack() { this.acked = true; },
      retry() { throw new Error("unexpected retry"); },
    };
    await queueHandler({ messages: [message] }, env);
    assert.equal(message.acked, true);
    assert.equal(sqlite.prepare("SELECT status FROM capture_jobs").get().status, "succeeded");
    assert.equal(sqlite.prepare("SELECT result_kind, validator_outcome FROM capture_jobs").get().result_kind, "screenshot");
    assert.equal(sqlite.prepare("SELECT validator_outcome FROM capture_jobs").get().validator_outcome, "no_stored_validator");
    assert.deepEqual({ ...sqlite.prepare("SELECT browser_ms_total, browser_ms_response_header, browser_ms_reserve FROM capture_jobs").get() }, {
      browser_ms_total: 1234, browser_ms_response_header: 1234, browser_ms_reserve: 0,
    });
    assert.deepEqual({ ...sqlite.prepare("SELECT browser_ms, browser_ms_source FROM capture_history").get() }, {
      browser_ms: 1234, browser_ms_source: "response_header",
    });

    const target = sqlite.prepare("SELECT current_sha256, next_due_at FROM capture_targets").get();
    const expected = createHash("sha256").update(screenshot).digest("hex");
    assert.equal(target.current_sha256, expected);

    await scheduledHandler({ scheduledTime: target.next_due_at + 1 }, env);
    assert.equal(messages.length, 1, "a staged target should not keep recurring after its first successful prewarm");

    const activation = await handleAdminRequest(await request("/admin/api/active-playlist", {
      method: "PUT",
      body: { playlist_id: "operations", revision: created.body.revision },
    }), env);
    assert.equal(activation.status, 200);

    const token = addDevice(sqlite);
    const response = await fetchHandler(new Request("https://worker.test/v2/playlist", {
      headers: { "X-Ribbonfish-Device-ID": "pi-office", Authorization: `Bearer ${token}` },
    }), env);
    assert.equal(response.status, 200);
    const playlist = await response.json();
    assert.equal(playlist.assets.length, 1);
    assert.equal(playlist.assets[0].sha256, expected);

    await scheduledHandler({ scheduledTime: target.next_due_at + 1 }, env);
    assert.equal(messages.length, 2, "an activated target should resume its normal recurring captures");
  } finally {
    sqlite.close();
  }
});

test("API dashboard captures bypass Browser Run budgets and reuse the shared playlist asset path", async () => {
  const sqlite = await freshDatabase();
  const summary = JSON.parse(await readFile(new URL("./api-dashboard/fixtures/statuspage-summary.json", import.meta.url), "utf8"));
  const original = globalThis.fetch;
  let failApi = false;
  try {
    const captureTime = Date.now();
    let browserCalls = 0;
    let puts = 0;
    globalThis.fetch = async () => failApi
      ? new Response("unavailable", { status: 503, headers: { "Content-Type": "application/json" } })
      : new Response(JSON.stringify(summary), { headers: { "Content-Type": "application/json" } });
    const { env, messages, objects } = environment(sqlite, { async quickAction() { browserCalls++; throw new Error("browser must not run"); } });
    env.API_STATUS_ALLOWED_HOSTS = "status.example.org";
    env.DAILY_BROWSER_BUDGET_MS = "1";
    let standaloneApiStatusWrites = 0;
    const originalPrepare = env.DB.prepare.bind(env.DB);
    env.DB.prepare = (sql) => {
      const statement = originalPrepare(sql);
      if (sql !== "UPDATE capture_targets SET api_status_json = ? WHERE capture_id = ?") return statement;
      return {
        bind(...values) {
          const bound = statement.bind(...values);
          return {
            ...bound,
            async run() {
              standaloneApiStatusWrites++;
              return bound.run();
            },
          };
        },
      };
    };
    const originalPut = env.ASSETS.put;
    env.ASSETS.put = async (...args) => { puts++; return originalPut(...args); };
    const createdResponse = await handleAdminRequest(await request("/admin/api/api-dashboards", {
      method: "POST", body: { name: "Sample operations", capture_interval_seconds: 300, width: 1920, height: 1080,
        sources: [{ id: "source-one", provider: "atlassian-statuspage", display_name: "Sample services", enabled: true, hostname: "status.example.org" }] },
    }), env);
    assert.equal(createdResponse.status, 201, await createdResponse.clone().text());
    const dashboard = await createdResponse.json();
    const first = await enqueueCapture(dashboard.capture_id, env, { now: captureTime });
    const message = { body: { job_id: first.job_id }, ack() {}, retry() { throw new Error("unexpected retry"); } };
    await handleCaptureQueue({ messages: [message] }, env, captureTime);
    assert.equal(sqlite.prepare("SELECT status, error FROM capture_jobs WHERE job_id = ?").get(first.job_id).status, "succeeded", sqlite.prepare("SELECT error FROM capture_jobs WHERE job_id = ?").get(first.job_id).error);
    assert.equal(sqlite.prepare("SELECT status FROM capture_jobs WHERE job_id = ?").get(first.job_id).status, "succeeded");
    assert.equal(sqlite.prepare("SELECT result_kind FROM capture_jobs WHERE job_id = ?").get(first.job_id).result_kind, "screenshot");
    assert.equal(sqlite.prepare("SELECT api_fetch_ms > 0 AS fetched, api_render_ms > 0 AS rendered, api_asset_reused FROM capture_jobs WHERE job_id = ?").get(first.job_id).fetched, 1);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM capture_usage").get().count, 0);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM capture_duration_samples").get().count, 0);
    assert.equal(sqlite.prepare("SELECT SUM(browser_ms) AS total FROM capture_history").get().total, 0);
    assert.equal(browserCalls, 0);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM capture_decisions WHERE capture_id = ?").get(dashboard.capture_id).count, 0);
    const current = sqlite.prepare("SELECT current_sha256, current_size, api_status_json FROM capture_targets WHERE capture_id = ?").get(dashboard.capture_id);
    assert.ok(objects.has(`assets/${current.current_sha256}`));
    assert.equal(JSON.parse(current.api_status_json)[0].freshness, "fresh");
    assert.equal(standaloneApiStatusWrites, 0, "API status cache writes are batched with capture finalization");
    const firstPutCount = puts;

    const second = await enqueueCapture(dashboard.capture_id, env, { now: captureTime });
    await handleCaptureQueue({ messages: [{ body: { job_id: second.job_id }, ack() {}, retry() { throw new Error("unexpected retry"); } }] }, env, captureTime);
    assert.equal(sqlite.prepare("SELECT api_asset_reused FROM capture_jobs WHERE job_id = ?").get(second.job_id).api_asset_reused, 1);
    assert.equal(sqlite.prepare("SELECT api_render_ms FROM capture_jobs WHERE job_id = ?").get(second.job_id).api_render_ms, 0, "unchanged visible status skips rasterization");
    assert.equal(puts, firstPutCount, "unchanged dashboard content reuses its current R2 asset");

    const dashboardList = await handleAdminRequest(await request("/admin/api/api-dashboards"), env);
    const listed = await dashboardList.json();
    assert.equal(listed[0].capture_id, dashboard.capture_id);
    assert.equal(listed[0].sources[0].freshness, "fresh");
    assert.equal(listed[0].configuration.sources[0].poll_interval_seconds, 60);
    assert.deepEqual({
      samples: listed[0].recent_metrics.sample_count,
      successes: listed[0].recent_metrics.successes,
      failures: listed[0].recent_metrics.failures,
      requests: listed[0].recent_metrics.upstream_requests,
      cacheHits: listed[0].recent_metrics.worker_cache_hits,
      contentHashMatches: listed[0].recent_metrics.content_hash_matches,
      renders: listed[0].recent_metrics.render_operations,
      hostStats: listed[0].recent_metrics.host_request_stats.map((host) => ({
        host: host.host, sample_count: host.sample_count, requests: host.requestCount,
        cacheHits: host.cacheHitCount, peakConcurrency: host.peakConcurrency,
      })),
    }, { samples: 2, successes: 2, failures: 0, requests: 1, cacheHits: 1, contentHashMatches: 1, renders: 1,
      hostStats: [{ host: "status.example.org", sample_count: 2, requests: 1, cacheHits: 1, peakConcurrency: 1 }] });
    const successfulJobMetrics = { ...sqlite.prepare("SELECT api_total_ms > 0 AS total_measured, api_request_count, api_cache_hit_count, api_host_request_stats_json, api_response_bytes > 0 AS bytes_measured, api_source_count, api_outcome FROM capture_jobs WHERE capture_id = ? AND status = 'succeeded' ORDER BY created_at DESC LIMIT 1").get(dashboard.capture_id) };
    assert.deepEqual(successfulJobMetrics, { total_measured: 1, api_request_count: 0, api_cache_hit_count: 1,
      api_host_request_stats_json: '[{"host":"status.example.org","requestCount":0,"cacheHitCount":1,"queuedRequestCount":0,"cooldownSkippedRequestCount":0,"queueWaitMs":0,"peakConcurrency":0}]',
      bytes_measured: 0, api_source_count: 1, api_outcome: "complete" });
    const updated = await handleAdminRequest(await request(`/admin/api/api-dashboards/${dashboard.capture_id}`, {
      method: "PATCH", body: { capture_interval_seconds: 60 },
    }), env);
    assert.equal(updated.status, 200);
    assert.equal(sqlite.prepare("SELECT capture_interval_seconds FROM capture_targets WHERE capture_id = ?").get(dashboard.capture_id).capture_interval_seconds, 60);

    sqlite.prepare("INSERT INTO playlists (playlist_id, revision, rotation_interval, created_at) VALUES ('api-playlist', 'revision-1', '90s', 1)").run();
    sqlite.prepare("INSERT INTO playlist_capture_items (playlist_id, revision, position, capture_id) VALUES ('api-playlist', 'revision-1', 0, ?)").run(dashboard.capture_id);
    sqlite.prepare("INSERT INTO active_playlist (singleton, playlist_id, revision) VALUES (1, 'api-playlist', 'revision-1')").run();
    const deviceToken = addDevice(sqlite);
    const playlistResponse = await fetchHandler(new Request("https://worker.test/v2/playlist", {
      headers: { "X-Ribbonfish-Device-ID": "pi-office", Authorization: `Bearer ${deviceToken}` },
    }), env);
    assert.equal(playlistResponse.status, 200);
    const playlist = await playlistResponse.json();
    assert.equal(playlist.assets[0].sha256, current.current_sha256);

    failApi = true;
    const failed = await enqueueCapture(dashboard.capture_id, env, { now: captureTime + 60_000 });
    let failureAcked = false;
    await handleCaptureQueue({ messages: [{ body: { job_id: failed.job_id }, ack() { failureAcked = true; }, retry() { throw new Error("retries are staged in D1"); } }] }, env, captureTime + 60_000);
    assert.equal(failureAcked, true);
    assert.equal(sqlite.prepare("SELECT status FROM capture_jobs WHERE job_id = ?").get(failed.job_id).status, "succeeded");
    assert.equal(sqlite.prepare("SELECT retry_after_at FROM capture_jobs WHERE job_id = ?").get(failed.job_id).retry_after_at, null);
    assert.deepEqual({ ...sqlite.prepare("SELECT api_failed_request_count, api_outcome FROM capture_jobs WHERE job_id = ?").get(failed.job_id) }, { api_failed_request_count: 1, api_outcome: "partial" });
    assert.notEqual(sqlite.prepare("SELECT current_sha256 FROM capture_targets WHERE capture_id = ?").get(dashboard.capture_id).current_sha256, current.current_sha256);
    assert.equal(JSON.parse(sqlite.prepare("SELECT api_status_json FROM capture_targets WHERE capture_id = ?").get(dashboard.capture_id).api_status_json)[0].freshness, "stale");

    sqlite.prepare("UPDATE capture_targets SET api_sources_json = ? WHERE capture_id = ?").run(JSON.stringify({
      width: 1920, height: 1080,
      sources: [{ id: "source-one", provider: "atlassian-statuspage", display_name: "Sample services", enabled: true, hostname: "private.internal" }],
    }), dashboard.capture_id);
    const invalidConfig = await enqueueCapture(dashboard.capture_id, env, { now: captureTime });
    let invalidConfigRetried = false;
    let invalidConfigAcked = false;
    await handleCaptureQueue({ messages: [{ body: { job_id: invalidConfig.job_id }, ack() { invalidConfigAcked = true; }, retry() { invalidConfigRetried = true; } }] }, env, captureTime);
    assert.equal(invalidConfigRetried, false, "permanent source configuration failures should not be retried");
    assert.equal(invalidConfigAcked, true);
    assert.equal(sqlite.prepare("SELECT status FROM capture_jobs WHERE job_id = ?").get(invalidConfig.job_id).status, "failed");
    assert.equal(browserCalls, 0);
  } finally {
    globalThis.fetch = original;
    sqlite.close();
  }
});

function generatedDashboardScenarioData(scenario, now, base) {
  const statuspage = structuredClone(base.statuspage);
  const kumaConfig = structuredClone(base.kumaConfig);
  const kumaHeartbeat = structuredClone(base.kumaHeartbeat);
  if (scenario.endsWith("-72")) {
    const degraded = scenario === "mixed-degraded-72";
    const stale = scenario === "stale-72";
    const groupID = "synthetic-platform";
    statuspage.status = { indicator: degraded ? "minor" : "none", description: degraded ? "Minor service degradation" : "All systems operational" };
    statuspage.components = [
      { id: groupID, name: "Synthetic platform", status: "operational", group: true },
      ...Array.from({ length: 36 }, (_, index) => ({
        id: `component-${index + 1}`, name: `Synthetic service ${index + 1}`,
        status: degraded && index === 0 ? "partial_outage" : "operational", group_id: groupID,
      })),
    ];
    statuspage.incidents = [];
    statuspage.scheduled_maintenances = [];
    const monitorIDs = Array.from({ length: 36 }, (_, index) => 101 + index);
    kumaConfig.publicGroupList = [{ id: 10, name: "Synthetic platform", weight: 1,
      monitorList: monitorIDs.map((id, index) => ({ id, name: `Synthetic service ${index + 37}` })) }];
    kumaConfig.incidents = [];
    kumaConfig.maintenanceList = [];
    const beatAt = new Date(now - (stale ? 20 * 60_000 : 30_000)).toISOString();
    kumaHeartbeat.heartbeatList = Object.fromEntries(monitorIDs.map((id) => [String(id), [{ status: 1, time: beatAt, ping: 42 }]]));
    return { statuspage, kumaConfig, kumaHeartbeat };
  }
  if (scenario === "healthy") {
    statuspage.components.forEach((component) => { component.status = "operational"; });
    statuspage.incidents = [];
    statuspage.scheduled_maintenances = [];
    kumaConfig.incidents = [];
    kumaConfig.maintenanceList = [];
    Object.values(kumaHeartbeat.heartbeatList).forEach((beats) => beats.splice(0, beats.length, { status: 1, time: new Date(now - 30_000).toISOString(), ping: 42 }));
  } else if (scenario === "incident-maintenance") {
    statuspage.components.find((component) => component.id === "component-2").status = "partial_outage";
    statuspage.scheduled_maintenances[0].scheduled_for = new Date(now + 60 * 60_000).toISOString();
    statuspage.scheduled_maintenances[0].scheduled_until = new Date(now + 2 * 60 * 60_000).toISOString();
    kumaHeartbeat.heartbeatList["202"] = [{ status: 3, time: new Date(now - 30_000).toISOString(), ping: 12 }];
  } else if (scenario === "stale-failed") {
    Object.values(kumaHeartbeat.heartbeatList).forEach((beats) => {
      for (const beat of beats) beat.time = new Date(now - 20 * 60_000).toISOString();
    });
  } else {
    statuspage.components.reverse();
    kumaConfig.publicGroupList.reverse();
  }
  return { statuspage, kumaConfig, kumaHeartbeat };
}

function generatedDashboardFetcher(scenario, values) {
  return async (input) => {
    const url = new URL(String(input));
    if (["stale-failed", "all-unavailable-72"].includes(scenario) && url.hostname === "status.example.org") {
      return new Response("Synthetic status feed unavailable", { status: 503 });
    }
    if (scenario === "all-unavailable-72" && url.hostname === "monitor.example.org") {
      return new Response("Synthetic monitoring feed unavailable", { status: 503 });
    }
    const value = url.hostname === "status.example.org" ? values.statuspage
      : url.pathname.includes("/heartbeat/") ? values.kumaHeartbeat : values.kumaConfig;
    return new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } });
  };
}

function assertGeneratedSummaryBadge(scenario, svg) {
  const expectedBadges = {
    "healthy-72": { label: "72/72 Operational" },
    "mixed-degraded-72": { label: "Degraded · 71/72 operational" },
    "stale-72": { label: "Stale · 36 unconfirmed" },
    "all-unavailable-72": { label: "Unavailable", forbiddenLabel: "72/72 Operational" },
  };
  const expected = expectedBadges[scenario];
  if (!expected) return;
  assert.ok(svg.includes(`aria-label="${expected.label}" data-health-badge="true"`), `${scenario} queue state receives its summary badge`);
  assert.ok(!expected.forbiddenLabel || !svg.includes(`aria-label="${expected.forbiddenLabel}"`), `${scenario} never labels unavailable data operational`);
}

function assertGeneratedDashboardScenario(scenario, layout, sources, svg) {
  assertGeneratedSummaryBadge(scenario, svg);
  if (layout === "comparison" && !scenario.endsWith("-72")) assert.match(svg, /data-layout="comparison"/);
  if (scenario === "incident-maintenance") {
    assert.match(svg, /Elevated error rate/);
    assert.match(svg, /Degraded/);
    assert.match(svg, /Maintenance/);
    assert.match(svg, /Database maintenance|Scheduled maintenance/);
    assert.ok(sources.some((source) => source.components.some((component) => component.status === "degraded")));
    assert.ok(sources.some((source) => source.components.some((component) => component.status === "maintenance")));
  }
  if (scenario === "stale-failed") {
    assert.ok(sources.some((source) => source.freshness === "stale"));
    assert.ok(sources.some((source) => source.freshness === "unavailable"));
    assert.match(svg, /Unconfirmed|Feed unavailable/);
  }
  if (scenario === "all-unavailable-72") {
    assert.ok(sources.every((source) => source.freshness === "unavailable"));
  }
  if (layout === "comparison" && scenario === "missing-order") {
    assert.match(svg, /Missing service/);
    assert.ok(svg.indexOf("Core API</text>") < svg.indexOf("Reporting</text>"), "comparison rows use configured order after provider order changes");
  }
}

async function captureGeneratedDashboardScenario(input) {
  const { sqlite, env, objects, sourceConfig, comparison, base, scenario, layout, width, height } = input;
  const now = Date.now();
  globalThis.fetch = generatedDashboardFetcher(scenario, generatedDashboardScenarioData(scenario, now, base));
  const requestBody = { name: `Synthetic ${scenario} ${layout} ${width}`, capture_interval_seconds: 300, width, height,
    sources: sourceConfig, ...(layout === "comparison" ? { layout, comparison } : {}) };
  const created = await handleAdminRequest(await request("/admin/api/api-dashboards", { method: "POST", body: requestBody }), env);
  assert.equal(created.status, 201, await created.clone().text());
  const dashboard = await created.json();
  const job = await enqueueCapture(dashboard.capture_id, env, { now });
  await handleCaptureQueue({ messages: [{ body: { job_id: job.job_id }, ack() {}, retry() { throw new Error("synthetic capture unexpectedly retried"); } }] }, env, now);

  const stored = sqlite.prepare("SELECT current_sha256, api_content_hash, api_status_json FROM capture_targets WHERE capture_id = ?").get(dashboard.capture_id);
  const sources = JSON.parse(stored.api_status_json);
  const display = layout === "comparison" ? { layout: "comparison", comparison: input.comparison } : { layout: "cards" };
  const svg = dashboardSVG(sources, width, height, display);
  if (scenario === "all-unavailable-72") {
    const unavailable = sqlite.prepare("SELECT status, error FROM capture_jobs WHERE job_id = ?").get(job.job_id);
    assert.equal(unavailable.status, "queued", `${scenario} ${layout} stages the existing retry for unavailable sources`);
    assert.match(unavailable.error, /All dashboard sources are unavailable/);
    assert.equal(stored.current_sha256, null, `${scenario} ${layout} does not publish a fabricated health image`);
    assert.ok(sources.every((source) => source.freshness === "unavailable"));
    assertGeneratedDashboardScenario(scenario, layout, sources, svg);
    return;
  }
  const expectedPNG = await renderDashboardPNG(sources, width, height, display);
  const actualPNG = objects.get(`assets/${stored.current_sha256}`);
  assert.ok(actualPNG, `${scenario} ${layout} ${width}x${height} stores its generated PNG`);
  assert.equal(Buffer.from(actualPNG).equals(Buffer.from(expectedPNG)), true, `${scenario} ${layout} ${width}x${height} uses the configured display model`);
  assert.equal(stored.api_content_hash, createHash("sha256").update(svg).digest("hex"), "content hash includes the selected layout and mapping");
  assert.equal(Buffer.from(actualPNG).readUInt32BE(16), width);
  assert.equal(Buffer.from(actualPNG).readUInt32BE(20), height);
  assert.deepEqual(sources.map((source) => source.provider), ["atlassian-statuspage", "uptime-kuma"]);
  assertGeneratedDashboardScenario(scenario, layout, sources, svg);
}

test("generated API dashboards capture both providers in their configured layout at supported display sizes", async () => {
  const sqlite = await freshDatabase();
  const base = {
    statuspage: JSON.parse(await readFile(new URL("./api-dashboard/fixtures/statuspage-summary.json", import.meta.url), "utf8")),
    kumaConfig: JSON.parse(await readFile(new URL("./api-dashboard/fixtures/kuma-config.json", import.meta.url), "utf8")),
    kumaHeartbeat: JSON.parse(await readFile(new URL("./api-dashboard/fixtures/kuma-heartbeat.json", import.meta.url), "utf8")),
  };
  const original = globalThis.fetch;
  let browserCalls = 0;
  try {
    const { env, objects } = environment(sqlite, { async quickAction() { browserCalls++; throw new Error("API dashboards must not use the browser provider"); } });
    env.API_STATUS_ALLOWED_HOSTS = "status.example.org,monitor.example.org";
    const sourceConfig = [
      { id: "west", provider: "atlassian-statuspage", display_name: "West services", enabled: true, hostname: "status.example.org" },
      { id: "north", provider: "uptime-kuma", display_name: "North services", enabled: true, hostname: "monitor.example.org", slug: "public" },
    ];
    const comparison = { groups: [{ id: "customer-facing", name: "Customer-facing services", rows: [
      { id: "core-api", label: "Core API", component_ids: { west: "component-1", north: "101" } },
      { id: "reporting", label: "Reporting", component_ids: { west: "component-2", north: "202" } },
      { id: "unknown", label: "Unknown service", component_ids: { west: "component-3", north: "102" } },
      { id: "missing", label: "Missing service", component_ids: { west: "missing-west", north: "missing-north" } },
    ] }] };
    for (const scenario of ["healthy", "incident-maintenance", "stale-failed", "missing-order", "healthy-72", "mixed-degraded-72", "stale-72", "all-unavailable-72"]) {
      const scenarioComparison = scenario.endsWith("-72") ? { groups: [{ id: "service-fleet", name: "Synthetic service fleet", rows: Array.from({ length: 36 }, (_, index) => ({
        id: `service-${index + 1}`, label: `Synthetic service ${index + 1}`, component_ids: { west: `component-${index + 1}`, north: String(101 + index) },
      })) }] } : comparison;
      for (const layout of ["cards", "comparison"]) for (const [width, height] of [[1920, 1080], [1280, 720]]) {
        await captureGeneratedDashboardScenario({ sqlite, env, objects, sourceConfig, comparison: scenarioComparison, base, scenario, layout, width, height });
      }
    }
    assert.equal(browserCalls, 0, "generated API dashboards never invoke Browser Run");
  } finally {
    globalThis.fetch = original;
    sqlite.close();
  }
});

test("API dashboards can be added to playlists without browser capture host allowlist validation", async () => {
  const sqlite = await freshDatabase();
  try {
    const { env } = environment(sqlite);
    env.API_STATUS_ALLOWED_HOSTS = "status.example.org";
    const dashboardResponse = await handleAdminRequest(await request("/admin/api/api-dashboards", {
      method: "POST", body: { name: "Sample operations", capture_interval_seconds: 300, width: 1920, height: 1080,
        sources: [{ id: "source-one", provider: "atlassian-statuspage", display_name: "Sample services", enabled: true, hostname: "status.example.org" }] },
    }), env);
    assert.equal(dashboardResponse.status, 201, await dashboardResponse.clone().text());
    const dashboard = await dashboardResponse.json();

    const response = await handleAdminRequest(await request("/admin/api/playlists", {
      method: "POST", body: { id: "dashboard-playlist", rotation_interval: "90s", assets: [], captures: [{ capture_id: dashboard.capture_id }] },
    }), env);

    assert.equal(response.status, 201, await response.clone().text());
    const playlist = await response.json();
    assert.equal(playlist.capture_count, 1);
    assert.equal(sqlite.prepare("SELECT capture_id FROM playlist_capture_items WHERE playlist_id = ? AND revision = ?")
      .get("dashboard-playlist", playlist.revision).capture_id, dashboard.capture_id);
  } finally {
    sqlite.close();
  }
});

test("API dashboard patches reject unsupported and empty edits without changing stored settings", async () => {
  const sqlite = await freshDatabase();
  try {
    const { env } = environment(sqlite);
    env.API_STATUS_ALLOWED_HOSTS = "status.example.org";
    const created = await handleAdminRequest(await request("/admin/api/api-dashboards", {
      method: "POST", body: { name: "Operations", capture_interval_seconds: 300, width: 1920, height: 1080,
        sources: [{ id: "source-one", provider: "atlassian-statuspage", display_name: "Status", enabled: true, hostname: "status.example.org" }] },
    }), env);
    const dashboard = await created.json();
    const path = `/admin/api/api-dashboards/${dashboard.capture_id}`;

    const unsupported = await handleAdminRequest(await request(path, { method: "PATCH", body: { unexpected: true } }), env);
    const empty = await handleAdminRequest(await request(path, { method: "PATCH", body: {} }), env);
    const invalidConfig = await handleAdminRequest(await request(path, { method: "PATCH", body: { width: 4000 } }), env);
    assert.equal(unsupported.status, 400);
    assert.equal(empty.status, 400);
    assert.equal(invalidConfig.status, 400);
    const stored = sqlite.prepare("SELECT name, capture_interval_seconds FROM capture_targets WHERE capture_id = ?").get(dashboard.capture_id);
    assert.deepEqual({ ...stored }, { name: "Operations", capture_interval_seconds: 300 });
  } finally {
    sqlite.close();
  }
});

test("API dashboard list flags stale captures and exposes the durable recovery schedule", async () => {
  const sqlite = await freshDatabase();
  try {
    const { env } = environment(sqlite);
    env.API_STATUS_ALLOWED_HOSTS = "status.example.org";
    const response = await handleAdminRequest(await request("/admin/api/api-dashboards", {
      method: "POST", body: { name: "Stale dashboard", capture_interval_seconds: 300, width: 1920, height: 1080,
        sources: [{ id: "source-one", provider: "atlassian-statuspage", display_name: "Sample services", enabled: true, hostname: "status.example.org" }] },
    }), env);
    assert.equal(response.status, 201, await response.clone().text());
    const dashboard = await response.json();
    const now = Date.now();
    sqlite.prepare("UPDATE capture_targets SET last_success_at = ?, next_due_at = ?, last_error = ? WHERE capture_id = ?")
      .run(now - 60 * 60_000, now - 30 * 60_000, "Capture lease expired before the job finished.", dashboard.capture_id);
    sqlite.prepare(
      "INSERT INTO capture_jobs (job_id, capture_id, status, attempts, recovery_attempts, retry_after_at, created_at) VALUES (?, ?, 'queued', 4, 2, ?, ?)",
    ).run(crypto.randomUUID(), dashboard.capture_id, now + 60_000, now);

    const listed = await handleAdminRequest(await request("/admin/api/api-dashboards"), env);
    const [result] = await listed.json();

    assert.equal(result.stale, true);
    assert.equal(result.recovery_attempts, 2);
    assert.equal(result.retry_after_at, now + 60_000);
  } finally {
    sqlite.close();
  }
});

test("playlist saves schedule capture dispatch after the response through waitUntil", async () => {
  const sqlite = await freshDatabase();
  try {
    const { env, messages } = environment(sqlite);
    let releaseQueue;
    const queueCanSend = new Promise((resolve) => { releaseQueue = resolve; });
    env.CAPTURE_QUEUE = { async send(body) { await queueCanSend; messages.push(body); } };
    const background = [];
    const ctx = { waitUntil(promise) { background.push(promise); } };

    const created = await createCapturePlaylist(env, "https://example.com/status", ctx);

    assert.equal(created.response.status, 201);
    assert.equal(messages.length, 0, "the request should not wait for queue dispatch");
    assert.equal(background.length, 1);
    releaseQueue();
    await Promise.all(background);
    assert.equal(messages.length, 1);
  } finally {
    sqlite.close();
  }
});

test("staged first captures remain durable and retry after a queue publish failure", async () => {
  const sqlite = await freshDatabase();
  try {
    const { env, messages } = environment(sqlite);
    env.CAPTURE_QUEUE = { async send() { throw new Error("queue unavailable"); } };

    const created = await createCapturePlaylist(env);

    assert.equal(created.response.status, 201, "a committed playlist remains saved if queue publishing fails");
    assert.equal(sqlite.prepare("SELECT status FROM capture_jobs").get().status, "queued");
    const retryAt = sqlite.prepare("SELECT queue_dispatch_after_at FROM capture_jobs").get().queue_dispatch_after_at;
    assert.ok(retryAt > Date.now(), "failed publication is recorded as a future retry instead of failing the capture job");
    assert.equal(messages.length, 0);

    env.CAPTURE_QUEUE = { async send(body) { messages.push(body); } };
    const dispatch = await scheduledHandler({ scheduledTime: retryAt }, env);

    assert.equal(dispatch.dispatched_capture_jobs, 1);
    assert.equal(messages.length, 1);
    assert.equal(sqlite.prepare("SELECT status FROM capture_jobs ORDER BY created_at DESC LIMIT 1").get().status, "queued");
  } finally {
    sqlite.close();
  }
});

test("initial capture dispatch respects the pending limit and drains staged work later", async () => {
  const sqlite = await freshDatabase();
  try {
    const { env, messages } = environment(sqlite, {
      async quickAction() {
        return new Response(screenshot, { headers: { "Content-Type": "image/png" } });
      },
    });
    env.CAPTURE_MAX_PENDING = "1";
    const one = await registerCaptureSite(env, "https://example.com/one", 900);
    const two = await registerCaptureSite(env, "https://example.com/two", 900);
    const response = await handleAdminRequest(await request("/admin/api/playlists", {
      method: "POST", body: { id: "operations", rotation_interval: "90s", assets: [],
        captures: [{ capture_id: one.body.capture_id }, { capture_id: two.body.capture_id }] },
    }), env);
    const created = await response.json();
    assert.equal(response.status, 201);
    assert.equal(messages.length, 1);

    const firstMessage = { body: messages[0], ack() {}, retry() { throw new Error("unexpected retry"); } };
    await queueHandler({ messages: [firstMessage] }, env);
    const dispatch = await scheduledHandler({ scheduledTime: Date.now() }, env);

    assert.equal(dispatch.enqueued, 1);
    assert.equal(messages.length, 2);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM capture_jobs WHERE status IN ('queued', 'running')").get().count, 1);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM playlist_capture_items WHERE playlist_id = ? AND revision = ?")
      .get("operations", created.revision).count, 2);
  } finally {
    sqlite.close();
  }
});

test("saving another revision reuses a recent screenshot without queueing a duplicate capture", async () => {
  const sqlite = await freshDatabase();
  try {
    const { env, messages } = environment(sqlite, {
      async quickAction() {
        return new Response(screenshot, { headers: { "Content-Type": "image/png" } });
      },
    });
    const first = await createCapturePlaylist(env);
    const message = { body: messages[0], ack() {}, retry() { throw new Error("unexpected retry"); } };
    await queueHandler({ messages: [message] }, env);
    env.CAPTURE_ALLOWED_HOSTS = "";

    const secondResponse = await handleAdminRequest(await request("/admin/api/playlists", {
      method: "POST",
      body: {
        id: "operations-copy",
        rotation_interval: "90s",
        assets: [],
        captures: [{ capture_id: first.body.captures[0].capture_id }],
      },
    }), env);

    assert.equal(secondResponse.status, 201, await secondResponse.clone().text());
    assert.equal(messages.length, 1);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM capture_jobs").get().count, 1);
  } finally {
    sqlite.close();
  }
});

test("scheduled capture updates the playlist slot to a content-addressed screenshot", async () => {
  const sqlite = await freshDatabase();
  try {
    const calls = [];
    const { env, messages, objects } = environment(sqlite, {
      async quickAction(action, options) {
        calls.push({ action, options });
        return new Response(screenshot, {
          headers: { "Content-Type": "image/png", "X-Browser-Ms-Used": "1234" },
        });
      },
    });
    const created = await createCapturePlaylist(env);
    assert.equal(created.response.status, 201, JSON.stringify(created.body));
    await handleAdminRequest(await request("/admin/api/active-playlist", {
      method: "PUT",
      body: { playlist_id: "operations", revision: created.body.revision },
    }), env);
    const token = addDevice(sqlite);
    const before = await fetchHandler(new Request("https://worker.test/v3/playlist", {
      headers: { "X-Ribbonfish-Device-ID": "pi-office", Authorization: `Bearer ${token}` },
    }), env);
    const oldTag = before.headers.get("ETag");

    const captureStartedAt = Date.now();
    await scheduledHandler({ scheduledTime: Date.now() }, env, {});
    assert.equal(messages.length, 1);
    const message = { body: messages[0], acked: false, async ack() { this.acked = true; }, retry() { throw new Error("unexpected retry"); } };
    await queueHandler({ messages: [message] }, env);
    assert.equal(message.acked, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].action, "screenshot");
    assert.equal(calls[0].options.url, "https://example.com/status");

    const target = sqlite.prepare("SELECT current_sha256, current_size FROM capture_targets").get();
    const capturedAt = sqlite.prepare("SELECT captured_at FROM capture_history").get().captured_at;
    const targetCapturedAt = sqlite.prepare("SELECT last_success_at FROM capture_targets").get().last_success_at;
    assert.ok(capturedAt >= captureStartedAt, "capture history time is recorded when the browser result returns");
    assert.equal(targetCapturedAt, capturedAt);
    const expected = createHash("sha256").update(screenshot).digest("hex");
    assert.equal(target.current_sha256, expected);
    assert.equal(target.current_size, screenshot.byteLength);
    assert.ok(objects.has(`assets/${expected}`));
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM capture_history").get().count, 1);
    const durationSample = sqlite.prepare(
      "SELECT attempt, browser_ms, browser_ms_source, browser_ms_header_status, reserve_ms, browser_run_elapsed_ms, capture_elapsed_ms, outcome, readiness_mode, readiness_selector " +
      "FROM capture_duration_samples WHERE capture_id = ?",
    ).get(created.body.captures[0].capture_id);
    assert.equal(durationSample.attempt, 1);
    assert.equal(durationSample.browser_ms, 1234);
    assert.equal(durationSample.browser_ms_source, "response_header");
    assert.equal(durationSample.browser_ms_header_status, "present");
    assert.equal(durationSample.reserve_ms, 60_000);
    assert.ok(durationSample.browser_run_elapsed_ms >= 0);
    assert.ok(durationSample.capture_elapsed_ms >= durationSample.browser_run_elapsed_ms);
    assert.equal(durationSample.outcome, "succeeded");
    assert.equal(durationSample.readiness_mode, "domcontentloaded");
    assert.equal(durationSample.readiness_selector, null);

    const after = await fetchHandler(new Request("https://worker.test/v3/playlist", {
      headers: {
        "X-Ribbonfish-Device-ID": "pi-office",
        Authorization: `Bearer ${token}`,
        "If-None-Match": oldTag,
      },
    }), env);
    assert.equal(after.status, 200, "a new screenshot changes the device snapshot ETag");
    const updated = await after.json();
    assert.equal(updated.assets[0].sha256, expected);
    assert.equal(updated.assets[0].captured_at, capturedAt);
    assert.equal(after.headers.get("ETag"), `"${updated.revision}"`);

    const downloaded = await fetchHandler(new Request(`https://worker.test/v2/assets/${expected}`, {
      headers: { "X-Ribbonfish-Device-ID": "pi-office", Authorization: `Bearer ${token}` },
    }), env);
    assert.equal(downloaded.status, 200, await downloaded.clone().text());
    assert.deepEqual(new Uint8Array(await downloaded.arrayBuffer()), screenshot);
  } finally {
    sqlite.close();
  }
});

test("reserve-based Browser Run accounting is explicitly distinguishable from measured duration", async () => {
  const sqlite = await freshDatabase();
  try {
    const { env, messages } = environment(sqlite, {
      async quickAction() { return new Response(screenshot, { headers: { "Content-Type": "image/png" } }); },
    });
    const created = await createCapturePlaylist(env);
    const message = { body: messages[0], ack() {}, retry() { throw new Error("unexpected retry"); } };
    await queueHandler({ messages: [message] }, env);
    assert.equal(sqlite.prepare("SELECT browser_ms, browser_ms_source FROM capture_history").get().browser_ms, 60_000);
    assert.equal(sqlite.prepare("SELECT browser_ms_source FROM capture_history").get().browser_ms_source, "reserve");
    assert.equal(sqlite.prepare("SELECT browser_ms_header_status FROM capture_duration_samples").get().browser_ms_header_status, "missing");
    assert.equal(sqlite.prepare("SELECT browser_ms FROM capture_usage WHERE singleton = 1").get().browser_ms, 60_000);
    assert.deepEqual({ ...sqlite.prepare("SELECT browser_ms_total, browser_ms_response_header, browser_ms_reserve FROM capture_jobs").get() }, {
      browser_ms_total: 60_000, browser_ms_response_header: 0, browser_ms_reserve: 60_000,
    });
    const overview = await handleAdminRequest(await request("/admin/api/overview"), env);
    const stats = (await overview.json()).capture_efficiency;
    assert.equal(stats.daily_usage.budget_ms, 600_000);
    assert.equal(stats.daily_usage.accounted_ms, 60_000);
    assert.equal(stats.last_30_days.browser_ms_sources.reserve, 1);
    assert.equal(stats.last_30_days.browser_run_ms.reserve, 60_000);
    assert.equal(stats.last_30_days.browser_run_ms.unclassified_jobs, 0);
    assert.equal(created.response.status, 201);
  } finally {
    sqlite.close();
  }
});

test("unchanged HTTP validators skip Browser Run for any recorded capture host", async () => {
  const sqlite = await freshDatabase();
  const originalFetch = globalThis.fetch;
  try {
    let browserCalls = 0;
    let probeRequest;
    const { env, objects } = environment(sqlite, {
      async quickAction() { browserCalls++; throw new Error("Browser Run should be skipped"); },
    });
    env.CAPTURE_ALLOWED_HOSTS = "example.com,other.example";
    env.DAILY_BROWSER_BUDGET_MS = "1";
    const created = await createCapturePlaylist(env, "https://other.example/status");
    const captureID = created.body.captures[0].capture_id;
    const sha256 = createHash("sha256").update(screenshot).digest("hex");
    objects.set(`assets/${sha256}`, screenshot);
    sqlite.prepare(
      "UPDATE capture_targets SET current_sha256 = ?, current_size = ?, last_success_at = ?, validator_etag = ?, validator_last_modified = ? WHERE capture_id = ?",
    ).run(sha256, screenshot.byteLength, Date.now() - 60_000, '"source-v1"', "Wed, 21 Oct 2015 07:28:00 GMT", captureID);
    const requested = await handleAdminRequest(await request(`/admin/api/captures/${captureID}/run`, {
      method: "POST", body: {},
    }), env);
    const jobID = (await requested.json()).job_id;
    globalThis.fetch = async (url, options) => {
      probeRequest = { url: String(url), options };
      return new Response(null, { status: 304 });
    };

    const message = { body: { job_id: jobID }, acked: false, ack() { this.acked = true; }, retry() { throw new Error("unexpected retry"); } };
    await queueHandler({ messages: [message] }, env);

    assert.equal(message.acked, true);
    assert.equal(probeRequest.url, "https://other.example/status");
    assert.equal(probeRequest.options.method, "HEAD");
    assert.equal(probeRequest.options.headers.get("If-None-Match"), '"source-v1"');
    assert.equal(probeRequest.options.headers.get("If-Modified-Since"), "Wed, 21 Oct 2015 07:28:00 GMT");
    assert.equal(browserCalls, 0);
    assert.deepEqual({ ...sqlite.prepare("SELECT status, result_kind, validator_outcome FROM capture_jobs WHERE job_id = ?").get(jobID) }, {
      status: "succeeded", result_kind: "validator_unchanged", validator_outcome: "unchanged",
    });
    const preserved = sqlite.prepare("SELECT current_sha256, validator_etag FROM capture_targets WHERE capture_id = ?").get(captureID);
    assert.equal(preserved.current_sha256, sha256);
    assert.equal(preserved.validator_etag, '"source-v1"');
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM capture_history").get().count, 0);
    assert.equal(sqlite.prepare("SELECT browser_ms FROM capture_usage WHERE singleton = 1").get() ?? null, null,
      "a validator hit does not consume Browser Run budget");
    const overview = await handleAdminRequest(await request("/admin/api/overview"), env);
    const efficiency = (await overview.json()).capture_efficiency;
    assert.equal(efficiency.last_30_days.validator_unchanged, 1);
    assert.equal(efficiency.last_30_days.successful_screenshots, 0);
  } finally {
    globalThis.fetch = originalFetch;
    sqlite.close();
  }
});

test("a changed validator is audited and falls through to a fresh Browser Run screenshot", async () => {
  const sqlite = await freshDatabase();
  const originalFetch = globalThis.fetch;
  try {
    let browserCalls = 0;
    const { env, messages, objects } = environment(sqlite, {
      async quickAction() {
        browserCalls += 1;
        return new Response(screenshot, { headers: { "Content-Type": "image/png", "X-Browser-Ms-Used": "2500" } });
      },
    });
    const created = await createCapturePlaylist(env);
    const id = created.body.captures[0].capture_id;
    const digest = createHash("sha256").update(screenshot).digest("hex");
    objects.set(`assets/${digest}`, screenshot);
    sqlite.prepare("UPDATE capture_targets SET current_sha256 = ?, current_size = ?, last_success_at = ?, validator_etag = ? WHERE capture_id = ?")
      .run(digest, screenshot.byteLength, Date.now() - 60_000, '"source-v1"', id);
    globalThis.fetch = async () => new Response(null, { status: 200, headers: { ETag: '"source-v2"' } });

    await queueHandler({ messages: [{ body: messages[0], ack() {}, retry() { throw new Error("unexpected retry"); } }] }, env);

    assert.equal(browserCalls, 1);
    const job = sqlite.prepare("SELECT status, result_kind, validator_outcome FROM capture_jobs").get();
    assert.deepEqual({ ...job }, { status: "succeeded", result_kind: "screenshot", validator_outcome: "changed" });
    assert.equal(sqlite.prepare("SELECT validator_etag FROM capture_targets WHERE capture_id = ?").get(id).validator_etag, '"source-v2"');
    assert.equal(sqlite.prepare("SELECT browser_ms_source FROM capture_history").get().browser_ms_source, "response_header");
  } finally {
    globalThis.fetch = originalFetch;
    sqlite.close();
  }
});

test("unavailable validator probes are audited and cannot replace trusted validators", async () => {
  const sqlite = await freshDatabase();
  const originalFetch = globalThis.fetch;
  try {
    let browserCalls = 0;
    const { env, messages } = environment(sqlite, {
      async quickAction() {
        browserCalls += 1;
        return new Response(screenshot, { headers: { "Content-Type": "image/png", "X-Browser-Ms-Used": "2500" } });
      },
    });
    const created = await createCapturePlaylist(env);
    const id = created.body.captures[0].capture_id;
    sqlite.prepare("UPDATE capture_targets SET validator_etag = ? WHERE capture_id = ?").run('"source-v1"', id);
    globalThis.fetch = async () => new Response(null, { status: 503, headers: { ETag: '"bad-response"' } });

    await queueHandler({ messages: [{ body: messages[0], ack() {}, retry() { throw new Error("unexpected retry"); } }] }, env);

    assert.equal(browserCalls, 1);
    assert.equal(sqlite.prepare("SELECT validator_outcome FROM capture_jobs").get().validator_outcome, "unavailable");
    assert.equal(sqlite.prepare("SELECT validator_etag FROM capture_targets WHERE capture_id = ?").get(id).validator_etag, '"source-v1"');
    const overview = await handleAdminRequest(await request("/admin/api/overview"), env);
    assert.equal((await overview.json()).capture_efficiency.last_30_days.validator_outcomes.unavailable, 1);
  } finally {
    globalThis.fetch = originalFetch;
    sqlite.close();
  }
});

test("capture requests reject private targets and queueing coalesces each target", async () => {
  const sqlite = await freshDatabase();
  try {
    const { env, messages } = environment(sqlite);
    const disallowed = await createCapturePlaylist(env, "https://not-allowed.example/status");
    assert.equal(disallowed.response.status, 400);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM playlists").get().count, 0);

    const unsafe = await createCapturePlaylist(env, "https://127.0.0.1/private");
    assert.equal(unsafe.response.status, 400);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM playlists").get().count, 0);

    const created = await createCapturePlaylist(env);
    const { capture_id } = created.body.captures[0];
    const first = await handleAdminRequest(await request(`/admin/api/captures/${capture_id}/run`, { method: "POST", body: {} }), env);
    const second = await handleAdminRequest(await request(`/admin/api/captures/${capture_id}/run`, { method: "POST", body: {} }), env);
    assert.equal(first.status, 202);
    assert.equal(second.status, 202);
    assert.equal(messages.length, 1);
    assert.equal((await first.json()).job_id, (await second.json()).job_id);
  } finally {
    sqlite.close();
  }
});

test("manual capture runs reject a target removed from the allowlist before enqueueing", async () => {
  const sqlite = await freshDatabase();
  try {
    const { env, messages } = environment(sqlite);
    const created = await createCapturePlaylist(env);
    const captureID = created.body.captures[0].capture_id;
    sqlite.prepare("DELETE FROM capture_jobs WHERE capture_id = ?").run(captureID);
    messages.length = 0;
    env.CAPTURE_ALLOWED_HOSTS = "other.example";

    const response = await handleAdminRequest(await request(`/admin/api/captures/${captureID}/run`, {
      method: "POST", body: {},
    }), env);

    assert.equal(response.status, 409);
    assert.match(await response.text(), /allowlist/i);
    assert.equal(messages.length, 0);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM capture_jobs").get().count, 0);
  } finally {
    sqlite.close();
  }
});

test("scheduled capture dispatch skips targets removed from the allowlist", async () => {
  const sqlite = await freshDatabase();
  try {
    const { env, messages } = environment(sqlite);
    const created = await createCapturePlaylist(env);
    const captureID = created.body.captures[0].capture_id;
    sqlite.prepare("DELETE FROM capture_jobs WHERE capture_id = ?").run(captureID);
    messages.length = 0;
    const originalDue = sqlite.prepare("SELECT next_due_at FROM capture_targets WHERE capture_id = ?")
      .get(captureID).next_due_at;
    env.CAPTURE_ALLOWED_HOSTS = "other.example";

    await assert.rejects(
      enqueueCapture(captureID, env, { now: originalDue + 10_000, scheduled: true }),
      /allowlist/i,
    );

    assert.equal(messages.length, 0);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM capture_jobs").get().count, 0);
    assert.equal(sqlite.prepare("SELECT next_due_at FROM capture_targets WHERE capture_id = ?")
      .get(captureID).next_due_at, originalDue);
  } finally {
    sqlite.close();
  }
});

test("coalescing a scheduled request leaves the target due time unchanged", async () => {
  const sqlite = await freshDatabase();
  try {
    const { env } = environment(sqlite);
    const created = await createCapturePlaylist(env);
    const captureID = created.body.captures[0].capture_id;
    const requested = await handleAdminRequest(await request(`/admin/api/captures/${captureID}/run`, {
      method: "POST", body: {},
    }), env);
    assert.equal(requested.status, 202);
    const originalDue = sqlite.prepare("SELECT next_due_at FROM capture_targets WHERE capture_id = ?")
      .get(captureID).next_due_at;

    const result = await enqueueCapture(captureID, env, { now: originalDue + 10_000, scheduled: true });

    assert.equal(result.queued, false);
    assert.equal(sqlite.prepare("SELECT next_due_at FROM capture_targets WHERE capture_id = ?")
      .get(captureID).next_due_at, originalDue);
  } finally {
    sqlite.close();
  }
});

test("capture overview reports the safe holding preview and queued status", async () => {
  const sqlite = await freshDatabase();
  try {
    const { env } = environment(sqlite);
    const created = await createCapturePlaylist(env, "https://example.com/status?token=private-value");
    const captureID = created.body.captures[0].capture_id;
    await handleAdminRequest(await request(`/admin/api/captures/${captureID}/run`, {
      method: "POST", body: {},
    }), env);

    const response = await handleAdminRequest(await request("/admin/api/overview"), env);
    const overview = await response.json();
    assert.equal(response.status, 200);
    assert.equal(overview.capture_targets[0].sha256, created.body.captures[0].placeholder_sha256);
    assert.equal(overview.capture_targets[0].job_status, "queued");
    assert.equal(overview.capture_targets[0].display_url, "https://example.com/status");
    assert.equal(JSON.stringify(overview).includes("private-value"), false);
  } finally {
    sqlite.close();
  }
});

test("deleting an inactive playlist removes its capture-slot references", async () => {
  const sqlite = await freshDatabase();
  try {
    const { env } = environment(sqlite);
    const created = await createCapturePlaylist(env);
    assert.equal(created.response.status, 201);

    const deleted = await handleAdminRequest(await request("/admin/api/playlists/operations", {
      method: "DELETE",
    }), env);

    assert.equal(deleted.status, 200, await deleted.clone().text());
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM playlists").get().count, 0);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM playlist_capture_items").get().count, 0);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM capture_targets").get().count, 1);
  } finally {
    sqlite.close();
  }
});

test("removing a capture site disables future captures and preserves saved playlist snapshots", async () => {
  const sqlite = await freshDatabase();
  try {
    const { env } = environment(sqlite);
    const created = await createCapturePlaylist(env);
    assert.equal(created.response.status, 201);
    const captureID = created.body.captures[0].capture_id;

    const removed = await handleAdminRequest(await request(`/admin/api/captures/${captureID}`, {
      method: "DELETE",
    }), env);

    assert.equal(removed.status, 200, await removed.clone().text());
    assert.deepEqual(await removed.json(), { capture_id: captureID, removed: true });
    assert.equal(sqlite.prepare("SELECT enabled FROM capture_targets WHERE capture_id = ?").get(captureID).enabled, 0);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM playlist_capture_items WHERE capture_id = ?").get(captureID).count, 1);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM capture_jobs WHERE capture_id = ? AND status IN ('queued', 'running')").get(captureID).count, 0);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM audit_events WHERE event_type = 'capture.site_removed' AND subject_id = ?").get(captureID).count, 1);

    const repeatedRemoval = await handleAdminRequest(await request(`/admin/api/captures/${captureID}`, {
      method: "DELETE",
    }), env);
    assert.equal(repeatedRemoval.status, 200);
    assert.deepEqual(await repeatedRemoval.json(), { capture_id: captureID, removed: false });
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM audit_events WHERE event_type = 'capture.site_removed' AND subject_id = ?").get(captureID).count, 1);

    const overview = await handleAdminRequest(await request("/admin/api/overview"), env);
    assert.deepEqual((await overview.json()).capture_targets, []);
    const run = await handleAdminRequest(await request(`/admin/api/captures/${captureID}/run`, {
      method: "POST", body: {},
    }), env);
    assert.equal(run.status, 404);
  } finally {
    sqlite.close();
  }
});

test("registering a removed capture site restores it with its existing schedule", async () => {
  const sqlite = await freshDatabase();
  try {
    const { env } = environment(sqlite);
    const created = await registerCaptureSite(env, "https://example.com/removed", 3600);
    const captureID = created.body.capture_id;
    await handleAdminRequest(await request(`/admin/api/captures/${captureID}`, { method: "DELETE" }), env);

    const restored = await handleAdminRequest(await request("/admin/api/capture-sites", {
      method: "POST",
      body: { url: "https://example.com/removed", viewport: { width: 1280, height: 720 } },
    }), env);

    assert.equal(restored.status, 200, await restored.clone().text());
    assert.equal((await restored.json()).capture_id, captureID);
    assert.equal(sqlite.prepare("SELECT enabled, capture_interval_seconds FROM capture_targets WHERE capture_id = ?").get(captureID).enabled, 1);
    assert.equal(sqlite.prepare("SELECT capture_interval_seconds FROM capture_targets WHERE capture_id = ?").get(captureID).capture_interval_seconds, 3600);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM audit_events WHERE event_type = 'capture.site_restored' AND subject_id = ?").get(captureID).count, 1);
  } finally {
    sqlite.close();
  }
});

test("Browser Run failures use bounded delayed retries and leave the holding image active", async () => {
  const sqlite = await freshDatabase();
  try {
    let calls = 0;
    const { env, messages } = environment(sqlite, {
      async quickAction() {
        calls += 1;
        return new Response("temporarily unavailable", { status: 503 });
      },
    });
    const created = await createCapturePlaylist(env);
    const captureID = created.body.captures[0].capture_id;
    const requested = await handleAdminRequest(await request(`/admin/api/captures/${captureID}/run`, {
      method: "POST", body: {},
    }), env);
    const jobID = (await requested.json()).job_id;
    const delivery = () => ({
      body: { job_id: jobID },
      acked: false,
      ack() { this.acked = true; },
      retry() { throw new Error("application retries are scheduled through D1"); },
    });

    messages.length = 0;
    const nextUtcDay = Math.floor(Date.now() / 86_400_000) * 86_400_000 + 86_400_000;
    let now = nextUtcDay + 60_000;
    for (let attempt = 1; attempt <= 3; attempt++) {
      const current = delivery();
      await handleCaptureQueue({ messages: [current] }, env, now);
      assert.equal(current.acked, true);
      if (attempt < 3) {
        const retryAt = sqlite.prepare("SELECT retry_after_at FROM capture_jobs WHERE job_id = ?").get(jobID).retry_after_at;
        assert.equal(retryAt, now + (attempt === 1 ? 60_000 : 180_000));
        now = retryAt;
        await scheduledHandler({ scheduledTime: now }, env);
        assert.deepEqual(messages, [{ job_id: jobID }], "the scheduled dispatcher republishes a durable retry");
        messages.length = 0;
      }
    }
    assert.equal(calls, 3);
    assert.equal(sqlite.prepare("SELECT status FROM capture_jobs WHERE job_id = ?").get(jobID).status, "failed");
    assert.equal(sqlite.prepare("SELECT current_sha256 FROM capture_targets WHERE capture_id = ?").get(captureID).current_sha256, null);
    assert.equal(sqlite.prepare("SELECT browser_ms FROM capture_usage WHERE singleton = 1").get().browser_ms, 3 * 60_000,
      "requests without a usage header consume the configured safety reserve");
    assert.deepEqual({ ...sqlite.prepare("SELECT browser_ms_total, browser_ms_response_header, browser_ms_reserve FROM capture_jobs WHERE job_id = ?").get(jobID) }, {
      browser_ms_total: 3 * 60_000, browser_ms_response_header: 0, browser_ms_reserve: 3 * 60_000,
    }, "the per-job audit includes every retry, not only the last attempt");
    const failedSamples = sqlite.prepare(
      "SELECT attempt, browser_ms, browser_ms_source, browser_ms_header_status, outcome, readiness_mode, readiness_selector FROM capture_duration_samples WHERE job_id = ? ORDER BY attempt",
    ).all(jobID);
    assert.deepEqual(failedSamples.map(({ attempt, browser_ms, browser_ms_source, browser_ms_header_status, outcome, readiness_mode, readiness_selector }) =>
      ({ attempt, browser_ms, browser_ms_source, browser_ms_header_status, outcome, readiness_mode, readiness_selector })), [
      { attempt: 1, browser_ms: 60_000, browser_ms_source: "reserve", browser_ms_header_status: "missing", outcome: "failed", readiness_mode: "domcontentloaded", readiness_selector: null },
      { attempt: 2, browser_ms: 60_000, browser_ms_source: "reserve", browser_ms_header_status: "missing", outcome: "failed", readiness_mode: "domcontentloaded", readiness_selector: null },
      { attempt: 3, browser_ms: 60_000, browser_ms_source: "reserve", browser_ms_header_status: "missing", outcome: "failed", readiness_mode: "domcontentloaded", readiness_selector: null },
    ]);
  } finally {
    sqlite.close();
  }
});

test("Browser Run 429 responses preserve measured usage and schedule the existing durable retry", async () => {
  const sqlite = await freshDatabase();
  try {
    const { env, messages } = environment(sqlite, {
      async quickAction() {
        return new Response("rate limited", { status: 429, headers: { "X-Browser-Ms-Used": "321" } });
      },
    });
    const created = await createCapturePlaylist(env);
    const captureID = created.body.captures[0].capture_id;
    const requested = await handleAdminRequest(await request(`/admin/api/captures/${captureID}/run`, {
      method: "POST", body: {},
    }), env);
    const jobID = (await requested.json()).job_id;
    messages.length = 0;
    const day = Math.floor(Date.now() / 86_400_000) * 86_400_000;
    const now = day + 60_000;
    const message = { body: { job_id: jobID }, acked: false, ack() { this.acked = true; }, retry() { throw new Error("retry is scheduled through D1"); } };

    await handleCaptureQueue({ messages: [message] }, env, now);

    assert.equal(message.acked, true);
    assert.deepEqual({ ...sqlite.prepare("SELECT status, retry_after_at, error FROM capture_jobs WHERE job_id = ?").get(jobID) }, {
      status: "queued", retry_after_at: now + 60_000, error: "Browser Run screenshot request returned 429.",
    });
    assert.equal(sqlite.prepare("SELECT browser_ms FROM capture_usage WHERE singleton = 1").get().browser_ms, 321);
    assert.deepEqual({ ...sqlite.prepare("SELECT browser_ms_total, browser_ms_response_header, browser_ms_reserve FROM capture_jobs WHERE job_id = ?").get(jobID) }, {
      browser_ms_total: 321, browser_ms_response_header: 321, browser_ms_reserve: 0,
    });
    assert.deepEqual({ ...sqlite.prepare("SELECT browser_ms_source, browser_ms_header_status, outcome FROM capture_duration_samples WHERE job_id = ?").get(jobID) }, {
      browser_ms_source: "response_header", browser_ms_header_status: "present", outcome: "failed",
    });
    assert.equal(sqlite.prepare("SELECT current_sha256 FROM capture_targets WHERE capture_id = ?").get(captureID).current_sha256, null);
  } finally {
    sqlite.close();
  }
});

test("an injected render provider and accounting strategy use common queue publication and history without Browser Run usage", async () => {
  const sqlite = await freshDatabase();
  try {
    const { env, objects } = environment(sqlite);
    const created = await createCapturePlaylist(env);
    const captureID = created.body.captures[0].capture_id;
    const queued = sqlite.prepare("SELECT job_id FROM capture_jobs WHERE capture_id = ? AND status = 'queued'").get(captureID);
    assert.ok(queued);
    const calls: string[] = [];
    const provider = {
      async render(spec) {
        calls.push(`render:${spec.url}`);
        assert.deepEqual(spec.allowed_hosts, ["example.com"]);
        const view = new DataView(screenshot.buffer, screenshot.byteOffset, screenshot.byteLength);
        return { png: screenshot, width: view.getUint32(16), height: view.getUint32(20), elapsed_ms: 250 };
      },
    };
    const accounting = {
      async defer() { calls.push("defer"); return null; },
      async markStarted() { calls.push("mark-started"); },
      async accountAttempt(_env, { observation }) {
        calls.push("account-attempt");
        return { ...observation, browserMs: 0, browserMsHeaderStatus: "unavailable", browserRunElapsedMs: 0,
          browserMsSource: "unknown", reserveMs: 0 };
      },
    };
    const message = { body: { job_id: queued.job_id }, acked: false, ack() { this.acked = true; }, retry() { throw new Error("unexpected queue retry"); } };

    await handleCaptureQueue({ messages: [message] }, env, Date.now(), { provider, accounting });

    assert.equal(message.acked, true);
    assert.deepEqual(calls.map((item) => item.startsWith("render:") ? "render" : item), ["defer", "mark-started", "render", "account-attempt"]);
    assert.equal(sqlite.prepare("SELECT status FROM capture_jobs WHERE job_id = ?").get(queued.job_id).status, "succeeded");
    const history = sqlite.prepare("SELECT sha256, browser_ms, browser_ms_source FROM capture_history WHERE job_id = ?").get(queued.job_id);
    assert.deepEqual({ browser_ms: history.browser_ms, browser_ms_source: history.browser_ms_source }, { browser_ms: 0, browser_ms_source: "unknown" });
    assert.equal(objects.has(`assets/${history.sha256}`), true, "common digest publication stored the injected provider PNG");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM capture_usage").get().count, 0, "the custom accountant did not write Cloudflare usage");
  } finally {
    sqlite.close();
  }
});

test("unexpected capture exceptions fail without retrying the queue delivery", async () => {
  const sqlite = await freshDatabase();
  try {
    let calls = 0;
    const { env } = environment(sqlite, {
      async quickAction() {
        calls += 1;
        return { ok: true, headers: null };
      },
    });
    const created = await createCapturePlaylist(env);
    const captureID = created.body.captures[0].capture_id;
    const requested = await handleAdminRequest(await request(`/admin/api/captures/${captureID}/run`, {
      method: "POST", body: {},
    }), env);
    const jobID = (await requested.json()).job_id;
    const message = {
      body: { job_id: jobID },
      acked: false,
      ack() { this.acked = true; },
      retry() { throw new Error("unexpected queue retry"); },
    };

    await queueHandler({ messages: [message] }, env);

    assert.equal(message.acked, true);
    assert.equal(calls, 1);
    assert.equal(sqlite.prepare("SELECT status FROM capture_jobs WHERE job_id = ?").get(jobID).status, "failed");
    assert.deepEqual({ ...sqlite.prepare("SELECT browser_ms_total, browser_ms_response_header, browser_ms_reserve FROM capture_jobs WHERE job_id = ?").get(jobID) }, {
      browser_ms_total: 60_000, browser_ms_response_header: 0, browser_ms_reserve: 60_000,
    });
    assert.equal(sqlite.prepare("SELECT browser_ms FROM capture_usage WHERE singleton = 1").get().browser_ms, 60_000);
  } finally {
    sqlite.close();
  }
});

test("daily browser budget defers queued work until the next UTC day", async () => {
  const sqlite = await freshDatabase();
  try {
    let browserCalls = 0;
    const { env, messages } = environment(sqlite, {
      async quickAction() { browserCalls += 1; return new Response(screenshot, { headers: { "Content-Type": "image/png" } }); },
    });
    env.DAILY_BROWSER_BUDGET_MS = "1";
    env.CAPTURE_BUDGET_RESERVE_MS = "2";
    const created = await createCapturePlaylist(env);
    const captureID = created.body.captures[0].capture_id;
    await handleAdminRequest(await request("/admin/api/active-playlist", {
      method: "PUT", body: { playlist_id: "operations", revision: created.body.revision },
    }), env);
    await scheduledHandler({ scheduledTime: Date.now() }, env);
    const message = { body: messages[0], acked: false, ack() { this.acked = true; }, retry() { throw new Error("budget deferral should not retry a queue message"); } };
    await queueHandler({ messages: [message] }, env);

    assert.equal(browserCalls, 0);
    assert.equal(message.acked, true);
    assert.equal(sqlite.prepare("SELECT status FROM capture_jobs").get().status, "deferred");
    assert.ok(sqlite.prepare("SELECT next_due_at FROM capture_targets WHERE capture_id = ?").get(captureID).next_due_at > Date.now());
  } finally {
    sqlite.close();
  }
});

test("an empty daily budget setting defaults to the limit and prevents a Browser Run capture", async () => {
  const sqlite = await freshDatabase();
  try {
    let browserCalls = 0;
    const { env, messages } = environment(sqlite, {
      async quickAction() {
        browserCalls += 1;
        return new Response(screenshot, { headers: { "Content-Type": "image/png" } });
      },
    });
    env.DAILY_BROWSER_BUDGET_MS = "";
    env.CAPTURE_BUDGET_RESERVE_MS = "";
    const created = await createCapturePlaylist(env);
    const captureID = created.body.captures[0].capture_id;
    await handleAdminRequest(await request("/admin/api/active-playlist", {
      method: "PUT", body: { playlist_id: "operations", revision: created.body.revision },
    }), env);
    const now = Date.now();
    await scheduledHandler({ scheduledTime: now }, env);
    sqlite.prepare(
      "INSERT INTO capture_usage (singleton, usage_day, browser_ms, last_started_at) VALUES (1, ?, 600000, NULL) " +
      "ON CONFLICT(singleton) DO UPDATE SET usage_day = excluded.usage_day, browser_ms = excluded.browser_ms, last_started_at = NULL",
    ).run(new Date(now).toISOString().slice(0, 10));
    const message = { body: messages[0], acked: false, ack() { this.acked = true; }, retry() { throw new Error("budget deferral should not retry a queue message"); } };

    await handleCaptureQueue({ messages: [message] }, env, now);

    assert.equal(browserCalls, 0);
    assert.equal(message.acked, true);
    assert.equal(sqlite.prepare("SELECT status FROM capture_jobs").get().status, "deferred");
    assert.ok(sqlite.prepare("SELECT next_due_at FROM capture_targets WHERE capture_id = ?").get(captureID).next_due_at > now);
  } finally {
    sqlite.close();
  }
});

test("Browser Run timing stops at response arrival while usage and total capture time stay distinct", async () => {
  const sqlite = await freshDatabase();
  let releaseBody: (() => void) | undefined;
  try {
    let markBodyRead: (() => void) | undefined;
    const bodyRead = new Promise<void>((resolve) => { markBodyRead = resolve; });
    const bodyRelease = new Promise<void>((resolve) => { releaseBody = resolve; });
    const { env } = environment(sqlite, {
      async quickAction() {
        return new Response(new ReadableStream<Uint8Array>({
          async pull(controller) {
            markBodyRead?.();
            await bodyRelease;
            controller.enqueue(screenshot);
            controller.close();
          },
        }), { headers: { "Content-Type": "image/png", "X-Browser-Ms-Used": "321" } });
      },
    });
    const created = await createCapturePlaylist(env);
    const captureID = created.body.captures[0].capture_id;
    const queued = sqlite.prepare("SELECT job_id FROM capture_jobs WHERE capture_id = ? AND status = 'queued'").get(captureID);
    assert.ok(queued);
    const message = { body: { job_id: queued.job_id }, acked: false, ack() { this.acked = true; }, retry() { throw new Error("unexpected queue retry"); } };

    const pending = handleCaptureQueue({ messages: [message] }, env, Date.now());
    await bodyRead;
    await new Promise((resolve) => setTimeout(resolve, 250));
    releaseBody?.();
    await pending;

    const sample = sqlite.prepare(
      "SELECT browser_ms, browser_ms_header_status, browser_run_elapsed_ms, capture_elapsed_ms FROM capture_duration_samples WHERE job_id = ?",
    ).get(queued.job_id);
    assert.equal(message.acked, true);
    assert.equal(sample.browser_ms, 321, "billed usage comes from the Browser Run response header");
    assert.equal(sample.browser_ms_header_status, "present");
    assert.ok(sample.capture_elapsed_ms - sample.browser_run_elapsed_ms >= 200,
      "overall capture work includes the body drain while Browser Run timing ends at response arrival");
  } finally {
    releaseBody?.();
    sqlite.close();
  }
});

test("retention removes captures older than 30 days and restores their holding asset", async () => {
  const sqlite = await freshDatabase();
  try {
    const { env, objects } = environment(sqlite);
    const created = await createCapturePlaylist(env);
    const captureID = created.body.captures[0].capture_id;
    const old = Date.now() - 31 * 24 * 60 * 60 * 1000;
    const digests = [];
    for (let index = 0; index < 11; index += 1) {
      const jobID = crypto.randomUUID();
      const digest = (index + 1).toString(16).padStart(64, "0");
      digests.push(digest);
      sqlite.prepare("INSERT INTO capture_jobs (job_id, capture_id, status, created_at, finished_at) VALUES (?, ?, 'succeeded', ?, ?)")
        .run(jobID, captureID, old + index, old + index);
      sqlite.prepare("INSERT INTO capture_history (capture_id, job_id, sha256, size, captured_at, browser_ms) VALUES (?, ?, ?, 10, ?, 100)")
        .run(captureID, jobID, digest, old + index);
      objects.set(`assets/${digest}`, screenshot);
    }
    sqlite.prepare("UPDATE capture_targets SET current_sha256 = ?, current_size = ?, last_success_at = ?, next_due_at = ? WHERE capture_id = ?")
      .run(digests.at(-1), screenshot.byteLength, old, Date.now() + 86_400_000, captureID);

    await scheduledHandler({ scheduledTime: Date.now() }, env);

    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM capture_history WHERE capture_id = ?").get(captureID).count, 0);
    assert.equal(sqlite.prepare("SELECT current_sha256 FROM capture_targets WHERE capture_id = ?").get(captureID).current_sha256, null);
    assert.equal(objects.has(`assets/${digests.at(-1)}`), false);
    assert.equal(objects.has(`assets/${created.body.captures[0].placeholder_sha256}`), true);
    assert.equal((await scheduledHandler({ scheduledTime: Date.now() }, env)).cleaned_targets, 0,
      "already-pruned targets must not occupy the cleanup batch again");
  } finally {
    sqlite.close();
  }
});

test('background screenshot assessment records a bounded shadow decision once per due time without changing the schedule', async () => {
  const { assessUpcomingCaptures } = await import('./capture-intelligence.ts');
  const sqlite = await freshDatabase();
  try {
    sqlite.exec(await readFile(new URL('../migrations/0010_capture_decisions.sql', import.meta.url), 'utf8'));
    const { env, messages } = environment(sqlite);
    const created = await createCapturePlaylist(env);
    const id = created.body.captures[0].capture_id;
    sqlite.prepare("UPDATE capture_jobs SET status = 'succeeded' WHERE job_id = ?").run(messages.shift().job_id);
    const now = Date.now();
    const due = now + 60_000;
    sqlite.prepare("UPDATE capture_targets SET current_sha256 = ?, current_size = 1, last_success_at = ?, next_due_at = ? WHERE capture_id = ?")
      .run('a'.repeat(64), now, due, id);
    await env.ASSETS.put(`assets/${'a'.repeat(64)}`, new Uint8Array([1]));
    for (let index = 0; index < 25; index++) {
      const sampleJobID = crypto.randomUUID();
      const sampledAt = now - index * 1000;
      sqlite.prepare("INSERT INTO capture_jobs (job_id, capture_id, status, attempts, created_at) VALUES (?, ?, 'succeeded', 1, ?)")
        .run(sampleJobID, id, sampledAt);
      sqlite.prepare(
        "INSERT INTO capture_duration_samples (sample_id, capture_id, job_id, attempt, sampled_at, browser_ms, browser_ms_source, reserve_ms, browser_run_elapsed_ms, capture_elapsed_ms, outcome, readiness_mode) " +
        "VALUES (?, ?, ?, 1, ?, ?, ?, 60000, 20000, 22000, 'succeeded', 'domcontentloaded')",
      ).run(crypto.randomUUID(), id, sampleJobID, sampledAt, index < 20 ? 10_000 + index * 500 : 60_000,
        index < 20 ? 'response_header' : 'reserve');
    }
    sqlite.prepare("INSERT INTO active_playlist (singleton, playlist_id, revision) VALUES (1, 'operations', ?)").run(created.body.revision);
    let calls = 0;
    let assessedState;
    let assessedQuestions;
    const decide = async (_env, input) => {
      calls++;
      assessedState = JSON.parse(input.state);
      assessedQuestions = input.questions;
      return { model: 'test-model', answers: {
        duration_review: { choice: 'review_overestimate', confidence: 0.95 },
        recommendation: { choice: 'capture_now' }, risk: { score: 1 },
      } };
    };
    await assessUpcomingCaptures(env, now, decide);
    await assessUpcomingCaptures(env, now, decide);
    assert.equal(calls, 1);
    assert.equal(sqlite.prepare('SELECT action FROM capture_decisions').get().action, 'capture');
    const storedState = sqlite.prepare('SELECT state_json FROM capture_decisions').get().state_json;
    assert.equal(typeof storedState, 'string');
    const parsedState = JSON.parse(storedState);
    assert.equal(typeof parsedState, 'object');
    assert.equal(parsedState.screenshot_age_seconds, 0);
    assert.equal(parsedState.seconds_until_due, 60);
    assert.equal(assessedState.capture_duration.total_samples, 25);
    assert.equal(assessedState.capture_duration.measured_sample_count, 20);
    assert.equal(assessedState.capture_duration.measured_p90_ms, 18_500);
    assert.equal(assessedState.capture_duration.configured_reserve_ms, 60_000);
    assert.equal(assessedState.capture_duration.reserve_review, 'possible_overestimate');
    assert.deepEqual(Object.keys(assessedQuestions), ['duration_review', 'recommendation', 'risk']);

    const response = await handleAdminRequest(await request('/admin/api/capture-decisions'), env);
    assert.equal(response.status, 200);
    const decisions = await response.json();
    assert.equal(decisions[0].capture_id, id);
    assert.equal(decisions[0].action, 'capture');
    assert.equal(decisions[0].duration_review, 'review_overestimate');
    assert.equal(decisions[0].model, undefined);
    assert.equal(decisions[0].state_json, undefined);
    const overviewResponse = await handleAdminRequest(await request('/admin/api/overview'), env);
    const jevMetrics = (await overviewResponse.json()).capture_efficiency.last_30_days;
    assert.equal(jevMetrics.jev_shadow_assessments, 1);
    assert.equal(jevMetrics.jev_candidate_deferrals, 0);
    assert.equal(sqlite.prepare('SELECT next_due_at FROM capture_targets WHERE capture_id = ?').get(id).next_due_at, due);
  } finally { sqlite.close(); }
});

test('shadow deferral suggestions are evaluated against the scheduled screenshot outcome', async () => {
  const { assessUpcomingCaptures } = await import('./capture-intelligence.ts');
  const sqlite = await freshDatabase();
  try {
    const { env, messages } = environment(sqlite, {
      async quickAction() {
        return new Response(screenshot, { headers: { "Content-Type": "image/png", "X-Browser-Ms-Used": "2500" } });
      },
    });
    const created = await createCapturePlaylist(env);
    const id = created.body.captures[0].capture_id;
    const initialJob = messages.shift();
    sqlite.prepare("UPDATE capture_jobs SET status = 'succeeded' WHERE job_id = ?").run(initialJob.job_id);
    const now = Date.now();
    const dueAt = now + 1_000;
    const interval = sqlite.prepare("SELECT capture_interval_seconds FROM capture_targets WHERE capture_id = ?").get(id).capture_interval_seconds;
    const previousHash = "a".repeat(64);
    sqlite.prepare("UPDATE capture_targets SET current_sha256 = ?, current_size = 1, last_success_at = ?, next_due_at = ? WHERE capture_id = ?")
      .run(previousHash, now - 1_000, dueAt, id);
    await env.ASSETS.put(`assets/${previousHash}`, new Uint8Array([1]));
    for (let index = 0; index < 3; index++) {
      const jobID = crypto.randomUUID();
      sqlite.prepare("INSERT INTO capture_jobs (job_id, capture_id, status, attempts, created_at) VALUES (?, ?, 'succeeded', 0, ?)")
        .run(jobID, id, now - index - 1);
      sqlite.prepare("INSERT INTO capture_history (capture_id, job_id, sha256, size, captured_at, browser_ms, browser_ms_source) VALUES (?, ?, ?, 1, ?, 100, 'response_header')")
        .run(id, jobID, previousHash, now - index - 1);
    }
    sqlite.prepare("INSERT INTO active_playlist (singleton, playlist_id, revision) VALUES (1, 'operations', ?)")
      .run(created.body.revision);

    await assessUpcomingCaptures(env, now, async () => ({
      answers: {
        recommendation: { choice: 'skip_once', confidence: 0.95 },
        risk: { score: 0, confidence: 0.95 },
      },
    }));
    assert.equal(sqlite.prepare("SELECT action FROM capture_decisions WHERE capture_id = ? AND due_at = ?").get(id, dueAt).action, "defer_once");

    assert.equal((await dispatchDueCaptures(env, dueAt)).enqueued, 1);
    const scheduledJobID = messages[0].job_id;
    assert.equal(sqlite.prepare("SELECT scheduled_due_at FROM capture_jobs WHERE job_id = ?").get(scheduledJobID).scheduled_due_at, dueAt);
    assert.equal(sqlite.prepare("SELECT next_due_at FROM capture_targets WHERE capture_id = ?").get(id).next_due_at, dueAt + interval * 1000,
      "shadow decisions leave the next capture at the existing interval");
    await handleCaptureQueue({ messages: [{ body: messages[0], ack() {}, retry() { throw new Error("unexpected retry"); } }] }, env, dueAt + 5);

    const decision = sqlite.prepare("SELECT observed_result, observed_at, observed_delay_ms FROM capture_decisions WHERE capture_id = ? AND due_at = ?")
      .get(id, dueAt);
    assert.equal(decision.observed_result, "changed", "the candidate deferral is recorded as risky when the screenshot changed");
    assert.ok(decision.observed_at >= dueAt);
    assert.ok(decision.observed_delay_ms >= 0);
    const decisionResponse = await handleAdminRequest(await request("/admin/api/capture-decisions"), env);
    const [latestDecision] = await decisionResponse.json();
    assert.equal(latestDecision.observed_result, "changed");
    assert.equal(latestDecision.observed_delay_ms, decision.observed_delay_ms);
    const overview = await handleAdminRequest(await request("/admin/api/overview"), env);
    const metrics = (await overview.json()).capture_efficiency.last_30_days;
    assert.equal(metrics.jev_candidate_changed, 1);

    const otherOutcomes = ["unchanged", "validator_unchanged", "failed", "budget_deferred", null];
    for (const [index, outcome] of otherOutcomes.entries()) {
      sqlite.prepare(
        "INSERT INTO capture_decisions (capture_id, due_at, assessed_at, action, reason, observed_result) VALUES (?, ?, ?, 'defer_once', 'test outcome', ?)",
      ).run(id, dueAt + index + 1, dueAt, outcome);
    }
    const detailedOverview = await handleAdminRequest(await request("/admin/api/overview"), env);
    const detailedMetrics = (await detailedOverview.json()).capture_efficiency.last_30_days;
    assert.equal(detailedMetrics.jev_candidate_deferrals, 6);
    assert.equal(detailedMetrics.jev_candidate_changed, 1);
    assert.equal(detailedMetrics.jev_candidate_unchanged, 1);
    assert.equal(detailedMetrics.jev_candidate_validator_unchanged, 1);
    assert.equal(detailedMetrics.jev_candidate_failed, 1);
    assert.equal(detailedMetrics.jev_candidate_budget_deferred, 1);
    assert.equal(detailedMetrics.jev_candidate_unobserved, 1);
    assert.equal(detailedMetrics.jev_candidate_unverified, 4);
  } finally { sqlite.close(); }
});

test('automatic assessment replaces a stale approval before staging the new due-time skip', async () => {
  const { assessUpcomingCaptures } = await import('./capture-intelligence.ts');
  const sqlite = await freshDatabase();
  try {
    sqlite.exec(await readFile(new URL('../migrations/0010_capture_decisions.sql', import.meta.url), 'utf8'));
    const { env, messages } = environment(sqlite);
    env.CAPTURE_ANALYSIS_MODE = 'automatic';
    const created = await createCapturePlaylist(env);
    const captureID = created.body.captures[0].capture_id;
    sqlite.prepare("UPDATE capture_jobs SET status = 'succeeded' WHERE job_id = ?").run(messages.shift().job_id);
    const now = Date.now();
    const dueAt = now + 1_000;
    const interval = sqlite.prepare("SELECT capture_interval_seconds FROM capture_targets WHERE capture_id = ?")
      .get(captureID).capture_interval_seconds;
    const hash = 'c'.repeat(64);
    sqlite.prepare("UPDATE capture_targets SET current_sha256 = ?, current_size = 1, last_success_at = ?, next_due_at = ?, failure_count = 0, last_error = NULL WHERE capture_id = ?")
      .run(hash, now - 1_000, dueAt, captureID);
    await env.ASSETS.put(`assets/${hash}`, new Uint8Array([1]));
    for (let index = 0; index < 3; index++) {
      const jobID = crypto.randomUUID();
      sqlite.prepare("INSERT INTO capture_jobs (job_id, capture_id, status, attempts, created_at) VALUES (?, ?, 'succeeded', 0, ?)")
        .run(jobID, captureID, now - index - 1);
      sqlite.prepare("INSERT INTO capture_history (capture_id, job_id, sha256, size, captured_at) VALUES (?, ?, ?, 1, ?)")
        .run(captureID, jobID, hash, now - index - 1);
    }
    sqlite.prepare("INSERT INTO active_playlist (singleton, playlist_id, revision) VALUES (1, 'operations', ?)")
      .run(created.body.revision);
    sqlite.prepare("INSERT INTO capture_skip_approvals (capture_id, due_at, expires_at, actor_id, created_at) VALUES (?, ?, ?, 'jev-automation', ?)")
      .run(captureID, dueAt - interval * 1000, now - 1, now - 2);

    await assessUpcomingCaptures(env, now, async () => ({ answers: {
      recommendation: { choice: 'skip_once', confidence: 0.95 },
      risk: { score: 0.2, confidence: 0.95 },
    } }));

    const decision = sqlite.prepare("SELECT action, execution_status FROM capture_decisions WHERE capture_id = ? AND due_at = ?")
      .get(captureID, dueAt);
    assert.equal(decision.action, 'defer_once');
    assert.equal(decision.execution_status, 'pending');
    const approval = sqlite.prepare("SELECT due_at, actor_id FROM capture_skip_approvals WHERE capture_id = ?")
      .get(captureID);
    assert.equal(approval.due_at, dueAt);
    assert.equal(approval.actor_id, 'jev-automation');
  } finally { sqlite.close(); }
});

test('automatic JEV skips are applied once after due-time revalidation and observed at the next capture', async () => {
  const { assessUpcomingCaptures } = await import('./capture-intelligence.ts');
  const sqlite = await freshDatabase();
  try {
    const { env, messages } = environment(sqlite, {
      async quickAction() {
        return new Response(screenshot, { headers: { "Content-Type": "image/png", "X-Browser-Ms-Used": "2500" } });
      },
    });
    env.CAPTURE_ANALYSIS_MODE = "automatic";
    const created = await createCapturePlaylist(env);
    const captureID = created.body.captures[0].capture_id;
    const initialJob = messages.shift();
    sqlite.prepare("UPDATE capture_jobs SET status = 'succeeded' WHERE job_id = ?").run(initialJob.job_id);
    const now = Date.now();
    const dueAt = now + 1_000;
    const interval = sqlite.prepare("SELECT capture_interval_seconds FROM capture_targets WHERE capture_id = ?")
      .get(captureID).capture_interval_seconds;
    const previousHash = "a".repeat(64);
    sqlite.prepare("UPDATE capture_targets SET current_sha256 = ?, current_size = 1, last_success_at = ?, next_due_at = ?, failure_count = 0, last_error = NULL WHERE capture_id = ?")
      .run(previousHash, now - 1_000, dueAt, captureID);
    await env.ASSETS.put(`assets/${previousHash}`, new Uint8Array([1]));
    for (let index = 0; index < 3; index++) {
      const jobID = crypto.randomUUID();
      sqlite.prepare("INSERT INTO capture_jobs (job_id, capture_id, status, attempts, created_at) VALUES (?, ?, 'succeeded', 0, ?)")
        .run(jobID, captureID, now - index - 1);
      sqlite.prepare("INSERT INTO capture_history (capture_id, job_id, sha256, size, captured_at, browser_ms, browser_ms_source) VALUES (?, ?, ?, 1, ?, 100, 'response_header')")
        .run(captureID, jobID, previousHash, now - index - 1);
    }
    sqlite.prepare("INSERT INTO active_playlist (singleton, playlist_id, revision) VALUES (1, 'operations', ?)")
      .run(created.body.revision);

    await assessUpcomingCaptures(env, now, async () => ({ model: "test-model", answers: {
      recommendation: { choice: "skip_once", confidence: 0.95 },
      risk: { score: 0.2, confidence: 0.95 },
    } }));

    const decision = sqlite.prepare("SELECT * FROM capture_decisions WHERE capture_id = ? AND due_at = ?")
      .get(captureID, dueAt);
    assert.equal(decision.action, "defer_once");
    assert.equal(decision.execution_status, "pending");
    assert.equal(decision.action_next_due_at, dueAt + interval * 1000);
    assert.equal(sqlite.prepare("SELECT actor_id FROM capture_skip_approvals WHERE capture_id = ?").get(captureID).actor_id,
      "jev-automation");
    assert.equal(sqlite.prepare("SELECT next_due_at FROM capture_targets WHERE capture_id = ?").get(captureID).next_due_at, dueAt,
      "the action remains pending until the due-time safeguards run");

    assert.deepEqual(await dispatchDueCaptures(env, dueAt), { enqueued: 0, skipped: false });
    assert.equal(messages.length, 0, "no screenshot job is queued for the approved one-time skip");
    const afterSkip = sqlite.prepare("SELECT execution_status, executed_at FROM capture_decisions WHERE capture_id = ? AND due_at = ?")
      .get(captureID, dueAt);
    assert.equal(afterSkip.execution_status, "applied");
    assert.ok(afterSkip.executed_at >= dueAt);
    assert.equal(sqlite.prepare("SELECT next_due_at FROM capture_targets WHERE capture_id = ?").get(captureID).next_due_at,
      dueAt + interval * 1000);
    assert.deepEqual(sqlite.prepare("SELECT event_type FROM audit_events WHERE subject_id = ? ORDER BY occurred_at, rowid")
      .all(captureID).map(({ event_type }) => event_type).filter((event) => event.includes("skip_once_automatic")), [
        "capture.skip_once_automatically_approved", "capture.skip_once_automatically_applied",
      ]);

    assert.equal((await dispatchDueCaptures(env, dueAt + interval * 1000)).enqueued, 1);
    const nextJob = messages.shift();
    assert.equal(sqlite.prepare("SELECT scheduled_due_at FROM capture_jobs WHERE job_id = ?").get(nextJob.job_id).scheduled_due_at,
      dueAt + interval * 1000);
    await handleCaptureQueue({ messages: [{ body: nextJob, ack() {}, retry() { throw new Error("unexpected retry"); } }] }, env, dueAt + interval * 1000 + 5);
    const observed = sqlite.prepare("SELECT observed_result, execution_status FROM capture_decisions WHERE capture_id = ? AND due_at = ?")
      .get(captureID, dueAt);
    assert.equal(observed.observed_result, "changed");
    assert.equal(observed.execution_status, "applied");
  } finally { sqlite.close(); }
});

test('automatic JEV skips are cancelled when a due-time safeguard changes and the capture proceeds', async () => {
  const { assessUpcomingCaptures } = await import('./capture-intelligence.ts');
  const sqlite = await freshDatabase();
  try {
    const { env, messages } = environment(sqlite);
    env.CAPTURE_ANALYSIS_MODE = "automatic";
    const created = await createCapturePlaylist(env);
    const captureID = created.body.captures[0].capture_id;
    sqlite.prepare("UPDATE capture_jobs SET status = 'succeeded' WHERE job_id = ?").run(messages.shift().job_id);
    const now = Date.now();
    const dueAt = now + 1_000;
    const currentHash = "b".repeat(64);
    sqlite.prepare("UPDATE capture_targets SET current_sha256 = ?, current_size = 1, last_success_at = ?, next_due_at = ?, failure_count = 0, last_error = NULL WHERE capture_id = ?")
      .run(currentHash, now - 1_000, dueAt, captureID);
    await env.ASSETS.put(`assets/${currentHash}`, new Uint8Array([1]));
    for (let index = 0; index < 3; index++) {
      const jobID = crypto.randomUUID();
      sqlite.prepare("INSERT INTO capture_jobs (job_id, capture_id, status, attempts, created_at) VALUES (?, ?, 'succeeded', 0, ?)")
        .run(jobID, captureID, now - index - 1);
      sqlite.prepare("INSERT INTO capture_history (capture_id, job_id, sha256, size, captured_at) VALUES (?, ?, ?, 1, ?)")
        .run(captureID, jobID, currentHash, now - index - 1);
    }
    sqlite.prepare("INSERT INTO active_playlist (singleton, playlist_id, revision) VALUES (1, 'operations', ?)")
      .run(created.body.revision);
    await assessUpcomingCaptures(env, now, async () => ({ model: "test-model", answers: {
      recommendation: { choice: "skip_once", confidence: 0.95 },
      risk: { score: 0.2, confidence: 0.95 },
    } }));

    sqlite.prepare("UPDATE capture_targets SET failure_count = 1, last_error = 'new capture failure' WHERE capture_id = ?")
      .run(captureID);
    assert.equal((await dispatchDueCaptures(env, dueAt)).enqueued, 1);
    const decision = sqlite.prepare("SELECT execution_status, execution_reason FROM capture_decisions WHERE capture_id = ? AND due_at = ?")
      .get(captureID, dueAt);
    assert.equal(decision.execution_status, "cancelled");
    assert.match(decision.execution_reason, /failure|active jobs/i);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM capture_skip_approvals WHERE capture_id = ?").get(captureID).count, 0);
    assert.deepEqual(sqlite.prepare("SELECT event_type FROM audit_events WHERE subject_id = ? AND event_type LIKE '%skip_once_automatic%' ORDER BY occurred_at, rowid")
      .all(captureID).map(({ event_type }) => event_type), [
        "capture.skip_once_automatically_approved", "capture.skip_once_automatically_cancelled",
      ]);
    assert.equal(messages.length, 1, "the due screenshot remains queued after cancelling the JEV skip");
  } finally { sqlite.close(); }
});

test('overview matches JEV skip suggestions only with a human review of their scheduled screenshot', async () => {
  const sqlite = await freshDatabase();
  try {
    const { env, messages } = environment(sqlite);
    const created = await createCapturePlaylist(env);
    const captureID = created.body.captures[0].capture_id;
    sqlite.prepare("UPDATE capture_jobs SET status = 'succeeded' WHERE job_id = ?").run(messages.shift().job_id);
    sqlite.prepare("INSERT INTO active_playlist (singleton, playlist_id, revision) VALUES (1, 'operations', ?)")
      .run(created.body.revision);

    const now = Date.now();
    const addReviewedCandidate = (offset, quality, action = 'defer_once', resultKind = 'screenshot', status = 'succeeded', suggestionDueDelta = 0, suggestion = action === 'defer_once' ? 'skip_once' : 'capture_now') => {
      const dueAt = now - offset * 10_000;
      const jobID = crypto.randomUUID();
      sqlite.prepare(
        "INSERT INTO capture_jobs (job_id, capture_id, status, attempts, created_at, finished_at, result_kind, scheduled_due_at) " +
        "VALUES (?, ?, ?, 1, ?, ?, ?, ?)",
      ).run(jobID, captureID, status, dueAt, dueAt + 1_000, resultKind, dueAt);
      if (status === 'succeeded' && resultKind === 'screenshot') {
        sqlite.prepare("INSERT INTO capture_history (capture_id, job_id, sha256, size, captured_at) VALUES (?, ?, ?, 1, ?)")
          .run(captureID, jobID, 'a'.repeat(64), dueAt + 1_000);
        sqlite.prepare(
          "INSERT INTO capture_quality_reviews (capture_id, job_id, quality, reviewer, reviewed_at) VALUES (?, ?, ?, 'operator@example.com', ?)",
        ).run(captureID, jobID, quality, dueAt + 2_000);
      }
      sqlite.prepare(
        "INSERT INTO capture_decisions (capture_id, due_at, assessed_at, action, reason, observed_result, decision_json) VALUES (?, ?, ?, ?, 'test evidence', 'changed', ?)",
      ).run(captureID, dueAt + suggestionDueDelta, dueAt - 60_000, action, JSON.stringify({ answers: { recommendation: { choice: suggestion } } }));
    };

    addReviewedCandidate(1, 'complete');
    addReviewedCandidate(2, 'incomplete');
    addReviewedCandidate(3, 'uncertain');
    addReviewedCandidate(4, 'complete', 'capture', 'screenshot', 'succeeded', 0, 'skip_once');
    addReviewedCandidate(5, 'complete', 'defer_once', 'validator_unchanged');
    addReviewedCandidate(6, 'incomplete', 'defer_once', 'screenshot', 'failed');
    addReviewedCandidate(7, 'complete', 'defer_once', 'screenshot', 'succeeded', 1_000);

    const response = await handleAdminRequest(await request('/admin/api/overview'), env);
    assert.equal(response.status, 200);
    const metrics = (await response.json()).capture_efficiency.last_30_days;
    assert.deepEqual(metrics.jev_candidate_quality_reviews, {
      complete: 2,
      incomplete: 1,
      uncertain: 1,
      total: 4,
    });
  } finally { sqlite.close(); }
});

test('background assessment failures record a fallback and preserve the scheduled capture', async () => {
  const { assessUpcomingCaptures } = await import('./capture-intelligence.ts');
  const sqlite = await freshDatabase();
  try {
    const { env, messages } = environment(sqlite);
    const created = await createCapturePlaylist(env);
    const id = created.body.captures[0].capture_id;
    sqlite.prepare("UPDATE capture_jobs SET status = 'succeeded' WHERE job_id = ?").run(messages.shift().job_id);
    const now = Date.now(); const due = now + 60_000;
    sqlite.prepare('UPDATE capture_targets SET next_due_at = ? WHERE capture_id = ?').run(due, id);
    sqlite.prepare("INSERT INTO active_playlist (singleton, playlist_id, revision) VALUES (1, 'operations', ?)").run(created.body.revision);
    await assessUpcomingCaptures(env, now, async () => { throw new Error('provider unavailable'); });
    assert.equal(sqlite.prepare('SELECT action FROM capture_decisions').get().action, 'error');
    await dispatchDueCaptures(env, due);
    assert.equal(messages.length, 1);
  } finally { sqlite.close(); }
});


test('abandoned background assessment can be retried without changing the schedule', async () => {
  const { assessUpcomingCaptures } = await import('./capture-intelligence.ts');
  const sqlite = await freshDatabase();
  try {
    const { env, messages } = environment(sqlite);
    const created = await createCapturePlaylist(env);
    const id = created.body.captures[0].capture_id;
    sqlite.prepare("UPDATE capture_jobs SET status = 'succeeded' WHERE job_id = ?").run(messages.shift().job_id);
    const now = Date.now(); const due = now + 60_000;
    sqlite.prepare('UPDATE capture_targets SET next_due_at = ? WHERE capture_id = ?').run(due, id);
    sqlite.prepare("INSERT INTO active_playlist (singleton, playlist_id, revision) VALUES (1, 'operations', ?)").run(created.body.revision);
    sqlite.prepare("INSERT INTO capture_decisions (capture_id, due_at, assessed_at, action, reason) VALUES (?, ?, ?, 'pending', 'pending')").run(id, due, now - 121_000);
    await assessUpcomingCaptures(env, now, async () => ({ answers: { recommendation: { choice: 'capture_now' }, risk: { score: 1 } } }));
    assert.equal(sqlite.prepare('SELECT action FROM capture_decisions').get().action, 'capture');
  } finally { sqlite.close(); }
});

test("capture site names can be updated, cleared, and appear in the overview", async () => {
  const sqlite = await freshDatabase();
  try {
    const { env } = environment(sqlite);
    const site = await registerCaptureSite(env, "https://example.com/named");
    const path = `/admin/api/captures/${site.body.capture_id}/name`;
    const update = async (name) => handleAdminRequest(await request(path, { method: "PATCH", body: { name } }), env);
    let response = await update("  fbo QA status  ");
    assert.equal(response.status, 200);
    assert.equal((await response.json()).name, "fbo QA status");
    response = await handleAdminRequest(await request("/admin/api/overview"), env);
    assert.equal((await response.json()).capture_targets[0].name, "fbo QA status");
    assert.equal((await update("x".repeat(121))).status, 400);
    assert.equal((await update(12)).status, 400);
    assert.equal((await update("")).status, 200);
    assert.equal(sqlite.prepare("SELECT name FROM capture_targets WHERE capture_id = ?").get(site.body.capture_id).name, null);
  } finally { sqlite.close(); }
});

test("multiple approved Archerfish agents coexist but only the explicitly assigned agent can claim and publish", async () => {
  const sqlite = await freshDatabase();
  try {
    let browserCalls = 0;
    const { env, messages, objects } = environment(sqlite, { async quickAction() { browserCalls++; throw new Error("local capture must not use Browser Run"); } });
    env.CAPTURE_NODE_ENABLED = "true";
    env.CAPTURE_ALLOWED_HOSTS = "example.com";
    const nodeID = "capture-node-test";
    sqlite.prepare(
      "INSERT INTO capture_nodes (node_id, public_key, fingerprint, status, software_version, created_at, approved_at, approved_by, last_heartbeat_at, available) " +
      "VALUES (?, ?, ?, 'approved', '1.2.3', ?, ?, 'operator@example.test', ?, 1)",
    ).run(nodeID, "test-public-key", "test-fingerprint", Date.now(), Date.now(), Date.now());
    const otherNodeID = "capture-node-other-approved";
    sqlite.prepare(
      "INSERT INTO capture_nodes (node_id, public_key, fingerprint, status, software_version, created_at, approved_at, approved_by, last_heartbeat_at, available) " +
      "VALUES (?, ?, ?, 'approved', '1.2.3', ?, ?, 'operator@example.test', ?, 1)",
    ).run(otherNodeID, "other-public-key", "other-fingerprint", Date.now(), Date.now(), Date.now());
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM capture_nodes WHERE status = 'approved'").get().count, 2);
    const created = await createCapturePlaylist(env, "https://example.com/local-status");
    const captureID = created.body.captures[0].capture_id;
    const jobID = messages.shift().job_id;
    sqlite.prepare("UPDATE capture_targets SET viewport_width = 800, viewport_height = 450 WHERE capture_id = ?").run(captureID);
    const store = new D1CaptureNodeStore(env);
    assert.equal(await store.setCaptureProvider(captureID, { provider: "capture_node", node_id: nodeID }, "operator@example.test", Date.now()), "updated");
    assert.equal(sqlite.prepare("SELECT capture_provider_scope FROM capture_targets WHERE capture_id = ?").get(captureID).capture_provider_scope,
      `capture-node/${nodeID}/v1`);

    let acknowledgements = 0;
    await handleCaptureQueue({ messages: [{ body: { job_id: jobID }, ack() { acknowledgements++; } }] }, env, Date.now());

    const job = sqlite.prepare("SELECT status, execution_generation FROM capture_jobs WHERE job_id = ?").get(jobID);
    assert.equal(job.status, "running");
    assert.ok(job.execution_generation > 0);
    assert.equal(acknowledgements, 1, "Queue is ACKed only after D1 records its node lease");
    assert.equal(browserCalls, 0);
    const slot = { ...sqlite.prepare("SELECT owner_type, owner_id, generation FROM capture_execution_slot WHERE singleton = 1").get() };
    assert.deepEqual(slot, { owner_type: "capture_node", owner_id: jobID, generation: job.execution_generation });
    assert.equal(sqlite.prepare("SELECT status FROM capture_node_job_leases WHERE job_id = ?").get(jobID).status, "leased");

    assert.equal(await store.claimNextJob(otherNodeID, Date.now()), null, "a different approved agent cannot claim the explicitly assigned job");
    const foreignDigest = createHash("sha256").update(screenshot).digest("hex");
    assert.equal(await store.complete(jobID, otherNodeID, job.execution_generation, screenshot, foreignDigest, 1234, Date.now()), "stale",
      "a different approved agent cannot publish the assigned agent's result");

    const assignment = await store.claimNextJob(nodeID, Date.now());
    assert.equal(assignment?.job_id, jobID);
    assert.equal(assignment?.render.url, "https://example.com/local-status");
    const png = screenshot;
    const digest = createHash("sha256").update(png).digest("hex");
    const published = await store.complete(jobID, nodeID, assignment!.generation, png, digest, 1234, Date.now());
    assert.equal(published, "published");

    const history = { ...sqlite.prepare("SELECT capture_provider, capture_node_id, provider_elapsed_ms, provider_elapsed_source, browser_ms FROM capture_history WHERE job_id = ?")
      .get(jobID) };
    assert.deepEqual(history, {
      capture_provider: "capture_node", capture_node_id: nodeID, provider_elapsed_ms: 1234,
      provider_elapsed_source: "capture_node", browser_ms: 0,
    });
    assert.deepEqual({ ...sqlite.prepare("SELECT status, result_kind FROM capture_jobs WHERE job_id = ?").get(jobID) },
      { status: "succeeded", result_kind: "screenshot" });
    assert.equal(sqlite.prepare("SELECT owner_id FROM capture_execution_slot WHERE singleton = 1").get().owner_id, null);
    assert.ok(objects.has(`assets/${digest}`));
    assert.equal(browserCalls, 0);

    await cleanupExpiredCaptures(env, Date.now() + 31 * 24 * 60 * 60 * 1000);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM capture_history WHERE job_id = ?").get(jobID).count, 0,
      "ordinary history retention may remove an expired screenshot history row");
    assert.equal(sqlite.prepare("SELECT status FROM capture_jobs WHERE job_id = ?").get(jobID).status, "succeeded");
    assert.equal(sqlite.prepare("SELECT status FROM capture_node_job_leases WHERE job_id = ?").get(jobID).status, "completed");
    assert.equal(sqlite.prepare("SELECT current_sha256 FROM capture_targets WHERE capture_id = ?").get(captureID).current_sha256, null);
    assert.equal(sqlite.prepare("SELECT state FROM managed_assets WHERE sha256 = ?").get(digest)?.state, undefined,
      "retention removes the managed asset record only after history and current references are gone");
    assert.equal(objects.has(`assets/${digest}`), false, "retention removes the unreferenced local screenshot object");
    assert.throws(() => sqlite.prepare("DELETE FROM capture_targets WHERE capture_id = ?").run(captureID),
      /FOREIGN KEY constraint failed/, "the durable job lease keeps its target identity protected from deletion");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM capture_node_job_leases WHERE job_id = ?").get(jobID).count, 1);
  } finally { sqlite.close(); }
});

test("capture-node failure planning clamps the post-claim attempts invariant", async () => {
  const sqlite = await freshDatabase();
  try {
    const { store, jobID, assignment } = await prepareCaptureNodeAssignment(sqlite);
    sqlite.prepare("UPDATE capture_jobs SET retry_cycle_attempts = 0 WHERE job_id = ?").run(jobID);
    const failedAt = Date.now();
    assert.equal(await store.fail(jobID, "capture-node-fence", { generation: assignment!.generation, code: "internal_error" }, failedAt), "recorded");
    const retry = sqlite.prepare("SELECT status, retry_after_at FROM capture_jobs WHERE job_id = ?").get(jobID);
    assert.equal(retry.status, "queued");
    assert.ok(Number.isSafeInteger(retry.retry_after_at) && retry.retry_after_at > failedAt,
      "attempts=0 must still produce a finite bounded retry time");
  } finally { sqlite.close(); }
});

test("paused and revoked Archerfish agents cannot report a capture failure", async () => {
  for (const status of ["paused", "revoked"] as const) {
    const sqlite = await freshDatabase();
    try {
      const { store, nodeID, jobID, assignment } = await prepareCaptureNodeAssignment(sqlite);
      sqlite.prepare("UPDATE capture_nodes SET status = ?, available = 0 WHERE node_id = ?").run(status, nodeID);
      assert.equal(await store.fail(jobID, nodeID, {
        generation: assignment!.generation, code: "internal_error",
      }, Date.now()), "stale");
      assert.equal(sqlite.prepare("SELECT status FROM capture_jobs WHERE job_id = ?").get(jobID).status, "running");
      assert.deepEqual({ ...sqlite.prepare(
        "SELECT status, failure_attempt_id FROM capture_node_job_leases WHERE job_id = ?",
      ).get(jobID) }, { status: "expired", failure_attempt_id: null });
      assert.equal(sqlite.prepare("SELECT last_error FROM capture_targets WHERE capture_id = ?")
        .get(assignment!.capture_id).last_error, null);
    } finally { sqlite.close(); }
  }
});

test("simultaneous Archerfish failures have one witness and mutate the target once", async () => {
  for (const codes of [
    ["internal_error", "internal_error"] as const,
    ["internal_error", "egress_denied"] as const,
  ]) {
    const sqlite = await freshDatabase();
    try {
      const { store, nodeID, jobID, assignment } = await prepareCaptureNodeAssignment(sqlite);
      sqlite.prepare("UPDATE capture_jobs SET retry_cycle_attempts = 1 WHERE job_id = ?").run(jobID);
      const lastGood = "8".repeat(64);
      sqlite.prepare("UPDATE capture_targets SET current_sha256 = ?, current_size = 17 WHERE capture_id = ?")
        .run(lastGood, assignment!.capture_id);
      const before = { ...sqlite.prepare(
        "SELECT last_error, failure_count, next_due_at, current_sha256 FROM capture_targets WHERE capture_id = ?",
      ).get(assignment!.capture_id) };
      const now = Date.now();
      const results = await Promise.all(codes.map((code) => store.fail(jobID, nodeID, {
        generation: assignment!.generation, code,
      }, now)));
      assert.deepEqual(results.filter((result) => result === "recorded").length, 1);
      assert.deepEqual(results.filter((result) => result === "stale").length, 1);

      const lease = { ...sqlite.prepare(
        "SELECT status, failure_code, failure_attempt_id, finished_at FROM capture_node_job_leases WHERE job_id = ?",
      ).get(jobID) };
      assert.equal(lease.status, "failed");
      assert.ok(typeof lease.failure_attempt_id === "string" && lease.failure_attempt_id.length > 0);
      assert.ok(codes.includes(lease.failure_code));
      assert.ok(Number.isSafeInteger(lease.finished_at));
      const job = { ...sqlite.prepare("SELECT status, retry_after_at FROM capture_jobs WHERE job_id = ?").get(jobID) };
      const target = { ...sqlite.prepare(
        "SELECT last_error, failure_count, next_due_at, current_sha256 FROM capture_targets WHERE capture_id = ?",
      ).get(assignment!.capture_id) };
      assert.match(target.last_error, new RegExp(lease.failure_code));
      assert.equal(target.current_sha256, lastGood, "failure handling keeps the last good screenshot active");
      if (lease.failure_code === "egress_denied") {
        assert.equal(job.status, "failed");
        assert.equal(target.failure_count, before.failure_count + 1);
      } else {
        assert.equal(job.status, "queued");
        assert.ok(job.retry_after_at > now);
        assert.equal(target.failure_count, before.failure_count);
      }
      if (lease.failure_code === "egress_denied") assert.notEqual(target.next_due_at, before.next_due_at);
      assert.equal(sqlite.prepare("SELECT owner_id FROM capture_execution_slot WHERE singleton = 1").get().owner_id, null);
    } finally { sqlite.close(); }
  }
});

test("Archerfish failure rechecks ownership and expiry at the final write", async () => {
  const sqlite = await freshDatabase();
  try {
    const { env, store, nodeID, jobID, assignment } = await prepareCaptureNodeAssignment(sqlite);
    const before = { ...sqlite.prepare(
      "SELECT last_error, failure_count, next_due_at FROM capture_targets WHERE capture_id = ?",
    ).get(assignment!.capture_id) };
    const originalBatch = env.DB.batch.bind(env.DB);
    let expiredBeforeCommit = false;
    env.DB.batch = async (statements) => {
      if (!expiredBeforeCommit) {
        expiredBeforeCommit = true;
        const past = Date.now() - 1;
        sqlite.prepare("UPDATE capture_jobs SET lease_until = ? WHERE job_id = ?").run(past, jobID);
        sqlite.prepare("UPDATE capture_node_job_leases SET lease_until = ? WHERE job_id = ?").run(past, jobID);
        sqlite.prepare("UPDATE capture_execution_slot SET lease_until = ? WHERE owner_id = ?").run(past, jobID);
      }
      return originalBatch(statements);
    };

    assert.equal(await store.fail(jobID, nodeID, {
      generation: assignment!.generation, code: "internal_error",
    }, Date.now()), "stale");
    assert.equal(sqlite.prepare("SELECT status FROM capture_jobs WHERE job_id = ?").get(jobID).status, "running");
    assert.equal(sqlite.prepare("SELECT status, failure_attempt_id FROM capture_node_job_leases WHERE job_id = ?")
      .get(jobID).status, "leased");
    assert.deepEqual({ ...sqlite.prepare(
      "SELECT last_error, failure_count, next_due_at FROM capture_targets WHERE capture_id = ?",
    ).get(assignment!.capture_id) }, before);
  } finally { sqlite.close(); }
});

test("Archerfish completion racing a failure has one terminal owner and no mixed publication", async () => {
  const sqlite = await freshDatabase();
  try {
    const { store, nodeID, jobID, assignment, objects } = await prepareCaptureNodeAssignment(sqlite);
    const lastGood = "7".repeat(64);
    sqlite.prepare("UPDATE capture_targets SET current_sha256 = ?, current_size = 17 WHERE capture_id = ?")
      .run(lastGood, assignment!.capture_id);
    objects.set(`assets/${lastGood}`, new Uint8Array([7]));
    const digest = createHash("sha256").update(screenshot).digest("hex");
    const results = await Promise.all([
      store.complete(jobID, nodeID, assignment!.generation, screenshot, digest, 1234, Date.now()),
      store.fail(jobID, nodeID, { generation: assignment!.generation, code: "egress_denied" }, Date.now()),
    ]);
    const completionWon = results.includes("published");
    const failureWon = results.includes("recorded");
    assert.notEqual(completionWon, failureWon, "exactly one terminal operation owns the generation");
    const job = sqlite.prepare("SELECT status FROM capture_jobs WHERE job_id = ?").get(jobID);
    const target = sqlite.prepare("SELECT current_sha256, failure_count FROM capture_targets WHERE capture_id = ?")
      .get(assignment!.capture_id);
    const lease = sqlite.prepare("SELECT status, completion_attempt_id, failure_attempt_id FROM capture_node_job_leases WHERE job_id = ?")
      .get(jobID);
    if (completionWon) {
      assert.equal(job.status, "succeeded");
      assert.equal(target.current_sha256, digest);
      assert.equal(target.failure_count, 0);
      assert.equal(lease.status, "completed");
      assert.ok(lease.completion_attempt_id);
      assert.equal(lease.failure_attempt_id, null);
      assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM capture_history WHERE job_id = ?").get(jobID).count, 1);
    } else {
      assert.equal(job.status, "failed");
      assert.equal(target.current_sha256, lastGood);
      assert.equal(target.failure_count, 1);
      assert.equal(lease.status, "failed");
      assert.ok(lease.failure_attempt_id);
      assert.equal(lease.completion_attempt_id, null);
      assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM capture_history WHERE job_id = ?").get(jobID).count, 0);
      assert.equal(objects.has(`assets/${digest}`), false);
      assert.equal(objects.has(`assets/${lastGood}`), true, "a failure preserves the last good screenshot object");
    }
  } finally { sqlite.close(); }
});

test("enrollment approval records exactly one audit only for the newly approved identity", async () => {
  const sqlite = await freshDatabase();
  try {
    const { env } = environment(sqlite);
    const store = new D1CaptureNodeStore(env);
    const now = Date.now();
    const requestID = "c".repeat(64);
    sqlite.prepare("INSERT INTO capture_node_enrollment_requests (request_id, node_id, public_key, fingerprint, software_version, created_at, last_seen_at, expires_at, status) " +
      "VALUES (?, ?, ?, ?, '1.0.0', ?, ?, ?, 'pending')")
      .run(requestID, "node-approved-once", "public-key-approved-once", "fingerprint-approved-once", now, now, now + 60_000);
    assert.equal(await store.decideEnrollment(requestID, "approve", "operator@example.test", now), "approved");
    assert.equal(await store.decideEnrollment(requestID, "approve", "operator@example.test", now), "not_pending");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM audit_events WHERE event_type = 'capture_node.enrollment_approved'").get().count, 1);
    assert.equal(sqlite.prepare("SELECT approval_request_id FROM capture_nodes WHERE node_id = 'node-approved-once'").get().approval_request_id, requestID);
  } finally { sqlite.close(); }
});

test("enrollment approval rejects duplicate node IDs and never restores paused or revoked keys", async () => {
  for (const existing of [
    { nodeID: "node-key-conflict", key: "existing-key", status: "approved" },
    { nodeID: "node-paused-key", key: "paused-key", status: "paused" },
    { nodeID: "node-revoked-key", key: "revoked-key", status: "revoked" },
  ]) {
    const sqlite = await freshDatabase();
    try {
      const { env } = environment(sqlite);
      const store = new D1CaptureNodeStore(env);
      const now = Date.now();
      sqlite.prepare("INSERT INTO capture_nodes (node_id, public_key, fingerprint, status, software_version, created_at, approved_at, approved_by, available, revoked_at, revoked_by) " +
        "VALUES (?, ?, ?, ?, '1.0.0', ?, ?, 'operator@example.test', 0, ?, ?)")
        .run(existing.nodeID, existing.key, `${existing.nodeID}-fingerprint`, existing.status, now, now,
          existing.status === "revoked" ? now : null, existing.status === "revoked" ? "operator@example.test" : null);
      const requestID = (existing.status === "approved" ? "d" : existing.status === "paused" ? "e" : "f").repeat(64);
      const requestedKey = existing.status === "approved" ? "replacement-key" : existing.key;
      sqlite.prepare("INSERT INTO capture_node_enrollment_requests (request_id, node_id, public_key, fingerprint, software_version, created_at, last_seen_at, expires_at, status) " +
        "VALUES (?, ?, ?, ?, '1.1.0', ?, ?, ?, 'pending')")
        .run(requestID, existing.nodeID, requestedKey, "new-fingerprint", now, now, now + 60_000);
      assert.equal(await store.decideEnrollment(requestID, "approve", "operator@example.test", now), "identity_conflict");
      assert.equal(sqlite.prepare("SELECT status FROM capture_node_enrollment_requests WHERE request_id = ?").get(requestID).status, "pending");
      assert.equal(sqlite.prepare("SELECT status, public_key FROM capture_nodes WHERE node_id = ?").get(existing.nodeID).status, existing.status);
      assert.equal(sqlite.prepare("SELECT public_key FROM capture_nodes WHERE node_id = ?").get(existing.nodeID).public_key, existing.key);
      assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM audit_events WHERE event_type = 'capture_node.enrollment_approved'").get().count, 0);
    } finally { sqlite.close(); }
  }
});

test("pausing or revoking a node expires its durable lease and fences a late PNG result", async () => {
  for (const action of ["pause", "revoke"] as const) {
    const sqlite = await freshDatabase();
    try {
      const { store, nodeID, jobID, assignment, objects } = await prepareCaptureNodeAssignment(sqlite);
      assert.equal(await store.updateNodeStatus(nodeID, action, "operator@example.test", Date.now()), "updated");
      assert.equal(sqlite.prepare("SELECT status FROM capture_node_job_leases WHERE job_id = ?").get(jobID).status, "expired");
      assert.equal(sqlite.prepare("SELECT owner_id FROM capture_execution_slot WHERE singleton = 1").get().owner_id, null);
      assert.equal(sqlite.prepare("SELECT lease_until FROM capture_jobs WHERE job_id = ?").get(jobID).lease_until, 0);
      const digest = createHash("sha256").update(screenshot).digest("hex");
      assert.equal(await store.complete(jobID, nodeID, assignment!.generation, screenshot, digest, 1234, Date.now()), "stale");
      assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM capture_history WHERE job_id = ?").get(jobID).count, 0);
      assert.equal(objects.has(`assets/${digest}`), false);
    } finally { sqlite.close(); }
  }
});

test("expired node and global leases reject a late PNG without replacing the last good asset", async () => {
  const sqlite = await freshDatabase();
  try {
    const { store, nodeID, jobID, assignment, objects } = await prepareCaptureNodeAssignment(sqlite);
    const past = Date.now() - 1;
    sqlite.prepare("UPDATE capture_jobs SET lease_until = ? WHERE job_id = ?").run(past, jobID);
    sqlite.prepare("UPDATE capture_node_job_leases SET lease_until = ? WHERE job_id = ?").run(past, jobID);
    sqlite.prepare("UPDATE capture_execution_slot SET lease_until = ? WHERE owner_id = ?").run(past, jobID);
    const digest = createHash("sha256").update(screenshot).digest("hex");
    assert.equal(await store.complete(jobID, nodeID, assignment!.generation, screenshot, digest, 1234, Date.now()), "stale");
    assert.equal(sqlite.prepare("SELECT status FROM capture_jobs WHERE job_id = ?").get(jobID).status, "running");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM capture_history WHERE job_id = ?").get(jobID).count, 0);
    assert.equal(objects.has(`assets/${digest}`), false);
  } finally { sqlite.close(); }
});

test("a completion that expires while its PNG is staged cannot publish or update history", async () => {
  const sqlite = await freshDatabase();
  const originalNow = Date.now;
  const start = originalNow();
  try {
    const { store, nodeID, jobID, assignment, objects, env } = await prepareCaptureNodeAssignment(sqlite);
    const leaseUntil = start + 10_000;
    const lastGood = "9".repeat(64);
    sqlite.prepare("UPDATE capture_targets SET current_sha256 = ?, current_size = 17, last_success_at = ? WHERE capture_id = ?")
      .run(lastGood, start - 1, assignment!.capture_id);
    sqlite.prepare("UPDATE capture_jobs SET lease_until = ? WHERE job_id = ?").run(leaseUntil, jobID);
    sqlite.prepare("UPDATE capture_node_job_leases SET lease_until = ? WHERE job_id = ?").run(leaseUntil, jobID);
    sqlite.prepare("UPDATE capture_execution_slot SET lease_until = ? WHERE owner_id = ?").run(leaseUntil, jobID);
    const digest = createHash("sha256").update(screenshot).digest("hex");
    let now = start + 1;
    Date.now = () => now;
    const originalPut = env.ASSETS.put;
    env.ASSETS.put = async (...args) => {
      await originalPut(...args);
      now = leaseUntil + 1;
    };

    assert.equal(await store.complete(jobID, nodeID, assignment!.generation, screenshot, digest, 1234, start + 1), "stale");
    assert.equal(sqlite.prepare("SELECT status FROM capture_jobs WHERE job_id = ?").get(jobID).status, "running");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM capture_history WHERE job_id = ?").get(jobID).count, 0);
    assert.equal(sqlite.prepare("SELECT current_sha256 FROM capture_targets WHERE capture_id = ?").get(assignment!.capture_id).current_sha256, lastGood,
      "an expired completion preserves the last good screenshot pointer");
    assert.equal(sqlite.prepare("SELECT state FROM managed_assets WHERE sha256 = ?").get(digest)?.state, undefined,
      "a late result leaves no managed asset registry mutation after common R2 staging");
    assert.ok(objects.has(`assets/${digest}`));
  } finally {
    Date.now = originalNow;
    sqlite.close();
  }
});

test("simultaneous different PNG completions have one commit witness and one visible result", async () => {
  const sqlite = await freshDatabase();
  try {
    const { store, nodeID, jobID, assignment, objects } = await prepareCaptureNodeAssignment(sqlite);
    const first = screenshot;
    const second = makeDistinctPNG(screenshot, "second-result");
    const firstDigest = createHash("sha256").update(first).digest("hex");
    const secondDigest = createHash("sha256").update(second).digest("hex");
    const results = await Promise.all([
      store.complete(jobID, nodeID, assignment!.generation, first, firstDigest, 1200, Date.now()),
      store.complete(jobID, nodeID, assignment!.generation, second, secondDigest, 1300, Date.now()),
    ]);
    assert.equal(results.filter((result) => result === "published").length, 1);
    assert.equal(results.filter((result) => result === "stale").length, 1);
    const winner = sqlite.prepare("SELECT sha256 FROM capture_history WHERE job_id = ?").get(jobID)?.sha256;
    assert.ok(winner === firstDigest || winner === secondDigest);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM capture_history WHERE job_id = ?").get(jobID).count, 1);
    assert.equal(sqlite.prepare("SELECT current_sha256 FROM capture_targets WHERE capture_id = ?").get(assignment!.capture_id).current_sha256, winner);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM managed_assets WHERE state = 'live' AND sha256 IN (?, ?)")
      .get(firstDigest, secondDigest).count, 1);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM managed_assets WHERE sha256 IN (?, ?)")
      .get(firstDigest, secondDigest).count, 1, "the losing payload never enters the managed asset registry");
    assert.equal(objects.has(`assets/${winner}`), true);
    assert.equal(sqlite.prepare("SELECT completion_sha256 FROM capture_node_job_leases WHERE job_id = ?").get(jobID).completion_sha256, winner);
  } finally { sqlite.close(); }
});

function makeDistinctPNG(input: Uint8Array, text: string): Uint8Array {
  const nameAndText = Buffer.from(`Comment\0${text}`);
  const type = Buffer.from("tEXt");
  const crcInput = Buffer.concat([type, nameAndText]);
  let crc = 0xffffffff;
  for (const byte of crcInput) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  crc = (crc ^ 0xffffffff) >>> 0;
  const chunk = Buffer.alloc(12 + nameAndText.byteLength);
  chunk.writeUInt32BE(nameAndText.byteLength, 0);
  type.copy(chunk, 4);
  nameAndText.copy(chunk, 8);
  chunk.writeUInt32BE(crc, 8 + nameAndText.byteLength);
  return Uint8Array.from(Buffer.concat([Buffer.from(input.subarray(0, input.byteLength - 12)), chunk,
    Buffer.from(input.subarray(input.byteLength - 12))]));
}

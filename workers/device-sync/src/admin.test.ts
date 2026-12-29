import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { handleAdminRequest, sha256Hex } from "./admin.ts";

const digest = "a".repeat(64);
const rotation = "90s";
const captureID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

class FakeDatabase {
  constructor() {
    this.devices = new Map([["pi-office", {
      device_id: "pi-office",
      token_hash: "do-not-return-this",
      enabled: 1,
      created_at: 100,
      health_received_at: 200,
    }]]);
    this.enrollments = [];
    this.enrollmentRequests = [];
    this.playlists = new Map([["welcome:revision-1", {
      playlist_id: "welcome",
      revision: "revision-1",
      rotation_interval: rotation,
      created_at: 100,
      assets: [{ sha256: digest, size: 4 }],
    }]]);
    this.activePlaylist = { playlist_id: "welcome", revision: "revision-1" };
    this.auditEvents = [];
    this.assetIntegrityIssues = [];
    this.playlistReadinessCaptures = [];
    this.readinessDevices = [];
    this.playlistReadinessAssessments = [];
    this.jevAssessmentAttempts = [];
    this.playlistReadinessPlaylistReads = 0;
    this.batchDelayMs = 0;
    this.batchDelayCount = 0;
    this.captureHistory = [];
    this.captureQualityReviews = [];
    this.captureQualityReasonRows = [];
    this.captureDecisionEvidenceRows = [];
    this.captureReadinessOutcomeRows = [];
    this.playlistReadinessAssessmentRows = [];
    this.playlistReadinessAttemptRows = [];
    this.captureAssessmentAttemptRows = [];
    this.mutationCalls = 0;
  }

  prepare(sql) {
    const database = this;
    let values = [];
    return {
      sql,
      bind(...boundValues) { values = boundValues; return this; },
      get values() { return values; },
      async first() {
        if (sql.includes("FROM capture_quality_reviews WHERE reviewed_at")) return database.captureQualityReviewSummary ?? null;
        if (sql.includes("FROM playlist_readiness_assessments")) return database.playlistReadinessAssessments.at(-1) ?? null;
        if (sql.includes("FROM capture_usage")) return database.captureUsage ?? null;
        if (sql.includes("FROM capture_targets")) return database.captureTarget ?? null;
        if (sql.includes("FROM active_playlist")) return database.activePlaylist;
        if (sql.includes("FROM playlists WHERE playlist_id")) {
          if (sql.startsWith("SELECT playlist_id, revision FROM playlists WHERE playlist_id = ? AND revision = ?")) {
            database.playlistReadinessPlaylistReads++;
          }
          const row = database.playlists.get(values[0] + ":" + values[1]);
          return row ? {
            playlist_id: row.playlist_id,
            revision: row.revision,
            rotation_interval: row.rotation_interval,
          } : null;
        }
        if (sql.includes("FROM playlist_assets")) {
          const referenced = [...database.playlists.values()]
            .some((row) => row.assets.some((asset) => asset.sha256 === values[0]));
          return referenced ? { present: 1 } : null;
        }
        if (sql.includes("FROM devices WHERE device_id")) return database.devices.get(values[0]) ?? null;
        return null;
      },
      async all() {
        if (sql.includes("FROM capture_decisions d")) return { results: database.captureDecisions ?? [] };
        if (sql.includes("FROM capture_decisions WHERE assessed_at")) return { results: database.captureDecisionEvidenceRows };
        if (sql.includes("FROM capture_quality_reviews WHERE reviewed_at") && sql.includes("GROUP BY quality, reason")) return { results: database.captureQualityReasonRows };
        if (sql.includes("FROM capture_duration_samples") && sql.includes("GROUP BY browser_ms_source")) return { results: database.captureReadinessOutcomeRows };
        if (sql.includes("FROM playlist_readiness_assessments") && sql.includes("GROUP BY deterministic_status, model")) return { results: database.playlistReadinessAssessmentRows };
        if (sql.includes("FROM jev_assessment_attempts") && sql.includes("capture_on_demand")) return { results: database.captureAssessmentAttemptRows };
        if (sql.includes("FROM jev_assessment_attempts") && sql.includes("GROUP BY outcome")) return { results: database.playlistReadinessAttemptRows };
        if (sql.includes("FROM playlist_capture_items p LEFT JOIN capture_targets")) return { results: database.playlistReadinessCaptures };
        if (sql.includes("SELECT d.device_id, d.enabled, h.applied_playlist_id")) return { results: database.readinessDevices };
        if (sql.includes("WITH measured_ranked AS")) return { results: database.captureDurationAggregates ?? [] };
        if (sql.includes("FROM capture_duration_samples")) return { results: database.captureDurationSamples ?? [] };
        if (sql.includes("AVG(browser_ms)")) return { results: database.captureRuntimeAverages ?? [] };
        if (sql.includes("FROM capture_targets t")) return { results: database.captureTargets ?? [] };
        if (sql.includes("FROM playlist_capture_items p JOIN capture_targets t")) {
          const target = database.playlistCaptureTarget;
          if (!target) return { results: [] };
          return { results: [{
            position: target.position ?? 1,
            sha256: target.last_success_at >= values[0] ? target.current_sha256 : target.placeholder_sha256,
            size: target.last_success_at >= values[1] ? target.current_size : target.placeholder_size,
            captured_at: target.capture_type === "browser-screenshot" && target.last_success_at >= values[2]
              ? target.last_success_at : null,
          }] };
        }
        if (sql.includes("FROM capture_history")) return { results: database.captureHistory ?? [] };
        if (sql.includes("FROM playlists WHERE playlist_id")) {
          return { results: [...database.playlists.values()]
            .filter((row) => row.playlist_id === values[0])
            .map(({ revision }) => ({ revision })) };
        }
        if (sql.includes("FROM devices")) {
          return { results: [...database.devices.values()].map(({ device_id, enabled, created_at, health_received_at, public_key }) =>
            ({ device_id, enabled, created_at, health_received_at, auth_type: public_key ? "key" : "token" })) };
        }
        if (sql.includes("FROM playlists p")) {
          const counts = new Map();
          for (const row of database.playlists.values()) {
            counts.set(row.playlist_id, (counts.get(row.playlist_id) ?? 0) + 1);
          }
          const rows = [...database.playlists.values()].map((row) => ({
            playlist_id: row.playlist_id,
            revision: row.revision,
            rotation_interval: row.rotation_interval,
            created_at: row.created_at,
            asset_count: row.assets.length,
            revision_count: counts.get(row.playlist_id),
            active: row.playlist_id === database.activePlaylist?.playlist_id && row.revision === database.activePlaylist?.revision,
          }));
          rows.sort((left, right) => Number(right.active) - Number(left.active) || right.created_at - left.created_at);
          return { results: rows.slice(0, 100) };
        }
        if (sql.includes("FROM playlist_assets")) {
          const row = database.playlists.get(values[0] + ":" + values[1]);
          return { results: row?.assets ?? [] };
        }
        if (sql.includes("FROM audit_events")) return { results: database.auditEvents.slice(-values[0]).reverse() };
        if (sql.includes("FROM asset_integrity_issues")) return { results: database.assetIntegrityIssues };
        return { results: [] };
      },
      async run() {
        database.mutationCalls++;
        await database.apply(sql, values);
        return { meta: { changes: sql.startsWith("UPDATE capture_targets") && !database.captureTarget ? 0 : 1 } };
      },
    };
  }

  async batch(statements) {
    this.mutationCalls++;
    if (this.batchDelayCount > 0) {
      this.batchDelayCount--;
      await new Promise((resolve) => setTimeout(resolve, this.batchDelayMs));
    }
    let previousChanges = 1;
    const results = [];
    for (const statement of statements) {
      previousChanges = await this.apply(statement.sql, statement.values, previousChanges);
      results.push({ meta: { changes: previousChanges } });
    }
    return results;
  }

  async apply(sql, values, previousChanges = 1) {
    if (sql.startsWith("INSERT INTO playlist_readiness_assessments")) {
      const [assessment_id, playlist_id, revision, assessed_at, deterministic_status, decision_json, model] = values;
      this.playlistReadinessAssessments.push({ assessment_id, playlist_id, revision, assessed_at, deterministic_status, decision_json, model });
    } else if (sql.startsWith("INSERT INTO jev_assessment_attempts")) {
      const [attempt_id, assessment_type, attempted_at, outcome, duration_ms, model, error_status] = values;
      this.jevAssessmentAttempts.push({ attempt_id, assessment_type, attempted_at, outcome, duration_ms, model, error_status });
    } else if (sql.startsWith("INSERT INTO capture_quality_reviews")) {
      const [capture_id, job_id, quality, reviewer, reviewed_at, reason, guarded_capture_id, guarded_job_id] = values;
      const exists = this.captureHistory.some((row) => row.capture_id === guarded_capture_id && row.job_id === guarded_job_id) &&
        this.captureTarget?.capture_id === guarded_capture_id && this.captureTarget?.capture_type === "browser-screenshot";
      if (!exists) return 0;
      const existing = this.captureQualityReviews.find((row) => row.capture_id === capture_id && row.job_id === job_id);
      if (existing) Object.assign(existing, { quality, reviewer, reviewed_at, reason });
      else this.captureQualityReviews.push({ capture_id, job_id, quality, reviewer, reviewed_at, reason });
      return 1;
    } else if (sql.startsWith("INSERT INTO playlists")) {
      const [playlist_id, revision, rotation_interval, created_at] = values;
      this.playlists.set(playlist_id + ":" + revision, {
        playlist_id, revision, rotation_interval, created_at, assets: [],
      });
    } else if (sql.startsWith("INSERT INTO playlist_assets")) {
      const [playlist_id, revision, position, sha256, size] = values;
      const row = this.playlists.get(playlist_id + ":" + revision);
      row.assets[position] = { sha256, size };
    } else if (sql.startsWith("INSERT INTO active_playlist")) {
      this.activePlaylist = { playlist_id: values[0], revision: values[1] };
    } else if (sql.startsWith("UPDATE devices SET enabled")) {
      const [enabled, device_id] = values;
      const row = this.devices.get(device_id);
      if (row) row.enabled = enabled;
    } else if (sql.startsWith("UPDATE enrollment_requests")) {
      const [decided_at, actor_id, device_id] = values;
      let changed = 0;
      for (const request of this.enrollmentRequests) {
        if (request.device_id !== device_id || request.status !== "pending") continue;
        Object.assign(request, { status: "rejected", decided_at, actor_id });
        changed += 1;
      }
      return changed;
    } else if (sql.startsWith("DELETE FROM devices")) {
      return this.devices.delete(values[0]) ? 1 : 0;
    } else if (sql.startsWith("UPDATE capture_targets SET capture_interval_seconds")) {
      if (this.captureTarget?.capture_id === values[3]) {
        this.captureTarget.capture_interval_seconds = values[0];
        this.captureTarget.next_due_at = values[1];
        this.captureTarget.schedule_reviewed_at = values[2];
      }
    } else if (sql.startsWith("UPDATE devices SET token_hash")) {
      const [token_hash, device_id] = values;
      const row = this.devices.get(device_id);
      if (row) row.token_hash = token_hash;
    } else if (sql.startsWith("INSERT INTO enrollments")) {
      const [code_hash, expires_at] = values;
      this.enrollments.push({ code_hash, expires_at, consumed_at: null });
    } else if (sql.startsWith("INSERT INTO audit_events")) {
      if (sql.includes("WHERE changes() > 0") && previousChanges === 0) return 0;
      const [event_id, actor_id, event_type, subject_type, subject_id, occurred_at, metadata_json] = values;
      this.auditEvents.push({ event_id, actor_id, event_type, subject_type, subject_id, occurred_at, metadata_json });
    } else if (sql.startsWith("DELETE FROM playlist_assets")) {
      const [playlist_id, guarded_playlist_id] = values;
      if (this.activePlaylist?.playlist_id === guarded_playlist_id) return 0;
      let deleted = 0;
      for (const playlist of this.playlists.values()) {
        if (playlist.playlist_id !== playlist_id) continue;
        deleted += playlist.assets.length;
        playlist.assets = [];
      }
      return deleted;
    } else if (sql.startsWith("DELETE FROM playlists")) {
      const [playlist_id, guarded_playlist_id] = values;
      if (this.activePlaylist?.playlist_id === guarded_playlist_id) return 0;
      const keys = [...this.playlists.keys()].filter((key) => key.startsWith(playlist_id + ":"));
      keys.forEach((key) => this.playlists.delete(key));
      return keys.length;
    }
    return 1;
  }
}

function testEnvironment({ enabled = true, accessRequired = false, allowedEmails = " ADMIN@EXAMPLE.COM " } = {}) {
  const DB = new FakeDatabase();
  const objects = new Map();
  const writes = [];
  const reads = [];
  const metadataReads = [];
  return {
    DB,
    objects,
    writes,
    reads,
    metadataReads,
    ADMIN_ENABLED: enabled ? "true" : "false",
    ADMIN_ACCESS_REQUIRED: accessRequired ? "true" : "false",
    ADMIN_ALLOWED_EMAILS: allowedEmails,
    CAPTURE_BUDGET_RESERVE_MS: "60000",
    ENROLLMENT_RATE_LIMITER: { async limit() { return { success: true }; } },
    ASSETS: {
      async get(key) {
        reads.push(key);
        const bytes = objects.get(key);
        if (!bytes) return null;
        return { size: bytes.byteLength, httpEtag: `"${key}"`, body: new Response(bytes).body,
          async arrayBuffer() { return new Uint8Array(bytes).buffer; } };
      },
      async head(key) {
        metadataReads.push(key);
        const bytes = objects.get(key);
        return bytes ? { size: bytes.byteLength, httpEtag: `"${key}"` } : null;
      },
      async put(key, bytes) {
        const copy = new Uint8Array(bytes);
        objects.set(key, copy);
        writes.push(key);
        return { key };
      },
    },
  };
}

function request(path, { method = "GET", body, headers = {} } = {}) {
  return new Request("https://worker.test" + path, {
    method,
    headers: body === undefined ? headers : { "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
}

test("API dashboard create accepts a validated comparison layout through the existing admin route", async () => {
  const env = testEnvironment();
  env.objects.set("admin/capture-pending.png", new Uint8Array(await readFile(new URL("../public/admin/capture-pending.png", import.meta.url))));
  const response = await handleAdminRequest(request("/admin/api/api-dashboards", {
    method: "POST",
    body: {
      name: "Synthetic regional status",
      width: 1920,
      height: 1080,
      layout: "comparison",
      sources: [
        { id: "west", provider: "atlassian-statuspage", display_name: "West", enabled: true, hostname: "west.example.org" },
        { id: "north", provider: "uptime-kuma", display_name: "North", enabled: true, hostname: "north.example.org", slug: "public" },
      ],
      comparison: { groups: [{ id: "platform", name: "Platform", rows: [
        { id: "api", label: "API", component_ids: { west: "component-api-west", north: "component-api-north" } },
      ] }] },
    },
  }), env);

  assert.equal(response.status, 201, await response.clone().text());
  assert.equal((await response.json()).layout, "comparison");
  assert.equal(env.DB.auditEvents.at(-1)?.event_type, "api_dashboard.created");
});

test("API dashboard patch adds comparison mapping to legacy stored configuration", async () => {
  const env = testEnvironment();
  env.DB.captureTarget = {
    capture_id: captureID,
    capture_type: "api-dashboard",
    api_sources_json: JSON.stringify({ sources: [
      { id: "west", provider: "atlassian-statuspage", display_name: "West", enabled: true, hostname: "west.example.org" },
      { id: "north", provider: "uptime-kuma", display_name: "North", enabled: true, hostname: "north.example.org", slug: "public" },
    ], width: 1920, height: 1080 }),
    viewport_width: 1920,
    viewport_height: 1080,
  };
  let capturedConfig: unknown;
  let audited = false;
  env.DB.batch = async (statements) => {
    capturedConfig = statements.find((statement) => statement.sql.startsWith("UPDATE capture_targets SET api_sources_json = ?"))?.values[0];
    audited = statements.some((statement) => statement.sql.startsWith("INSERT INTO audit_events"));
    return statements.map(() => ({ meta: { changes: 1 } }));
  };
  const response = await handleAdminRequest(request(`/admin/api/api-dashboards/${captureID}`, {
    method: "PATCH",
    body: { layout: "comparison", comparison: { groups: [{ id: "platform", name: "Platform", rows: [
      { id: "api", label: "API", component_ids: { west: "west-api", north: "north-api" } },
    ] }] } },
  }), env);

  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(JSON.parse(capturedConfig as string).layout, "comparison");
  assert.deepEqual(JSON.parse(capturedConfig as string).comparison.groups[0].rows[0].component_ids, { west: "west-api", north: "north-api" });
  assert.equal(audited, true);
});

test("management routes fail closed when the environment flag is disabled", async () => {
  const env = testEnvironment({ enabled: false });
  const response = await handleAdminRequest(request("/admin/api/overview"), env);
  assert.equal(response.status, 404);
  assert.equal(env.DB.auditEvents.length, 0);
});

test("obsolete fleet analysis endpoint is not available", async () => {
  const env = testEnvironment();
  const response = await handleAdminRequest(request("/admin/api/jev/fleet-analysis", { method: "POST", body: {} }), env);
  assert.equal(response.status, 404);
});

test("screenshot quality reviews are tied to an existing capture and audited", async () => {
  const env = testEnvironment();
  const jobID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  env.DB.captureTarget = { capture_id: captureID, capture_type: "browser-screenshot" };
  env.DB.captureHistory.push({ capture_id: captureID, job_id: jobID });

  const response = await handleAdminRequest(request(`/admin/api/captures/${captureID}/quality-review`, {
    method: "POST", body: { job_id: jobID, quality: "complete" },
  }), env);

  assert.equal(response.status, 200);
  const result = await response.json();
  assert.deepEqual(result, { capture_id: captureID, job_id: jobID, quality: "complete", reason: null, reviewed_at: result.reviewed_at });
  assert.equal(Number.isSafeInteger(result.reviewed_at), true);
  assert.deepEqual(env.DB.captureQualityReviews.map(({ capture_id, job_id, quality, reviewer, reason }) => ({ capture_id, job_id, quality, reviewer, reason })), [
    { capture_id: captureID, job_id: jobID, quality: "complete", reviewer: "anonymous", reason: null },
  ]);
  assert.equal(env.DB.auditEvents.at(-1)?.event_type, "capture.quality_reviewed");
});

test("screenshot quality reviews save a controlled incomplete reason and reject reasons for other labels", async () => {
  const env = testEnvironment();
  const jobID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  env.DB.captureTarget = { capture_id: captureID, capture_type: "browser-screenshot" };
  env.DB.captureHistory.push({ capture_id: captureID, job_id: jobID });

  const saved = await handleAdminRequest(request(`/admin/api/captures/${captureID}/quality-review`, {
    method: "POST", body: { job_id: jobID, quality: "incomplete", reason: "loading" },
  }), env);
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).reason, "loading");
  assert.equal(env.DB.captureQualityReviews[0]?.reason, "loading");

  const invalid = await handleAdminRequest(request(`/admin/api/captures/${captureID}/quality-review`, {
    method: "POST", body: { job_id: jobID, quality: "complete", reason: "loading" },
  }), env);
  assert.equal(invalid.status, 400);
});

test("screenshot quality review rejects invalid labels and screenshots outside stored history", async () => {
  const env = testEnvironment();
  const jobID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const invalid = await handleAdminRequest(request(`/admin/api/captures/${captureID}/quality-review`, {
    method: "POST", body: { job_id: jobID, quality: "healthy" },
  }), env);
  assert.equal(invalid.status, 400);
  assert.equal(env.DB.captureQualityReviews.length, 0);

  const missing = await handleAdminRequest(request(`/admin/api/captures/${captureID}/quality-review`, {
    method: "POST", body: { job_id: jobID, quality: "uncertain" },
  }), env);
  assert.equal(missing.status, 404);
  assert.equal(env.DB.auditEvents.length, 0);
});

test("JEV provider failures do not expose provider authentication or response details", async () => {
  const env = testEnvironment();
  env.OPENROUTER_API_KEY = "test-secret";
  env.DB.captureTarget = {
    url: "https://status.example/",
    capture_interval_seconds: 300,
    last_success_at: 1000,
    next_due_at: 2000,
    failure_count: 0,
    last_error: null,
    job_status: null,
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("private provider details", { status: 401 });
  try {
    const response = await handleAdminRequest(request("/admin/api/jev/capture-assessment", {
      method: "POST", body: { capture_id: captureID },
    }), env);
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { error: "Analysis is temporarily unavailable. Try again shortly." });
    assert.equal(env.DB.jevAssessmentAttempts.length, 1);
    assert.equal(env.DB.jevAssessmentAttempts[0].assessment_type, "capture_on_demand");
    assert.equal(env.DB.jevAssessmentAttempts[0].outcome, "failed");
    assert.equal(env.DB.jevAssessmentAttempts[0].error_status, 502);
    assert.equal(env.DB.jevAssessmentAttempts[0].model, null);
    assert.doesNotMatch(JSON.stringify(env.DB.jevAssessmentAttempts), /private provider details|capture_id/);
  } finally { globalThis.fetch = originalFetch; }
});

test("JEV screenshot assessments stop before provider calls when the per-admin limit is reached", async () => {
  const env = testEnvironment();
  env.OPENROUTER_API_KEY = "test-secret";
  env.DB.captureTarget = {
    url: "https://status.example/",
    capture_interval_seconds: 300,
    last_success_at: 1000,
    next_due_at: 2000,
    failure_count: 0,
    last_error: null,
    job_status: null,
  };
  env.ENROLLMENT_RATE_LIMITER.limit = async () => ({ success: false });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => assert.fail("rate-limited requests must not call JEV");
  try {
    const response = await handleAdminRequest(request("/admin/api/jev/capture-assessment", {
      method: "POST", body: { capture_id: captureID },
    }), env);
    assert.equal(response.status, 429);
  } finally { globalThis.fetch = originalFetch; }
});

test("playlist readiness assessments stop before readiness reads when the per-admin limit is reached", async () => {
  const env = testEnvironment();
  env.ENROLLMENT_RATE_LIMITER.limit = async () => ({ success: false });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => assert.fail("rate-limited requests must not call JEV");
  try {
    const response = await handleAdminRequest(request("/admin/api/jev/playlist-readiness-assessment", {
      method: "POST", body: { playlist_id: "missing", revision: "revision-1" },
    }), env);
    assert.equal(response.status, 429);
    assert.equal(env.DB.playlistReadinessPlaylistReads, 0);
  } finally { globalThis.fetch = originalFetch; }
});

test("JEV screenshot skip recommendations are advisory and cause no capture writes or queue sends", async () => {
  const env = testEnvironment();
  env.OPENROUTER_API_KEY = "test-secret";
  env.DB.captureTarget = {
    url: "https://user:pass@example.com/private?token=secret",
    capture_interval_seconds: 300,
    last_success_at: 1000,
    next_due_at: 2000,
    failure_count: 0,
    last_error: null,
    job_status: null,
  };
  env.DB.captureHistory = [{ browser_ms: 1000 }];
  let queueSends = 0;
  env.CAPTURE_QUEUE = { async send() { queueSends++; } };
  const dueAtBefore = env.DB.captureTarget.next_due_at;
  const mutationsBefore = env.DB.mutationCalls;
  let sentState;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    sentState = body.state;
    assert.equal(body.questions.recommendation.type, "choice");
    assert.equal(body.questions.duration_review.type, "choice");
    return Response.json({ model: "typesafe/jev-test", answers: {
      duration_review: { type: "choice", choice: "review_overestimate", probabilities: { keep_current: 0.1, review_overestimate: 0.8, review_underestimate: 0.1 }, confidence: 0.85 },
      recommendation: { type: "choice", choice: "skip_once", probabilities: { capture_now: 0.1, skip_once: 0.9 }, confidence: 0.85 },
      risk: { type: "score", score: 0.5, legend: { 0: "Low", 1: "Moderate", 2: "High" }, probabilities: { 0: 0.5, 1: 0.5, 2: 0 }, confidence: 0.85 },
    } });
  };
  try {
    const response = await handleAdminRequest(request("/admin/api/jev/capture-assessment", {
      method: "POST", body: { capture_id: "123e4567-e89b-12d3-a456-426614174000" },
    }), env);
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.suggestion, "skip_once");
    assert.equal(result.risk.label, "Low");
    assert.equal(result.answers, undefined);
    assert.equal(result.model, undefined);
    assert.equal(result.duration_review, "insufficient_data");
    assert.equal(result.skip_eligibility.eligible, false);
    assert.match(result.skip_eligibility.reason, /successful screenshot/i);
    assert.doesNotMatch(JSON.stringify(sentState), /user|pass|private|token|secret/);
    assert.equal(env.DB.auditEvents.length, 0);
    assert.equal(env.DB.jevAssessmentAttempts.length, 1);
    assert.equal(env.DB.jevAssessmentAttempts[0].assessment_type, "capture_on_demand");
    assert.equal(env.DB.jevAssessmentAttempts[0].outcome, "succeeded");
    assert.equal(env.DB.jevAssessmentAttempts[0].model, "typesafe/jev-test");
    assert.equal(env.DB.captureTarget.next_due_at, dueAtBefore);
    assert.equal(env.DB.mutationCalls, mutationsBefore + 1, "the only added mutation records aggregate JEV attempt telemetry");
    assert.equal(queueSends, 0);
  } finally { globalThis.fetch = originalFetch; }
});

test("JEV screenshot assessment rejects malformed UUIDs before reading capture state", async () => {
  const env = testEnvironment();
  const response = await handleAdminRequest(request("/admin/api/jev/capture-assessment", {
    method: "POST", body: { capture_id: "------------------------------------" },
  }), env);
  assert.equal(response.status, 400);
  assert.equal(env.DB.mutationCalls, 0);
});

test("Access-protected management routes reject requests without an identity", async () => {
  const env = testEnvironment({ accessRequired: true });
  const response = await handleAdminRequest(request("/admin/api/overview"), env);
  assert.equal(response.status, 401);
  assert.equal(await response.text(), "access required");
});

test("Access-protected management routes reject identities outside the admin allowlist", async () => {
  const env = testEnvironment({ accessRequired: true, allowedEmails: "admin@example.com" });
  const response = await handleAdminRequest(request("/admin/api/overview"), env, {
    access: { async getIdentity() { return { email: "employee@example.com" }; } },
  });
  assert.equal(response.status, 403);
  assert.equal(await response.text(), "admin access required");
});

test("Access-protected management routes fail closed when the admin allowlist is empty", async () => {
  const env = testEnvironment({ accessRequired: true, allowedEmails: "" });
  const response = await handleAdminRequest(request("/admin/api/overview"), env, {
    access: { async getIdentity() { return { email: "admin@example.com" }; } },
  });
  assert.equal(response.status, 403);
  assert.equal(await response.text(), "admin access required");
});

test("management page is served from the private R2 bucket", async () => {
  const env = testEnvironment();
  env.objects.set("admin/index.html", new TextEncoder().encode("<main>Ribbonfish</main>"));
  const response = await handleAdminRequest(request("/admin/"), env);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "<main>Ribbonfish</main>");
  assert.equal(response.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(response.headers.get("cache-control"), "private, max-age=60, must-revalidate");
  assert.match(response.headers.get("content-security-policy"), /frame-ancestors 'none'/);
});

test("ribbonfish favicon is served from the private R2 bucket", async () => {
  const env = testEnvironment();
  const favicon = new Uint8Array(await readFile(new URL("../public/admin/favicon.png", import.meta.url)));
  env.objects.set("admin/favicon.png", favicon);
  const response = await handleAdminRequest(request("/admin/favicon.png"), env);

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "image/png");
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), favicon);
});

test("brand and install assets are served with their public content types", async () => {
  const env = testEnvironment();
  const assets = [
    ["favicon.svg", "image/svg+xml"],
    ["ribbonfish-mark.svg", "image/svg+xml"],
    ["ribbonfish-loading.svg", "image/svg+xml"],
    ["site.webmanifest", "application/manifest+json; charset=utf-8"],
    ["apple-touch-icon.png", "image/png"],
    ["favicon-192.png", "image/png"],
    ["favicon-512.png", "image/png"],
  ] as const;

  for (const [file, contentType] of assets) {
    const bytes = new Uint8Array(await readFile(new URL(`../public/admin/${file}`, import.meta.url)));
    env.objects.set(`admin/${file}`, bytes);
    const response = await handleAdminRequest(request(`/admin/${file}`), env);

    assert.equal(response.status, 200, `${file} is available`);
    assert.equal(response.headers.get("content-type"), contentType, `${file} has the correct response type`);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes, `${file} serves the uploaded bytes`);
  }
});

test("management UI validators can return 304 without reading the R2 body", async () => {
  const env = testEnvironment();
  env.objects.set("admin/app.js", new TextEncoder().encode("console.log('cached')"));
  const response = await handleAdminRequest(request("/admin/app.js", {
    headers: { "If-None-Match": '"admin/app.js"' },
  }), env);
  assert.equal(response.status, 304);
  assert.equal(response.headers.get("cache-control"), "private, max-age=300, must-revalidate");
  assert.deepEqual(env.metadataReads, ["admin/app.js"]);
  assert.deepEqual(env.reads, []);
});

test("capture holding image is served from the private R2 bucket", async () => {
  const env = testEnvironment();
  const placeholder = new Uint8Array(await readFile(new URL("../public/admin/capture-pending.png", import.meta.url)));
  env.objects.set("admin/capture-pending.png", placeholder);
  const response = await handleAdminRequest(request("/admin/capture-pending.png"), env);

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "image/png");
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), placeholder);
});

test("static management assets only accept GET requests", async () => {
  const env = testEnvironment();
  const response = await handleAdminRequest(request("/admin/app.js", { method: "DELETE" }), env);
  assert.equal(response.status, 405);
  assert.equal(response.headers.get("allow"), "GET");
});

test("admin routing preserves API and asset not-found responses", async () => {
  const env = testEnvironment();
  const apiMissing = await handleAdminRequest(request("/admin/api/not-a-route"), env);
  assert.equal(apiMissing.status, 404);
  assert.deepEqual(await apiMissing.json(), { error: "not found" });

  const assetMissing = await handleAdminRequest(request("/admin/not-a-file"), env);
  assert.equal(assetMissing.status, 404);
  assert.equal(await assetMissing.text(), "not found");

  const wrongMethod = await handleAdminRequest(request("/admin/api/overview", { method: "POST", body: {} }), env);
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get("allow"), "GET");
});

test("R2 failures while serving management assets become an admin error response", async () => {
  const env = testEnvironment();
  env.ASSETS.get = async () => { throw new Error("R2 unavailable"); };
  const response = await handleAdminRequest(request("/admin/app.js"), env);
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { error: "internal error" });
});

test("overview omits device token hashes and reports missing active assets", async () => {
  const env = testEnvironment();
  env.DB.captureTargets = [{
    capture_id: captureID,
    url: "https://status.example/",
    name: "Status page",
    capture_interval_seconds: 300,
    viewport_width: 1920,
    viewport_height: 1080,
    wait_for_selector: null,
    sha256: null,
    size: null,
    last_attempt_at: 123,
    last_success_at: 100,
    last_error: "capture failed",
    next_due_at: 400,
    schedule_reviewed_at: 90,
    job_status: null,
  }];
  env.DB.assetIntegrityIssues.push({ sha256: "b".repeat(64), issue_type: "missing_playlist_asset", first_seen_at: 1, last_seen_at: 2 });
  const response = await handleAdminRequest(request("/admin/api/overview"), env);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(JSON.stringify(body).includes("do-not-return-this"), false);
  assert.equal(body.devices[0].device_id, "pi-office");
  assert.equal(body.devices[0].auth_type, "token");
  assert.equal(body.devices[0].last_seen_at, 200, "last seen now comes from the latest health report");
  assert.equal(body.devices[0].health.received_at, 200);
  assert.equal(body.environment, "development");
  assert.equal(body.active_playlist.effective_revision, body.active_playlist.revision);
  assert.ok(Number.isSafeInteger(body.generated_at));
  assert.equal(body.capture_targets[0].last_attempt_at, 123);
  assert.deepEqual(body.asset_health.missing, [{ sha256: digest, expected_size: 4, actual_size: null }]);
  assert.deepEqual(body.asset_health.integrity_issues, env.DB.assetIntegrityIssues);
});

test("overview exposes the effective active revision separately from the stored revision", async () => {
  const env = testEnvironment();
  const captureDigest = "b".repeat(64);
  const capturedAt = Date.now();
  env.DB.playlistCaptureTarget = {
    capture_type: "browser-screenshot",
    position: 1,
    last_success_at: capturedAt,
    current_sha256: captureDigest,
    current_size: 8,
    placeholder_sha256: "c".repeat(64),
    placeholder_size: 3,
  };

  const response = await handleAdminRequest(request("/admin/api/overview"), env);
  const overview = await response.json();
  const expected = await sha256Hex(`revision-1\n${digest}:4:\n${captureDigest}:8:${capturedAt}`);

  assert.equal(response.status, 200);
  assert.equal(overview.active_playlist.revision, "revision-1");
  assert.equal(overview.active_playlist.effective_revision, expected);
});

test("overview uses one freshness window for capture summaries and active playlist assets", async () => {
  const env = testEnvironment();
  const currentDigest = "c".repeat(64);
  const placeholderDigest = "d".repeat(64);
  const currentBytes = new Uint8Array(8);
  const placeholderBytes = new Uint8Array(3);
  env.objects.set(`assets/${digest}`, new Uint8Array(4));
  env.objects.set(`assets/${currentDigest}`, currentBytes);
  env.objects.set(`assets/${placeholderDigest}`, placeholderBytes);
  const now = 30 * 24 * 60 * 60 * 1000 + 10_000;
  const target = {
    capture_id: captureID,
    url: "https://status.example/",
    name: "Status page",
    capture_interval_seconds: 300,
    viewport_width: 1920,
    viewport_height: 1080,
    wait_for_selector: null,
    sha256: currentDigest,
    size: currentBytes.byteLength,
    last_attempt_at: now,
    last_success_at: 10_001,
    last_error: null,
    next_due_at: now,
    schedule_reviewed_at: now,
    job_status: null,
    active_in_playlist: 1,
  };
  env.DB.captureTargets = [target];
  env.DB.playlistCaptureTarget = {
    ...target,
    current_sha256: currentDigest,
    current_size: currentBytes.byteLength,
    placeholder_sha256: placeholderDigest,
    placeholder_size: placeholderBytes.byteLength,
  };

  const originalNow = Date.now;
  const clockValues = [now, now + 1, now + 2];
  Date.now = () => clockValues.shift() ?? now + 2;
  let response;
  try {
    response = await handleAdminRequest(request("/admin/api/overview"), env);
  } finally {
    Date.now = originalNow;
  }

  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.capture_targets[0].sha256, currentDigest);
  assert.deepEqual(body.asset_health.missing, []);
});

test("overview returns active site runtime samples and both daily usage limits", async () => {
  const env = testEnvironment();
  const day = new Date().toISOString().slice(0, 10);
  env.DAILY_BROWSER_BUDGET_MS = "540000";
  env.DB.captureUsage = { usage_day: day, browser_ms: 42_000 };
  env.DB.captureTargets = [{
    capture_id: captureID,
    url: "https://status.example.com/",
    name: "Status",
    capture_interval_seconds: 3600,
    viewport_width: 1920,
    viewport_height: 1080,
    wait_for_selector: null,
    sha256: digest,
    size: 4,
    last_success_at: 100,
    last_error: null,
    next_due_at: 200,
    schedule_reviewed_at: 100,
    job_status: null,
    active_in_playlist: 1,
  }];
  env.DB.captureRuntimeAverages = [{ capture_id: captureID, average_browser_ms: 2100, sample_count: 4,
    response_header_browser_ms_total: 8400, reserve_browser_ms_total: 0, unknown_browser_ms_total: 0 }];
  env.DB.captureDurationAggregates = [{
    capture_id: captureID,
    total_samples: 25,
    measured_sample_count: 20,
    reserve_estimated_sample_count: 3,
    unknown_sample_count: 2,
    failed_attempt_count: 2,
    retry_attempt_count: 1,
    measured_average_ms: 10_500,
    measured_p50_ms: 10_500,
    measured_p90_ms: 18_000,
    reserve_estimated_p50_ms: 60_000,
    reserve_estimated_p90_ms: 60_000,
    reserve_estimated_total_ms: 180_000,
  }];

  const response = await handleAdminRequest(request("/admin/api/overview"), env);
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(body.capture_efficiency.daily_usage, {
    day,
    accounted_ms: 42_000,
    budget_ms: 540_000,
    free_plan_limit_ms: 600_000,
    remaining_ms: 498_000,
  });
  assert.equal(body.capture_targets[0].active_in_playlist, true);
  assert.equal(body.capture_targets[0].schedule_reviewed, true);
  assert.equal(body.capture_targets[0].average_browser_ms, 2100);
  assert.equal(body.capture_targets[0].browser_ms_samples, 4);
  assert.equal(body.capture_targets[0].duration_summary.measured_p90_ms, 18_000);
  assert.equal(body.capture_targets[0].duration_summary.reserve_estimated_p90_ms, 60_000);
  assert.equal(body.capture_targets[0].duration_summary.failed_attempt_count, 2);
  assert.equal(body.capture_targets[0].duration_summary.retry_attempt_count, 1);
  assert.equal(body.capture_targets[0].duration_summary.capture_attempt_failure_rate, 2 / 25);
  assert.equal(body.capture_targets[0].duration_summary.reserve_review, "possible_overestimate");
});

test("overview exposes bounded screenshot change history and a deterministic screenshot age", async () => {
  const env = testEnvironment();
  const now = 20_000;
  env.DB.captureTargets = [{
    capture_id: captureID,
    url: "https://status.example/",
    name: "Status",
    capture_interval_seconds: 3_600,
    viewport_width: 1920,
    viewport_height: 1080,
    last_success_at: 10_000,
    next_due_at: 30_000,
    schedule_reviewed_at: 10_000,
    active_in_playlist: 1,
  }];
  env.DB.captureHistory = [
    { capture_id: captureID, job_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", captured_at: 10_000, sha256: "c".repeat(64), quality_review: "complete" },
    { capture_id: captureID, captured_at: 9_000, sha256: "b".repeat(64) },
    { capture_id: captureID, captured_at: 8_000, sha256: "b".repeat(64) },
  ];
  env.DB.captureQualityReviewSummary = { complete: 1, incomplete: 0, uncertain: 0 };
  const originalNow = Date.now;
  Date.now = () => now;
  try {
    const response = await handleAdminRequest(request("/admin/api/overview"), env);
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.capture_targets[0].screenshot_age_seconds, 10);
    assert.deepEqual(body.capture_targets[0].recent_history, [
      { captured_at: 10_000, changed: true, job_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", quality_review: "complete", quality_review_reason: null },
      { captured_at: 9_000, changed: false },
      { captured_at: 8_000, changed: null },
    ]);
    assert.deepEqual(body.capture_efficiency.last_30_days.screenshot_quality_reviews, {
      complete: 1, incomplete: 0, uncertain: 0,
    });
    assert.equal(body.capture_targets[0].recent_change_count, 1);
    assert.doesNotMatch(JSON.stringify(body.capture_targets[0]), /sha256/);
  } finally { Date.now = originalNow; }
});

test("overview exposes versioned JEV evidence, mature observation gaps, header status, and review reasons", async () => {
  const env = testEnvironment();
  const now = 20_000_000_000;
  env.DB.captureDecisionEvidenceRows = [
    { capture_id: "target-a", action: "capture", execution_status: "pending", policy_version: "capture-policy-v3-auto-skip", model: "jev-2", assessed_at: now - 60_000, deterministic_reasons_json: '["missing_history"]',
      observed_result: "unchanged", decision_json: JSON.stringify({ answers: {
        recommendation: { choice: "skip_once", confidence: 0.95 }, risk: { confidence: 0.9, score: 0.2 },
      } }) },
    { capture_id: "target-b", action: "capture", execution_status: "applied", policy_version: "legacy", model: "jev-1", assessed_at: now - 49 * 60 * 60 * 1000, deterministic_reasons_json: '[]',
      observed_result: null, decision_json: JSON.stringify({ answers: {
        recommendation: { choice: "skip_once", confidence: 0.64 }, risk: { confidence: 0.49, score: 0.33 },
      } }) },
  ];
  env.DB.captureQualityReasonRows = [
    { quality: "incomplete", reason: "loading", count: 2 },
    { quality: "incomplete", reason: null, count: 1 },
  ];
  env.DB.captureReadinessOutcomeRows = [
    { browser_ms_source: "reserve", browser_ms_header_status: "missing", readiness_mode: "selector", outcome: "failed", count: 3, browser_ms_total: 180_000, browser_run_elapsed_ms_total: 21_000 },
    { browser_ms_source: "response_header", browser_ms_header_status: "present", readiness_mode: "domcontentloaded", outcome: "succeeded", count: 2, browser_ms_total: 1_234, browser_run_elapsed_ms_total: 2_000 },
  ];
  env.DB.playlistReadinessAssessmentRows = [
    { deterministic_status: "ready", model: "jev-2", count: 2 },
    { deterministic_status: "review", model: "jev-2", count: 1 },
  ];
  env.DB.playlistReadinessAttemptRows = [
    { outcome: "succeeded", count: 3 },
    { outcome: "failed", count: 2 },
  ];
  env.DB.captureAssessmentAttemptRows = [
    { outcome: "succeeded", count: 4 },
    { outcome: "failed", count: 1 },
  ];
  const originalNow = Date.now;
  Date.now = () => now;
  try {
    const response = await handleAdminRequest(request("/admin/api/overview"), env);
    const body = await response.json();
    const evidence = body.capture_efficiency.last_30_days.capture_intelligence;
    assert.deepEqual(evidence.decisions, {
      candidate_opportunities: 2,
      provider_failures: 0,
      deterministic_ineligibility_reasons: { validator_only_reuse: 0, missing_screenshot: 0, invalid_schedule: 0,
        stale_screenshot: 0, missing_history: 1, unstable_screenshots: 0, capture_fault: 0, recommendation_not_qualified: 0 },
      recommendations: { capture_now: 0, skip_once: 2, other: 0 },
      assessment_count: 2,
      observed_count: 1,
      unobserved_count: 1,
      mature_unobserved_count: 1,
      automatic_schedule_actions: { pending: 1, applied: 1, cancelled: 0 },
      policy_versions: [
        { version: "capture-policy-v3-auto-skip", assessments: 1 },
        { version: "legacy", assessments: 1 },
      ],
      model_versions: [
        { model: "jev-1", assessments: 1 },
        { model: "jev-2", assessments: 1 },
      ],
      skip_suggestions: {
        total: 2,
        distinct_targets: 2,
        confidence_qualified: 1,
        recorded_defer_actions: 0,
        observed_count: 1,
        changed: 0,
        unchanged: 1,
        failed: 0,
        validator_unchanged: 0,
        budget_deferred: 0,
        unobserved: 1,
        mature_unobserved: 1,
        screenshot_outcome_count: 1,
        unchanged_screenshot_rate: 1,
      },
      on_demand_attempts: { total: 5, succeeded: 4, failed: 1, failure_rate: 0.2 },
    });
    assert.deepEqual(evidence.quality_reasons, {
      incomplete: { loading: 2, missing_content: 0, authentication: 0, layout: 0, other: 0, unspecified: 1 },
      incomplete_total: 3,
    });
    assert.equal(evidence.runtime_sources.measured_samples, 2);
    assert.equal(evidence.runtime_sources.measured_successful_samples, 2);
    assert.equal(evidence.runtime_sources.measured_failed_samples, 0);
    assert.equal(evidence.runtime_sources.reserve_estimated_samples, 3);
    assert.equal(evidence.runtime_sources.browser_ms_header_status.missing, 3);
    assert.equal(evidence.runtime_sources.provider_reported_browser_ms, 1_234);
    assert.equal(evidence.runtime_sources.reserve_estimated_browser_ms, 180_000);
    assert.equal(evidence.runtime_sources.unknown_browser_ms, null);
    assert.equal(evidence.runtime_sources.billable_browser_ms, null);
    assert.equal(evidence.runtime_sources.browser_run_elapsed_ms, 23_000);
    assert.equal(evidence.readiness_outcomes.selector.failure_rate, 1);
    assert.deepEqual(evidence.playlist_readiness_assessments, {
      assessment_count: 3,
      deterministic_status: { ready: 2, review: 1, blocked: 0 },
      model_versions: [{ model: "jev-2", assessments: 3 }],
      attempts: { total: 5, succeeded: 3, failed: 2, failure_rate: 0.4 },
    });
    assert.doesNotMatch(JSON.stringify(evidence), /decision_json|capture_id|https?:/);
  } finally { Date.now = originalNow; }
});

test("latest capture decisions expose only validated JEV suggestion and risk fields", async () => {
  const env = testEnvironment();
  env.DB.captureDecisions = [{
    capture_id: captureID,
    due_at: 2_000,
    assessed_at: 1_900,
    action: "capture",
    policy_version: "capture-policy-v2",
    reason: "Keep the schedule when evidence is insufficient.",
    observed_at: 2_200,
    observed_result: "changed",
    observed_delay_ms: 200,
    state_json: JSON.stringify({ capture_duration: { reserve_review: "possible_overestimate" } }),
    decision_json: JSON.stringify({ answers: {
      duration_review: { type: "choice", choice: "review_overestimate", probabilities: { keep_current: 0.05, review_overestimate: 0.9, review_underestimate: 0.05 }, confidence: 0.9 },
      recommendation: { type: "choice", choice: "skip_once", probabilities: { capture_now: 0.09, skip_once: 0.91 }, confidence: 0.91 },
      risk: { type: "score", score: 0, legend: { 0: "Low", 1: "Moderate", 2: "High" }, probabilities: { 0: 0.89, 1: 0.1, 2: 0.01 }, confidence: 0.89 },
    }, provider_debug: "must not be returned" }),
  }];

  const response = await handleAdminRequest(request("/admin/api/capture-decisions"), env);
  const [decision] = await response.json();
  assert.equal(response.status, 200);
  assert.equal(decision.suggestion, "skip_once");
  assert.equal(decision.policy_version, "capture-policy-v2");
  assert.deepEqual(decision.risk, { score: 0, label: "Low", confidence: 0.89 });
  assert.equal(decision.observed_result, "changed");
  assert.equal(decision.duration_review, "review_overestimate");
  assert.doesNotMatch(JSON.stringify(decision), /provider_debug|state_json|decision_json/);
});

test("capture forecast API returns a queryable daily projection and account-wide quota metadata", async () => {
  const env = testEnvironment();
  const day = new Date().toISOString().slice(0, 10);
  env.DAILY_BROWSER_BUDGET_MS = "540000";
  env.DB.captureUsage = { usage_day: day, browser_ms: 42_000 };
  const scheduledTarget = {
    capture_id: captureID,
    url: "https://status.example.com/",
    name: "Status",
    capture_interval_seconds: 3600,
    last_success_at: 100,
    schedule_reviewed_at: 100,
    active_in_playlist: 1,
  };
  env.DB.captureTarget = scheduledTarget;
  env.DB.captureTargets = [scheduledTarget];
  env.DB.captureRuntimeAverages = [{ capture_id: captureID, average_browser_ms: 2100, sample_count: 4,
    response_header_browser_ms_total: 8400, reserve_browser_ms_total: 0, unknown_browser_ms_total: 0 }];

  const response = await handleAdminRequest(request("/admin/api/capture-forecast"), env);
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.plan, "workers-free");
  assert.equal(body.quota_scope, "account-wide");
  assert.equal(body.other_account_usage_included, false);
  assert.deepEqual(body.daily_usage, {
    day,
    accounted_ms: 42_000,
    budget_ms: 540_000,
    free_plan_limit_ms: 600_000,
    remaining_ms: 498_000,
  });
  assert.equal(body.forecast.total_estimated_ms, 50_400);
  assert.equal(body.forecast.sites[0].capture_id, captureID);
  assert.equal(body.forecast.sites[0].estimated_browser_ms_per_day, 50_400);
  assert.equal(body.forecast.sites[0].runtime_source, "site-history");
  assert.deepEqual(body.forecast.sites[0].estimated_browser_ms_per_day_by_source, {
    response_header: 50_400, reserve: 0, unknown: 0,
  });
  assert.deepEqual(body.forecast.estimated_browser_ms_per_day_by_source, {
    response_header: 50_400, reserve: 0, unknown: 0,
  });

  const scheduleResponse = await handleAdminRequest(request(`/admin/api/captures/${captureID}`, {
    method: "PATCH",
    body: { capture_interval_seconds: 21_600 },
  }), env);
  assert.equal(scheduleResponse.status, 200);
  const refreshed = await handleAdminRequest(request("/admin/api/capture-forecast"), env);
  assert.equal((await refreshed.json()).forecast.total_estimated_ms, 8400);
});

test("capture forecast API is read-only", async () => {
  const env = testEnvironment();
  const response = await handleAdminRequest(request("/admin/api/capture-forecast", { method: "POST", body: {} }), env);
  assert.equal(response.status, 405);
  assert.equal(response.headers.get("allow"), "GET");
});

test("capture duration API returns bounded per-attempt samples with source-separated summary", async () => {
  const env = testEnvironment();
  env.DB.captureTarget = { capture_id: captureID };
  env.DB.captureDurationSamples = [
    { sample_id: "attempt-3", capture_id: captureID, job_id: "job-3", attempt: 1, sampled_at: 3000,
      browser_ms: 1200, browser_ms_source: "response_header", reserve_ms: 60_000,
      browser_run_elapsed_ms: 1400, capture_elapsed_ms: 1800, outcome: "succeeded", readiness_mode: "domcontentloaded", readiness_selector: null },
    { sample_id: "attempt-2", capture_id: captureID, job_id: "job-2", attempt: 1, sampled_at: 2000,
      browser_ms: 60_000, browser_ms_source: "reserve", reserve_ms: 60_000,
      browser_run_elapsed_ms: 61_000, capture_elapsed_ms: 62_000, outcome: "failed", readiness_mode: "selector", readiness_selector: "main.ready" },
    { sample_id: "attempt-1", capture_id: captureID, job_id: "job-1", attempt: 1, sampled_at: 1000,
      browser_ms: 0, browser_ms_source: "unknown", reserve_ms: 60_000,
      browser_run_elapsed_ms: 500, capture_elapsed_ms: 500, outcome: "failed", readiness_mode: "domcontentloaded", readiness_selector: null },
  ];

  const response = await handleAdminRequest(request(`/admin/api/captures/${captureID}/duration-samples?limit=2`), env);
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.capture_id, captureID);
  assert.equal(body.configured_reserve_ms, 60_000);
  assert.deepEqual(body.samples.map(({ sample_id, browser_ms_source }) => [sample_id, browser_ms_source]), [
    ["attempt-3", "response_header"], ["attempt-2", "reserve"],
  ]);
  assert.equal(body.samples[1].readiness_selector, "main.ready");
  assert.equal(body.next_before, 2000);
  assert.equal(body.summary.measured_sample_count, 1);
  assert.equal(body.summary.reserve_estimated_sample_count, 1);
  assert.equal(body.summary.unknown_sample_count, 1);
  assert.equal(body.summary.measured_p50_ms, 1200);
});

test("capture duration API validates site IDs and query bounds and stays read-only", async () => {
  const env = testEnvironment();
  assert.equal((await handleAdminRequest(request("/admin/api/captures/not-a-uuid/duration-samples"), env)).status, 400);
  env.DB.captureTarget = { capture_id: captureID };
  assert.equal((await handleAdminRequest(request(`/admin/api/captures/${captureID}/duration-samples?limit=1000`), env)).status, 400);
  const response = await handleAdminRequest(request(`/admin/api/captures/${captureID}/duration-samples`, { method: "POST", body: {} }), env);
  assert.equal(response.status, 405);
  assert.equal(response.headers.get("allow"), "GET");
  assert.equal(env.DB.mutationCalls, 0);
});

test("overview identifies an Access-protected management deployment", async () => {
  const env = testEnvironment({ accessRequired: true });
  const response = await handleAdminRequest(request("/admin/api/overview"), env, {
    access: { async getIdentity() { return { email: "admin@example.com" }; } },
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).environment, "production");
});

test("overview labels key-based devices without exposing their public keys", async () => {
  const env = testEnvironment();
  const publicKey = Buffer.alloc(32, 9).toString("base64url");
  env.DB.devices.get("pi-office").public_key = publicKey;
  env.DB.devices.get("pi-office").token_hash = null;
  const response = await handleAdminRequest(request("/admin/api/overview"), env);
  const overview = await response.json();
  assert.equal(overview.devices[0].auth_type, "key");
  assert.equal(JSON.stringify(overview).includes(publicKey), false);
});

test("overview keeps an older active playlist visible in the revision list", async () => {
  const env = testEnvironment();
  for (let index = 0; index < 100; index += 1) {
    const playlistID = `staged-${index}`;
    env.DB.playlists.set(`${playlistID}:r-new`, {
      playlist_id: playlistID,
      revision: "r-new",
      rotation_interval: rotation,
      created_at: 1000 + index,
      assets: [],
    });
  }

  const response = await handleAdminRequest(request("/admin/api/overview"), env);
  const overview = await response.json();

  assert.equal(overview.playlists.length, 100);
  assert.deepEqual(overview.playlists[0], {
    playlist_id: "welcome",
    revision: "revision-1",
    rotation_interval: rotation,
    created_at: 100,
    asset_count: 1,
    revision_count: 1,
    active: true,
  });
});

test("overview reports the full playlist revision count when the list is capped", async () => {
  const env = testEnvironment();
  for (let index = 0; index < 101; index += 1) {
    const revision = `r-${index}`;
    env.DB.playlists.set(`operations:${revision}`, {
      playlist_id: "operations",
      revision,
      rotation_interval: rotation,
      created_at: 1000 + index,
      assets: [],
    });
  }

  const response = await handleAdminRequest(request("/admin/api/overview"), env);
  const overview = await response.json();
  const operations = overview.playlists.find((playlist) => playlist.playlist_id === "operations");

  assert.ok(operations);
  assert.equal(operations.revision_count, 101);
});

test("enrollment codes are stored only as hashes and are audited", async () => {
  const env = testEnvironment();
  const response = await handleAdminRequest(request("/admin/api/enrollment-codes", {
    method: "POST", body: { expires_in_minutes: 30 },
  }), env);
  assert.equal(response.status, 201);
  const { code, expires_at } = await response.json();
  assert.equal(typeof code, "string");
  assert.equal(code.length > 20, true);
  assert.equal(env.DB.enrollments[0].code_hash, await sha256Hex(code));
  assert.equal(env.DB.enrollments[0].expires_at, expires_at);
  assert.equal(JSON.stringify(env.DB.auditEvents).includes(code), false);
});

test("PNG upload is content-addressed and rejects non-PNG bytes", async () => {
  const env = testEnvironment();
  const png = new Uint8Array(await readFile(new URL("../../../agent/defaults/assets/service-health.png", import.meta.url)));
  const response = await handleAdminRequest(new Request("https://worker.test/admin/api/assets", {
    method: "POST", headers: { "Content-Type": "image/png" }, body: png,
  }), env);
  assert.equal(response.status, 201);
  const asset = await response.json();
  assert.equal(asset.sha256.length, 64);
  assert.equal(asset.size, png.byteLength);
  assert.deepEqual(env.writes, ["assets/" + asset.sha256]);

  const invalid = await handleAdminRequest(new Request("https://worker.test/admin/api/assets", {
    method: "POST", headers: { "Content-Type": "image/png" }, body: new Uint8Array([1, 2, 3]),
  }), env);
  assert.equal(invalid.status, 400);
});

test("playlist image previews require an existing playlist reference", async () => {
  const env = testEnvironment();
  const imageBytes = new Uint8Array([137, 80, 78, 71]);
  env.objects.set("assets/" + digest, imageBytes);

  const preview = await handleAdminRequest(request(`/admin/api/assets/${digest}`), env);
  assert.equal(preview.status, 200);
  assert.equal(preview.headers.get("Content-Type"), "image/png");
  assert.equal(preview.headers.get("Cache-Control"), "private, no-store");
  assert.deepEqual(new Uint8Array(await preview.arrayBuffer()), imageBytes);

  const unreferenced = await handleAdminRequest(request(`/admin/api/assets/${"c".repeat(64)}`), env);
  assert.equal(unreferenced.status, 404);
});

test("playlist revisions are staged, then explicitly activated", async () => {
  const env = testEnvironment();
  env.objects.set("assets/" + digest, new Uint8Array([1, 2, 3, 4]));
  const staged = await handleAdminRequest(request("/admin/api/playlists", {
    method: "POST",
    body: { id: "operations", rotation_interval: "90s", assets: [{ sha256: digest, size: 4 }] },
  }), env);
  assert.equal(staged.status, 201);
  const revision = (await staged.json()).revision;
  assert.match(revision, /^r-[a-f0-9]{32}$/);
  assert.deepEqual(env.DB.activePlaylist, { playlist_id: "welcome", revision: "revision-1" });

  const activated = await handleAdminRequest(request("/admin/api/active-playlist", {
    method: "PUT", body: { playlist_id: "operations", revision },
  }), env);
  assert.equal(activated.status, 200);
  assert.deepEqual(env.DB.activePlaylist, { playlist_id: "operations", revision });
  assert.equal(env.DB.auditEvents.some((event) => event.event_type === "playlist.activated"), true);
});

test("playlist readiness reports stale capture items, missing assets, and device recipients", async () => {
  const env = testEnvironment();
  const now = 40 * 24 * 60 * 60 * 1000;
  const stored = "b".repeat(64);
  const placeholder = "c".repeat(64);
  env.DB.playlists.set("operations:rev-2", {
    playlist_id: "operations", revision: "rev-2", rotation_interval: rotation, created_at: now,
    assets: [{ sha256: digest, size: 4 }, { sha256: stored, size: 5 }],
  });
  env.objects.set(`assets/${digest}`, new Uint8Array([1, 2, 3, 4]));
  env.objects.set(`assets/${placeholder}`, new Uint8Array([5, 6, 7]));
  env.DB.playlistReadinessCaptures = [{
    position: 2,
    capture_id: captureID,
    enabled: 1,
    schedule_reviewed_at: now - 31 * 24 * 60 * 60 * 1000,
    last_success_at: now - 31 * 24 * 60 * 60 * 1000,
    current_sha256: "d".repeat(64),
    current_size: 4,
    placeholder_sha256: placeholder,
    placeholder_size: 3,
  }];
  env.DB.readinessDevices = [
    { device_id: "pi-current", enabled: 1, applied_playlist_id: "operations", applied_revision: "rev-2", health_status: "healthy" },
    { device_id: "pi-old", enabled: 1, applied_playlist_id: "operations", applied_revision: "rev-1", health_status: "offline" },
  ];
  const originalNow = Date.now;
  Date.now = () => now;
  try {
    const response = await handleAdminRequest(request("/admin/api/playlists/operations/rev-2/readiness"), env);
    const readiness = await response.json();
    assert.equal(response.status, 200);
    assert.equal(readiness.status, "blocked");
    assert.equal(readiness.summary.missing_assets, 1);
    assert.equal(readiness.summary.stale_captures, 1);
    assert.equal(readiness.summary.devices_to_update, 1);
    assert.deepEqual(readiness.devices_to_update.map(({ device_id }) => device_id), ["pi-old"]);
    assert.deepEqual(readiness.items.map(({ label, status }) => [label, status]), [
      ["Image 1", "ready"], ["Image 2", "missing"], ["Capture 1", "stale"],
    ]);
  } finally { Date.now = originalNow; }
});

test("playlist readiness assessment stores typed JEV output without sending identifiers", async () => {
  const env = testEnvironment();
  env.OPENROUTER_API_KEY = "test-secret";
  env.DB.playlists.set("operations:rev-2", {
    playlist_id: "operations", revision: "rev-2", rotation_interval: rotation, created_at: 1, assets: [],
  });
  env.DB.readinessDevices = [{ device_id: "pi-sensitive", enabled: 1, applied_playlist_id: null, applied_revision: null }];
  env.DB.batchDelayMs = 100;
  env.DB.batchDelayCount = 1;
  let sentState: unknown;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(String(options?.body));
    sentState = body.state;
    return Response.json({ model: "typesafe/jev-test", answers: {
      assessment: { type: "choice", choice: "ready", probabilities: { ready: 0.9, review: 0.05, blocked: 0.05 }, confidence: 0.9 },
      risk: { type: "score", score: 0.5, legend: { 0: "Low", 1: "Moderate", 2: "High" }, probabilities: { 0: 0.5, 1: 0.5, 2: 0 }, confidence: 0.9 },
    } });
  };
  try {
    const response = await handleAdminRequest(request("/admin/api/jev/playlist-readiness-assessment", {
      method: "POST", body: { playlist_id: "operations", revision: "rev-2" },
    }), env);
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.latest_assessment.answers.assessment.choice, "ready");
    assert.equal(body.latest_assessment.answers.risk.label, "Low");
    assert.equal(body.latest_assessment.observed_outcome, null);
    assert.deepEqual(env.DB.activePlaylist, { playlist_id: "welcome", revision: "revision-1" });
    assert.equal(env.DB.playlistReadinessAssessments.length, 1);
    assert.equal(env.DB.jevAssessmentAttempts.length, 1);
    assert.equal(env.DB.jevAssessmentAttempts[0].assessment_type, "playlist_readiness");
    assert.equal(env.DB.jevAssessmentAttempts[0].outcome, "succeeded");
    assert.ok(env.DB.jevAssessmentAttempts[0].duration_ms < env.DB.batchDelayMs,
      "JEV duration excludes the delayed assessment persistence batch");
    assert.equal(env.DB.jevAssessmentAttempts[0].model, "typesafe/jev-test");
    assert.equal(env.DB.jevAssessmentAttempts[0].error_status, null);
    assert.equal(env.DB.playlistReadinessPlaylistReads, 1);
    assert.doesNotMatch(JSON.stringify(sentState), /pi-sensitive|operations|rev-2/);
    assert.doesNotMatch(JSON.stringify(body.latest_assessment), /private_context|provider_debug/);

    const refreshedResponse = await handleAdminRequest(request("/admin/api/playlists/operations/rev-2/readiness"), env);
    const refreshed = await refreshedResponse.json();
    assert.equal(refreshed.latest_assessment.observed_outcome, "not_activated");
    assert.equal(env.DB.playlistReadinessPlaylistReads, 2);
  } finally { globalThis.fetch = originalFetch; }
});

test("playlist readiness records a sanitized failed attempt when JEV is unavailable", async () => {
  const env = testEnvironment();
  env.OPENROUTER_API_KEY = "test-secret";
  env.DB.playlists.set("operations:rev-2", {
    playlist_id: "operations", revision: "rev-2", rotation_interval: rotation, created_at: 1, assets: [],
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("private provider diagnostics", { status: 503 });
  try {
    const response = await handleAdminRequest(request("/admin/api/jev/playlist-readiness-assessment", {
      method: "POST", body: { playlist_id: "operations", revision: "rev-2" },
    }), env);
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { error: "Analysis is temporarily unavailable. Try again shortly." });
    assert.equal(env.DB.playlistReadinessAssessments.length, 0);
    assert.equal(env.DB.jevAssessmentAttempts.length, 1);
    assert.equal(env.DB.jevAssessmentAttempts[0].outcome, "failed");
    assert.equal(env.DB.jevAssessmentAttempts[0].error_status, 502);
    assert.equal(env.DB.jevAssessmentAttempts[0].model, null);
    assert.doesNotMatch(JSON.stringify(env.DB.jevAssessmentAttempts), /private provider diagnostics|operations|rev-2/);
  } finally { globalThis.fetch = originalFetch; }
});

test("playlist activation rechecks deterministic missing asset blockers", async () => {
  const env = testEnvironment();
  env.DB.playlists.set("operations:rev-2", {
    playlist_id: "operations", revision: "rev-2", rotation_interval: rotation, created_at: 1,
    assets: [{ sha256: "e".repeat(64), size: 10 }],
  });
  const response = await handleAdminRequest(request("/admin/api/active-playlist", {
    method: "PUT", body: { playlist_id: "operations", revision: "rev-2" },
  }), env);
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "This revision has missing assets or disabled capture items. Review readiness before activation." });
  assert.deepEqual(env.DB.activePlaylist, { playlist_id: "welcome", revision: "revision-1" });
  assert.equal(env.DB.auditEvents.some((event) => event.event_type === "playlist.activated"), false);
});

test("playlist API rejects rotation intervals outside the published set", async () => {
  const env = testEnvironment();
  env.objects.set("assets/" + digest, new Uint8Array([1, 2, 3, 4]));
  const response = await handleAdminRequest(request("/admin/api/playlists", {
    method: "POST", body: { id: "operations", rotation_interval: "45s", assets: [{ sha256: digest, size: 4 }] },
  }), env);
  assert.equal(response.status, 400);
});

test("playlist API defaults omitted rotation intervals to 90 seconds", async () => {
  const env = testEnvironment();
  env.objects.set("assets/" + digest, new Uint8Array([1, 2, 3, 4]));
  const response = await handleAdminRequest(request("/admin/api/playlists", {
    method: "POST", body: { id: "operations", assets: [{ sha256: digest, size: 4 }] },
  }), env);
  assert.equal(response.status, 201);
  assert.equal((await response.json()).rotation_interval, "90s");
});

test("interval API exposes the seven supported capture choices and defaults", async () => {
  const response = await handleAdminRequest(request("/admin/api/intervals"), testEnvironment());
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    capture: { unit: "seconds", default: 86400, options: [
      { value: 900, label: "15 minutes" }, { value: 1800, label: "30 minutes" },
      { value: 3600, label: "1 hour" }, { value: 10800, label: "3 hours" },
      { value: 21600, label: "6 hours" }, { value: 43200, label: "12 hours" }, { value: 86400, label: "24 hours" },
    ] },
    rotation: { unit: "duration", default: "90s", options: [
      { value: "30s", label: "30 seconds" }, { value: "60s", label: "60 seconds" },
      { value: "90s", label: "90 seconds" }, { value: "120s", label: "120 seconds" }, { value: "5m", label: "5 minutes" },
    ] },
  });
});

test("capture target interval can be changed through the API", async () => {
  const env = testEnvironment();
  env.DB.captureTarget = { capture_id: captureID, capture_interval_seconds: 3600, next_due_at: 123, last_success_at: null };
  const response = await handleAdminRequest(request(`/admin/api/captures/${captureID}`, {
    method: "PATCH", body: { capture_interval_seconds: 21600 },
  }), env);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { capture_id: captureID, capture_interval_seconds: 21600 });
  assert.equal(env.DB.captureTarget.capture_interval_seconds, 21600);
  assert.ok(Number.isSafeInteger(env.DB.captureTarget.schedule_reviewed_at));
});

test("capture target API accepts the new three-hour and twelve-hour intervals", async () => {
  for (const interval of [10800, 43200]) {
    const env = testEnvironment();
    env.DB.captureTarget = { capture_id: captureID, capture_interval_seconds: 3600, next_due_at: 123, last_success_at: null };
    const response = await handleAdminRequest(request(`/admin/api/captures/${captureID}`, {
      method: "PATCH", body: { capture_interval_seconds: interval },
    }), env);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { capture_id: captureID, capture_interval_seconds: interval });
    assert.equal(env.DB.captureTarget.capture_interval_seconds, interval);
  }
});

test("an existing pending site can be retrieved with the default unreviewed schedule", async () => {
  const env = testEnvironment();
  env.CAPTURE_ALLOWED_HOSTS = "example.com";
  env.DB.captureTarget = {
    capture_id: captureID, url: "https://example.com/", capture_interval_seconds: 86400,
    viewport_width: 1920, viewport_height: 1080, placeholder_sha256: digest, placeholder_size: 4,
    schedule_reviewed_at: null,
  };
  const response = await handleAdminRequest(request("/admin/api/capture-sites", {
    method: "POST", body: { url: "https://example.com/", viewport: { width: 1920, height: 1080 } },
  }), env);
  assert.equal(response.status, 200);
  const site = await response.json();
  assert.equal(site.capture_id, captureID);
  assert.equal(site.capture_interval_seconds, 86400);
  assert.equal(site.schedule_reviewed, false);
});

test("a playlist cannot include a site until its schedule has been reviewed", async () => {
  const env = testEnvironment();
  env.DB.captureTarget = {
    capture_id: captureID, url: "https://example.com/", capture_interval_seconds: 86400,
    viewport_width: 1920, viewport_height: 1080, placeholder_sha256: digest, placeholder_size: 4,
    schedule_reviewed_at: null,
  };
  const response = await handleAdminRequest(request("/admin/api/playlists", {
    method: "POST", body: { id: "operations", captures: [{ capture_id: captureID }] },
  }), env);
  assert.equal(response.status, 409);
  assert.equal(env.DB.playlists.has("operations:revision-1"), false);
});

test("playlist APIs reject creating sites inline", async () => {
  const env = testEnvironment();
  const response = await handleAdminRequest(request("/admin/api/playlists", {
    method: "POST", body: {
      id: "operations", captures: [{ url: "https://example.com/", capture_interval_seconds: 86400, viewport: { width: 1920, height: 1080 } }],
    },
  }), env);
  assert.equal(response.status, 400);
});

test("capture target interval API rejects values outside the supported set", async () => {
  const response = await handleAdminRequest(request(`/admin/api/captures/${captureID}`, {
    method: "PATCH", body: { capture_interval_seconds: 300 },
  }), testEnvironment());
  assert.equal(response.status, 400);
});

test("capture interval and manual-run routes reject methods for the other route", async () => {
  const capturePath = `/admin/api/captures/${captureID}`;
  for (const method of ["GET", "POST"]) {
    const response = await handleAdminRequest(request(capturePath, { method }), testEnvironment());
    assert.equal(response.status, 405);
    assert.equal(response.headers.get("Allow"), "PATCH, DELETE");
  }

  const runResponse = await handleAdminRequest(request(`${capturePath}/run`, {
    method: "PATCH", body: {},
  }), testEnvironment());
  assert.equal(runResponse.status, 405);
  assert.equal(runResponse.headers.get("Allow"), "POST");
});

test("playlist revision details return ordered asset references for editing", async () => {
  const env = testEnvironment();
  env.DB.playlists.set("operations:r-edit", {
    playlist_id: "operations",
    revision: "r-edit",
    rotation_interval: "60s",
    created_at: 200,
    assets: [
      { sha256: digest, size: 4 },
      { sha256: "b".repeat(64), size: 8 },
    ],
  });

  const response = await handleAdminRequest(request("/admin/api/playlists/operations/r-edit"), env);

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    playlist_id: "operations",
    revision: "r-edit",
    rotation_interval: "60s",
    assets: [
      { sha256: digest, size: 4 },
      { sha256: "b".repeat(64), size: 8 },
    ],
  });
});

test("playlist editing can remove an image, add an upload and stage a new revision", async () => {
  const env = testEnvironment();
  env.objects.set("assets/" + digest, new Uint8Array([1, 2, 3, 4]));
  const secondDigest = "b".repeat(64);
  env.objects.set("assets/" + secondDigest, new Uint8Array([5, 6, 7, 8]));
  const upload = await handleAdminRequest(new Request("https://worker.test/admin/api/assets", {
    method: "POST",
    headers: { "Content-Type": "image/png" },
    body: new Uint8Array(await readFile(new URL("../../../agent/defaults/assets/service-health.png", import.meta.url))),
  }), env);
  assert.equal(upload.status, 201);
  const uploadedAsset = await upload.json();
  env.DB.playlists.set("operations:r-edit", {
    playlist_id: "operations",
    revision: "r-edit",
    rotation_interval: "60s",
    created_at: 200,
    assets: [
      { sha256: digest, size: 4 },
      { sha256: secondDigest, size: 4 },
    ],
  });

  const edited = await handleAdminRequest(request("/admin/api/playlists", {
    method: "POST",
    body: {
      id: "operations",
      rotation_interval: "120s",
      assets: [
        { sha256: secondDigest, size: 4 },
        uploadedAsset,
      ],
    },
  }), env);

  assert.equal(edited.status, 201);
  const result = await edited.json();
  assert.equal(result.id, "operations");
  assert.equal(result.rotation_interval, "120s");
  assert.equal(result.asset_count, 2);
  assert.deepEqual(env.DB.playlists.get(`operations:${result.revision}`).assets, [
    { sha256: secondDigest, size: 4 },
    uploadedAsset,
  ]);
  assert.deepEqual(env.DB.playlists.get("operations:r-edit").assets, [
    { sha256: digest, size: 4 },
    { sha256: secondDigest, size: 4 },
  ]);
});

test("playlist staging rejects an asset that is missing from R2", async () => {
  const env = testEnvironment();
  const response = await handleAdminRequest(request("/admin/api/playlists", {
    method: "POST",
    body: { id: "broken", rotation_interval: "30s", assets: [{ sha256: digest, size: 4 }] },
  }), env);
  assert.equal(response.status, 409);
  assert.equal(env.DB.playlists.has("broken:revision-1"), false);
  assert.deepEqual(env.DB.activePlaylist, { playlist_id: "welcome", revision: "revision-1" });
});

test("inactive playlists and their revisions can be deleted without changing the active playlist", async () => {
  const env = testEnvironment();
  env.DB.playlists.set("operations:revision-2", {
    playlist_id: "operations",
    revision: "revision-2",
      rotation_interval: "60s",
    created_at: 200,
    assets: [{ sha256: digest, size: 4 }],
  });
  env.DB.playlists.set("operations:revision-1", {
    playlist_id: "operations",
    revision: "revision-1",
    rotation_interval: "30s",
    created_at: 100,
    assets: [{ sha256: digest, size: 4 }],
  });

  const response = await handleAdminRequest(request("/admin/api/playlists/operations", {
    method: "DELETE",
  }), env);

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { playlist_id: "operations", deleted_revisions: 2 });
  assert.deepEqual([...env.DB.playlists.keys()], ["welcome:revision-1"]);
  assert.deepEqual(env.DB.activePlaylist, { playlist_id: "welcome", revision: "revision-1" });
  assert.equal(env.DB.auditEvents.at(-1).event_type, "playlist.deleted");
  assert.deepEqual(JSON.parse(env.DB.auditEvents.at(-1).metadata_json), { revision_count: 2 });
});

test("the active playlist cannot be deleted", async () => {
  const env = testEnvironment();

  const response = await handleAdminRequest(request("/admin/api/playlists/welcome", {
    method: "DELETE",
  }), env);

  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "Please activate another playlist before deleting this one." });
  assert.equal(env.DB.playlists.has("welcome:revision-1"), true);
  assert.deepEqual(env.DB.activePlaylist, { playlist_id: "welcome", revision: "revision-1" });
  assert.equal(env.DB.auditEvents.length, 0);
});

test("deleting an unknown playlist returns not found", async () => {
  const env = testEnvironment();
  const response = await handleAdminRequest(request("/admin/api/playlists/missing", {
    method: "DELETE",
  }), env);
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: "That playlist could not be found." });
});

test("device status changes are recorded and token rotation returns the token once", async () => {
  const env = testEnvironment();
  const disabled = await handleAdminRequest(request("/admin/api/devices/pi-office", {
    method: "PATCH", body: { enabled: false },
  }), env);
  assert.equal(disabled.status, 200);
  assert.equal(env.DB.devices.get("pi-office").enabled, 0);

  const rejectedRotation = await handleAdminRequest(request("/admin/api/devices/pi-office/rotate", {
    method: "POST", body: "device_id=pi-office", headers: { "Content-Type": "application/x-www-form-urlencoded" },
  }), env);
  assert.equal(rejectedRotation.status, 415);

  const rotated = await handleAdminRequest(request("/admin/api/devices/pi-office/rotate", {
    method: "POST", body: {},
  }), env);
  assert.equal(rotated.status, 200);
  const { device_token } = await rotated.json();
  assert.equal(device_token.length, 64);
  assert.equal(env.DB.devices.get("pi-office").token_hash, await sha256Hex(device_token));
  assert.equal(JSON.stringify(env.DB.auditEvents).includes(device_token), false);
  assert.equal(env.DB.auditEvents.some((event) => event.event_type === "device.credential_rotated"), true);
  assert.equal(env.DB.auditEvents.at(-1).actor_id, "anonymous");
});

test("device health history returns its resolved history payload", async () => {
  const response = await handleAdminRequest(request("/admin/api/devices/pi-office/health-history"), testEnvironment());

  assert.equal(response.status, 200);
  const history = await response.json();
  assert.equal(history.device_id, "pi-office");
  assert.equal(history.enabled, true);
  assert.equal(Number.isSafeInteger(history.since), true);
  assert.deepEqual(history.samples, []);
  assert.deepEqual(history.events, []);
});

test("a device can be permanently removed through the admin API", async () => {
  const env = testEnvironment();
  env.DB.enrollmentRequests.push({ device_id: "pi-office", status: "pending" });

  const response = await handleAdminRequest(request("/admin/api/devices/pi-office", {
    method: "DELETE",
  }), env);

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { device_id: "pi-office", deleted: true });
  assert.equal(env.DB.devices.has("pi-office"), false);
  assert.equal(env.DB.auditEvents.at(-1).event_type, "device.deleted");
  assert.equal(env.DB.auditEvents.at(-1).subject_id, "pi-office");
  assert.equal(env.DB.enrollmentRequests[0].status, "rejected");
  assert.equal(env.DB.enrollmentRequests[0].actor_id, "anonymous");
  assert.equal(Number.isSafeInteger(env.DB.enrollmentRequests[0].decided_at), true);
});

test("removing an unknown device returns not found", async () => {
  const env = testEnvironment();
  const response = await handleAdminRequest(request("/admin/api/devices/missing", { method: "DELETE" }), env);
  assert.equal(response.status, 404);
  assert.equal(env.DB.auditEvents.length, 0);
});

test("device key authentication cannot be converted back to a bearer token", async () => {
  const env = testEnvironment();
  const device = env.DB.devices.get("pi-office");
  device.token_hash = null;
  device.public_key = Buffer.alloc(32, 9).toString("base64url");
  const response = await handleAdminRequest(request("/admin/api/devices/pi-office/rotate", {
    method: "POST", body: {},
  }), env);
  assert.equal(response.status, 409);
  assert.equal(device.token_hash, null);
  assert.equal(env.DB.auditEvents.some((event) => event.event_type === "device.credential_rotated"), false);
});

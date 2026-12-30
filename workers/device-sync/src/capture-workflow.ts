import { captureScreenshot, createCaptureRenderSpec, publishCaptureRenderResult, validateCaptureTargetURL, type BrowserUsageHeaderStatus, type CaptureTarget } from "./capture.ts";
import { cloudflareBrowserRunAccounting } from "./cloudflare-browser-run-accounting.ts";
import type { CaptureProviderAccounting } from "./capture-accounting.ts";
import type { CaptureProvider } from "./capture-provider.ts";
import type { CaptureRenderResult } from "./capture-provider.ts";
import { ASSET_RECONCILIATION_PAGE_SIZE, deleteUnreferencedAssets } from "./asset-maintenance.ts";
import { ASSET_WRITE_LEASE_MS, markAssetLiveStatement } from "./asset-registry.ts";
import { DEFAULT_CAPTURE_INTERVAL_SECONDS } from "./intervals.ts";
import { CAPTURE_AUTOMATION_ACTOR, isAutomaticCaptureMode } from "./capture-skip-policy.ts";
import { parseApiDashboardConfig, loadDashboardSources } from "./api-dashboard/index.ts";
import { dashboardSVG, renderDashboardPNG } from "./api-dashboard/render.ts";
import { isPNG, storePngAsset, MAX_ASSET_BYTES } from "./asset-store.ts";
import type { ApiHostRequestStats, DashboardDisplayModel, DashboardSource } from "./api-dashboard/model.ts";
import {
  CaptureAdmissionControlInvalidError,
  CaptureAdmissionControlMissingError,
  CaptureAdmissionControlReadError,
  CaptureAdmissionPausedError,
  readCaptureAdmissionState,
} from "./capture-admission.ts";

type CaptureEnv = ManagementBindings;
type DueTarget = { capture_id: string; next_due_at: number; capture_type: string };
const CAPTURE_ADMISSION_OPEN_SQL =
  "AND EXISTS (SELECT 1 FROM capture_admission_control c WHERE c.singleton = 1 AND typeof(c.paused) = 'integer' AND c.paused = 0 " +
  "AND typeof(c.changed_at) = 'integer' AND c.changed_at >= 0 AND typeof(c.changed_by) = 'text' AND length(c.changed_by) BETWEEN 1 AND 254)";
type CaptureJob = CaptureTarget & { job_id: string; capture_id: string; status: string; attempts: number; retry_cycle_attempts: number; recovery_attempts: number; retry_after_at: number | null; lease_until: number | null; execution_generation: number; scheduled_due_at: number | null; enabled: number; capture_interval_seconds: number; current_sha256: string | null; current_size: number | null; validator_etag: string | null; validator_last_modified: string | null; capture_type: string; capture_provider: "cloudflare" | "capture_node"; capture_node_id: string | null; capture_provider_scope: string; api_sources_json: string | null; api_status_json: string | null; api_content_hash: string | null };
type RecoveryJob = Pick<CaptureJob, "job_id" | "capture_id" | "status" | "recovery_attempts" | "retry_after_at" | "lease_until" | "scheduled_due_at" | "enabled" | "capture_interval_seconds">;
type ValidatorTarget = Pick<CaptureJob, "url" | "current_sha256" | "current_size" | "validator_etag" | "validator_last_modified">;
type ValidatorResult = { unchanged: boolean; outcome: string; etag: string | null; lastModified: string | null };
type JobDecision = Pick<CaptureJob, "capture_id" | "scheduled_due_at">;
type CaptureMessage = Message<{ job_id?: unknown }>;
type CaptureFailureDetails = { message?: string; browserMs: number; browserMsHeaderStatus: BrowserUsageHeaderStatus; browserRunElapsedMs: number; browserStarted: boolean; retryable: boolean; stale: boolean };
type ApiDashboardOutcome = "complete" | "partial" | "all_failed" | null;
type ApiDashboardMetrics = {
  requestCount: number;
  notModifiedCount: number;
  cacheHitCount: number;
  failedRequestCount: number;
  responseBytes: number;
  sourceCount: number;
  unavailableSourceCount: number;
  staleSourceCount: number;
  outcome: ApiDashboardOutcome;
  hostRequestStats: ApiHostRequestStats[];
};

class ApiDashboardCaptureError extends Error {
  readonly retryable: boolean;
  constructor(message: string, retryable: boolean) {
    super(message);
    this.name = "ApiDashboardCaptureError";
    this.retryable = retryable;
  }
}

const MAX_CAPTURE_ATTEMPTS = 3;
const MAX_CAPTURE_RECOVERIES = 3;
const MAX_CAPTURE_HISTORY = 10;
const CAPTURE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const RUNNING_LEASE_MS = 3 * 60 * 1000;
const QUEUE_DISPATCH_LEASE_MS = 30 * 1000;
const QUEUE_REPUBLISH_AFTER_MS = 5 * 60 * 1000;
const QUEUE_REPUBLISH_MAX_MS = 30 * 60 * 1000;
const RETRY_DELAYS_SECONDS = [60, 180];
const RECOVERY_DELAYS_SECONDS = [60, 180, 300];
const QUEUE_DISPATCH_RETRY_DELAYS_SECONDS = [15, 60, 180, 300];
export const CAPTURE_DEAD_LETTER_QUEUE_NAME = "ribbonfish-capture-dead-letter";
const MAX_PENDING_CAPTURE_JOBS = 100;
const CAPTURE_VALIDATOR_TIMEOUT_MS = 5_000;

function summarizeApiDashboardSources(sources: DashboardSource[], hostRequestStats: ApiHostRequestStats[]): ApiDashboardMetrics {
  const activeSources = sources.filter((source) => !source.disabled);
  const unavailableSourceCount = activeSources.filter((source) => source.freshness === "unavailable").length;
  const staleSourceCount = activeSources.filter((source) => source.freshness === "stale").length;
  return {
    requestCount: sources.reduce((sum, source) => sum + (source.requestStats?.requestCount ?? 0), 0),
    notModifiedCount: sources.reduce((sum, source) => sum + (source.requestStats?.notModifiedCount ?? 0), 0),
    cacheHitCount: sources.reduce((sum, source) => sum + (source.requestStats?.cacheHitCount ?? 0), 0),
    failedRequestCount: sources.reduce((sum, source) => sum + (source.requestStats?.failedRequestCount ?? 0), 0),
    responseBytes: sources.reduce((sum, source) => sum + (source.requestStats?.responseBytes ?? 0), 0),
    sourceCount: sources.length,
    unavailableSourceCount,
    staleSourceCount,
    outcome: activeSources.length === 0 || unavailableSourceCount === activeSources.length ? "all_failed" : unavailableSourceCount || staleSourceCount ? "partial" : "complete",
    hostRequestStats,
  };
}

function updateApiDashboardJobStatement(db: D1Database, jobID: string, {
  fetchMs, renderMs, totalMs, assetReused, contentHashMatch, renderFailed, metrics,
}: {
  fetchMs: number;
  renderMs: number;
  totalMs: number;
  assetReused: boolean;
  contentHashMatch: boolean;
  renderFailed: boolean;
  metrics: ApiDashboardMetrics | null;
}) {
  return db.prepare(
    "UPDATE capture_jobs SET api_fetch_ms = ?, api_render_ms = ?, api_asset_reused = ?, api_total_ms = ?, " +
    "api_request_count = ?, api_not_modified_count = ?, api_cache_hit_count = ?, api_failed_request_count = ?, api_response_bytes = ?, " +
    "api_source_count = ?, api_unavailable_source_count = ?, api_stale_source_count = ?, api_host_request_stats_json = ?, api_content_hash_match = ?, api_render_failed = ?, api_outcome = ? " +
    "WHERE job_id = ?",
  ).bind(fetchMs, renderMs, assetReused ? 1 : 0, totalMs,
    metrics?.requestCount ?? 0, metrics?.notModifiedCount ?? 0, metrics?.cacheHitCount ?? 0, metrics?.failedRequestCount ?? 0, metrics?.responseBytes ?? 0,
    metrics?.sourceCount ?? 0, metrics?.unavailableSourceCount ?? 0, metrics?.staleSourceCount ?? 0,
    JSON.stringify(metrics?.hostRequestStats ?? []), contentHashMatch ? 1 : 0, renderFailed ? 1 : 0,
    metrics?.outcome ?? null, jobID);
}

export class CaptureTargetNotAllowedError extends Error {
  constructor() {
    super("That webpage capture host is not on the configured capture allowlist.");
    this.name = "CaptureTargetNotAllowedError";
  }
}

async function insertCaptureJob(
  env: CaptureEnv,
  jobID: string,
  captureID: string,
  now: number,
  scheduledDueAt: number | null,
) {
  try {
    return await env.DB.prepare(
      "INSERT OR IGNORE INTO capture_jobs (job_id, capture_id, status, attempts, created_at, validator_outcome, result_kind, scheduled_due_at, " +
      "browser_ms_total, browser_ms_response_header, browser_ms_reserve, browser_ms_legacy_unknown) " +
      "VALUES (?, ?, 'queued', 0, ?, 'unknown', 'screenshot', ?, 0, 0, 0, 0)",
    ).bind(jobID, captureID, now, scheduledDueAt).run();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("capture_admission_paused")) {
      throw new CaptureAdmissionPausedError();
    }
    if (message.includes("capture_admission_control_missing")) throw new CaptureAdmissionControlMissingError();
    if (message.includes("capture_admission_control_invalid")) throw new CaptureAdmissionControlInvalidError();
    throw error;
  }
}

async function captureDispatchSkip(env: CaptureEnv): Promise<{ reason?: string } | null> {
  if (!env.CAPTURE_QUEUE || typeof env.CAPTURE_QUEUE.send !== "function") {
    return { reason: "capture_queue_unavailable" };
  }
  try {
    return (await readCaptureAdmissionState(env)).paused ? { reason: "capture_admission_paused" } : null;
  } catch (error) {
    if (error instanceof CaptureAdmissionControlMissingError) return { reason: "capture_admission_control_missing" };
    if (error instanceof CaptureAdmissionControlInvalidError) return { reason: "capture_admission_control_invalid" };
    if (error instanceof CaptureAdmissionControlReadError) return { reason: "capture_admission_read_failed" };
    return { reason: "capture_admission_unavailable" };
  }
}

export async function enqueueCapture(captureID: string, env: CaptureEnv, { now = Date.now(), scheduled = false } = {}) {
  const target = await env.DB.prepare(
    "SELECT capture_id, url, capture_interval_seconds, enabled, next_due_at, capture_type FROM capture_targets WHERE capture_id = ?",
  ).bind(captureID).first<{ enabled: number; url: string; capture_interval_seconds: number; next_due_at: number; capture_type: string }>();
  if (!target || target.enabled !== 1) return null;
  if (target.capture_type !== "api-dashboard") {
    try {
      validateCaptureTargetURL(target.url, env.CAPTURE_ALLOWED_HOSTS);
    } catch {
      throw new CaptureTargetNotAllowedError();
    }
  }

  const jobID = crypto.randomUUID();
  const inserted = await insertCaptureJob(env, jobID, captureID, now, scheduled ? target.next_due_at : null);
  if (inserted.meta?.changes !== 1) {
    const existing = await env.DB.prepare(
      "SELECT job_id, status FROM capture_jobs WHERE capture_id = ? AND status IN ('queued', 'running') ORDER BY created_at DESC LIMIT 1",
    ).bind(captureID).first<{ job_id: string; status: string }>();
    if (existing?.status === "queued") await dispatchCaptureOutbox(env, now, { jobID: existing.job_id });
    return existing ? { job_id: existing.job_id, queued: false, status: existing.status } : null;
  }
  if (scheduled) {
    await env.DB.prepare("UPDATE capture_targets SET next_due_at = ? WHERE capture_id = ?")
      .bind(now + target.capture_interval_seconds * 1000, captureID).run();
  }
  await dispatchCaptureOutbox(env, now, { jobID });
  return { job_id: jobID, queued: true, status: "queued" };
}

export async function dispatchDueCaptures(env: CaptureEnv, now = Date.now()) {
  const skip = await captureDispatchSkip(env);
  if (skip) return { enqueued: 0, skipped: true, ...skip };
  await cleanupStaleAutomaticCaptureSkips(env, now);
  const pending = await env.DB.prepare(
    "SELECT COUNT(*) AS count FROM capture_jobs WHERE status IN ('queued', 'running')",
  ).first<{ count: number }>();
  const capacity = Math.max(0, Math.min(MAX_PENDING_CAPTURE_JOBS, Number(env.CAPTURE_MAX_PENDING) || MAX_PENDING_CAPTURE_JOBS) - (pending?.count ?? 0));
  if (capacity === 0) return { enqueued: 0, skipped: false };
  // Staged targets receive a first or stale-image warmup; recurring captures stay active-playlist only.
  const due = await env.DB.prepare(
    "SELECT t.capture_id, t.next_due_at, t.capture_type FROM capture_targets t " +
    "WHERE t.enabled = 1 AND t.schedule_reviewed_at IS NOT NULL AND t.next_due_at <= ? " +
    "AND (EXISTS (SELECT 1 FROM playlist_capture_items p JOIN active_playlist a " +
    "ON a.playlist_id = p.playlist_id AND a.revision = p.revision WHERE p.capture_id = t.capture_id) " +
    "OR ((t.current_sha256 IS NULL OR t.last_success_at IS NULL OR t.last_success_at < ?) " +
    "AND EXISTS (SELECT 1 FROM playlist_capture_items p WHERE p.capture_id = t.capture_id))) " +
    "AND NOT EXISTS (SELECT 1 FROM capture_jobs j WHERE j.capture_id = t.capture_id AND j.status IN ('queued', 'running')) " +
    "ORDER BY t.next_due_at, t.created_at LIMIT ?",
  ).bind(now, now - CAPTURE_RETENTION_MS, capacity).all<DueTarget>();
  let enqueued = 0;
  for (const target of due.results ?? []) {
    if (target.capture_type !== "api-dashboard" && await consumeApprovedCaptureSkip(target, env, now)) continue;
    const stillDue = await env.DB.prepare(
      "SELECT 1 AS due FROM capture_targets WHERE capture_id = ? AND enabled = 1 AND next_due_at <= ?",
    ).bind(target.capture_id, now).first();
    if (!stillDue) continue;
    try {
      const result = await enqueueCapture(target.capture_id, env, { now, scheduled: true });
      if (result?.queued) enqueued += 1;
    } catch {
      // Leave the due time in place so the next scheduled tick can try the outbox again.
    }
  }
  return { enqueued, skipped: false };
}

/** Requeues captures whose worker died after claiming a D1 lease. Capture work still runs only on CAPTURE_QUEUE. */
export async function recoverStaleCaptureJobs(env: CaptureEnv, now = Date.now()) {
  const stale = await env.DB.prepare(
    "SELECT j.job_id, j.capture_id, j.status, j.recovery_attempts, j.retry_after_at, j.lease_until, j.scheduled_due_at, " +
    "t.enabled, t.capture_interval_seconds FROM capture_jobs j JOIN capture_targets t ON t.capture_id = j.capture_id " +
    "WHERE j.status = 'running' AND (j.lease_until IS NULL OR j.lease_until <= ?) ORDER BY j.lease_until, j.created_at LIMIT 100",
  ).bind(now).all<RecoveryJob>();
  let recovered = 0;
  let failed = 0;
  for (const job of stale.results ?? []) {
    const outcome = await stageCaptureRecovery(env, job, now, "Capture lease expired before the job finished.");
    if (outcome === "staged") recovered += 1;
    if (outcome === "failed") failed += 1;
  }
  return { recovered, failed };
}

/** Publishes queued jobs from the D1 outbox, including jobs stranded before their first queue send. */
export async function dispatchCaptureOutbox(env: CaptureEnv, now = Date.now(), { jobID }: { jobID?: string } = {}) {
  if (!env.CAPTURE_QUEUE || typeof env.CAPTURE_QUEUE.send !== "function") return { enqueued: 0, skipped: true };
  const due = await env.DB.prepare(
    "SELECT job_id, capture_id, retry_after_at, queue_dispatch_attempts FROM capture_jobs WHERE status = 'queued' " +
    "AND (retry_after_at IS NULL OR retry_after_at <= ?) " +
    "AND (queue_dispatch_after_at IS NULL OR queue_dispatch_after_at <= ?) " +
    "AND (queue_dispatch_lease_until IS NULL OR queue_dispatch_lease_until <= ?) " +
    "AND (? IS NULL OR job_id = ?) ORDER BY COALESCE(retry_after_at, queue_dispatch_after_at, created_at), created_at LIMIT 100",
  ).bind(now, now, now, jobID ?? null, jobID ?? null).all<{
    job_id: string; capture_id: string; retry_after_at: number | null; queue_dispatch_attempts: number;
  }>();
  let enqueued = 0;
  for (const job of due.results ?? []) {
    const leaseUntil = now + QUEUE_DISPATCH_LEASE_MS;
    const claimed = await env.DB.prepare(
      "UPDATE capture_jobs SET queue_dispatch_lease_until = ?, queue_dispatch_attempts = queue_dispatch_attempts + 1 " +
      "WHERE job_id = ? AND status = 'queued' AND (retry_after_at IS NULL OR retry_after_at <= ?) " +
      "AND (queue_dispatch_after_at IS NULL OR queue_dispatch_after_at <= ?) " +
      "AND (queue_dispatch_lease_until IS NULL OR queue_dispatch_lease_until <= ?)",
    ).bind(leaseUntil, job.job_id, now, now, now).run();
    if (claimed.meta?.changes !== 1) continue;
    const attempt = job.queue_dispatch_attempts + 1;
    try {
      await env.CAPTURE_QUEUE.send({ job_id: job.job_id });
    } catch (error) {
      const delaySeconds = QUEUE_DISPATCH_RETRY_DELAYS_SECONDS[
        Math.min(attempt - 1, QUEUE_DISPATCH_RETRY_DELAYS_SECONDS.length - 1)
      ];
      const retryAt = now + delaySeconds * 1000;
      await env.DB.prepare(
        "UPDATE capture_jobs SET queue_dispatch_after_at = ?, queue_dispatch_lease_until = NULL " +
        "WHERE job_id = ? AND status = 'queued' AND queue_dispatch_lease_until = ?",
      ).bind(retryAt, job.job_id, leaseUntil).run();
      console.error(JSON.stringify({ event: "capture_queue_publish_failed", job_id: job.job_id, capture_id: job.capture_id,
        dispatch_attempt: attempt, retry_after_at: retryAt,
        message: String(error instanceof Error ? error.message : error).slice(0, 160) }));
      continue;
    }

    enqueued += 1;
    const republishAfterAt = now + Math.min(QUEUE_REPUBLISH_AFTER_MS * 2 ** Math.min(attempt - 1, 3), QUEUE_REPUBLISH_MAX_MS);
    try {
      const checkpoint = await env.DB.prepare(
        "UPDATE capture_jobs SET retry_after_at = NULL, queue_dispatch_after_at = ?, queue_dispatch_lease_until = NULL " +
        "WHERE job_id = ? AND status = 'queued' AND queue_dispatch_lease_until = ?",
      ).bind(republishAfterAt, job.job_id, leaseUntil).run();
      console.log(JSON.stringify({ event: "capture_queue_published", job_id: job.job_id, capture_id: job.capture_id,
        dispatch_attempt: attempt, republish_after_at: republishAfterAt, checkpointed: checkpoint.meta?.changes === 1 }));
    } catch (error) {
      console.error(JSON.stringify({ event: "capture_queue_checkpoint_failed", job_id: job.job_id, capture_id: job.capture_id,
        dispatch_attempt: attempt, lease_expires_at: leaseUntil,
        message: String(error instanceof Error ? error.message : error).slice(0, 160) }));
    }
  }
  return { enqueued, skipped: false };
}

export async function handleCaptureDeadLetterQueue(batch: MessageBatch<{ job_id?: unknown }>, env: CaptureEnv, now = Date.now()) {
  for (const message of batch.messages ?? []) {
    const jobID = message.body?.job_id;
    if (typeof jobID !== "string" || !/^[0-9a-f-]{36}$/i.test(jobID)) {
      message.ack();
      continue;
    }
    const job = await env.DB.prepare(
      "SELECT j.job_id, j.capture_id, j.status, j.recovery_attempts, j.retry_after_at, j.lease_until, j.scheduled_due_at, " +
      "t.enabled, t.capture_interval_seconds FROM capture_jobs j JOIN capture_targets t ON t.capture_id = j.capture_id WHERE j.job_id = ?",
    ).bind(jobID).first<RecoveryJob>();
    if (!job || ["succeeded", "failed", "deferred"].includes(job.status)) {
      message.ack();
      continue;
    }
    const outcome = await stageCaptureRecovery(env, job, now, "Capture delivery reached the dead-letter queue.");
    console.log(JSON.stringify({ event: "capture_dead_letter_handled", job_id: jobID, capture_id: job.capture_id, outcome }));
    message.ack();
  }
}

async function stageCaptureRecovery(env: CaptureEnv, job: RecoveryJob, now: number, reason: string): Promise<"staged" | "failed" | "ignored"> {
  if (job.status !== "queued" && job.status !== "running") return "ignored";
  if (job.retry_after_at !== null) return "ignored";
  if (job.status === "running" && job.lease_until !== null && job.lease_until > now) return "ignored";
  if (job.recovery_attempts >= MAX_CAPTURE_RECOVERIES) {
    const error = "Capture stopped after its retry recovery limit was reached.";
    const result = await env.DB.batch([
      env.DB.prepare(
        "UPDATE capture_jobs SET status = 'failed', finished_at = ?, lease_until = NULL, retry_after_at = NULL, " +
        "queue_dispatch_after_at = NULL, queue_dispatch_lease_until = NULL, error = ? " +
        "WHERE job_id = ? AND status = ? AND recovery_attempts >= ? AND (status = 'queued' OR lease_until IS NULL OR lease_until <= ?) " +
        "RETURNING job_id",
      ).bind(now, error, job.job_id, job.status, MAX_CAPTURE_RECOVERIES, now),
      env.DB.prepare(
        "UPDATE capture_targets SET last_attempt_at = ?, last_error = ?, failure_count = failure_count + 1, next_due_at = ? " +
        "WHERE capture_id = ? AND changes() = 1",
      ).bind(now, error, now + job.capture_interval_seconds * 1000, job.capture_id),
    ]);
    if (!hasExactCaptureJobWitness(result[0], job.job_id)) return "ignored";
    await decisionObservationStatement(env.DB, job, "failed", now).run().catch(() => undefined);
    console.error(JSON.stringify({ event: "capture_recovery_exhausted", job_id: job.job_id, capture_id: job.capture_id,
      recovery_attempts: job.recovery_attempts }));
    return "failed";
  }

  const recoveryAttempts = job.recovery_attempts + 1;
  const delaySeconds = RECOVERY_DELAYS_SECONDS[Math.min(recoveryAttempts - 1, RECOVERY_DELAYS_SECONDS.length - 1)];
  const retryAfterAt = now + delaySeconds * 1000;
  const result = await env.DB.prepare(
    "UPDATE capture_jobs SET status = 'queued', retry_cycle_attempts = 0, recovery_attempts = ?, retry_after_at = ?, " +
    "queue_dispatch_attempts = 0, queue_dispatch_after_at = NULL, queue_dispatch_lease_until = NULL, " +
    "lease_until = NULL, finished_at = NULL, error = ? WHERE job_id = ? AND status = ? AND recovery_attempts = ? " +
    "AND (status = 'queued' OR lease_until IS NULL OR lease_until <= ?) RETURNING job_id",
  ).bind(recoveryAttempts, retryAfterAt, reason, job.job_id, job.status, job.recovery_attempts, now).all<{ job_id: string }>();
  if (result.results?.[0]?.job_id !== job.job_id) return "ignored";
  await env.DB.prepare("UPDATE capture_targets SET last_error = ? WHERE capture_id = ?")
    .bind(reason, job.capture_id).run();
  console.warn(JSON.stringify({ event: "capture_recovery_staged", job_id: job.job_id, capture_id: job.capture_id,
    reason, recovery_attempts: recoveryAttempts, retry_after_at: retryAfterAt }));
  return "staged";
}

async function consumeApprovedCaptureSkip(target: DueTarget, env: CaptureEnv, now: number) {
  const approval = await env.DB.prepare(
    "SELECT due_at, expires_at, actor_id FROM capture_skip_approvals WHERE capture_id = ?",
  ).bind(target.capture_id).first<{ due_at: number; expires_at: number; actor_id: string }>();
  if (!approval) return false;
  const automatic = approval.actor_id === CAPTURE_AUTOMATION_ACTOR;
  if (automatic && !isAutomaticCaptureMode(env.CAPTURE_ANALYSIS_MODE)) {
    await discardCaptureSkipApproval(target.capture_id, approval, env, now,
      "Effective CAPTURE_ANALYSIS_MODE is not automatic; the one-time JEV skip was cancelled.");
    return false;
  }
  if (approval.due_at !== target.next_due_at || approval.expires_at < now || approval.due_at > now) {
    await discardCaptureSkipApproval(target.capture_id, approval, env, now,
      approval.expires_at < now ? "The due-time approval expired before it could be applied." : "The capture schedule changed before the approved due time.");
    return false;
  }
  if (automatic) {
    const decision = await env.DB.prepare(
      "SELECT action, execution_status, action_next_due_at FROM capture_decisions WHERE capture_id = ? AND due_at = ?",
    ).bind(target.capture_id, approval.due_at).first<{
      action: string; execution_status: string; action_next_due_at: number | null;
    }>();
    const interval = await env.DB.prepare(
      "SELECT capture_interval_seconds FROM capture_targets WHERE capture_id = ? AND enabled = 1 AND next_due_at = ?",
    ).bind(target.capture_id, approval.due_at).first<{ capture_interval_seconds: number }>();
    const expectedNextDue = interval ? approval.due_at + interval.capture_interval_seconds * 1000 : null;
    if (decision?.action !== "defer_once" || decision.execution_status !== "pending" ||
        decision.action_next_due_at !== expectedNextDue) {
      await discardCaptureSkipApproval(target.capture_id, approval, env, now,
        "The stored JEV decision no longer matches the current capture schedule.");
      return false;
    }
  }
  const targetRow = await env.DB.prepare(
    "SELECT capture_interval_seconds, current_sha256, current_size, last_success_at FROM capture_targets " +
    "WHERE capture_id = ? AND enabled = 1 AND schedule_reviewed_at IS NOT NULL AND next_due_at = ? " +
    "AND current_sha256 IS NOT NULL AND failure_count = 0 AND last_error IS NULL " +
    "AND EXISTS (SELECT 1 FROM playlist_capture_items p JOIN active_playlist a " +
    "ON a.playlist_id = p.playlist_id AND a.revision = p.revision WHERE p.capture_id = capture_targets.capture_id) " +
    "AND NOT EXISTS (SELECT 1 FROM capture_jobs j WHERE j.capture_id = capture_targets.capture_id AND j.status IN ('queued', 'running'))",
  ).bind(target.capture_id, approval.due_at).first<{ capture_interval_seconds: number; current_sha256: string; current_size: number; last_success_at: number }>();
  if (!targetRow) {
    await discardCaptureSkipApproval(target.capture_id, approval, env, now,
      "The capture is no longer enabled or reviewed, has a failure, or has an active job.");
    return false;
  }
  const currentAsset = await env.ASSETS.head(`assets/${targetRow.current_sha256}`);
  if (!currentAsset || currentAsset.size !== targetRow.current_size || !targetRow.last_success_at ||
      targetRow.last_success_at > now || approval.due_at - targetRow.last_success_at > targetRow.capture_interval_seconds * 2000) {
    await discardCaptureSkipApproval(target.capture_id, approval, env, now,
      "The screenshot asset or freshness check failed at the due time.");
    return false;
  }
  const recentHistory = await env.DB.prepare(
    "SELECT sha256 FROM capture_history WHERE capture_id = ? ORDER BY captured_at DESC LIMIT 3",
  ).bind(target.capture_id).all<{ sha256: string }>();
  if (recentHistory.results?.length !== 3 ||
      recentHistory.results.some((item) => item.sha256 !== targetRow.current_sha256)) {
    await discardCaptureSkipApproval(target.capture_id, approval, env, now,
      "Recent screenshot hashes no longer pass the stability check.");
    return false;
  }
  const nextDueAt = approval.due_at + targetRow.capture_interval_seconds * 1000;
  const eventID = crypto.randomUUID();
  const eventType = automatic ? "capture.skip_once_automatically_applied" : "capture.skip_once_applied";
  const result = await env.DB.batch([
    env.DB.prepare(
      "UPDATE capture_targets SET next_due_at = ? WHERE capture_id = ? AND enabled = 1 AND schedule_reviewed_at IS NOT NULL " +
      "AND next_due_at = ? AND capture_interval_seconds = ? AND current_sha256 = ? AND current_size = ? AND last_success_at = ? " +
      "AND failure_count = 0 AND last_error IS NULL " +
      "AND EXISTS (SELECT 1 FROM playlist_capture_items p JOIN active_playlist a " +
      "ON a.playlist_id = p.playlist_id AND a.revision = p.revision WHERE p.capture_id = capture_targets.capture_id) " +
      "AND (SELECT COUNT(*) FROM (SELECT sha256 FROM capture_history WHERE capture_id = capture_targets.capture_id " +
      "ORDER BY captured_at DESC LIMIT 3) recent WHERE recent.sha256 = capture_targets.current_sha256) = 3 " +
      "AND EXISTS (SELECT 1 FROM capture_skip_approvals a WHERE a.capture_id = capture_targets.capture_id AND a.due_at = ? AND a.actor_id = ?) " +
      "AND (? = 0 OR EXISTS (SELECT 1 FROM capture_decisions d WHERE d.capture_id = capture_targets.capture_id " +
      "AND d.due_at = ? AND d.action = 'defer_once' AND d.execution_status = 'pending' AND d.action_next_due_at = ?)) " +
      "AND NOT EXISTS (SELECT 1 FROM capture_jobs j WHERE j.capture_id = capture_targets.capture_id AND j.status IN ('queued', 'running')) " +
      CAPTURE_ADMISSION_OPEN_SQL,
    ).bind(nextDueAt, target.capture_id, approval.due_at, targetRow.capture_interval_seconds,
      targetRow.current_sha256, targetRow.current_size, targetRow.last_success_at, approval.due_at, approval.actor_id,
      automatic ? 1 : 0, approval.due_at, nextDueAt),
    env.DB.prepare(
      "INSERT INTO audit_events (event_id, actor_id, event_type, subject_type, subject_id, occurred_at, metadata_json) " +
      "SELECT ?, actor_id, ?, 'capture', capture_id, ?, ? FROM capture_skip_approvals " +
      "WHERE capture_id = ? AND due_at = ? AND changes() > 0",
    ).bind(eventID, eventType, now,
      JSON.stringify({ due_at: approval.due_at, next_due_at: nextDueAt, configured_interval_changed: false }),
      target.capture_id, approval.due_at),
    env.DB.prepare(
      "UPDATE capture_decisions SET execution_status = 'applied', executed_at = ?, " +
      "execution_reason = 'One due screenshot opportunity was skipped; the configured interval is unchanged.' " +
      "WHERE capture_id = ? AND due_at = ? AND execution_status = 'pending' AND ? = 1 " +
      "AND EXISTS (SELECT 1 FROM audit_events WHERE event_id = ?)",
    ).bind(now, target.capture_id, approval.due_at, automatic ? 1 : 0, eventID),
    env.DB.prepare(
      "UPDATE capture_decisions SET execution_status = 'cancelled', executed_at = ?, " +
      "execution_reason = 'The schedule changed before the one-time skip could be applied.' " +
      "WHERE capture_id = ? AND due_at = ? AND execution_status = 'pending' AND ? = 1 " +
      "AND NOT EXISTS (SELECT 1 FROM audit_events WHERE event_id = ?) " + CAPTURE_ADMISSION_OPEN_SQL,
    ).bind(now, target.capture_id, approval.due_at, automatic ? 1 : 0, eventID),
    env.DB.prepare(
      "DELETE FROM capture_skip_approvals WHERE capture_id = ? AND due_at = ? " + CAPTURE_ADMISSION_OPEN_SQL,
    )
      .bind(target.capture_id, approval.due_at),
  ]);
  return result[0]?.meta?.changes === 1;
}

async function discardCaptureSkipApproval(
  captureID: string,
  approval: { due_at: number; actor_id: string },
  env: Pick<CaptureEnv, "DB">,
  now: number,
  reason: string,
) {
  const automatic = approval.actor_id === CAPTURE_AUTOMATION_ACTOR;
  const eventID = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE capture_decisions SET execution_status = 'cancelled', executed_at = ?, execution_reason = ? " +
      "WHERE capture_id = ? AND due_at = ? AND execution_status = 'pending' AND ? = 1",
    ).bind(now, reason, captureID, approval.due_at, automatic ? 1 : 0),
    env.DB.prepare(
      "INSERT INTO audit_events (event_id, actor_id, event_type, subject_type, subject_id, occurred_at, metadata_json) " +
      "SELECT ?, ?, 'capture.skip_once_automatically_cancelled', 'capture', ?, ?, ? WHERE changes() > 0",
    ).bind(eventID, CAPTURE_AUTOMATION_ACTOR, captureID, now,
      JSON.stringify({ due_at: approval.due_at, reason })),
    env.DB.prepare("DELETE FROM capture_skip_approvals WHERE capture_id = ? AND due_at = ?")
      .bind(captureID, approval.due_at),
  ]);
}

export async function cleanupStaleAutomaticCaptureSkips(env: Pick<CaptureEnv, "DB">, now: number) {
  const approvals = await env.DB.prepare(
    "SELECT a.capture_id, a.due_at, a.actor_id FROM capture_skip_approvals a " +
    "LEFT JOIN capture_targets t ON t.capture_id = a.capture_id " +
    "WHERE a.actor_id = ? AND (a.expires_at < ? OR t.capture_id IS NULL OR t.enabled != 1 OR t.next_due_at != a.due_at OR " +
    "NOT EXISTS (SELECT 1 FROM playlist_capture_items p JOIN active_playlist active " +
    "ON active.playlist_id = p.playlist_id AND active.revision = p.revision WHERE p.capture_id = a.capture_id))",
  ).bind(CAPTURE_AUTOMATION_ACTOR, now).all<{ capture_id: string; due_at: number; actor_id: string }>();
  for (const approval of approvals.results ?? []) {
    await discardCaptureSkipApproval(approval.capture_id, approval, env, now,
      "The target is no longer due in the active playlist, or its automatic skip approval expired.");
  }
}

interface CaptureWorkflowDependencies {
  provider?: CaptureProvider;
  accounting?: CaptureProviderAccounting;
}

export async function handleCaptureQueue(
  batch: MessageBatch<{ job_id?: unknown }>,
  env: CaptureEnv,
  now = Date.now(),
  dependencies: CaptureWorkflowDependencies = {},
) {
  const workflow = { provider: dependencies.provider, accounting: dependencies.accounting ?? cloudflareBrowserRunAccounting };
  for (const message of batch.messages ?? []) {
    await processCaptureMessage(message, env, now, workflow);
  }
}

async function processCaptureMessage(message: CaptureMessage, env: CaptureEnv, now: number, dependencies: {
  provider?: CaptureProvider;
  accounting: CaptureProviderAccounting;
}) {
  const jobID = message.body?.job_id;
  if (typeof jobID !== "string" || !/^[0-9a-f-]{36}$/i.test(jobID)) {
    message.ack();
    return;
  }
  const job = await claimCaptureJob(message, env, now, jobID);
  if (!job) return;
  if (job.capture_type === "api-dashboard") {
    await processApiDashboardCapture(message, job, env, now);
    return;
  }
  if (job.capture_provider === "capture_node") {
    message.ack();
    return;
  }
  await processBrowserCaptureMessage(message, job, env, now, dependencies.provider, dependencies.accounting);
}

async function claimCaptureJob(message: CaptureMessage, env: CaptureEnv, now: number, jobID: string): Promise<CaptureJob | null> {
  const job = await readCaptureJob(env, jobID);
  if (!job) {
    message.ack();
    return null;
  }
  if (shouldAcknowledgeExistingCaptureJob(job, now)) {
    message.ack();
    return null;
  }
  if (job.enabled !== 1) {
    await markJobFinished(env, jobID, job.capture_id, "failed", "Capture target is disabled.", now, job.capture_interval_seconds, job.scheduled_due_at);
    message.ack();
    return null;
  }
  return claimQueuedCaptureJob(message, env, now, job, jobID);
}

async function readCaptureJob(env: CaptureEnv, jobID: string): Promise<CaptureJob | null> {
  return await env.DB.prepare(
    "SELECT j.job_id, j.capture_id, j.status, j.attempts, j.retry_cycle_attempts, j.recovery_attempts, j.retry_after_at, j.lease_until, " +
    "j.execution_generation, j.scheduled_due_at, " +
    "t.url, t.capture_interval_seconds, t.viewport_width, t.viewport_height, t.wait_for_selector, t.enabled, " +
    "t.current_sha256, t.current_size, t.validator_etag, t.validator_last_modified, t.capture_type, t.capture_provider, " +
    "t.capture_node_id, t.capture_provider_scope, t.api_sources_json, t.api_status_json, t.api_content_hash " +
    "FROM capture_jobs j JOIN capture_targets t ON t.capture_id = j.capture_id WHERE j.job_id = ?",
  ).bind(jobID).first<CaptureJob>();
}

function shouldAcknowledgeExistingCaptureJob(job: CaptureJob, now: number): boolean {
  if (["succeeded", "failed", "deferred"].includes(job.status)) return true;
  if (job.status === "queued" && job.retry_after_at !== null && job.retry_after_at > now) return true;
  return job.status === "running" && job.lease_until !== null && job.lease_until > now;
}

function hasExactCaptureJobWitness(result: { results?: unknown[] } | undefined, jobID: string): boolean {
  const row = result?.results?.[0] as { job_id?: unknown } | undefined;
  return row?.job_id === jobID;
}

async function claimQueuedCaptureJob(message: CaptureMessage, env: CaptureEnv, now: number, job: CaptureJob,
  jobID: string): Promise<CaptureJob | null> {
  // D1 meta.changes includes slot and lease trigger writes. RETURNING is the direct-row CAS witness; the read below confirms the fenced assignment.
  const updateResult = await env.DB.prepare(
    "UPDATE capture_jobs SET status = 'running', attempts = attempts + 1, retry_cycle_attempts = retry_cycle_attempts + 1, " +
    "retry_after_at = NULL, queue_dispatch_after_at = NULL, queue_dispatch_lease_until = NULL, started_at = ?, lease_until = ?, error = NULL " +
    "WHERE job_id = ? AND (status = 'queued' OR (status = 'running' AND lease_until <= ?)) " +
    "AND EXISTS (SELECT 1 FROM capture_execution_slot s WHERE s.singleton = 1 AND (s.owner_id IS NULL OR s.lease_until <= ?)) " +
    "AND EXISTS (SELECT 1 FROM capture_targets t WHERE t.capture_id = capture_jobs.capture_id AND " +
    "(t.capture_provider = 'cloudflare' OR (? = 1 AND t.capture_provider = 'capture_node' AND EXISTS (" +
    "SELECT 1 FROM capture_nodes n WHERE n.node_id = t.capture_node_id AND n.status = 'approved' AND n.available = 1 " +
    "AND n.last_heartbeat_at >= ? AND json_array_length(n.capabilities_json) = 2 " +
    "AND EXISTS (SELECT 1 FROM json_each(n.capabilities_json) WHERE value = 'capture_claim') " +
    "AND EXISTS (SELECT 1 FROM json_each(n.capabilities_json) WHERE value = 'capture_publish'))))) RETURNING job_id",
  ).bind(now, now + RUNNING_LEASE_MS, jobID, now, now, env.CAPTURE_NODE_ENABLED === "true" ? 1 : 0, now - 120_000)
    .all<{ job_id: string }>();
  if (updateResult.results?.length !== 1 || updateResult.results[0]?.job_id !== jobID) {
    message.ack();
    return null;
  }
  const claimedJob = await env.DB.prepare(
    "SELECT j.execution_generation FROM capture_jobs j JOIN capture_targets t ON t.capture_id = j.capture_id " +
    "JOIN capture_execution_slot s ON s.singleton = 1 " +
    "LEFT JOIN capture_node_job_leases l ON l.job_id = j.job_id AND l.generation = j.execution_generation " +
    "LEFT JOIN capture_nodes n ON n.node_id = l.node_id " +
    "WHERE j.job_id = ? AND j.status = 'running' AND j.lease_until > ? " +
    "AND s.owner_id = j.job_id AND s.generation = j.execution_generation AND s.lease_until > ? " +
    "AND ((t.capture_provider = 'cloudflare' AND s.owner_type = 'cloudflare' AND t.capture_provider_scope = 'cloudflare-browser-run/v1') " +
    "OR (t.capture_provider = 'capture_node' AND s.owner_type = 'capture_node' AND t.capture_node_id = l.node_id " +
    "AND l.status = 'leased' AND l.lease_until > ? AND n.status = 'approved'))",
  ).bind(jobID, now, now, now).first<{ execution_generation: number }>();
  return claimedJob ? { ...job, execution_generation: claimedJob.execution_generation } : null;
}

async function processBrowserCaptureMessage(
  message: CaptureMessage,
  job: CaptureJob,
  env: CaptureEnv,
  now: number,
  provider: CaptureProvider | undefined,
  accounting: CaptureProviderAccounting,
) {
  const attempt = job.attempts + 1;
  const validator = await probeCaptureValidator(job, env);
  await env.DB.prepare("UPDATE capture_jobs SET validator_outcome = ? WHERE job_id = ?")
    .bind(validator.outcome, job.job_id).run();
  if (validator?.unchanged) {
    await completeUnchangedCapture(env, job, validator, now);
    message.ack();
    return;
  }
  const deferral = await accounting.defer(env, now);
  if (deferral) {
    await deferCapture(env, job.job_id, job.capture_id, deferral.at, deferral.reason, now, job.scheduled_due_at);
    message.ack();
    return;
  }
  await accounting.markStarted(env, now);

  await runBrowserCaptureAttempt(message, job, env, now, validator, attempt, provider, accounting);
}

async function runBrowserCaptureAttempt(
  message: CaptureMessage,
  job: CaptureJob,
  env: CaptureEnv,
  now: number,
  validator: ValidatorResult,
  attempt: number,
  provider: CaptureProvider | undefined,
  accounting: CaptureProviderAccounting,
) {
  const captureStartedAt = performance.now();
  let result;
  try {
    result = await captureScreenshot(job, env, provider, () => captureExecutionLeaseIsCurrent(env, job, now));
  } catch (caught) {
    const error = captureFailureDetails(caught);
    const usage = await accounting.accountAttempt(env, {
      jobID: job.job_id,
      at: now,
      outcome: "failed",
      observation: error,
    });
    if (error.browserStarted) {
      await recordCaptureDurationSample(env, {
        jobID: job.job_id,
        captureID: job.capture_id,
        attempt,
        sampledAt: now,
        browserMs: usage.browserMs,
        browserMsSource: usage.browserMsSource,
        browserMsHeaderStatus: usage.browserMsHeaderStatus,
        reserveMs: usage.reserveMs,
        browserRunElapsedMs: usage.browserRunElapsedMs,
        captureElapsedMs: elapsedSince(captureStartedAt),
        outcome: "failed",
        readinessMode: job.wait_for_selector ? "selector" : "domcontentloaded",
        readinessSelector: job.wait_for_selector || null,
      });
    }
    if (error.stale) {
      message.ack();
      return;
    }
    await handleCaptureFailure(env, message, job, error, now);
    return;
  }

  await recordBrowserCaptureSuccess(env, job, now, attempt, result, validator, accounting, captureStartedAt);
  message.ack();
}

async function captureExecutionLeaseIsCurrent(env: CaptureEnv, job: CaptureJob, now: number): Promise<boolean> {
  const current = await env.DB.prepare(
    "SELECT 1 AS active FROM capture_jobs j JOIN capture_execution_slot s ON s.singleton = 1 " +
    "JOIN capture_targets t ON t.capture_id = j.capture_id WHERE j.job_id = ? AND j.status = 'running' " +
    "AND j.execution_generation = ? AND j.lease_until > ? AND s.owner_type = 'cloudflare' AND s.owner_id = j.job_id " +
    "AND s.generation = j.execution_generation AND s.lease_until > ? AND t.capture_provider = 'cloudflare' " +
    "AND t.capture_provider_scope = ?",
  ).bind(job.job_id, job.execution_generation, now, now, job.capture_provider_scope).first();
  return Boolean(current);
}

async function recordBrowserCaptureSuccess(
  env: CaptureEnv,
  job: CaptureJob,
  now: number,
  attempt: number,
  result: Awaited<ReturnType<typeof captureScreenshot>>,
  validator: ValidatorResult,
  accounting: CaptureProviderAccounting,
  captureStartedAt: number,
) {
  const capturedAt = Math.max(now, result.captured_at);
  const usage = await accounting.accountAttempt(env, {
    jobID: job.job_id,
    at: capturedAt,
    outcome: "succeeded",
    observation: result,
  });
  const validatorHeadersUsable = !["disabled", "unavailable"].includes(validator.outcome);
  const validatorEtag = validatorHeadersUsable ? validator.etag : job.validator_etag;
  const validatorLastModified = validatorHeadersUsable ? validator.lastModified : job.validator_last_modified;
  const completed = await env.DB.batch([
    env.DB.prepare(
      "UPDATE capture_jobs SET status = 'succeeded', finished_at = ?, lease_until = NULL, error = NULL " +
      "WHERE job_id = ? AND status = 'running' AND execution_generation = ? AND lease_until > ? " +
      "AND EXISTS (SELECT 1 FROM capture_execution_slot s WHERE s.singleton = 1 AND s.owner_type = 'cloudflare' " +
      "AND s.owner_id = capture_jobs.job_id AND s.generation = capture_jobs.execution_generation AND s.lease_until > ?) " +
      "AND EXISTS (SELECT 1 FROM capture_targets t WHERE t.capture_id = capture_jobs.capture_id " +
      "AND t.capture_provider = 'cloudflare' AND t.capture_provider_scope = ?) RETURNING job_id",
    ).bind(capturedAt, job.job_id, job.execution_generation, capturedAt, capturedAt, job.capture_provider_scope),
    markCaptureAssetLiveStatement(env.DB, result.sha256, result.size, capturedAt, job.job_id, job.execution_generation),
    env.DB.prepare(
      "INSERT INTO capture_history (capture_id, job_id, sha256, size, captured_at, browser_ms, browser_ms_source, " +
      "capture_provider, capture_node_id, capture_provider_scope, provider_elapsed_ms, provider_elapsed_source) " +
      "SELECT ?, ?, ?, ?, ?, ?, ?, 'cloudflare', NULL, ?, 0, 'unknown' " +
      "WHERE EXISTS (SELECT 1 FROM capture_jobs WHERE job_id = ? AND status = 'succeeded' AND execution_generation = ?)",
    ).bind(job.capture_id, job.job_id, result.sha256, result.size, capturedAt, usage.browserMs, usage.browserMsSource,
      job.capture_provider_scope, job.job_id, job.execution_generation),
    env.DB.prepare(
      "UPDATE capture_targets SET current_sha256 = ?, current_size = ?, last_attempt_at = ?, last_success_at = ?, " +
      "last_error = NULL, failure_count = 0, next_due_at = ?, validator_etag = ?, validator_last_modified = ? " +
      "WHERE capture_id = ? AND EXISTS (SELECT 1 FROM capture_jobs WHERE job_id = ? AND status = 'succeeded' AND execution_generation = ?)",
    ).bind(result.sha256, result.size, now, capturedAt, capturedAt + job.capture_interval_seconds * 1000,
      validatorEtag, validatorLastModified, job.capture_id, job.job_id, job.execution_generation),
  ]);
  if (!hasExactCaptureJobWitness(completed[0], job.job_id)) return;
  await recordCaptureDurationSample(env, {
    jobID: job.job_id,
    captureID: job.capture_id,
    attempt,
    sampledAt: capturedAt,
    browserMs: usage.browserMs,
    browserMsSource: usage.browserMsSource,
    browserMsHeaderStatus: usage.browserMsHeaderStatus,
    reserveMs: usage.reserveMs,
    browserRunElapsedMs: usage.browserRunElapsedMs,
    captureElapsedMs: elapsedSince(captureStartedAt),
    outcome: "succeeded",
    readinessMode: job.wait_for_selector ? "selector" : "domcontentloaded",
    readinessSelector: job.wait_for_selector || null,
  });
  await env.DB.prepare(
    "UPDATE capture_decisions SET observed_at = ?, observed_result = ?, observed_delay_ms = MAX(0, ? - due_at) " +
    "WHERE capture_id = ? AND observed_result IS NULL AND (due_at = ? OR (execution_status = 'applied' AND action_next_due_at = ?))",
  ).bind(now, result.sha256 === job.current_sha256 ? "unchanged" : "changed", now, job.capture_id,
    job.scheduled_due_at, job.scheduled_due_at).run();
  await pruneCaptureHistory(env, job.capture_id, capturedAt);
}

export async function completeCaptureNodeScreenshot(
  env: Pick<CaptureEnv, "DB" | "ASSETS" | "ASSET_RECONCILIATION_INTERVAL_SECONDS">,
  input: { jobID: string; nodeID: string; generation: number; rendered: CaptureRenderResult; now?: number },
): Promise<boolean> {
  const now = input.now ?? Date.now();
  const target = await env.DB.prepare(
    "SELECT j.job_id, j.capture_id, j.execution_generation, j.lease_until, j.scheduled_due_at, " +
    "t.capture_interval_seconds, t.current_sha256, t.capture_provider_scope, t.viewport_width, t.viewport_height " +
    "FROM capture_jobs j JOIN capture_targets t ON t.capture_id = j.capture_id " +
    "JOIN capture_node_job_leases l ON l.job_id = j.job_id " +
    "JOIN capture_nodes n ON n.node_id = l.node_id " +
    "JOIN capture_execution_slot s ON s.singleton = 1 " +
    "WHERE j.job_id = ? AND j.status = 'running' AND j.execution_generation = ? AND j.lease_until > ? " +
    "AND t.capture_provider = 'capture_node' AND t.capture_node_id = ? " +
    "AND l.node_id = ? AND l.generation = ? AND l.status = 'leased' AND l.lease_until > ? " +
    "AND n.status = 'approved' AND s.owner_type = 'capture_node' AND s.owner_id = j.job_id " +
    "AND s.generation = j.execution_generation AND s.lease_until > ?",
  ).bind(input.jobID, input.generation, now, input.nodeID, input.nodeID, input.generation, now, now).first<{
    job_id: string; capture_id: string; execution_generation: number; lease_until: number; scheduled_due_at: number | null;
    capture_interval_seconds: number; current_sha256: string | null; capture_provider_scope: string;
    viewport_width: number; viewport_height: number;
  }>();
  if (!target) return false;
  if (target.viewport_width !== input.rendered.width || target.viewport_height !== input.rendered.height) return false;

  const published = await publishCaptureRenderResult(input.rendered, env, { registerAsset: false });
  const capturedAt = Math.max(now, published.captured_at, Date.now());
  const completionAttemptID = crypto.randomUUID();
  const completed = await env.DB.batch([
    env.DB.prepare(
      "UPDATE capture_node_job_leases SET status = 'completed', finished_at = ?, completion_attempt_id = ?, completion_sha256 = ? " +
      "WHERE job_id = ? AND node_id = ? AND generation = ? AND status = 'leased' AND lease_until > ? " +
      "AND EXISTS (SELECT 1 FROM capture_jobs j JOIN capture_nodes n ON n.node_id = capture_node_job_leases.node_id " +
      "JOIN capture_targets t ON t.capture_id = j.capture_id JOIN capture_execution_slot s ON s.singleton = 1 " +
      "WHERE j.job_id = capture_node_job_leases.job_id AND j.status = 'running' " +
      "AND j.execution_generation = capture_node_job_leases.generation AND j.lease_until > ? " +
      "AND n.status = 'approved' AND t.capture_provider = 'capture_node' AND t.capture_node_id = capture_node_job_leases.node_id " +
      "AND t.capture_provider_scope = ? AND s.owner_type = 'capture_node' AND s.owner_id = j.job_id " +
      "AND s.generation = j.execution_generation AND s.lease_until > ?) " +
      "AND NOT EXISTS (SELECT 1 FROM managed_assets a WHERE a.sha256 = ? AND a.state = 'deleting')",
    ).bind(capturedAt, completionAttemptID, published.sha256, input.jobID, input.nodeID, input.generation,
      capturedAt, capturedAt, target.capture_provider_scope, capturedAt, published.sha256),
    env.DB.prepare(
      "UPDATE capture_jobs SET status = 'succeeded', finished_at = ?, lease_until = NULL, error = NULL " +
      "WHERE job_id = ? AND status = 'running' AND execution_generation = ? AND lease_until > ? " +
      "AND EXISTS (SELECT 1 FROM capture_node_job_leases l JOIN capture_nodes n ON n.node_id = l.node_id " +
      "JOIN capture_execution_slot s ON s.singleton = 1 JOIN capture_targets t ON t.capture_id = capture_jobs.capture_id " +
      "WHERE l.job_id = capture_jobs.job_id AND l.node_id = ? AND l.generation = capture_jobs.execution_generation " +
      "AND l.status = 'completed' AND l.completion_attempt_id = ? AND l.completion_sha256 = ? " +
      "AND l.lease_until > ? AND n.status = 'approved' " +
      "AND s.owner_type = 'capture_node' AND s.owner_id = capture_jobs.job_id AND s.generation = capture_jobs.execution_generation " +
      "AND s.lease_until > ? AND t.capture_provider = 'capture_node' AND t.capture_node_id = l.node_id " +
      "AND t.capture_provider_scope = ?) RETURNING job_id",
    ).bind(capturedAt, input.jobID, input.generation, capturedAt, input.nodeID, completionAttemptID, published.sha256,
      capturedAt, capturedAt, target.capture_provider_scope),
    markCaptureAssetLiveStatement(env.DB, published.sha256, published.size, capturedAt,
      input.jobID, input.generation, completionAttemptID),
    env.DB.prepare(
      "INSERT INTO capture_history (capture_id, job_id, sha256, size, captured_at, browser_ms, browser_ms_source, " +
      "capture_provider, capture_node_id, capture_provider_scope, provider_elapsed_ms, provider_elapsed_source) " +
      "SELECT ?, ?, ?, ?, ?, 0, 'unknown', 'capture_node', ?, ?, ?, 'capture_node' " +
      "WHERE EXISTS (SELECT 1 FROM capture_jobs j JOIN capture_node_job_leases l ON l.job_id = j.job_id " +
      "WHERE j.job_id = ? AND j.status = 'succeeded' AND j.execution_generation = ? AND l.generation = j.execution_generation " +
      "AND l.status = 'completed' AND l.completion_attempt_id = ? AND l.completion_sha256 = ?)",
    ).bind(target.capture_id, input.jobID, published.sha256, published.size, capturedAt, input.nodeID,
      target.capture_provider_scope, input.rendered.elapsed_ms, input.jobID, input.generation, completionAttemptID, published.sha256),
    env.DB.prepare(
      "UPDATE capture_targets SET current_sha256 = ?, current_size = ?, last_attempt_at = ?, last_success_at = ?, " +
      "last_error = NULL, failure_count = 0, next_due_at = ?, validator_etag = NULL, validator_last_modified = NULL " +
      "WHERE capture_id = ? AND capture_provider = 'capture_node' AND capture_node_id = ? " +
      "AND EXISTS (SELECT 1 FROM capture_jobs j JOIN capture_node_job_leases l ON l.job_id = j.job_id " +
      "WHERE j.job_id = ? AND j.status = 'succeeded' AND j.execution_generation = ? AND l.generation = j.execution_generation " +
      "AND l.status = 'completed' AND l.completion_attempt_id = ? AND l.completion_sha256 = ?)",
    ).bind(published.sha256, published.size, capturedAt, capturedAt,
      capturedAt + target.capture_interval_seconds * 1000, target.capture_id, input.nodeID, input.jobID, input.generation,
      completionAttemptID, published.sha256),
  ]);
  if (!hasExactCaptureJobWitness(completed[1], input.jobID)) return false;
  await env.DB.prepare(
    "UPDATE capture_decisions SET observed_at = ?, observed_result = ?, observed_delay_ms = MAX(0, ? - due_at) " +
    "WHERE capture_id = ? AND observed_result IS NULL AND (due_at = ? OR (execution_status = 'applied' AND action_next_due_at = ?))",
  ).bind(capturedAt, published.sha256 === target.current_sha256 ? "unchanged" : "changed", capturedAt,
    target.capture_id, target.scheduled_due_at, target.scheduled_due_at).run();
  await pruneCaptureHistory(env, target.capture_id, capturedAt);
  return true;
}

function markCaptureAssetLiveStatement(db: D1Database, sha256: string, size: number, now: number,
  jobID: string, generation: number, completionAttemptID?: string) {
  const guard = completionAttemptID
    ? "EXISTS (SELECT 1 FROM capture_jobs j JOIN capture_node_job_leases l ON l.job_id = j.job_id " +
      "WHERE j.job_id = ? AND j.status = 'succeeded' AND j.execution_generation = ? AND l.generation = j.execution_generation " +
      "AND l.status = 'completed' AND l.completion_attempt_id = ? AND l.completion_sha256 = ?)"
    : "EXISTS (SELECT 1 FROM capture_jobs WHERE job_id = ? AND status = 'succeeded' AND execution_generation = ?)";
  const witness = completionAttemptID ? [jobID, generation, completionAttemptID, sha256] : [jobID, generation];
  return db.prepare(
    `INSERT INTO managed_assets (sha256, size, state, expires_at, updated_at)
     SELECT ?, ?, 'live', NULL, ? WHERE ${guard}
     ON CONFLICT(sha256) DO UPDATE SET size = excluded.size, state = 'live', expires_at = NULL,
       write_lease_until = NULL, updated_at = excluded.updated_at
     WHERE managed_assets.state != 'deleting' AND ${guard}`,
  ).bind(sha256, size, now, ...witness, ...witness);
}

async function processApiDashboardCapture(message: CaptureMessage, job: CaptureJob, env: CaptureEnv, now: number) {
  const state: ApiDashboardCaptureState = {
    captureStarted: performance.now(),
    fetchStarted: performance.now(),
    fetchMs: 0,
    renderStarted: 0,
    renderMs: 0,
    renderFailed: false,
    sources: [],
    metrics: null,
  };
  try {
    const result = await loadApiDashboardSources(job, env, now);
    state.fetchMs = elapsedSince(state.fetchStarted);
    state.sources = result.sources;
    state.metrics = summarizeApiDashboardSources(result.sources, result.hostRequestStats);
    assertDashboardSourcesAvailable(result.sources);
    const display: DashboardDisplayModel = { layout: result.config.layout, ...(result.config.comparison ? { comparison: result.config.comparison } : {}) };
    const svg = dashboardSVG(result.sources, result.config.width, result.config.height, display);
    const contentHash = await sha256Text(svg);
    if (await completeUnchangedDashboard(job, env, now, state, contentHash)) {
      message.ack();
      return;
    }
    const png = await renderApiDashboard(result.sources, result.config.width, result.config.height, display, state);
    const stored = await storeApiDashboardImage(job, env, now, png);
    await persistRenderedApiDashboard(job, env, now, state, stored, contentHash);
    message.ack();
  } catch (caught) {
    await failApiDashboardCapture(message, job, env, now, state, caught);
  }
}

type ApiDashboardCaptureState = {
  captureStarted: number;
  fetchStarted: number;
  fetchMs: number;
  renderStarted: number;
  renderMs: number;
  renderFailed: boolean;
  sources: DashboardSource[];
  metrics: ApiDashboardMetrics | null;
};

async function loadApiDashboardSources(job: CaptureJob, env: CaptureEnv, now: number) {
  if (!job.api_sources_json) throw new ApiDashboardCaptureError("API dashboard configuration is missing.", false);
  let config;
  try { config = parseApiDashboardConfig(JSON.parse(job.api_sources_json)); }
  catch (error) { throw new ApiDashboardCaptureError(error instanceof Error ? error.message : "API dashboard configuration is invalid.", false); }
  let previousSources: DashboardSource[] = [];
  try {
    if (job.api_status_json) {
      const parsed = JSON.parse(job.api_status_json);
      if (Array.isArray(parsed)) previousSources = parsed as DashboardSource[];
    }
  } catch {}
  try {
    const loaded = await loadDashboardSources(config, env.API_STATUS_ALLOWED_HOSTS ?? "", fetch, new Date(now), previousSources, {
      captureIntervalSeconds: job.capture_interval_seconds,
    });
    return { config, ...loaded };
  } catch (error) {
    throw new ApiDashboardCaptureError(error instanceof Error ? error.message : "API dashboard source workload is invalid.", false);
  }
}

function assertDashboardSourcesAvailable(sources: DashboardSource[]) {
  const available = sources.some((source) => !source.disabled && source.freshness !== "unavailable");
  if (!available) {
    throw new ApiDashboardCaptureError("All dashboard sources are unavailable; the last known-good image was retained.", sources.some((source) => source.retryableError === true));
  }
}

async function sha256Text(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function completeUnchangedDashboard(
  job: CaptureJob,
  env: CaptureEnv,
  now: number,
  state: ApiDashboardCaptureState,
  contentHash: string,
): Promise<boolean> {
  if (contentHash !== job.api_content_hash || !job.current_sha256 || !job.current_size) return false;
  const currentAsset = await env.ASSETS.head(`assets/${job.current_sha256}`);
  if (currentAsset?.size !== job.current_size) return false;
  await env.DB.batch([
    markAssetLiveStatement(env.DB, job.current_sha256, job.current_size, now),
    env.DB.prepare("INSERT INTO capture_history (capture_id, job_id, sha256, size, captured_at, browser_ms, browser_ms_source) VALUES (?, ?, ?, ?, ?, 0, 'unknown')")
      .bind(job.capture_id, job.job_id, job.current_sha256, job.current_size, now),
    updateApiDashboardJobStatement(env.DB, job.job_id, {
      fetchMs: state.fetchMs, renderMs: 0, totalMs: elapsedSince(state.captureStarted), assetReused: true,
      contentHashMatch: true, metrics: state.metrics, renderFailed: false,
    }),
    env.DB.prepare("UPDATE capture_jobs SET status = 'succeeded', result_kind = 'screenshot', finished_at = ?, lease_until = NULL, error = NULL WHERE job_id = ?")
      .bind(now, job.job_id),
    env.DB.prepare("UPDATE capture_targets SET last_attempt_at = ?, last_success_at = ?, last_error = NULL, failure_count = 0, next_due_at = ?, api_status_json = ?, api_last_fetch_at = ? WHERE capture_id = ?")
      .bind(now, now, now + job.capture_interval_seconds * 1000, JSON.stringify(state.sources), now, job.capture_id),
  ]);
  await pruneCaptureHistory(env, job.capture_id, now);
  return true;
}

async function renderApiDashboard(sources: DashboardSource[], width: number, height: number, display: DashboardDisplayModel, state: ApiDashboardCaptureState): Promise<Uint8Array> {
  state.renderStarted = performance.now();
  try {
    const png = await renderDashboardPNG(sources, width, height, display);
    state.renderMs = elapsedSince(state.renderStarted);
    if (!isPNG(png) || png.byteLength > MAX_ASSET_BYTES) throw new Error("Dashboard renderer returned an invalid or oversized PNG.");
    return png;
  } catch (error) {
    state.renderFailed = true;
    if (!state.renderMs) state.renderMs = elapsedSince(state.renderStarted);
    throw error;
  }
}

async function storeApiDashboardImage(job: CaptureJob, env: CaptureEnv, now: number, png: Uint8Array) {
  const sha256 = await sha256Bytes(png);
  let reused = false;
  if (sha256 === job.current_sha256 && job.current_size === png.byteLength) {
    const existing = await env.ASSETS.head(`assets/${sha256}`);
    reused = existing?.size === png.byteLength;
  }
  if (!reused) {
    const stored = await storePngAsset(png, env.ASSETS, { db: env.DB, now, stagingMs: ASSET_WRITE_LEASE_MS });
    reused = !stored.created;
  }
  return { sha256, size: png.byteLength, reused };
}

async function sha256Bytes(value: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", value);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function persistRenderedApiDashboard(
  job: CaptureJob,
  env: CaptureEnv,
  now: number,
  state: ApiDashboardCaptureState,
  stored: { sha256: string; size: number; reused: boolean },
  contentHash: string,
) {
  await env.DB.batch([
    markAssetLiveStatement(env.DB, stored.sha256, stored.size, now),
    env.DB.prepare("INSERT INTO capture_history (capture_id, job_id, sha256, size, captured_at, browser_ms, browser_ms_source) VALUES (?, ?, ?, ?, ?, 0, 'unknown')")
      .bind(job.capture_id, job.job_id, stored.sha256, stored.size, now),
    updateApiDashboardJobStatement(env.DB, job.job_id, {
      fetchMs: state.fetchMs, renderMs: state.renderMs, totalMs: elapsedSince(state.captureStarted), assetReused: stored.reused,
      contentHashMatch: false, metrics: state.metrics, renderFailed: false,
    }),
    env.DB.prepare("UPDATE capture_jobs SET status = 'succeeded', result_kind = 'screenshot', finished_at = ?, lease_until = NULL, error = NULL WHERE job_id = ?")
      .bind(now, job.job_id),
    env.DB.prepare("UPDATE capture_targets SET current_sha256 = ?, current_size = ?, last_attempt_at = ?, last_success_at = ?, last_error = NULL, failure_count = 0, next_due_at = ?, api_status_json = ?, api_content_hash = ?, api_last_fetch_at = ?, api_last_image_at = ? WHERE capture_id = ?")
      .bind(stored.sha256, stored.size, now, now, now + job.capture_interval_seconds * 1000, JSON.stringify(state.sources), contentHash, now, now, job.capture_id),
  ]);
  await pruneCaptureHistory(env, job.capture_id, now);
}

async function failApiDashboardCapture(
  message: CaptureMessage,
  job: CaptureJob,
  env: CaptureEnv,
  now: number,
  state: ApiDashboardCaptureState,
  caught: unknown,
) {
  if (state.sources.length) {
    const hasSuccessfulFetch = state.sources.some((source) => source.freshness !== "unavailable");
    await env.DB.prepare("UPDATE capture_targets SET api_status_json = ?, api_last_fetch_at = CASE WHEN ? = 1 THEN ? ELSE api_last_fetch_at END WHERE capture_id = ?")
      .bind(JSON.stringify(state.sources), hasSuccessfulFetch ? 1 : 0, now, job.capture_id).run().catch(() => undefined);
  }
  const details = captureFailureDetails(caught);
  const caughtDetails = caught !== null && typeof caught === "object" ? caught as Record<string, unknown> : {};
  const retryable = typeof caughtDetails.retryable === "boolean" ? caughtDetails.retryable : true;
  const error: CaptureFailureDetails = { ...details, message: details.message ?? "API dashboard capture failed.", retryable, browserMs: 0, browserRunElapsedMs: 0, browserStarted: false };
  await env.DB.batch([
    updateApiDashboardJobStatement(env.DB, job.job_id, {
      fetchMs: state.fetchMs || elapsedSince(state.fetchStarted),
      renderMs: state.renderMs || (state.renderStarted ? elapsedSince(state.renderStarted) : 0),
      totalMs: elapsedSince(state.captureStarted), assetReused: false, contentHashMatch: false, renderFailed: state.renderFailed, metrics: state.metrics,
    }),
  ]);
  await handleCaptureFailure(env, message, job, error, now);
}

async function probeCaptureValidator(target: ValidatorTarget, env: CaptureEnv, fetcher = globalThis.fetch): Promise<ValidatorResult> {
  let url;
  try { url = new URL(validateCaptureTargetURL(target.url, env.CAPTURE_ALLOWED_HOSTS)); } catch {
    return { unchanged: false, outcome: "disabled", etag: target.validator_etag, lastModified: target.validator_last_modified };
  }

  const headers = new Headers();
  if (target.validator_etag) headers.set("If-None-Match", target.validator_etag);
  if (target.validator_last_modified) headers.set("If-Modified-Since", target.validator_last_modified);
  try {
    const response = await fetcher(url, {
      method: "HEAD",
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(CAPTURE_VALIDATOR_TIMEOUT_MS),
    });
    const result = classifyValidatorResponse(target, response);
    if (!result.unchanged) return result;
    const unchanged = await hasCachedCaptureAsset(target, env);
    return { ...result, unchanged, outcome: unchanged ? "unchanged" : "cached_asset_missing" };
  } catch {
    return { unchanged: false, outcome: "unavailable", etag: target.validator_etag, lastModified: target.validator_last_modified };
  }
}

function classifyValidatorResponse(target: ValidatorTarget, response: Response): ValidatorResult {
  const etag = response.headers.get("ETag");
  const lastModified = response.headers.get("Last-Modified");
  const hasStoredValidator = Boolean(target.validator_etag || target.validator_last_modified);
  if (response.status === 304) {
    return {
      unchanged: hasStoredValidator,
      outcome: hasStoredValidator ? "unchanged" : "no_stored_validator",
      etag: etag ?? target.validator_etag,
      lastModified: lastModified ?? target.validator_last_modified,
    };
  }
  if (response.status < 200 || response.status >= 300) {
    return { unchanged: false, outcome: "unavailable", etag, lastModified };
  }
  if (!hasStoredValidator) return { unchanged: false, outcome: "no_stored_validator", etag, lastModified };
  const hasComparable = Boolean((target.validator_etag && etag) || (target.validator_last_modified && lastModified));
  const unchanged = hasComparable && (!target.validator_etag || target.validator_etag === etag) &&
    (!target.validator_last_modified || target.validator_last_modified === lastModified);
  return { unchanged, outcome: unchanged ? "unchanged" : "changed", etag, lastModified };
}

async function hasCachedCaptureAsset(target: ValidatorTarget, env: CaptureEnv): Promise<boolean> {
  if (!target.current_sha256 || target.current_size === null || target.current_size <= 0) return false;
  const object = await env.ASSETS.head(`assets/${target.current_sha256}`);
  return object?.size === target.current_size;
}

async function completeUnchangedCapture(env: CaptureEnv, job: CaptureJob, validator: ValidatorResult, now: number) {
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE capture_targets SET last_attempt_at = ?, last_success_at = ?, last_error = NULL, failure_count = 0, " +
      "next_due_at = ?, validator_etag = ?, validator_last_modified = ? WHERE capture_id = ?",
    ).bind(now, now, now + job.capture_interval_seconds * 1000, validator.etag, validator.lastModified, job.capture_id),
    env.DB.prepare(
      "UPDATE capture_jobs SET status = 'succeeded', result_kind = 'validator_unchanged', validator_outcome = 'unchanged', finished_at = ?, lease_until = NULL, error = NULL WHERE job_id = ?",
    ).bind(now, job.job_id),
    decisionObservationStatement(env.DB, job, "validator_unchanged", now),
  ]);
}

function decisionObservationStatement(db: D1Database, job: JobDecision, outcome: string, now: number) {
  return db.prepare(
    "UPDATE capture_decisions SET observed_at = ?, observed_result = ?, " +
    "observed_delay_ms = MAX(0, ? - CASE WHEN execution_status = 'applied' AND action_next_due_at = ? " +
    "THEN action_next_due_at ELSE due_at END) " +
    "WHERE capture_id = ? AND observed_result IS NULL AND (due_at = ? OR " +
    "(execution_status = 'applied' AND action_next_due_at = ?))",
  ).bind(now, outcome, now, job.scheduled_due_at, job.capture_id, job.scheduled_due_at, job.scheduled_due_at);
}

async function deferCapture(env: CaptureEnv, jobID: string, captureID: string, at: number, reason: string, now: number, scheduledDueAt: number | null = null) {
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE capture_jobs SET status = 'deferred', finished_at = ?, lease_until = NULL, error = ? WHERE job_id = ?",
    ).bind(now, reason, jobID),
    env.DB.prepare("UPDATE capture_targets SET next_due_at = ?, last_error = ? WHERE capture_id = ?")
      .bind(at, reason, captureID),
    decisionObservationStatement(env.DB, { capture_id: captureID, scheduled_due_at: scheduledDueAt }, "budget_deferred", now),
  ]);
}

async function handleCaptureFailure(env: CaptureEnv, message: CaptureMessage, job: CaptureJob, error: CaptureFailureDetails, now: number) {
  const attempts = job.retry_cycle_attempts + 1;
  const errorMessage = error.message?.slice(0, 240) ?? "Browser capture failed.";
  if (error.retryable && attempts < MAX_CAPTURE_ATTEMPTS) {
    const delaySeconds = RETRY_DELAYS_SECONDS[Math.min(attempts - 1, RETRY_DELAYS_SECONDS.length - 1)];
    const retryAfterAt = now + delaySeconds * 1000;
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE capture_jobs SET status = 'queued', lease_until = NULL, retry_after_at = ?, queue_dispatch_attempts = 0, " +
        "queue_dispatch_after_at = NULL, queue_dispatch_lease_until = NULL, error = ? " +
        "WHERE job_id = ? AND status = 'running' AND execution_generation = ?",
      ).bind(retryAfterAt, errorMessage, job.job_id, job.execution_generation),
      env.DB.prepare("UPDATE capture_targets SET last_attempt_at = ?, last_error = ? WHERE capture_id = ? " +
        "AND EXISTS (SELECT 1 FROM capture_jobs WHERE job_id = ? AND status = 'queued' AND execution_generation = ?)")
        .bind(now, errorMessage, job.capture_id, job.job_id, job.execution_generation),
    ]);
    message.ack();
    return;
  }
  await markJobFinished(env, job.job_id, job.capture_id, "failed", errorMessage, now, job.capture_interval_seconds,
    job.scheduled_due_at, job.execution_generation);
  message.ack();
}

async function markJobFinished(env: CaptureEnv, jobID: string, captureID: string, status: string, error: string, now: number,
  intervalSeconds = DEFAULT_CAPTURE_INTERVAL_SECONDS, scheduledDueAt: number | null = null, executionGeneration?: number) {
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE capture_jobs SET status = ?, finished_at = ?, lease_until = NULL, queue_dispatch_after_at = NULL, " +
      "queue_dispatch_lease_until = NULL, error = ? WHERE job_id = ? AND (? IS NULL OR execution_generation = ?)",
    ).bind(status, now, error, jobID, executionGeneration ?? null, executionGeneration ?? null),
    env.DB.prepare(
      "UPDATE capture_targets SET last_attempt_at = ?, last_error = ?, failure_count = failure_count + 1, next_due_at = ? " +
      "WHERE capture_id = ? AND EXISTS (SELECT 1 FROM capture_jobs WHERE job_id = ? AND status = ? " +
      "AND (? IS NULL OR execution_generation = ?))",
    ).bind(now, error, now + intervalSeconds * 1000, captureID, jobID, status,
      executionGeneration ?? null, executionGeneration ?? null),
    ...(status === "failed" ? [decisionObservationStatement(env.DB,
      { capture_id: captureID, scheduled_due_at: scheduledDueAt }, "failed", now)] : []),
  ]);
}

async function pruneCaptureHistory(env: Pick<CaptureEnv, "DB" | "ASSETS" | "ASSET_RECONCILIATION_INTERVAL_SECONDS">, captureID: string, now: number) {
  const cutoff = now - CAPTURE_RETENTION_MS;
  const history = await env.DB.prepare(
    "SELECT job_id, sha256, captured_at FROM capture_history WHERE capture_id = ? ORDER BY captured_at DESC, job_id DESC",
  ).bind(captureID).all<{ job_id: string; sha256: string; captured_at: number }>();
  const retained = (history.results ?? []).filter((row) => row.captured_at >= cutoff).slice(0, MAX_CAPTURE_HISTORY);
  const keep = new Set(retained.map((row) => row.job_id));
  const remove = (history.results ?? []).filter((row) => !keep.has(row.job_id));
  const target = await env.DB.prepare(
    "SELECT current_sha256, last_success_at FROM capture_targets WHERE capture_id = ?",
  ).bind(captureID).first<{ current_sha256: string | null; last_success_at: number }>();
  const currentExpired = target?.current_sha256 && target.last_success_at < cutoff;
  const statements = remove.map((row) => env.DB.prepare(
    "DELETE FROM capture_history WHERE capture_id = ? AND job_id = ?",
  ).bind(captureID, row.job_id));
  if (currentExpired) {
    statements.push(env.DB.prepare(
      "UPDATE capture_targets SET current_sha256 = NULL, current_size = NULL WHERE capture_id = ? AND current_sha256 = ?",
    ).bind(captureID, target.current_sha256));
  }
  for (let offset = 0; offset < statements.length; offset += ASSET_RECONCILIATION_PAGE_SIZE) {
    await env.DB.batch(statements.slice(offset, offset + ASSET_RECONCILIATION_PAGE_SIZE));
  }
  const candidates = new Set(remove.map((row) => row.sha256));
  if (currentExpired && target.current_sha256) candidates.add(target.current_sha256);
  await deleteUnreferencedAssets(env, [...candidates], now);
}

export async function cleanupExpiredCaptures(env: CaptureEnv, now = Date.now()) {
  const cutoff = now - CAPTURE_RETENTION_MS;
  const expired = await env.DB.prepare(
    "SELECT capture_id FROM capture_targets WHERE (current_sha256 IS NOT NULL AND last_success_at < ?) " +
    "OR capture_id IN (SELECT capture_id FROM capture_history WHERE captured_at < ?) LIMIT 100",
  ).bind(cutoff, cutoff).all<{ capture_id: string }>();
  for (const row of expired.results ?? []) await pruneCaptureHistory(env, row.capture_id, now);
  await env.DB.prepare(
    "DELETE FROM capture_duration_samples WHERE sample_id IN " +
    "(SELECT sample_id FROM capture_duration_samples WHERE sampled_at < ? LIMIT 1000)",
  ).bind(now - 90 * 24 * 60 * 60 * 1000).run();
  return expired.results?.length ?? 0;
}

function captureFailureDetails(error: unknown): CaptureFailureDetails {
  const details = error !== null && typeof error === "object" ? error as Record<string, unknown> : {};
  return { message: typeof details.message === "string" ? details.message : undefined,
    browserMs: typeof details.browserMs === "number" ? details.browserMs : 0,
    browserMsHeaderStatus: details.browserMsHeaderStatus === "present" || details.browserMsHeaderStatus === "missing" ||
      details.browserMsHeaderStatus === "invalid" ? details.browserMsHeaderStatus : "unavailable",
    browserRunElapsedMs: typeof details.browserRunElapsedMs === "number" ? details.browserRunElapsedMs : 0,
    browserStarted: details.browserStarted === true, retryable: details.retryable === true, stale: details.stale === true };
}

type CaptureDurationSample = {
  jobID: string;
  captureID: string;
  attempt: number;
  sampledAt: number;
  browserMs: number;
  browserMsSource: "response_header" | "reserve" | "unknown";
  browserMsHeaderStatus: BrowserUsageHeaderStatus | "legacy_unknown";
  reserveMs: number;
  browserRunElapsedMs: number;
  captureElapsedMs: number;
  outcome: "succeeded" | "failed";
  readinessMode: "domcontentloaded" | "selector";
  readinessSelector: string | null;
};

function captureDurationSampleStatement(db: D1Database, sample: CaptureDurationSample) {
  return db.prepare(
    "INSERT INTO capture_duration_samples (sample_id, capture_id, job_id, attempt, sampled_at, browser_ms, " +
    "browser_ms_source, reserve_ms, browser_run_elapsed_ms, capture_elapsed_ms, outcome, readiness_mode, readiness_selector, browser_ms_header_status) " +
    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).bind(
    `${sample.jobID}:${sample.attempt}`,
    sample.captureID,
    sample.jobID,
    sample.attempt,
    sample.sampledAt,
    sample.browserMs,
    sample.browserMsSource,
    sample.reserveMs,
    sample.browserRunElapsedMs,
    sample.captureElapsedMs,
    sample.outcome,
    sample.readinessMode,
    sample.readinessSelector,
    sample.browserMsHeaderStatus,
  );
}

async function recordCaptureDurationSample(env: CaptureEnv, sample: CaptureDurationSample) {
  await captureDurationSampleStatement(env.DB, sample).run();
}

function elapsedSince(startedAt: number) {
  return Math.max(0, Math.round(performance.now() - startedAt));
}

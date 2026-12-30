import { captureNodeBodyDigest, CAPTURE_NODE_PROTOCOL_VERSION, type AssignedCaptureJob, type CaptureNodeCapability, type CaptureNodeFailureRequest, type CaptureNodeHeartbeatRequest } from "./protocol.ts";
import { createCaptureRenderSpec } from "../capture.ts";
import { completeCaptureNodeScreenshot } from "../capture-workflow.ts";
import { normalizeCaptureHost, validateCaptureRenderSpec } from "./egress-policy.ts";
import type { CaptureNodeAuthRecord, CaptureNodeNonceStore } from "./auth.ts";
import type { CaptureNodeApiStore } from "./api.ts";
import type {
  CaptureNodeManagementStore,
  CaptureNodeManagementSummary,
  CaptureProviderSelection,
  CaptureProviderUpdateResult,
  PendingCaptureNodeEnrollment,
} from "./management-api.ts";

const NODE_HEARTBEAT_TTL_MS = 120_000;
const RETRY_DELAYS_MS = [60_000, 180_000];
const MAX_CAPTURE_ATTEMPTS = 3;
const PERMANENT_FAILURES = new Set(["egress_denied", "payload_invalid"]);

type CaptureNodeFailurePlan = {
  retry: boolean;
  status: "queued" | "failed";
  finishedAt: number | null;
  retryAfterAt: number | null;
  failureCountDelta: number;
  nextDueAt: number;
};

type CaptureNodeStoreEnvironment = Pick<ManagementBindings,
  "DB" | "ASSETS" | "ASSET_RECONCILIATION_INTERVAL_SECONDS" | "CAPTURE_ALLOWED_HOSTS" | "CAPTURE_NODE_ENABLED">;

type OwnedJobRow = {
  job_id: string;
  capture_id: string;
  generation: number;
  lease_until: number;
  capture_provider_scope: string;
  url: string;
  viewport_width: number;
  viewport_height: number;
  wait_for_selector: string | null;
};

type ActiveCaptureNodeFailure = {
  retry_cycle_attempts: number;
  capture_id: string;
  capture_interval_seconds: number;
};

function readActiveCaptureNodeFailure(
  db: D1Database,
  jobID: string,
  nodeID: string,
  request: CaptureNodeFailureRequest,
  now: number,
) {
  return db.prepare(
    "SELECT j.retry_cycle_attempts, j.capture_id, t.capture_interval_seconds FROM capture_jobs j " +
    "JOIN capture_targets t ON t.capture_id = j.capture_id JOIN capture_node_job_leases l ON l.job_id = j.job_id " +
    "JOIN capture_execution_slot s ON s.singleton = 1 JOIN capture_nodes n ON n.node_id = l.node_id " +
    "WHERE j.job_id = ? AND j.status = 'running' AND j.execution_generation = ? AND j.lease_until > ? " +
    "AND l.node_id = ? AND l.generation = ? AND l.status = 'leased' AND l.lease_until > ? " +
    "AND n.status = 'approved' AND s.owner_type = 'capture_node' AND s.owner_id = j.job_id " +
    "AND s.generation = j.execution_generation AND s.lease_until > ? AND t.capture_provider = 'capture_node' " +
    "AND t.capture_node_id = l.node_id",
  ).bind(jobID, request.generation, now, nodeID, request.generation, now, now)
    .first<ActiveCaptureNodeFailure>();
}

function captureNodeFailureStatements(
  db: D1Database,
  input: {
    jobID: string;
    nodeID: string;
    request: CaptureNodeFailureRequest;
    active: ActiveCaptureNodeFailure;
    committedAt: number;
    error: string;
    failureAttemptID: string;
    plan: CaptureNodeFailurePlan;
  },
) {
  const { jobID, nodeID, request, active, committedAt, error, failureAttemptID, plan } = input;
  return [
    db.prepare(
      "UPDATE capture_node_job_leases SET status = 'failed', finished_at = ?, failure_code = ?, failure_attempt_id = ? " +
      "WHERE job_id = ? AND node_id = ? AND generation = ? AND status = 'leased' AND lease_until > ? " +
      "AND EXISTS (SELECT 1 FROM capture_jobs j JOIN capture_nodes n ON n.node_id = capture_node_job_leases.node_id " +
      "JOIN capture_targets t ON t.capture_id = j.capture_id JOIN capture_execution_slot s ON s.singleton = 1 " +
      "WHERE j.job_id = capture_node_job_leases.job_id AND j.status = 'running' " +
      "AND j.execution_generation = capture_node_job_leases.generation AND j.lease_until > ? " +
      "AND n.status = 'approved' AND t.capture_provider = 'capture_node' AND t.capture_node_id = capture_node_job_leases.node_id " +
      "AND s.owner_type = 'capture_node' AND s.owner_id = j.job_id AND s.generation = j.execution_generation AND s.lease_until > ?) " +
      "RETURNING job_id",
    ).bind(committedAt, request.code, failureAttemptID, jobID, nodeID, request.generation,
      committedAt, committedAt, committedAt),
    db.prepare(
      "UPDATE capture_jobs SET status = ?, finished_at = ?, lease_until = NULL, retry_after_at = ?, " +
      "queue_dispatch_attempts = 0, queue_dispatch_after_at = NULL, queue_dispatch_lease_until = NULL, error = ? " +
      "WHERE job_id = ? AND status = 'running' AND execution_generation = ? AND lease_until > ? " +
      "AND EXISTS (SELECT 1 FROM capture_node_job_leases l JOIN capture_nodes n ON n.node_id = l.node_id " +
      "JOIN capture_execution_slot s ON s.singleton = 1 JOIN capture_targets t ON t.capture_id = capture_jobs.capture_id " +
      "WHERE l.job_id = capture_jobs.job_id AND l.node_id = ? AND l.generation = capture_jobs.execution_generation " +
      "AND l.status = 'failed' AND l.failure_attempt_id = ? AND l.failure_code = ? AND l.finished_at = ? " +
      "AND l.lease_until > ? AND n.status = 'approved' " +
      "AND s.owner_type = 'capture_node' AND s.owner_id = capture_jobs.job_id AND s.generation = capture_jobs.execution_generation " +
      "AND s.lease_until > ? AND t.capture_provider = 'capture_node' AND t.capture_node_id = l.node_id) RETURNING job_id",
    ).bind(plan.status, plan.finishedAt, plan.retryAfterAt, error,
      jobID, request.generation, committedAt, nodeID, failureAttemptID, request.code, committedAt,
      committedAt, committedAt),
    db.prepare(
      "UPDATE capture_targets SET last_attempt_at = ?, last_error = ?, " +
      "failure_count = failure_count + ?, next_due_at = CASE WHEN ? = 1 THEN next_due_at ELSE ? END " +
      "WHERE capture_id = ? AND EXISTS (SELECT 1 FROM capture_jobs j JOIN capture_node_job_leases l ON l.job_id = j.job_id " +
      "WHERE j.job_id = ? AND j.status = ? AND j.execution_generation = ? AND j.error = ? " +
      "AND l.node_id = ? AND l.generation = j.execution_generation AND l.status = 'failed' " +
      "AND l.failure_attempt_id = ? AND l.failure_code = ? AND l.finished_at = ?) RETURNING capture_id",
    ).bind(committedAt, error, plan.failureCountDelta, plan.retry ? 1 : 0, plan.nextDueAt,
      active.capture_id, jobID, plan.status, request.generation, error, nodeID, failureAttemptID, request.code, committedAt),
  ];
}

function returnedIDMatches(result: { results?: unknown[] } | undefined, field: string, expected: string) {
  const row = result?.results?.[0] as Record<string, unknown> | undefined;
  return row?.[field] === expected;
}

function captureNodeFailureCommitSucceeded(results: Array<{ results?: unknown[] }>, jobID: string, captureID: string) {
  // These RETURNING rows are direct-row CAS witnesses. The job witness is fenced by
  // the one-shot failure_attempt_id written by the lease statement; the target witness
  // confirms the planned retry/terminal bookkeeping also committed. D1 meta.changes
  // includes trigger writes and cannot prove any one of these row transitions.
  return returnedIDMatches(results[0], "job_id", jobID) &&
    returnedIDMatches(results[1], "job_id", jobID) &&
    returnedIDMatches(results[2], "capture_id", captureID);
}

export class D1CaptureNodeStore implements CaptureNodeApiStore, CaptureNodeManagementStore {
  private readonly env: CaptureNodeStoreEnvironment;

  constructor(env: CaptureNodeStoreEnvironment) {
    this.env = env;
  }

  async claim(nodeID: string, nonce: string, expiresAt: number): Promise<boolean> {
    const now = expiresAt - 10 * 60 * 1000;
    await this.env.DB.prepare("DELETE FROM capture_node_request_nonces WHERE expires_at <= ?").bind(now).run();
    const result = await this.env.DB.prepare(
      "INSERT OR IGNORE INTO capture_node_request_nonces (node_id, nonce, created_at, expires_at) VALUES (?, ?, ?, ?)",
    ).bind(nodeID, nonce, now, expiresAt).run();
    return result.meta?.changes === 1;
  }

  async findNode(nodeID: string): Promise<CaptureNodeAuthRecord | null> {
    const row = await this.env.DB.prepare(
      "SELECT node_id, role, status, public_key, capabilities_json FROM capture_nodes WHERE node_id = ?",
    ).bind(nodeID).first<{ node_id: string; role: string; status: string; public_key: string; capabilities_json: string }>();
    if (!row) return null;
    return {
      nodeID: row.node_id,
      role: row.role === "capture_node" ? "capture_node" : "display_device",
      status: isNodeStatus(row.status) ? row.status : "revoked",
      publicKey: row.public_key,
      capabilities: parseCapabilities(row.capabilities_json),
    };
  }

  async createEnrollmentRequest(input: {
    requestID: string; nodeID: string; publicKey: string; fingerprint: string; softwareVersion: string; createdAt: number; expiresAt: number;
  }) {
    const approved = await this.env.DB.prepare(
      "SELECT node_id FROM capture_nodes WHERE node_id = ? AND public_key = ? AND status = 'approved'",
    ).bind(input.nodeID, input.publicKey).first();
    if (approved) return { status: "approved" as const, requestID: input.requestID, expiresAt: input.expiresAt };
    await this.env.DB.prepare(
      "INSERT INTO capture_node_enrollment_requests " +
      "(request_id, node_id, public_key, fingerprint, software_version, created_at, last_seen_at, expires_at, status) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending') " +
      "ON CONFLICT(request_id) DO UPDATE SET last_seen_at = excluded.last_seen_at, expires_at = excluded.expires_at " +
      "WHERE capture_node_enrollment_requests.status = 'pending'",
    ).bind(input.requestID, input.nodeID, input.publicKey, input.fingerprint, input.softwareVersion,
      input.createdAt, input.createdAt, input.expiresAt).run();
    const current = await this.env.DB.prepare(
      "SELECT status, expires_at FROM capture_node_enrollment_requests WHERE request_id = ?",
    ).bind(input.requestID).first<{ status: "pending" | "approved" | "rejected"; expires_at: number }>();
    return { status: current?.status ?? "rejected", requestID: input.requestID, expiresAt: current?.expires_at ?? input.expiresAt };
  }

  async heartbeat(nodeID: string, request: CaptureNodeHeartbeatRequest, now: number): Promise<boolean> {
    const result = await this.env.DB.prepare(
      "UPDATE capture_nodes SET last_heartbeat_at = ?, available = ?, active_job_id = ?, software_version = ? " +
      "WHERE node_id = ? AND role = 'capture_node' AND status = 'approved' " +
      "AND (? IS NULL OR EXISTS (SELECT 1 FROM capture_node_job_leases l WHERE l.job_id = ? " +
      "AND l.node_id = capture_nodes.node_id AND l.status = 'leased' AND l.lease_until > ?))",
    ).bind(now, request.available ? 1 : 0, request.active_job_id, request.software_version,
      nodeID, request.active_job_id, request.active_job_id, now).run();
    return result.meta?.changes === 1;
  }

  async claimNextJob(nodeID: string, now: number): Promise<AssignedCaptureJob | null> {
    const node = await this.env.DB.prepare(
      "SELECT node_id FROM capture_nodes WHERE node_id = ? AND status = 'approved' AND available = 1 AND last_heartbeat_at >= ?",
    ).bind(nodeID, now - NODE_HEARTBEAT_TTL_MS).first();
    if (!node) return null;
    const row = await this.env.DB.prepare(
      "SELECT j.job_id, j.capture_id, j.execution_generation AS generation, j.lease_until, " +
      "t.capture_provider_scope, t.url, t.viewport_width, t.viewport_height, t.wait_for_selector " +
      "FROM capture_node_job_leases l JOIN capture_jobs j ON j.job_id = l.job_id " +
      "JOIN capture_targets t ON t.capture_id = j.capture_id JOIN capture_execution_slot s ON s.singleton = 1 " +
      "WHERE l.node_id = ? AND l.status = 'leased' AND l.lease_until > ? " +
      "AND j.status = 'running' AND j.execution_generation = l.generation " +
      "AND t.capture_provider = 'capture_node' AND t.capture_node_id = l.node_id " +
      "AND s.owner_type = 'capture_node' AND s.owner_id = j.job_id AND s.generation = l.generation " +
      "AND s.lease_until > ? ORDER BY l.assigned_at LIMIT 1",
    ).bind(nodeID, now, now).first<OwnedJobRow>();
    return row ? this.assignment(row) : null;
  }

  async readOwnedJob(jobID: string, nodeID: string, generation: number, now: number): Promise<AssignedCaptureJob | null> {
    const row = await this.ownedJobQuery().bind(jobID, nodeID, generation, now, now).first<OwnedJobRow>();
    return row ? this.assignment(row) : null;
  }

  async complete(jobID: string, nodeID: string, generation: number, bytes: Uint8Array, digest: string, elapsedMs: number, now: number) {
    if (await captureNodeBodyDigest(bytes) !== digest) return "stale" as const;
    const assignment = await this.readOwnedJob(jobID, nodeID, generation, now);
    if (!assignment) return "stale" as const;
    const published = await completeCaptureNodeScreenshot(this.env, {
      jobID,
      nodeID,
      generation,
      now,
      rendered: {
        png: bytes,
        width: assignment.render.viewport.width,
        height: assignment.render.viewport.height,
        elapsed_ms: elapsedMs,
      },
    });
    return published ? "published" as const : "stale" as const;
  }

  async fail(jobID: string, nodeID: string, request: CaptureNodeFailureRequest, now: number) {
    const active = await readActiveCaptureNodeFailure(this.env.DB, jobID, nodeID, request, now);
    if (!active) return "stale" as const;
    const committedAt = Math.max(now, Date.now());
    const plan = captureNodeFailurePlan(active.retry_cycle_attempts, request.code, committedAt, active.capture_interval_seconds);
    const error = `Capture node failure: ${request.code}`;
    const failureAttemptID = crypto.randomUUID();
    const result = await this.env.DB.batch(captureNodeFailureStatements(this.env.DB, {
      jobID, nodeID, request, active, committedAt, error, failureAttemptID, plan,
    }));
    return captureNodeFailureCommitSucceeded(result, jobID, active.capture_id) ? "recorded" as const : "stale" as const;
  }

  async listNodes(now: number): Promise<CaptureNodeManagementSummary[]> {
    const rows = await this.env.DB.prepare(
      "SELECT n.node_id, n.status, n.fingerprint, n.software_version, n.capabilities_json, n.available, n.last_heartbeat_at, " +
      "(SELECT j.finished_at FROM capture_node_job_leases l JOIN capture_jobs j ON j.job_id = l.job_id " +
      "WHERE l.node_id = n.node_id AND j.finished_at IS NOT NULL ORDER BY j.finished_at DESC LIMIT 1) AS last_capture_at, " +
      "(SELECT j.status FROM capture_node_job_leases l JOIN capture_jobs j ON j.job_id = l.job_id " +
      "WHERE l.node_id = n.node_id AND j.finished_at IS NOT NULL ORDER BY j.finished_at DESC LIMIT 1) AS last_capture_outcome, " +
      "(SELECT j.error FROM capture_node_job_leases l JOIN capture_jobs j ON j.job_id = l.job_id " +
      "WHERE l.node_id = n.node_id AND j.finished_at IS NOT NULL ORDER BY j.finished_at DESC LIMIT 1) AS last_error_code " +
      "FROM capture_nodes n ORDER BY n.node_id",
    ).all<{
      node_id: string; status: "approved" | "paused" | "revoked"; fingerprint: string; software_version: string;
      capabilities_json: string; available: number; last_heartbeat_at: number | null; last_capture_at: number | null;
      last_capture_outcome: string | null; last_error_code: string | null;
    }>();
    return (rows.results ?? []).map((row) => ({
      node_id: row.node_id,
      status: row.status,
      fingerprint: row.fingerprint,
      software_version: row.software_version,
      capabilities: [...parseCapabilities(row.capabilities_json)],
      available: row.status === "approved" && row.available === 1 && row.last_heartbeat_at !== null && row.last_heartbeat_at >= now - NODE_HEARTBEAT_TTL_MS,
      last_heartbeat_at: row.last_heartbeat_at,
      last_capture_at: row.last_capture_at,
      last_capture_outcome: row.last_capture_outcome === "succeeded" || row.last_capture_outcome === "failed" ? row.last_capture_outcome : null,
      last_error_code: row.last_error_code,
    }));
  }

  async listPendingEnrollments(now: number): Promise<PendingCaptureNodeEnrollment[]> {
    const rows = await this.env.DB.prepare(
      "SELECT request_id, node_id, fingerprint, software_version, expires_at FROM capture_node_enrollment_requests " +
      "WHERE status = 'pending' AND expires_at > ? ORDER BY created_at LIMIT 500",
    ).bind(now).all<PendingCaptureNodeEnrollment>();
    return rows.results ?? [];
  }

  async decideEnrollment(requestID: string, decision: "approve" | "reject", actorID: string, now: number) {
    const current = await this.env.DB.prepare(
      "SELECT request_id, node_id, public_key, fingerprint, software_version, status, expires_at " +
      "FROM capture_node_enrollment_requests WHERE request_id = ?",
    ).bind(requestID).first<{ request_id: string; node_id: string; public_key: string; fingerprint: string;
      software_version: string; status: string; expires_at: number }>();
    if (!current) return "not_found" as const;
    if (current.status !== "pending") return "not_pending" as const;
    if (current.expires_at <= now) return "expired" as const;
    return decision === "approve"
      ? this.approveEnrollment(current, actorID, now)
      : this.rejectEnrollment(requestID, actorID, now);
  }

  async updateNodeStatus(nodeID: string, action: "pause" | "resume" | "revoke", actorID: string, now: number) {
    const row = await this.env.DB.prepare("SELECT status FROM capture_nodes WHERE node_id = ?").bind(nodeID)
      .first<{ status: string }>();
    if (!row) return "not_found" as const;
    const next = nextNodeStatus(row.status, action);
    if (!next) return "invalid_transition" as const;
    const update = await this.env.DB.prepare(
      "UPDATE capture_nodes SET status = ?, available = 0, active_job_id = NULL, " +
      "revoked_at = CASE WHEN ? = 'revoked' THEN ? ELSE revoked_at END, " +
      "revoked_by = CASE WHEN ? = 'revoked' THEN ? ELSE revoked_by END WHERE node_id = ? AND status = ? RETURNING node_id",
    ).bind(next, next, now, next, actorID, nodeID, row.status).all<{ node_id: string }>();
    if (update.results?.length !== 1 || update.results[0]?.node_id !== nodeID) return "invalid_transition" as const;
    await this.audit(actorID, `capture_node.${action}`, "capture_node", nodeID, { status: next }, now);
    return "updated" as const;
  }

  async setCaptureProvider(captureID: string, selection: CaptureProviderSelection, actorID: string, now: number): Promise<CaptureProviderUpdateResult> {
    const target = await this.env.DB.prepare(
      "SELECT capture_id, capture_type, url, viewport_width, viewport_height, wait_for_selector, capture_provider, " +
      "capture_node_id, capture_provider_scope FROM capture_targets WHERE capture_id = ?",
    ).bind(captureID).first<{
      capture_id: string; capture_type: string; url: string; viewport_width: number; viewport_height: number;
      wait_for_selector: string | null; capture_provider: string; capture_node_id: string | null; capture_provider_scope: string;
    }>();
    if (!target) return "capture_not_found";
    if (target.capture_type !== "browser-screenshot") return "api_dashboard";
    const selectionCheck = await this.validateSelection(target, selection, now);
    if (selectionCheck !== "updated") return selectionCheck;
    const scope = selection.provider === "cloudflare" ? "cloudflare-browser-run/v1" : `capture-node/${selection.node_id}/v1`;
    const sameSelection = target.capture_provider === selection.provider && target.capture_node_id === selection.node_id && target.capture_provider_scope === scope;
    if (sameSelection) return "updated";
    await this.env.DB.batch([
      this.env.DB.prepare(
        "UPDATE capture_targets SET capture_provider = ?, capture_node_id = ?, capture_provider_scope = ?, " +
        "validator_etag = NULL, validator_last_modified = NULL WHERE capture_id = ? AND capture_type = 'browser-screenshot'",
      ).bind(selection.provider, selection.node_id, scope, captureID),
      this.env.DB.prepare(
        "UPDATE capture_node_job_leases SET status = 'expired', finished_at = NULL WHERE status = 'leased' " +
        "AND job_id IN (SELECT job_id FROM capture_jobs WHERE capture_id = ? AND status = 'running')",
      ).bind(captureID),
      this.env.DB.prepare("UPDATE capture_jobs SET lease_until = 0 WHERE capture_id = ? AND status = 'running'").bind(captureID),
      this.env.DB.prepare(
        "UPDATE capture_execution_slot SET owner_type = NULL, owner_id = NULL, lease_until = NULL WHERE singleton = 1 " +
        "AND owner_id IN (SELECT job_id FROM capture_jobs WHERE capture_id = ? AND status = 'running')",
      ).bind(captureID),
      this.auditStatement(actorID, "capture.provider_updated", "capture", captureID,
        { provider: selection.provider, node_id: selection.node_id, provider_scope: scope }, now),
    ]);
    return "updated";
  }

  private async validateSelection(target: { url: string; viewport_width: number; viewport_height: number; wait_for_selector: string | null },
    selection: CaptureProviderSelection, now: number): Promise<CaptureProviderUpdateResult> {
    if (selection.provider === "cloudflare") return "updated";
    if (this.env.CAPTURE_NODE_ENABLED !== "true") return "node_unavailable";
    let render;
    try { render = createCaptureRenderSpec(target, this.env); } catch { return "host_allowlist_required"; }
    if (!hasAllowedPublicRenderSpec(render)) return "host_allowlist_required";
    const node = await this.env.DB.prepare(
      "SELECT status, available, last_heartbeat_at, capabilities_json FROM capture_nodes WHERE node_id = ? AND role = 'capture_node'",
    ).bind(selection.node_id).first<{ status: string; available: number; last_heartbeat_at: number | null; capabilities_json: string }>();
    if (!node) return "node_not_approved";
    if (!isHealthyCaptureNode(node, now)) return "node_unavailable";
    return "updated";
  }

  private async assignment(row: OwnedJobRow): Promise<AssignedCaptureJob | null> {
    try {
      const render = createCaptureRenderSpec(row, this.env);
      if (!hasAllowedPublicRenderSpec(render)) return null;
      return {
        protocol_version: CAPTURE_NODE_PROTOCOL_VERSION,
        job_id: row.job_id,
        capture_id: row.capture_id,
        generation: row.generation,
        lease_until: row.lease_until,
        provider_scope: row.capture_provider_scope,
        render,
      };
    } catch {
      return null;
    }
  }

  private ownedJobQuery() {
    return this.env.DB.prepare(
      "SELECT j.job_id, j.capture_id, l.generation, l.lease_until, t.capture_provider_scope, " +
      "t.url, t.viewport_width, t.viewport_height, t.wait_for_selector " +
      "FROM capture_node_job_leases l JOIN capture_jobs j ON j.job_id = l.job_id " +
      "JOIN capture_targets t ON t.capture_id = j.capture_id JOIN capture_nodes n ON n.node_id = l.node_id " +
      "JOIN capture_execution_slot s ON s.singleton = 1 WHERE j.job_id = ? AND l.node_id = ? AND l.generation = ? " +
      "AND l.status = 'leased' AND l.lease_until > ? AND j.status = 'running' AND j.execution_generation = l.generation " +
      "AND t.capture_provider = 'capture_node' AND t.capture_node_id = l.node_id AND n.status = 'approved' " +
      "AND s.owner_type = 'capture_node' AND s.owner_id = j.job_id AND s.generation = l.generation AND s.lease_until > ?",
    );
  }

  private async approveEnrollment(request: {
    request_id: string; node_id: string; public_key: string; fingerprint: string; software_version: string;
  }, actorID: string, now: number) {
    const collision = await this.env.DB.prepare(
      "SELECT node_id FROM capture_nodes WHERE node_id = ? OR public_key = ? LIMIT 1",
    ).bind(request.node_id, request.public_key).first();
    if (collision) return "identity_conflict" as const;
    const decisionID = crypto.randomUUID();
    const results = await this.env.DB.batch([
      this.env.DB.prepare(
        "INSERT INTO capture_nodes (node_id, public_key, fingerprint, status, software_version, created_at, approved_at, approved_by, approval_request_id) " +
        "SELECT r.node_id, r.public_key, r.fingerprint, 'approved', r.software_version, r.created_at, ?, ?, r.request_id " +
        "FROM capture_node_enrollment_requests r " +
        "WHERE r.request_id = ? AND r.status = 'pending' AND r.expires_at > ? " +
        "AND NOT EXISTS (SELECT 1 FROM capture_nodes n WHERE n.node_id = r.node_id OR n.public_key = r.public_key) " +
        "ON CONFLICT DO NOTHING",
      ).bind(now, actorID, request.request_id, now),
      this.env.DB.prepare(
        "UPDATE capture_node_enrollment_requests SET status = 'approved', decided_at = ?, actor_id = ?, decision_id = ? " +
        "WHERE request_id = ? AND status = 'pending' AND expires_at > ? AND EXISTS (" +
        "SELECT 1 FROM capture_nodes WHERE approval_request_id = capture_node_enrollment_requests.request_id " +
        "AND node_id = capture_node_enrollment_requests.node_id AND public_key = capture_node_enrollment_requests.public_key " +
        "AND status = 'approved')",
      ).bind(now, actorID, decisionID, request.request_id, now),
      this.env.DB.prepare(
        "INSERT INTO audit_events (event_id, actor_id, event_type, subject_type, subject_id, occurred_at, metadata_json) " +
        "SELECT ?, ?, 'capture_node.enrollment_approved', 'capture_node', ?, ?, ? " +
        "WHERE EXISTS (SELECT 1 FROM capture_node_enrollment_requests r JOIN capture_nodes n " +
        "ON n.approval_request_id = r.request_id WHERE r.request_id = ? AND r.status = 'approved' " +
        "AND r.decision_id = ? AND n.node_id = r.node_id AND n.public_key = r.public_key AND n.status = 'approved')",
      ).bind(crypto.randomUUID(), actorID, request.node_id, now, JSON.stringify({ fingerprint: request.fingerprint }),
        request.request_id, decisionID),
    ]);
    if (results[1]?.meta?.changes === 1) return "approved" as const;
    const racedIdentity = await this.env.DB.prepare("SELECT node_id FROM capture_nodes WHERE node_id = ? OR public_key = ? LIMIT 1")
      .bind(request.node_id, request.public_key).first();
    return racedIdentity ? "identity_conflict" as const : "not_pending" as const;
  }

  private async rejectEnrollment(requestID: string, actorID: string, now: number) {
    const row = await this.env.DB.prepare(
      "UPDATE capture_node_enrollment_requests SET status = 'rejected', decided_at = ?, actor_id = ?, decision_id = ? " +
      "WHERE request_id = ? AND status = 'pending' AND expires_at > ? RETURNING node_id, fingerprint",
    ).bind(now, actorID, crypto.randomUUID(), requestID, now).first<{ node_id: string; fingerprint: string }>();
    if (!row) return "not_pending" as const;
    await this.audit(actorID, "capture_node.enrollment_rejected", "capture_node", row.node_id, { fingerprint: row.fingerprint }, now);
    return "rejected" as const;
  }

  private async audit(actorID: string, eventType: string, subjectType: string, subjectID: string, metadata: unknown, now: number) {
    await this.auditStatement(actorID, eventType, subjectType, subjectID, metadata, now).run();
  }

  private auditStatement(actorID: string, eventType: string, subjectType: string, subjectID: string, metadata: unknown, now: number) {
    return this.env.DB.prepare(
      "INSERT INTO audit_events (event_id, actor_id, event_type, subject_type, subject_id, occurred_at, metadata_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).bind(crypto.randomUUID(), actorID, eventType, subjectType, subjectID, now, JSON.stringify(metadata));
  }
}

function parseCapabilities(value: string): CaptureNodeCapability[] {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item): item is CaptureNodeCapability =>
      item === "capture_claim" || item === "capture_publish") : [];
  } catch {
    return [];
  }
}

function hasCaptureCapabilities(value: string): boolean {
  const capabilities = parseCapabilities(value);
  return capabilities.length === 2 && capabilities.includes("capture_claim") && capabilities.includes("capture_publish");
}

function hasAllowedPublicRenderSpec(render: ReturnType<typeof createCaptureRenderSpec>): boolean {
  if (render.allowed_hosts.length === 0) return false;
  const hostname = normalizeCaptureHost(new URL(render.url).hostname);
  if (!hostname || !render.allowed_hosts.map(normalizeCaptureHost).includes(hostname)) return false;
  return validateCaptureRenderSpec(render).ok;
}

function isHealthyCaptureNode(node: {
  status: string; available: number; last_heartbeat_at: number | null; capabilities_json: string;
}, now: number): boolean {
  if (node.status !== "approved" || !hasCaptureCapabilities(node.capabilities_json)) return false;
  if (node.available !== 1 || node.last_heartbeat_at === null) return false;
  return node.last_heartbeat_at >= now - NODE_HEARTBEAT_TTL_MS;
}

function captureNodeFailurePlan(attempts: number, code: CaptureNodeFailureRequest["code"], now: number,
  captureIntervalSeconds: number): CaptureNodeFailurePlan {
  const boundedAttempts = Number.isSafeInteger(attempts) ? Math.max(1, attempts) : MAX_CAPTURE_ATTEMPTS;
  const retry = !PERMANENT_FAILURES.has(code) && boundedAttempts < MAX_CAPTURE_ATTEMPTS;
  const delay = retry ? RETRY_DELAYS_MS[Math.min(boundedAttempts - 1, RETRY_DELAYS_MS.length - 1)] : 0;
  return {
    retry,
    status: retry ? "queued" : "failed",
    finishedAt: retry ? null : now,
    retryAfterAt: retry ? now + delay : null,
    failureCountDelta: retry ? 0 : 1,
    nextDueAt: now + captureIntervalSeconds * 1000,
  };
}

function isNodeStatus(value: string): value is "pending" | "approved" | "paused" | "revoked" {
  return value === "pending" || value === "approved" || value === "paused" || value === "revoked";
}

function nextNodeStatus(current: string, action: "pause" | "resume" | "revoke"): "approved" | "paused" | "revoked" | null {
  if (action === "pause" && current === "approved") return "paused";
  if (action === "resume" && current === "paused") return "approved";
  if (action === "revoke" && (current === "approved" || current === "paused")) return "revoked";
  return null;
}

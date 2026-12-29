import {
  CAPTURE_NODE_CAPABILITIES,
  type CaptureNodeCapability,
  type CaptureNodeHeartbeatRequest,
  type CaptureNodeRole,
  type CaptureNodeStatus,
} from "./protocol.ts";

export interface CaptureNodeEnrollment {
  requestID: string;
  nodeID: string;
  publicKey: string;
  fingerprint: string;
  softwareVersion: string;
  capabilities: readonly CaptureNodeCapability[];
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  status: "pending" | "approved" | "rejected";
}

export interface RegisteredCaptureNode {
  nodeID: string;
  role: CaptureNodeRole;
  publicKey: string;
  capabilities: readonly CaptureNodeCapability[];
  status: CaptureNodeStatus;
  softwareVersion: string;
  createdAt: number;
  approvedAt: number | null;
  approvedBy: string | null;
  revokedAt: number | null;
  revokedBy: string | null;
  heartbeatAt: number | null;
  available: boolean;
  activeJobID: string | null;
}

export type RegistryResult<T> = { ok: true; value: T } | { ok: false; reason: string };

export function makeEnrollmentRequest(input: {
  requestID: string;
  nodeID: string;
  publicKey: string;
  fingerprint: string;
  softwareVersion: string;
  now: number;
  expiresAt: number;
}): RegistryResult<CaptureNodeEnrollment> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(input.nodeID) || !/^[a-f0-9]{64}$/.test(input.requestID) ||
      !/^[A-Za-z0-9_-]{43}$/.test(input.publicKey) || !/^[A-Za-z0-9-]{8,64}$/.test(input.fingerprint) ||
      !/^[A-Za-z0-9][A-Za-z0-9.+_-]{0,63}$/.test(input.softwareVersion) || input.expiresAt <= input.now) {
    return { ok: false, reason: "invalid_enrollment" };
  }
  return {
    ok: true,
    value: {
      requestID: input.requestID,
      nodeID: input.nodeID,
      publicKey: input.publicKey,
      fingerprint: input.fingerprint,
      softwareVersion: input.softwareVersion,
      createdAt: input.now,
      status: "pending",
      lastSeenAt: input.now,
      expiresAt: input.expiresAt,
      capabilities: [...CAPTURE_NODE_CAPABILITIES],
    },
  };
}

export function decideCaptureNodeEnrollment(
  enrollment: CaptureNodeEnrollment,
  action: "approve" | "reject",
  actorID: string,
  now: number,
): RegistryResult<{ enrollment: CaptureNodeEnrollment; node: RegisteredCaptureNode | null }> {
  if (enrollment.status !== "pending" || enrollment.expiresAt <= now) return { ok: false, reason: "enrollment_not_pending" };
  if (!actorID.trim()) return { ok: false, reason: "actor_required" };
  const status: CaptureNodeEnrollment["status"] = action === "approve" ? "approved" : "rejected";
  const decided = { ...enrollment, status };
  if (action === "reject") return { ok: true, value: { enrollment: decided, node: null } };
  return {
    ok: true,
    value: {
      enrollment: decided,
      node: {
        nodeID: enrollment.nodeID,
        role: "capture_node",
        publicKey: enrollment.publicKey,
        capabilities: [...CAPTURE_NODE_CAPABILITIES],
        status: "approved",
        softwareVersion: enrollment.softwareVersion,
        createdAt: now,
        approvedAt: now,
        approvedBy: actorID.trim(),
        revokedAt: null,
        revokedBy: null,
        heartbeatAt: null,
        available: false,
        activeJobID: null,
      },
    },
  };
}

export function updateCaptureNodeStatus(
  node: RegisteredCaptureNode,
  action: "pause" | "resume" | "revoke",
  actorID: string,
  now: number,
): RegistryResult<RegisteredCaptureNode> {
  if (!actorID.trim()) return { ok: false, reason: "actor_required" };
  if (node.status === "revoked") return { ok: false, reason: "node_revoked" };
  if (action === "pause" && node.status !== "approved") return { ok: false, reason: "invalid_transition" };
  if (action === "resume" && node.status !== "paused") return { ok: false, reason: "invalid_transition" };
  if (action === "revoke" && node.status !== "approved" && node.status !== "paused") return { ok: false, reason: "invalid_transition" };
  if (action === "pause") return { ok: true, value: { ...node, status: "paused", available: false } };
  if (action === "resume") return { ok: true, value: { ...node, status: "approved", available: false, heartbeatAt: null } };
  return { ok: true, value: { ...node, status: "revoked", available: false, revokedAt: now, revokedBy: actorID.trim() } };
}

export function recordCaptureNodeHeartbeat(
  node: RegisteredCaptureNode,
  heartbeat: CaptureNodeHeartbeatRequest,
  now: number,
): RegistryResult<RegisteredCaptureNode> {
  if (node.status !== "approved") return { ok: false, reason: "node_unavailable" };
  if (heartbeat.protocol_version !== "v1" || !/^[A-Za-z0-9][A-Za-z0-9.+_-]{0,63}$/.test(heartbeat.software_version) ||
      typeof heartbeat.available !== "boolean" ||
      (heartbeat.active_job_id !== null && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(heartbeat.active_job_id))) {
    return { ok: false, reason: "invalid_heartbeat" };
  }
  return {
    ok: true,
    value: {
      ...node,
      softwareVersion: heartbeat.software_version,
      heartbeatAt: now,
      available: heartbeat.available && heartbeat.active_job_id === null,
      activeJobID: heartbeat.active_job_id,
    },
  };
}

export function isCaptureNodeFreshAndAvailable(node: RegisteredCaptureNode, now: number, maxHeartbeatAgeMs: number): boolean {
  return node.status === "approved" && node.available && node.heartbeatAt !== null && now >= node.heartbeatAt &&
    now - node.heartbeatAt <= maxHeartbeatAgeMs;
}

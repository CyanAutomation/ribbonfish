import { canClaimCapture, canPublishCapture } from "./roles.ts";
import { authenticateCaptureNodeRequest, verifyCaptureNodeRequestProof, type CaptureNodeAuthRecord, type CaptureNodeNonceStore } from "./auth.ts";
import {
  CAPTURE_NODE_MAX_JSON_BYTES,
  CAPTURE_NODE_MAX_PNG_BYTES,
  CAPTURE_NODE_PROTOCOL_VERSION,
  captureNodeBodyDigest,
  decodeBase64Url,
  type AssignedCaptureJob,
  type CaptureNodeFailureRequest,
  type CaptureNodeHeartbeatRequest,
} from "./protocol.ts";
import { validateCapturePng } from "./png-validation.ts";

const ENROLLMENT_TTL_MS = 24 * 60 * 60 * 1000;
const FAILURE_CODES = new Set([
  "browser_launch_failed", "navigation_failed", "selector_timeout", "capture_timeout", "egress_denied", "payload_invalid", "internal_error",
]);

export interface CaptureNodeApiStore extends CaptureNodeNonceStore {
  findNode(nodeID: string): Promise<CaptureNodeAuthRecord | null>;
  createEnrollmentRequest(input: {
    requestID: string; nodeID: string; publicKey: string; fingerprint: string; softwareVersion: string; createdAt: number; expiresAt: number;
  }): Promise<{ status: "pending" | "approved" | "rejected"; requestID: string; expiresAt: number }>;
  heartbeat(nodeID: string, request: CaptureNodeHeartbeatRequest, now: number): Promise<boolean>;
  claimNextJob(nodeID: string, now: number): Promise<AssignedCaptureJob | null>;
  readOwnedJob(jobID: string, nodeID: string, generation: number): Promise<AssignedCaptureJob | null>;
  complete(jobID: string, nodeID: string, generation: number, bytes: Uint8Array, digest: string, now: number): Promise<"published" | "stale" | "not_owned" | "node_unavailable">;
  fail(jobID: string, nodeID: string, request: CaptureNodeFailureRequest, now: number): Promise<"recorded" | "stale" | "not_owned" | "node_unavailable">;
}

export interface CaptureNodeApiOptions {
  enabled: boolean;
  store: CaptureNodeApiStore;
  now?: () => number;
}

export function createCaptureNodeApi(options: CaptureNodeApiOptions): (request: Request) => Promise<Response | null> {
  const now = options.now ?? Date.now;
  return async (request) => {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/v1/capture-nodes/")) return null;
    if (!options.enabled) return json({ error: "not found" }, 404);
    if (url.search) return json({ error: "query parameters are not supported" }, 400);

    if (url.pathname === "/v1/capture-nodes/enrollment-requests") {
      if (request.method !== "POST") return methodNotAllowed("POST");
      if (!isJson(request)) return json({ error: "application/json is required" }, 415);
      const read = await readBoundedBody(request, CAPTURE_NODE_MAX_JSON_BYTES);
      if (!read.ok) return json({ error: read.reason }, read.status);
      const body = parseJSON(read.bytes);
      if (!isEnrollmentRequest(body)) return json({ error: "invalid enrollment request" }, 400);
      const headers = signedHeaders(request);
      if (!headers || headers.nodeID !== body.node_id) return json({ error: "enrollment proof failed" }, 401);
      const proof = await verifyCaptureNodeRequestProof({
        method: request.method,
        target: url.pathname,
        nodeID: headers.nodeID,
        timestamp: headers.timestamp,
        nonce: headers.nonce,
        signature: headers.signature,
        body: read.bytes,
        now: now(),
      }, body.public_key, options.store);
      if (!proof.ok) return json({ error: "enrollment proof failed" }, proof.reason === "stale_timestamp" ? 401 : 401);
      const keyBytes = decodeBase64Url(body.public_key);
      const requestID = await captureNodeBodyDigest(keyBytes);
      const fingerprint = requestID.slice(0, 32).match(/.{4}/g)?.join("-") ?? requestID.slice(0, 16);
      const createdAt = now();
      try {
        const enrollment = await options.store.createEnrollmentRequest({
          requestID,
          nodeID: body.node_id,
          publicKey: body.public_key,
          fingerprint,
          softwareVersion: body.software_version,
          createdAt,
          expiresAt: createdAt + ENROLLMENT_TTL_MS,
        });
        return json({ protocol_version: CAPTURE_NODE_PROTOCOL_VERSION, ...enrollment }, enrollment.status === "pending" ? 202 : 200);
      } catch {
        return json({ error: "enrollment request could not be recorded" }, 409);
      }
    }

    const isHeartbeatPath = url.pathname === "/v1/capture-nodes/heartbeat";
    const isClaimPath = url.pathname === "/v1/capture-nodes/jobs/claim";
    const isCompletePath = /^\/v1\/capture-nodes\/jobs\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}\/complete\/\d{1,12}$/.test(url.pathname);
    const isFailurePath = /^\/v1\/capture-nodes\/jobs\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}\/failure$/.test(url.pathname);
    if (!isHeartbeatPath && !isClaimPath && !isCompletePath && !isFailurePath) return json({ error: "not found" }, 404);
    if (request.method !== "POST") return methodNotAllowed("POST");

    const read = await readBoundedBody(request, isCompletePath ? CAPTURE_NODE_MAX_PNG_BYTES : CAPTURE_NODE_MAX_JSON_BYTES);
    if (!read.ok) return json({ error: read.reason }, read.status);
    const headers = signedHeaders(request);
    if (!headers) return json({ error: "capture-node authentication required" }, 401);
    const auth = await authenticateCaptureNodeRequest({
      method: request.method,
      target: url.pathname,
      nodeID: headers.nodeID,
      timestamp: headers.timestamp,
      nonce: headers.nonce,
      signature: headers.signature,
      body: read.bytes,
      now: now(),
    }, (nodeID) => options.store.findNode(nodeID), options.store);
    if (!auth.ok) return json({ error: "capture-node authentication failed" }, auth.reason === "node_unavailable" ? 403 : 401);

    if (url.pathname === "/v1/capture-nodes/heartbeat") {
      if (request.method !== "POST") return methodNotAllowed("POST");
      if (!isJson(request)) return json({ error: "application/json is required" }, 415);
      const data = parseJSON(read.bytes);
      if (!isHeartbeatRequest(data)) return json({ error: "invalid heartbeat" }, 400);
      if (!await options.store.heartbeat(auth.principal.nodeID, data, now())) return json({ error: "capture node is unavailable" }, 403);
      return json({ protocol_version: CAPTURE_NODE_PROTOCOL_VERSION, server_time: now(), lease_seconds: 90, node_status: "approved" });
    }

    if (url.pathname === "/v1/capture-nodes/jobs/claim") {
      if (request.method !== "POST") return methodNotAllowed("POST");
      if (read.bytes.byteLength !== 0) return json({ error: "claim request body must be empty" }, 400);
      if (!canClaimCapture(auth.principal) || !canPublishCapture(auth.principal)) return json({ error: "capture capability required" }, 403);
      const job = await options.store.claimNextJob(auth.principal.nodeID, now());
      return json({ protocol_version: CAPTURE_NODE_PROTOCOL_VERSION, server_time: now(), job });
    }

    const completeMatch = url.pathname.match(/^\/v1\/capture-nodes\/jobs\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/complete\/(\d{1,12})$/);
    if (completeMatch) {
      if (request.method !== "POST") return methodNotAllowed("POST");
      if (request.headers.get("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase() !== "image/png") {
        return json({ error: "image/png is required" }, 415);
      }
      if (!canPublishCapture(auth.principal)) return json({ error: "capture publish capability required" }, 403);
      const generation = parsePositiveInteger(completeMatch[2]);
      if (generation === null) return json({ error: "invalid capture generation" }, 400);
      const job = await options.store.readOwnedJob(completeMatch[1], auth.principal.nodeID, generation);
      if (!job) return json({ error: "capture assignment is no longer active" }, 409);
      const png = validateCapturePng(read.bytes, {
        width: job.render.viewport.width,
        height: job.render.viewport.height,
        maxBytes: CAPTURE_NODE_MAX_PNG_BYTES,
      });
      if (!png.ok) return json({ error: png.reason }, png.reason === "payload_too_large" ? 413 : 400);
      const digest = await captureNodeBodyDigest(read.bytes);
      const result = await options.store.complete(completeMatch[1], auth.principal.nodeID, generation, read.bytes, digest, now());
      return completionResponse(result);
    }

    const failureMatch = url.pathname.match(/^\/v1\/capture-nodes\/jobs\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/failure$/);
    if (failureMatch) {
      if (request.method !== "POST") return methodNotAllowed("POST");
      if (!isJson(request)) return json({ error: "application/json is required" }, 415);
      if (!canClaimCapture(auth.principal)) return json({ error: "capture claim capability required" }, 403);
      const data = parseJSON(read.bytes);
      if (!isFailureRequest(data)) return json({ error: "invalid failure request" }, 400);
      const result = await options.store.fail(failureMatch[1], auth.principal.nodeID, data, now());
      return completionResponse(result);
    }

    return json({ error: "not found" }, 404);
  };
}

function completionResponse(result: "published" | "recorded" | "stale" | "not_owned" | "node_unavailable"): Response {
  if (result === "published" || result === "recorded") return json({ status: result }, 200);
  if (result === "node_unavailable") return json({ error: "capture node is unavailable" }, 403);
  return json({ error: "capture assignment is stale or not owned by this node" }, 409);
}

function signedHeaders(request: Request) {
  const nodeID = request.headers.get("X-Ribbonfish-Node-ID") ?? "";
  const timestamp = request.headers.get("X-Ribbonfish-Timestamp") ?? "";
  const nonce = request.headers.get("X-Ribbonfish-Nonce") ?? "";
  const signature = request.headers.get("X-Ribbonfish-Signature") ?? "";
  return nodeID && timestamp && nonce && signature ? { nodeID, timestamp, nonce, signature } : null;
}

function isJson(request: Request): boolean {
  return (request.headers.get("Content-Type") ?? "").split(";", 1)[0]?.trim().toLowerCase() === "application/json";
}

async function readBoundedBody(request: Request, maxBytes: number): Promise<
  { ok: true; bytes: Uint8Array } | { ok: false; reason: "payload too large" | "invalid request body"; status: 400 | 413 }
> {
  const contentLength = request.headers.get("Content-Length");
  if (contentLength && /^\d+$/.test(contentLength) && Number(contentLength) > maxBytes) {
    return { ok: false, reason: "payload too large", status: 413 };
  }
  if (!request.body) return { ok: true, bytes: new Uint8Array() };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return { ok: false, reason: "payload too large", status: 413 };
      }
      chunks.push(part.value);
    }
  } catch {
    return { ok: false, reason: "invalid request body", status: 400 };
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return { ok: true, bytes };
}

function parseJSON(bytes: Uint8Array): unknown {
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown; } catch { return null; }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function isEnrollmentRequest(value: unknown): value is {
  protocol_version: "v1"; node_id: string; public_key: string; software_version: string;
} {
  if (!isRecord(value) || !exactKeys(value, ["protocol_version", "node_id", "public_key", "software_version"])) return false;
  const key = typeof value.public_key === "string" ? decodeBase64Url(value.public_key) : new Uint8Array();
  return value.protocol_version === CAPTURE_NODE_PROTOCOL_VERSION && typeof value.node_id === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value.node_id) && typeof value.public_key === "string" &&
    /^[A-Za-z0-9_-]{43}$/.test(value.public_key) && key.byteLength === 32 && typeof value.software_version === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9.+_-]{0,63}$/.test(value.software_version);
}

function isHeartbeatRequest(value: unknown): value is CaptureNodeHeartbeatRequest {
  if (!isRecord(value) || !exactKeys(value, ["protocol_version", "software_version", "available", "active_job_id"])) return false;
  return value.protocol_version === CAPTURE_NODE_PROTOCOL_VERSION && typeof value.software_version === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9.+_-]{0,63}$/.test(value.software_version) && typeof value.available === "boolean" &&
    (value.active_job_id === null || typeof value.active_job_id === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value.active_job_id));
}

function isFailureRequest(value: unknown): value is CaptureNodeFailureRequest {
  if (!isRecord(value) || !exactKeys(value, ["protocol_version", "generation", "code"])) return false;
  return value.protocol_version === CAPTURE_NODE_PROTOCOL_VERSION && Number.isSafeInteger(value.generation) &&
    Number(value.generation) > 0 && typeof value.code === "string" && FAILURE_CODES.has(value.code);
}

function parsePositiveInteger(value: string | null): number | null {
  if (!value || !/^\d{1,12}$/.test(value)) return null;
  const result = Number(value);
  return Number.isSafeInteger(result) && result > 0 ? result : null;
}

function methodNotAllowed(allowed: string): Response {
  return json({ error: "method not allowed" }, 405, { Allow: allowed });
}

function json(value: unknown, status = 200, additionalHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "private, no-store", ...additionalHeaders },
  });
}

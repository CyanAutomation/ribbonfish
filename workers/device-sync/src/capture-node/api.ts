import { canClaimCapture, canPublishCapture } from "./roles.ts";
import { authenticateCaptureNodeRequest, verifyCaptureNodeRequestProof, type CaptureNodeAuthRecord, type CaptureNodeNonceStore } from "./auth.ts";
import {
  CAPTURE_NODE_MAX_JSON_BYTES,
  CAPTURE_NODE_MAX_PNG_BYTES,
  CAPTURE_NODE_PROTOCOL_VERSION,
  captureNodeBodyDigest,
  decodeBase64Url,
  type AssignedCaptureJob,
  type CaptureNodeClaimResponse,
  type CaptureNodeFailureCode,
  type CaptureNodeFailureRequest,
  type CaptureNodeHeartbeatResponse,
  type CaptureNodeHeartbeatRequest,
} from "./protocol.ts";
import { validateCapturePng } from "./png-validation.ts";
import { readBoundedRequestBody } from "./http-body.ts";

const ENROLLMENT_TTL_MS = 24 * 60 * 60 * 1000;
const FAILURE_CODES = new Set<CaptureNodeFailureCode>([
  "browser_launch_failed", "navigation_failed", "selector_timeout", "capture_timeout", "egress_denied", "payload_invalid", "internal_error",
]);

export interface CaptureNodeApiStore extends CaptureNodeNonceStore {
  findNode(nodeID: string): Promise<CaptureNodeAuthRecord | null>;
  createEnrollmentRequest(input: {
    requestID: string; nodeID: string; publicKey: string; fingerprint: string; softwareVersion: string; createdAt: number; expiresAt: number;
  }): Promise<{ status: "pending" | "approved" | "rejected"; requestID: string; expiresAt: number }>;
  heartbeat(nodeID: string, request: CaptureNodeHeartbeatRequest, now: number): Promise<boolean>;
  claimNextJob(nodeID: string, now: number): Promise<AssignedCaptureJob | null>;
  readOwnedJob(jobID: string, nodeID: string, generation: number, now: number): Promise<AssignedCaptureJob | null>;
  complete(jobID: string, nodeID: string, generation: number, bytes: Uint8Array, digest: string, elapsedMs: number, now: number): Promise<"published" | "stale" | "not_owned" | "node_unavailable">;
  fail(jobID: string, nodeID: string, request: CaptureNodeFailureRequest, now: number): Promise<"recorded" | "stale" | "not_owned" | "node_unavailable">;
}

interface CaptureNodeApiOptions {
  enabled: boolean;
  store: CaptureNodeApiStore;
  now?: () => number;
}

export function createCaptureNodeApi(options: CaptureNodeApiOptions): (request: Request) => Promise<Response | null> {
  const now = options.now ?? Date.now;
  return (request) => dispatchCaptureNodeRequest(request, options, now);
}

type CaptureNodeRoute = { kind: "heartbeat" } | { kind: "claim" } |
  { kind: "complete"; jobID: string; generation: string; elapsedMs: string } |
  { kind: "failure"; jobID: string };

async function dispatchCaptureNodeRequest(request: Request, options: CaptureNodeApiOptions, now: () => number): Promise<Response | null> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/v1/capture-nodes/")) return null;
  if (!options.enabled) return json({ error: "not found" }, 404);
  if (url.search) return json({ error: "query parameters are not supported" }, 400);
  if (url.pathname === "/v1/capture-nodes/enrollment-requests") return handleEnrollment(request, url.pathname, options, now);
  const route = captureNodeRoute(url.pathname);
  if (!route) return json({ error: "not found" }, 404);
  return handleSignedCaptureRequest(request, url.pathname, route, options, now);
}

function captureNodeRoute(path: string): CaptureNodeRoute | null {
  if (path === "/v1/capture-nodes/heartbeat") return { kind: "heartbeat" };
  if (path === "/v1/capture-nodes/jobs/claim") return { kind: "claim" };
  const complete = path.match(/^\/v1\/capture-nodes\/jobs\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/complete\/(\d{1,12})\/(\d{1,6})$/);
  if (complete) return { kind: "complete", jobID: complete[1], generation: complete[2], elapsedMs: complete[3] };
  const failure = path.match(/^\/v1\/capture-nodes\/jobs\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/failure$/);
  return failure ? { kind: "failure", jobID: failure[1] } : null;
}

async function handleEnrollment(request: Request, path: string, options: CaptureNodeApiOptions, now: () => number): Promise<Response> {
  if (request.method !== "POST") return methodNotAllowed("POST");
  if (!isJson(request)) return json({ error: "application/json is required" }, 415);
  const read = await readBoundedRequestBody(request, CAPTURE_NODE_MAX_JSON_BYTES);
  if (read.ok === false) return json({ error: read.reason }, read.status);
  const body = parseJSON(read.bytes);
  if (!isEnrollmentRequest(body)) return json({ error: "invalid enrollment request" }, 400);
  const headers = signedHeaders(request);
  if (!headers || headers.nodeID !== body.node_id) return json({ error: "enrollment proof failed" }, 401);
  const proof = await verifyCaptureNodeRequestProof({
    method: request.method, target: path, nodeID: headers.nodeID, timestamp: headers.timestamp,
    nonce: headers.nonce, signature: headers.signature, body: read.bytes, now: now(),
  }, body.public_key, options.store);
  if (!proof.ok) return json({ error: "enrollment proof failed" }, 401);
  return recordEnrollmentRequest(body, options.store, now);
}

async function recordEnrollmentRequest(body: { node_id: string; public_key: string; software_version: string },
  store: CaptureNodeApiStore, now: () => number): Promise<Response> {
  const requestID = await captureNodeBodyDigest(decodeBase64Url(body.public_key));
  const fingerprint = requestID.slice(0, 32).match(/.{4}/g)?.join("-") ?? requestID.slice(0, 16);
  const createdAt = now();
  try {
    const enrollment = await store.createEnrollmentRequest({
      requestID, nodeID: body.node_id, publicKey: body.public_key, fingerprint,
      softwareVersion: body.software_version, createdAt, expiresAt: createdAt + ENROLLMENT_TTL_MS,
    });
    return json({ protocol_version: CAPTURE_NODE_PROTOCOL_VERSION, ...enrollment }, enrollment.status === "pending" ? 202 : 200);
  } catch {
    return json({ error: "enrollment request could not be recorded" }, 409);
  }
}

async function handleSignedCaptureRequest(request: Request, path: string, route: CaptureNodeRoute,
  options: CaptureNodeApiOptions, now: () => number): Promise<Response> {
  if (request.method !== "POST") return methodNotAllowed("POST");
  const maxBytes = route.kind === "complete" ? CAPTURE_NODE_MAX_PNG_BYTES : CAPTURE_NODE_MAX_JSON_BYTES;
  const read = await readBoundedRequestBody(request, maxBytes);
  if (read.ok === false) return json({ error: read.reason }, read.status);
  const headers = signedHeaders(request);
  if (!headers) return json({ error: "capture-node authentication required" }, 401);
  const auth = await authenticateCaptureNodeRequest({
    method: request.method, target: path, nodeID: headers.nodeID, timestamp: headers.timestamp,
    nonce: headers.nonce, signature: headers.signature, body: read.bytes, now: now(),
  }, (nodeID) => options.store.findNode(nodeID), options.store);
  if (!auth.ok) return json({ error: "capture-node authentication failed" }, auth.reason === "node_unavailable" ? 403 : 401);
  return dispatchSignedOperation(route, request, read.bytes, auth.principal, options.store, now);
}

async function dispatchSignedOperation(route: CaptureNodeRoute, request: Request, bytes: Uint8Array,
  principal: CaptureNodeAuthRecord,
  store: CaptureNodeApiStore, now: () => number): Promise<Response> {
  if (route.kind === "heartbeat") return handleHeartbeat(request, bytes, principal, store, now);
  if (route.kind === "claim") return handleClaim(bytes, principal, store, now);
  if (route.kind === "complete") return handleComplete(request, bytes, route, principal, store, now);
  return handleFailure(request, bytes, route.jobID, principal, store, now);
}

async function handleHeartbeat(request: Request, bytes: Uint8Array, principal: CaptureNodeAuthRecord,
  store: CaptureNodeApiStore, now: () => number): Promise<Response> {
  if (!isJson(request)) return json({ error: "application/json is required" }, 415);
  const data = parseJSON(bytes);
  if (!isHeartbeatRequest(data)) return json({ error: "invalid heartbeat" }, 400);
  const serverTime = now();
  if (!await store.heartbeat(principal.nodeID, data, serverTime)) return json({ error: "capture node is unavailable" }, 403);
  const body: CaptureNodeHeartbeatResponse = {
    protocol_version: CAPTURE_NODE_PROTOCOL_VERSION, server_time: serverTime, lease_seconds: 90, node_status: "approved",
  };
  return json(body);
}

async function handleClaim(bytes: Uint8Array, principal: CaptureNodeAuthRecord, store: CaptureNodeApiStore,
  now: () => number): Promise<Response> {
  if (bytes.byteLength !== 0) return json({ error: "claim request body must be empty" }, 400);
  if (!canClaimCapture(principal) || !canPublishCapture(principal)) return json({ error: "capture capability required" }, 403);
  const serverTime = now();
  const job = await store.claimNextJob(principal.nodeID, serverTime);
  const body: CaptureNodeClaimResponse = { protocol_version: CAPTURE_NODE_PROTOCOL_VERSION, server_time: serverTime, job };
  return json(body);
}

async function handleComplete(request: Request, bytes: Uint8Array, route: Extract<CaptureNodeRoute, { kind: "complete" }>,
  principal: CaptureNodeAuthRecord, store: CaptureNodeApiStore, now: () => number): Promise<Response> {
  if (!isPngRequest(request)) return json({ error: "image/png is required" }, 415);
  if (!canPublishCapture(principal)) return json({ error: "capture publish capability required" }, 403);
  const generation = parsePositiveInteger(route.generation);
  const elapsedMs = parseNonNegativeInteger(route.elapsedMs);
  if (generation === null) return json({ error: "invalid capture generation" }, 400);
  if (elapsedMs === null || elapsedMs > 120_000) return json({ error: "invalid provider elapsed time" }, 400);
  const completionStartedAt = now();
  const job = await store.readOwnedJob(route.jobID, principal.nodeID, generation, completionStartedAt);
  if (!job) return json({ error: "capture assignment is no longer active" }, 409);
  const png = validateCapturePng(bytes, {
    width: job.render.viewport.width, height: job.render.viewport.height, maxBytes: CAPTURE_NODE_MAX_PNG_BYTES,
  });
  if (png.ok === false) return json({ error: png.reason }, png.reason === "payload_too_large" ? 413 : 400);
  const digest = await captureNodeBodyDigest(bytes);
  return completionResponse(await store.complete(route.jobID, principal.nodeID, generation, bytes, digest, elapsedMs, completionStartedAt));
}

async function handleFailure(request: Request, bytes: Uint8Array, jobID: string, principal: CaptureNodeAuthRecord,
  store: CaptureNodeApiStore, now: () => number): Promise<Response> {
  if (!isJson(request)) return json({ error: "application/json is required" }, 415);
  if (!canClaimCapture(principal)) return json({ error: "capture claim capability required" }, 403);
  const data = parseJSON(bytes);
  if (!isFailureRequest(data)) return json({ error: "invalid failure request" }, 400);
  return completionResponse(await store.fail(jobID, principal.nodeID, data, now()));
}

function isPngRequest(request: Request): boolean {
  return request.headers.get("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase() === "image/png";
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
  return value.protocol_version === CAPTURE_NODE_PROTOCOL_VERSION && isValidNodeID(value.node_id) &&
    isValidEnrollmentKey(value.public_key) && isValidSoftwareVersion(value.software_version);
}

function isValidNodeID(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value);
}

function isValidEnrollmentKey(value: unknown): value is string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value)) return false;
  return decodeBase64Url(value).byteLength === 32;
}

function isValidSoftwareVersion(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9.+_-]{0,63}$/.test(value);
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
    Number(value.generation) > 0 && isCaptureNodeFailureCode(value.code);
}

function isCaptureNodeFailureCode(value: unknown): value is CaptureNodeFailureCode {
  return typeof value === "string" && FAILURE_CODES.has(value as CaptureNodeFailureCode);
}

function parsePositiveInteger(value: string | null): number | null {
  if (!value || !/^\d{1,12}$/.test(value)) return null;
  const result = Number(value);
  return Number.isSafeInteger(result) && result > 0 ? result : null;
}

function parseNonNegativeInteger(value: string | null): number | null {
  if (value === null || !/^\d{1,6}$/.test(value)) return null;
  const result = Number(value);
  return Number.isSafeInteger(result) && result >= 0 ? result : null;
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

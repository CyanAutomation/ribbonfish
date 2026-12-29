import { readBoundedRequestBody } from "./http-body.ts";

export interface CaptureNodeManagementSummary {
  node_id: string;
  status: "approved" | "paused" | "revoked" | "pending";
  fingerprint: string;
  software_version: string;
  capabilities: string[];
  available: boolean;
  last_heartbeat_at: number | null;
  last_capture_at: number | null;
  last_capture_outcome: "succeeded" | "failed" | null;
  last_error_code: string | null;
}

export interface PendingCaptureNodeEnrollment {
  request_id: string;
  node_id: string;
  fingerprint: string;
  software_version: string;
  expires_at: number;
}

export type CaptureProviderSelection =
  | { provider: "cloudflare"; node_id: null }
  | { provider: "capture_node"; node_id: string };

export type CaptureProviderUpdateResult = "updated" | "capture_not_found" | "api_dashboard" | "node_not_approved" |
  "node_unavailable" | "host_allowlist_required";

export interface CaptureNodeManagementStore {
  listNodes(now: number): Promise<CaptureNodeManagementSummary[]>;
  listPendingEnrollments(now: number): Promise<PendingCaptureNodeEnrollment[]>;
  decideEnrollment(requestID: string, decision: "approve" | "reject", actorID: string, now: number): Promise<"approved" | "rejected" | "not_pending" | "expired" | "not_found">;
  updateNodeStatus(nodeID: string, action: "pause" | "resume" | "revoke", actorID: string, now: number): Promise<"updated" | "not_found" | "invalid_transition">;
  setCaptureProvider(captureID: string, selection: CaptureProviderSelection, actorID: string, now: number): Promise<CaptureProviderUpdateResult>;
}

export interface CaptureNodeManagementApiOptions {
  enabled: boolean;
  store: CaptureNodeManagementStore;
  resolveAccessIdentity(request: Request): Promise<string | null>;
  now?: () => number;
}

export function createCaptureNodeManagementApi(options: CaptureNodeManagementApiOptions): (request: Request) => Promise<Response | null> {
  const now = options.now ?? Date.now;
  return async (request) => {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/admin/api/capture-nodes") && !url.pathname.includes("/provider")) return null;
    if (!options.enabled) return response({ error: "not found" }, 404);
    const actorID = await options.resolveAccessIdentity(request);
    if (!actorID?.trim()) return response({ error: "access required" }, 401);
    const route = captureNodeManagementRoute(url.pathname);
    if (!route) return response({ error: "not found" }, 404);
    return dispatchManagementRoute(request, route, options.store, actorID.trim(), now());
  };
}

type CaptureNodeManagementRoute = { kind: "nodes" } | { kind: "enrollments" } |
  { kind: "enrollment_decision"; requestID: string; decision: "approve" | "reject" } |
  { kind: "node_status"; nodeID: string; action: "pause" | "resume" | "revoke" } |
  { kind: "provider"; captureID: string };

function captureNodeManagementRoute(path: string): CaptureNodeManagementRoute | null {
  if (path === "/admin/api/capture-nodes") return { kind: "nodes" };
  if (path === "/admin/api/capture-nodes/enrollment-requests") return { kind: "enrollments" };
  const enrollment = path.match(/^\/admin\/api\/capture-nodes\/enrollment-requests\/([a-f0-9]{64})\/(approve|reject)$/);
  if (enrollment) return { kind: "enrollment_decision", requestID: enrollment[1], decision: enrollment[2] as "approve" | "reject" };
  const node = path.match(/^\/admin\/api\/capture-nodes\/([A-Za-z0-9][A-Za-z0-9._-]{0,63})\/(pause|resume|revoke)$/);
  if (node) return { kind: "node_status", nodeID: node[1], action: node[2] as "pause" | "resume" | "revoke" };
  const provider = path.match(/^\/admin\/api\/captures\/([A-Za-z0-9][A-Za-z0-9._-]{0,63})\/provider$/);
  return provider ? { kind: "provider", captureID: provider[1] } : null;
}

async function dispatchManagementRoute(request: Request, route: CaptureNodeManagementRoute, store: CaptureNodeManagementStore,
  actorID: string, now: number): Promise<Response> {
  if (route.kind === "nodes") return handleNodeList(request, store, now);
  if (route.kind === "enrollments") return handleEnrollmentList(request, store, now);
  if (route.kind === "enrollment_decision") return handleEnrollmentDecision(request, route, store, actorID, now);
  if (route.kind === "node_status") return handleNodeStatus(request, route, store, actorID, now);
  return handleProviderUpdate(request, route.captureID, store, actorID, now);
}

async function handleNodeList(request: Request, store: CaptureNodeManagementStore, now: number): Promise<Response> {
  if (request.method !== "GET") return methodNotAllowed("GET");
  return response(await store.listNodes(now));
}

async function handleEnrollmentList(request: Request, store: CaptureNodeManagementStore, now: number): Promise<Response> {
  if (request.method !== "GET") return methodNotAllowed("GET");
  return response(await store.listPendingEnrollments(now));
}

async function handleEnrollmentDecision(request: Request, route: Extract<CaptureNodeManagementRoute, { kind: "enrollment_decision" }>,
  store: CaptureNodeManagementStore, actorID: string, now: number): Promise<Response> {
  const inputError = await emptyJSONPostError(request);
  if (inputError) return inputError;
  const result = await store.decideEnrollment(route.requestID, route.decision, actorID, now);
  if (result === "approved" || result === "rejected") return response({ status: result });
  return response({ error: result }, result === "not_found" ? 404 : 409);
}

async function handleNodeStatus(request: Request, route: Extract<CaptureNodeManagementRoute, { kind: "node_status" }>,
  store: CaptureNodeManagementStore, actorID: string, now: number): Promise<Response> {
  const inputError = await emptyJSONPostError(request);
  if (inputError) return inputError;
  const result = await store.updateNodeStatus(route.nodeID, route.action, actorID, now);
  if (result === "updated") return response({ status: result });
  return response({ error: result }, result === "not_found" ? 404 : 409);
}

async function emptyJSONPostError(request: Request): Promise<Response | null> {
  if (request.method !== "POST") return methodNotAllowed("POST");
  const body = await readEmptyJSONBody(request);
  return body.ok === false ? response({ error: body.reason }, body.status) : null;
}

async function handleProviderUpdate(request: Request, captureID: string, store: CaptureNodeManagementStore,
  actorID: string, now: number): Promise<Response> {
  if (request.method !== "PATCH") return methodNotAllowed("PATCH");
  const data = await readJSONBody(request);
  if (data.ok === false) return response({ error: data.reason }, data.status);
  const selection = parseProviderSelection(data.value);
  if (!selection) return response({ error: "invalid provider selection" }, 400);
  const result = await store.setCaptureProvider(captureID, selection, actorID, now);
  if (result === "updated") return response({ status: result, provider: selection.provider, node_id: selection.node_id });
  return response({ error: result }, providerUpdateStatus(result));
}

function providerUpdateStatus(result: CaptureProviderUpdateResult): number {
  if (result === "capture_not_found") return 404;
  if (result === "api_dashboard" || result === "host_allowlist_required") return 400;
  return 409;
}

type BodyRead = { ok: true; value: unknown } | { ok: false; reason: string; status: 400 | 413 | 415 };

async function readJSONBody(request: Request): Promise<BodyRead> {
  if ((request.headers.get("Content-Type") ?? "").split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
    return { ok: false, reason: "application/json is required", status: 415 };
  }
  const bytes = await readBoundedRequestBody(request, 4096);
  if (bytes.ok === false) return bytes;
  try { return { ok: true, value: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.bytes)) as unknown }; }
  catch { return { ok: false, reason: "invalid JSON", status: 400 }; }
}

async function readEmptyJSONBody(request: Request): Promise<{ ok: true } | { ok: false; reason: string; status: 400 | 413 | 415 }> {
  const body = await readJSONBody(request);
  if (body.ok === false) return body;
  if (!isRecord(body.value) || Object.keys(body.value).length !== 0) return { ok: false, reason: "request body must be an empty JSON object", status: 400 };
  return { ok: true };
}

function parseProviderSelection(value: unknown): CaptureProviderSelection | null {
  if (!isRecord(value)) return null;
  if (value.provider === "cloudflare" && Object.keys(value).length === 1) return { provider: "cloudflare", node_id: null };
  if (value.provider === "capture_node" && Object.keys(value).length === 2 && typeof value.node_id === "string" &&
      /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value.node_id)) return { provider: "capture_node", node_id: value.node_id };
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function methodNotAllowed(allowed: string): Response {
  return response({ error: "method not allowed" }, 405, { Allow: allowed });
}

function response(value: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(value), { status, headers: {
    "Content-Type": "application/json; charset=utf-8", "Cache-Control": "private, no-store", ...extraHeaders,
  } });
}

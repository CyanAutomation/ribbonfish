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

export type CaptureProviderUpdateResult = "updated" | "capture_not_found" | "api_dashboard" | "node_not_approved" | "node_unavailable";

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
    const currentTime = now();

    if (url.pathname === "/admin/api/capture-nodes") {
      if (request.method !== "GET") return methodNotAllowed("GET");
      return response(await options.store.listNodes(currentTime));
    }

    if (url.pathname === "/admin/api/capture-nodes/enrollment-requests") {
      if (request.method !== "GET") return methodNotAllowed("GET");
      return response(await options.store.listPendingEnrollments(currentTime));
    }

    const enrollmentMatch = url.pathname.match(/^\/admin\/api\/capture-nodes\/enrollment-requests\/([a-f0-9]{64})\/(approve|reject)$/);
    if (enrollmentMatch) {
      if (request.method !== "POST") return methodNotAllowed("POST");
      const body = await readEmptyJSONBody(request);
      if (!body.ok) return response({ error: body.reason }, body.status);
      const result = await options.store.decideEnrollment(enrollmentMatch[1], enrollmentMatch[2] as "approve" | "reject", actorID.trim(), currentTime);
      if (result === "approved" || result === "rejected") return response({ status: result });
      return response({ error: result }, result === "not_found" ? 404 : 409);
    }

    const nodeMatch = url.pathname.match(/^\/admin\/api\/capture-nodes\/([A-Za-z0-9][A-Za-z0-9._-]{0,63})\/(pause|resume|revoke)$/);
    if (nodeMatch) {
      if (request.method !== "POST") return methodNotAllowed("POST");
      const body = await readEmptyJSONBody(request);
      if (!body.ok) return response({ error: body.reason }, body.status);
      const result = await options.store.updateNodeStatus(nodeMatch[1], nodeMatch[2] as "pause" | "resume" | "revoke", actorID.trim(), currentTime);
      if (result === "updated") return response({ status: result });
      return response({ error: result }, result === "not_found" ? 404 : 409);
    }

    const providerMatch = url.pathname.match(/^\/admin\/api\/captures\/([A-Za-z0-9][A-Za-z0-9._-]{0,63})\/provider$/);
    if (providerMatch) {
      if (request.method !== "PATCH") return methodNotAllowed("PATCH");
      const data = await readJSONBody(request);
      if (!data.ok) return response({ error: data.reason }, data.status);
      const selection = parseProviderSelection(data.value);
      if (!selection) return response({ error: "invalid provider selection" }, 400);
      const result = await options.store.setCaptureProvider(providerMatch[1], selection, actorID.trim(), currentTime);
      if (result === "updated") return response({ status: result, provider: selection.provider, node_id: selection.node_id });
      const status = result === "capture_not_found" ? 404 : result === "api_dashboard" ? 400 : 409;
      return response({ error: result }, status);
    }

    return response({ error: "not found" }, 404);
  };
}

type BodyRead = { ok: true; value: unknown } | { ok: false; reason: string; status: 400 | 413 | 415 };

async function readJSONBody(request: Request): Promise<BodyRead> {
  if ((request.headers.get("Content-Type") ?? "").split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
    return { ok: false, reason: "application/json is required", status: 415 };
  }
  const bytes = await readBody(request, 4096);
  if (!bytes.ok) return bytes;
  try { return { ok: true, value: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.value)) as unknown }; }
  catch { return { ok: false, reason: "invalid JSON", status: 400 }; }
}

async function readEmptyJSONBody(request: Request): Promise<{ ok: true } | { ok: false; reason: string; status: 400 | 413 | 415 }> {
  const body = await readJSONBody(request);
  if (!body.ok) return body;
  if (!isRecord(body.value) || Object.keys(body.value).length !== 0) return { ok: false, reason: "request body must be an empty JSON object", status: 400 };
  return { ok: true };
}

async function readBody(request: Request, maxBytes: number): Promise<{ ok: true; value: Uint8Array } | { ok: false; reason: string; status: 400 | 413 }> {
  const length = request.headers.get("Content-Length");
  if (length && /^\d+$/.test(length) && Number(length) > maxBytes) return { ok: false, reason: "payload too large", status: 413 };
  if (!request.body) return { ok: true, value: new Uint8Array() };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > maxBytes) { await reader.cancel(); return { ok: false, reason: "payload too large", status: 413 }; }
      chunks.push(part.value);
    }
  } catch { return { ok: false, reason: "invalid request body", status: 400 }; }
  const value = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { value.set(chunk, offset); offset += chunk.byteLength; }
  return { ok: true, value };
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

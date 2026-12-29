import { sha256HexBytes } from "../crypto-primitives.ts";
export { decodeBase64Url, encodeBase64Url } from "../device-signature.ts";

export const CAPTURE_NODE_PROTOCOL_VERSION = "v1" as const;
export const CAPTURE_NODE_CAPABILITIES = ["capture_claim", "capture_publish"] as const;
export const CAPTURE_NODE_MAX_JSON_BYTES = 4 * 1024;
export const CAPTURE_NODE_MAX_PNG_BYTES = 32 * 1024 * 1024;
export const CAPTURE_NODE_SIGNATURE_CLOCK_SKEW_MS = 5 * 60 * 1000;
export const CAPTURE_NODE_NONCE_TTL_MS = 10 * 60 * 1000;

export type CaptureNodeCapability = typeof CAPTURE_NODE_CAPABILITIES[number];
export type CaptureNodeStatus = "pending" | "approved" | "paused" | "revoked";
export type CaptureNodeRole = "capture_node";
export type DevicePrincipalRole = CaptureNodeRole | "display_device" | "administrator";

export interface CaptureRenderSpec {
  url: string;
  allowed_hosts: string[];
  viewport: { width: number; height: number };
  wait_for_selector: string | null;
  timeout_ms: number;
}

export interface AssignedCaptureJob {
  protocol_version: typeof CAPTURE_NODE_PROTOCOL_VERSION;
  job_id: string;
  capture_id: string;
  generation: number;
  lease_until: number;
  render: CaptureRenderSpec;
}

export interface CaptureNodeHeartbeatRequest {
  protocol_version: typeof CAPTURE_NODE_PROTOCOL_VERSION;
  software_version: string;
  available: boolean;
  active_job_id: string | null;
}

export interface CaptureNodeHeartbeatResponse {
  protocol_version: typeof CAPTURE_NODE_PROTOCOL_VERSION;
  server_time: number;
  lease_seconds: number;
  node_status: CaptureNodeStatus;
}

export interface CaptureNodeClaimResponse {
  protocol_version: typeof CAPTURE_NODE_PROTOCOL_VERSION;
  server_time: number;
  job: AssignedCaptureJob | null;
}

export type CaptureNodeFailureCode = "browser_launch_failed" | "navigation_failed" | "selector_timeout" |
  "capture_timeout" | "egress_denied" | "payload_invalid" | "internal_error";

export interface CaptureNodeFailureRequest {
  protocol_version: typeof CAPTURE_NODE_PROTOCOL_VERSION;
  generation: number;
  code: CaptureNodeFailureCode;
}

export async function captureNodeBodyDigest(body: Uint8Array): Promise<string> {
  return sha256HexBytes(body);
}

export function canonicalCaptureNodeSignaturePayload(input: {
  method: string;
  target: string;
  nodeID: string;
  timestamp: string;
  nonce: string;
  bodyDigest: string;
}): string {
  return [
    "ribbonfish-capture-node-v1",
    input.method.toUpperCase(),
    input.target,
    input.nodeID,
    input.timestamp,
    input.nonce,
    input.bodyDigest,
  ].join("\n");
}

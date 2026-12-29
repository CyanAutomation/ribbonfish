import {
  CAPTURE_NODE_NONCE_TTL_MS,
  CAPTURE_NODE_SIGNATURE_CLOCK_SKEW_MS,
  canonicalCaptureNodeSignaturePayload,
  decodeBase64Url,
  type CaptureNodeCapability,
  type CaptureNodeRole,
  type CaptureNodeStatus,
} from "./protocol.ts";

export interface CaptureNodeAuthRecord {
  nodeID: string;
  role: CaptureNodeRole | "display_device";
  status: CaptureNodeStatus | "enabled" | "disabled";
  publicKey: string;
  capabilities: readonly CaptureNodeCapability[];
}

export interface CaptureNodeNonceStore {
  /** Atomically claims a nonce until expiresAt; false means it has already been used. */
  claim(nodeID: string, nonce: string, expiresAt: number): Promise<boolean>;
}

export interface CaptureNodeAuthInput {
  method: string;
  target: string;
  nodeID: string;
  timestamp: string;
  nonce: string;
  signature: string;
  body: Uint8Array;
  now?: number;
}

export type CaptureNodeAuthResult =
  | { ok: true; principal: CaptureNodeAuthRecord }
  | { ok: false; reason: "malformed_authentication" | "node_unavailable" | "wrong_role" | "stale_timestamp" | "invalid_signature" | "replayed_nonce" };

export type CaptureNodeProofResult =
  | { ok: true }
  | { ok: false; reason: "malformed_authentication" | "stale_timestamp" | "invalid_signature" | "replayed_nonce" };

export async function verifyCaptureNodeRequestProof(
  input: CaptureNodeAuthInput,
  publicKeyText: string,
  nonceStore: CaptureNodeNonceStore,
): Promise<CaptureNodeProofResult> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(input.nodeID) ||
      !/^\d{13}$/.test(input.timestamp) || !/^[A-Za-z0-9_-]{22,64}$/.test(input.nonce) ||
      !/^[A-Za-z0-9_-]{86}$/.test(input.signature) || !/^\/[\x21-\x7e]*$/.test(input.target) || input.target.includes("#")) {
    return { ok: false, reason: "malformed_authentication" };
  }
  const timestamp = Number(input.timestamp);
  const now = input.now ?? Date.now();
  if (!Number.isSafeInteger(timestamp) || Math.abs(now - timestamp) > CAPTURE_NODE_SIGNATURE_CLOCK_SKEW_MS) {
    return { ok: false, reason: "stale_timestamp" };
  }
  if (!/^[A-Za-z0-9_-]{43}$/.test(publicKeyText)) return { ok: false, reason: "malformed_authentication" };
  const signature = decodeBase64Url(input.signature);
  const publicKey = decodeBase64Url(publicKeyText);
  if (signature.byteLength !== 64 || publicKey.byteLength !== 32) return { ok: false, reason: "malformed_authentication" };
  try {
    const key = await crypto.subtle.importKey("raw", new Uint8Array(publicKey).buffer, { name: "Ed25519" }, false, ["verify"]);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(input.body).buffer));
    const bodyDigest = [...digest].map((value) => value.toString(16).padStart(2, "0")).join("");
    const payload = canonicalCaptureNodeSignaturePayload({
      method: input.method,
      target: input.target,
      nodeID: input.nodeID,
      timestamp: input.timestamp,
      nonce: input.nonce,
      bodyDigest,
    });
    if (!await crypto.subtle.verify("Ed25519", key, new Uint8Array(signature).buffer, new TextEncoder().encode(payload))) {
      return { ok: false, reason: "invalid_signature" };
    }
  } catch {
    return { ok: false, reason: "invalid_signature" };
  }

  if (!await nonceStore.claim(input.nodeID, input.nonce, now + CAPTURE_NODE_NONCE_TTL_MS)) {
    return { ok: false, reason: "replayed_nonce" };
  }
  return { ok: true };
}

export async function authenticateCaptureNodeRequest(
  input: CaptureNodeAuthInput,
  resolveNode: (nodeID: string) => Promise<CaptureNodeAuthRecord | null>,
  nonceStore: CaptureNodeNonceStore,
): Promise<CaptureNodeAuthResult> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(input.nodeID) ||
      !input.nodeID) {
    return { ok: false, reason: "malformed_authentication" };
  }
  const principal = await resolveNode(input.nodeID);
  if (!principal || principal.status !== "approved") return { ok: false, reason: "node_unavailable" };
  if (principal.role !== "capture_node" || principal.nodeID !== input.nodeID) return { ok: false, reason: "wrong_role" };
  const proof = await verifyCaptureNodeRequestProof(input, principal.publicKey, nonceStore);
  if (!proof.ok) return proof;
  return { ok: true, principal };
}

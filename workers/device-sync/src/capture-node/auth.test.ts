// @typecheck-node-test
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";
import { authenticateCaptureNodeRequest, type CaptureNodeAuthRecord, type CaptureNodeNonceStore } from "./auth.ts";
import { canonicalCaptureNodeSignaturePayload, encodeBase64Url } from "./protocol.ts";

function makeKey() {
  const pair = generateKeyPairSync("ed25519");
  const publicKey = encodeBase64Url(new Uint8Array(pair.publicKey.export({ format: "der", type: "spki" }).subarray(-32)));
  return { privateKey: pair.privateKey, publicKey };
}

function authRecord(publicKey: string, status: CaptureNodeAuthRecord["status"] = "approved"): CaptureNodeAuthRecord {
  return { nodeID: "capture-lab-1", role: "capture_node", status, publicKey,
    capabilities: ["capture_claim", "capture_publish"] };
}

async function signedInput(privateKey: ReturnType<typeof makeKey>["privateKey"], body = new TextEncoder().encode("{}"), patch: Partial<{
  method: string; target: string; nodeID: string; timestamp: string; nonce: string; signature: string;
}> = {}) {
  const method = patch.method ?? "POST";
  const target = patch.target ?? "/v1/capture-nodes/heartbeat";
  const nodeID = patch.nodeID ?? "capture-lab-1";
  const timestamp = patch.timestamp ?? "1730000000000";
  const nonce = patch.nonce ?? "N4B0D0P9BfzeuQ8J6Yt7Xw";
  const bodyDigest = createHash("sha256").update(body).digest("hex");
  const payload = canonicalCaptureNodeSignaturePayload({ method, target, nodeID, timestamp, nonce, bodyDigest });
  const signature = patch.signature ?? encodeBase64Url(new Uint8Array(sign(null, Buffer.from(payload), privateKey)));
  return { method, target, nodeID, timestamp, nonce, signature, body, now: 1730000000000 };
}

function authReason(result: Awaited<ReturnType<typeof authenticateCaptureNodeRequest>>) {
  return result.ok ? null : result.reason;
}

class Nonces implements CaptureNodeNonceStore {
  readonly values = new Set<string>();
  async claim(nodeID: string, nonce: string): Promise<boolean> {
    const key = `${nodeID}:${nonce}`;
    if (this.values.has(key)) return false;
    this.values.add(key);
    return true;
  }
}

test("signed capture-node requests bind method, path, body, identity, time, and one-time nonce", async () => {
  const key = makeKey();
  const nonces = new Nonces();
  const resolveNode = async () => authRecord(key.publicKey);
  const input = await signedInput(key.privateKey);
  const valid = await authenticateCaptureNodeRequest(input, resolveNode, nonces);
  assert.equal(valid.ok, true);
  assert.equal(authReason(await authenticateCaptureNodeRequest(input, resolveNode, nonces)), "replayed_nonce");

  const altered = await signedInput(key.privateKey, new TextEncoder().encode("{\"x\":1}"), { nonce: "bC21P3L0nq74ReT2OQpo1A" });
  const changedBody = { ...altered, body: new TextEncoder().encode("{\"x\":2}") };
  assert.equal(authReason(await authenticateCaptureNodeRequest(changedBody, resolveNode, new Nonces())), "invalid_signature");
  assert.equal(authReason(await authenticateCaptureNodeRequest({ ...altered, target: "/v1/capture-nodes/jobs/claim" }, resolveNode, new Nonces())),
    "invalid_signature");
});

test("authentication fails closed for wrong role, revoked node, stale timestamp, and malformed headers", async () => {
  const key = makeKey();
  const input = await signedInput(key.privateKey, undefined, { nonce: "Mhz91pY5B9lJ4wXK2s6qVg" });
  assert.equal(authReason(await authenticateCaptureNodeRequest(input, async () => authRecord(key.publicKey, "revoked"), new Nonces())),
    "node_unavailable");
  assert.equal(authReason(await authenticateCaptureNodeRequest(input, async () => ({ ...authRecord(key.publicKey), role: "display_device" }), new Nonces())),
    "wrong_role");
  assert.equal(authReason(await authenticateCaptureNodeRequest({ ...input, timestamp: "1729990000000" }, async () => authRecord(key.publicKey), new Nonces())),
    "stale_timestamp");
  assert.equal(authReason(await authenticateCaptureNodeRequest({ ...input, nonce: "bad" }, async () => authRecord(key.publicKey), new Nonces())),
    "malformed_authentication");
});

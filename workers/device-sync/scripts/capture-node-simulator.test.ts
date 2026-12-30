import assert from "node:assert/strict";
import { createHash, createPublicKey, verify } from "node:crypto";
import test from "node:test";
import { createCaptureNodeIdentity, signCaptureNodeRequest } from "./capture-node-simulator.ts";

const SPKI_ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function independentPayload(input: {
  method: string;
  target: string;
  nodeID: string;
  timestamp: string;
  nonce: string;
  bodyDigest: string;
}) {
  return ["ribbonfish-capture-node-v1", input.method.toUpperCase(), input.target, input.nodeID,
    input.timestamp, input.nonce, input.bodyDigest].join("\n");
}

test("simulator signs the exact method, path, node, timestamp, nonce, and raw body digest", () => {
  const identity = createCaptureNodeIdentity("simulator-a");
  const body = new Uint8Array([0, 1, 2, 0xff, 10]);
  const signed = signCaptureNodeRequest({
    identity,
    method: "post",
    target: "/v1/capture-nodes/jobs/job-a/complete/4/1200",
    body,
    timestamp: "1798625886000",
    nonce: "o4Kq2m7N3x5P8r1T6v9W0aBcDeFgHiJk",
  });

  const bodyDigest = createHash("sha256").update(body).digest("hex");
  assert.equal(signed.bodyDigest, bodyDigest);
  assert.equal(signed.headers["X-Ribbonfish-Node-ID"], identity.nodeID);
  assert.equal(signed.headers["X-Ribbonfish-Timestamp"], "1798625886000");
  assert.equal(signed.headers["X-Ribbonfish-Nonce"], "o4Kq2m7N3x5P8r1T6v9W0aBcDeFgHiJk");

  const rawPublicKey = Buffer.from(identity.publicKey, "base64url");
  const publicKey = createPublicKey({ key: Buffer.concat([SPKI_ED25519_PREFIX, rawPublicKey]), format: "der", type: "spki" });
  const payload = independentPayload({
    method: "POST",
    target: "/v1/capture-nodes/jobs/job-a/complete/4/1200",
    nodeID: identity.nodeID,
    timestamp: "1798625886000",
    nonce: "o4Kq2m7N3x5P8r1T6v9W0aBcDeFgHiJk",
    bodyDigest,
  });
  const signature = Buffer.from(signed.headers["X-Ribbonfish-Signature"], "base64url");
  assert.equal(verify(null, Buffer.from(payload), publicKey, signature), true);
  assert.equal(verify(null, Buffer.from(payload.replace("/complete/4/1200", "/complete/5/1200")), publicKey, signature), false);
  assert.equal(verify(null, Buffer.from(independentPayload({
    method: "POST", target: "/v1/capture-nodes/jobs/job-a/complete/4/1200", nodeID: identity.nodeID,
    timestamp: "1798625886000", nonce: "o4Kq2m7N3x5P8r1T6v9W0aBcDeFgHiJk",
    bodyDigest: createHash("sha256").update(new Uint8Array([0, 1, 2, 0xfe, 10])).digest("hex"),
  })), publicKey, signature), false);
});

test("simulator identities are independent ephemeral Ed25519 principals", () => {
  const first = createCaptureNodeIdentity("simulator-a");
  const second = createCaptureNodeIdentity("simulator-b");
  assert.equal(first.publicKey.length, 43);
  assert.equal(second.publicKey.length, 43);
  assert.notEqual(first.publicKey, second.publicKey);
  assert.equal(first.privateKey.asymmetricKeyType, "ed25519");
  assert.equal(second.privateKey.asymmetricKeyType, "ed25519");
});

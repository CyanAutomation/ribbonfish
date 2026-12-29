// @typecheck-node-test
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";
import { createCaptureNodeApi, type CaptureNodeApiStore } from "./api.ts";
import { canonicalCaptureNodeSignaturePayload, encodeBase64Url, type AssignedCaptureJob } from "./protocol.ts";
import type { CaptureNodeAuthRecord } from "./auth.ts";

const NOW = 1_730_000_000_000;
const NODE_ID = "capture-test-1";

function keys() {
  const pair = generateKeyPairSync("ed25519");
  const publicKey = encodeBase64Url(new Uint8Array(pair.publicKey.export({ format: "der", type: "spki" }).subarray(-32)));
  return { privateKey: pair.privateKey, publicKey };
}

function makeJob(): AssignedCaptureJob {
  return {
    protocol_version: "v1", job_id: "job-test-1", capture_id: "capture-test-1", generation: 3, lease_until: NOW + 30_000,
    provider_scope: "capture-node/capture-test-1/v1",
    render: { url: "https://status.example.test/", allowed_hosts: ["status.example.test"], viewport: { width: 320, height: 240 },
      wait_for_selector: null, timeout_ms: 5000 },
  };
}

class MemoryApiStore implements CaptureNodeApiStore {
  readonly nonces = new Set<string>();
  readonly node: CaptureNodeAuthRecord;
  job = makeJob();
  completed = false;
  completionCount = 0;
  completionElapsedMs = 0;
  completionNow = 0;
  readonly ownershipChecks: number[] = [];
  heartbeatCount = 0;
  enrollment: Record<string, unknown> | null = null;

  constructor(publicKey: string, role: CaptureNodeAuthRecord["role"] = "capture_node", status: CaptureNodeAuthRecord["status"] = "approved") {
    this.node = { nodeID: NODE_ID, role, status, publicKey, capabilities: ["capture_claim", "capture_publish"] };
  }
  async claim(nodeID: string, nonce: string): Promise<boolean> {
    const key = `${nodeID}:${nonce}`;
    if (this.nonces.has(key)) return false;
    this.nonces.add(key);
    return true;
  }
  async findNode(nodeID: string) { return nodeID === NODE_ID ? this.node : null; }
  async createEnrollmentRequest(input: Record<string, unknown>) {
    this.enrollment = input;
    return { status: "pending" as const, requestID: String(input.requestID), expiresAt: Number(input.expiresAt) };
  }
  async heartbeat() { this.heartbeatCount += 1; return true; }
  async claimNextJob() { return this.job; }
  async readOwnedJob(jobID: string, nodeID: string, generation: number, now: number) {
    this.ownershipChecks.push(now);
    return jobID === this.job.job_id && nodeID === NODE_ID && generation === this.job.generation && !this.completed ? this.job : null;
  }
  async complete(jobID: string, nodeID: string, generation: number, _bytes: Uint8Array, _digest: string, elapsedMs: number, now: number) {
    if (this.completed) return "stale" as const;
    if (jobID !== this.job.job_id || nodeID !== NODE_ID || generation !== this.job.generation) return "not_owned" as const;
    this.completed = true;
    this.completionCount += 1;
    this.completionElapsedMs = elapsedMs;
    this.completionNow = now;
    return "published" as const;
  }
  async fail(jobID: string, nodeID: string, request: { generation: number }) {
    if (jobID !== this.job.job_id || nodeID !== NODE_ID || request.generation !== this.job.generation) return "not_owned" as const;
    return "recorded" as const;
  }
}

function makePng(): Uint8Array {
  return Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAUAAAADwAQAAAABZVoDGAAAAIElEQVR4nO3BgQAAAADDoPlTH+ECVQEAAAAAAAAAAMA3JnAAAUpU78EAAAAASUVORK5CYII=", "base64"));
}

function makeWrongDimensionPng(): Uint8Array {
  return Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAT8AAADwAQAAAABeFF7TAAAAIElEQVR4nO3BgQAAAADDoPlTH+ECVQEAAAAAAAAAAMA3JnAAAUpU78EAAAAASUVORK5CYII=", "base64"));
}

function signedRequest(
  path: string,
  body: Uint8Array,
  privateKey: ReturnType<typeof keys>["privateKey"],
  nonce: string,
  extraHeaders: Record<string, string> = {},
  method = "POST",
): Request {
  const timestamp = String(NOW);
  const digest = createHash("sha256").update(body).digest("hex");
  const payload = canonicalCaptureNodeSignaturePayload({ method, target: path, nodeID: NODE_ID, timestamp, nonce, bodyDigest: digest });
  const signature = encodeBase64Url(new Uint8Array(sign(null, Buffer.from(payload), privateKey)));
  return new Request(`https://worker.example.test${path}`, {
    method,
    headers: {
      "X-Ribbonfish-Node-ID": NODE_ID,
      "X-Ribbonfish-Timestamp": timestamp,
      "X-Ribbonfish-Nonce": nonce,
      "X-Ribbonfish-Signature": signature,
      ...extraHeaders,
    },
    body: body.byteLength ? new Blob([new Uint8Array(body).buffer as ArrayBuffer]) : undefined,
  });
}

test("versioned capture-node API is default-off and rejects wrong methods", async () => {
  const identity = keys();
  const store = new MemoryApiStore(identity.publicKey);
  const disabled = createCaptureNodeApi({ enabled: false, store, now: () => NOW });
  const enabled = createCaptureNodeApi({ enabled: true, store, now: () => NOW });
  assert.equal((await disabled(new Request("https://worker.example.test/v1/capture-nodes/heartbeat", { method: "POST" })))?.status, 404);
  assert.equal((await enabled(new Request("https://worker.example.test/v1/capture-nodes/heartbeat")))?.status, 405);
});

test("heartbeat and claim require the approved capture-node role", async () => {
  const identity = keys();
  const store = new MemoryApiStore(identity.publicKey);
  const api = createCaptureNodeApi({ enabled: true, store, now: () => NOW });
  const body = new TextEncoder().encode(JSON.stringify({ protocol_version: "v1", software_version: "1.2.0", available: true, active_job_id: null }));
  const heartbeat = await api(signedRequest("/v1/capture-nodes/heartbeat", body, identity.privateKey, "bX2hC2tY9c1F0L3q7V4aWg", {
    "Content-Type": "application/json",
  }));
  assert.equal(heartbeat?.status, 200);
  assert.equal(store.heartbeatCount, 1);

  const displayStore = new MemoryApiStore(identity.publicKey, "display_device");
  const displayApi = createCaptureNodeApi({ enabled: true, store: displayStore, now: () => NOW });
  const claim = await displayApi(signedRequest("/v1/capture-nodes/jobs/claim", new Uint8Array(), identity.privateKey,
    "bX2hC2tY9c1F0L3q7V4aWx", {}, "POST"));
  assert.equal(claim?.status, 401); // The signature is over POST and the same path, but this key is not a node-role identity.
});

test("complete validates signature, generation, digest, dimensions, and replay before storing the PNG", async () => {
  const identity = keys();
  const store = new MemoryApiStore(identity.publicKey);
  const api = createCaptureNodeApi({ enabled: true, store, now: () => NOW });
  const wrongSize = makeWrongDimensionPng();
  const wrong = await api(signedRequest(`/v1/capture-nodes/jobs/${store.job.job_id}/complete/3/1200`, wrongSize, identity.privateKey,
    "r4v1m2z9N8l3q7c5B6a0Pw", { "Content-Type": "image/png" }));
  assert.equal(wrong?.status, 400);

  const png = makePng();
  const headers = { "Content-Type": "image/png" };
  const request = () => signedRequest(`/v1/capture-nodes/jobs/${store.job.job_id}/complete/3/1200`, png, identity.privateKey,
    "9eUqTfb4aH8Rz0VnW6B3GA", headers);
  const response = await api(request());
  assert.equal(response?.status, 200);
  assert.equal(store.completionCount, 1);
  assert.equal(store.completionElapsedMs, 1200);
  assert.deepEqual(store.ownershipChecks, [NOW, NOW]);
  assert.equal(store.completionNow, NOW, "the initial ownership check and completion use the same injected server time");
  assert.equal((await api(request()))?.status, 401);
  assert.equal(store.completionCount, 1);
});

test("oversized bodies and cross-generation completions are rejected before publication", async () => {
  const identity = keys();
  const store = new MemoryApiStore(identity.publicKey);
  const api = createCaptureNodeApi({ enabled: true, store, now: () => NOW });
  const png = makePng();
  const oversized = signedRequest(`/v1/capture-nodes/jobs/${store.job.job_id}/complete/3/1200`, png, identity.privateKey,
    "Y6tV4bW9cQ3aN8mP2rS1dA", { "Content-Type": "image/png", "Content-Length": String(32 * 1024 * 1024 + 1) });
  assert.equal((await api(oversized))?.status, 413);

  const stale = await api(signedRequest(`/v1/capture-nodes/jobs/${store.job.job_id}/complete/2/1200`, png, identity.privateKey,
    "G7a1V4c9mP2rS8dN6bQ3xA", { "Content-Type": "image/png" }));
  assert.equal(stale?.status, 409);
  assert.equal(store.completionCount, 0);
});

test("enrollment is signed by the proposed key and remains pending for operator approval", async () => {
  const identity = keys();
  const store = new MemoryApiStore(identity.publicKey, "display_device", "disabled");
  const api = createCaptureNodeApi({ enabled: true, store, now: () => NOW });
  const body = new TextEncoder().encode(JSON.stringify({ protocol_version: "v1", node_id: NODE_ID,
    public_key: identity.publicKey, software_version: "1.0.0" }));
  const request = signedRequest("/v1/capture-nodes/enrollment-requests", body, identity.privateKey, "c0P4nR9uK2xS7bM5dQ1aVg",
    { "Content-Type": "application/json" });
  const response = await api(request);
  assert.equal(response?.status, 202);
  assert.equal((await response?.json() as { status: string }).status, "pending");
  assert.equal(store.enrollment?.nodeID, NODE_ID);
});

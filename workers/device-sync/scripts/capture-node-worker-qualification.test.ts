import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { CaptureNodeSimulator, createCaptureNodeIdentity, signCaptureNodeRequest } from "./capture-node-simulator.ts";
import { LocalWorkerHarness, readLocalAsset, writeLocalAsset, writeLocalDatabase } from "./capture-node-local-harness.ts";

const PNG_320_BY_240 = Uint8Array.from(Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAUAAAADwAQAAAABZVoDGAAAAIElEQVR4nO3BgQAAAADDoPlTH+ECVQEAAAAAAAAAAMA3JnAAAUpU78EAAAAASUVORK5CYII=",
  "base64",
));
const PNG_319_BY_240 = Uint8Array.from(Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAT8AAADwAQAAAABeFF7TAAAAIElEQVR4nO3BgQAAAADDoPlTH+ECVQEAAAAAAAAAAMA3JnAAAUpU78EAAAAASUVORK5CYII=",
  "base64",
));

async function requestJSON(harness: LocalWorkerHarness, path: string, options: {
  method?: string;
  body?: unknown;
} = {}) {
  const body = options.body === undefined ? undefined : JSON.stringify(options.body);
  return await harness.request(path, {
    method: options.method ?? "GET",
    ...(body === undefined ? {} : { body, contentType: "application/json" }),
  });
}

async function enrollAndApprove(harness: LocalWorkerHarness, nodeID: string) {
  const identity = createCaptureNodeIdentity(nodeID);
  const simulator = new CaptureNodeSimulator(harness.baseURL, identity, { ca: harness.ca });
  const enrollment = await simulator.enroll();
  assert.equal(enrollment.status, 202, `fresh enrollment for ${nodeID} must be pending`);
  const enrollmentBody = enrollment.json<{ requestID: string; status: string }>();
  assert.equal(enrollmentBody.status, "pending");
  const listed = await requestJSON(harness, "/admin/api/capture-nodes/enrollment-requests");
  assert.equal(listed.status, 200);
  const pending = listed.json<Array<{ request_id: string; node_id: string }>>();
  assert.ok(pending.some((request) => request.request_id === enrollmentBody.requestID && request.node_id === nodeID),
    `pending API did not expose ${nodeID}: ${JSON.stringify(pending)}`);
  const approved = await requestJSON(harness,
    `/admin/api/capture-nodes/enrollment-requests/${enrollmentBody.requestID}/approve`, { method: "POST", body: {} });
  assert.equal(approved.status, 200, await approved.text());
  assert.equal(approved.json<{ status: string }>().status, "approved");
  return { identity, simulator };
}

async function createSite(harness: LocalWorkerHarness) {
  const response = await requestJSON(harness, "/admin/api/capture-sites", {
    method: "POST",
    body: { url: "https://capture.synthetic.example/fixture", viewport: { width: 320, height: 240 } },
  });
  assert.equal(response.status, 201, await response.text());
  return response.json<{ capture_id: string }>().capture_id;
}

async function assignProvider(harness: LocalWorkerHarness, captureID: string, nodeID: string) {
  const response = await requestJSON(harness, `/admin/api/captures/${captureID}/provider`, {
    method: "PATCH", body: { provider: "capture_node", node_id: nodeID },
  });
  assert.equal(response.status, 200, await response.text());
}

async function runCapture(harness: LocalWorkerHarness, captureID: string) {
  const response = await requestJSON(harness, `/admin/api/captures/${captureID}/run`, { method: "POST", body: {} });
  assert.equal(response.status, 202, await response.text());
  const queued = response.json<{ job_id: string }>();
  await harness.waitFor(() => {
    const row = harness.query<{ status: string }>("SELECT status FROM capture_jobs WHERE job_id = ?", queued.job_id)[0];
    return row?.status === "running";
  }, 15_000, `native Queue consumer did not claim ${queued.job_id}`);
  return queued.job_id;
}

test("real Wrangler Worker + migrated local D1 + native Queue + local R2 exercise signed node lifecycle and fencing", async (t) => {
  const harness = await LocalWorkerHarness.start();
  t.after(async () => await harness.close());
  assert.equal(harness.listenHost, "127.0.0.1", "the disposable Worker HTTPS listener is loopback-only");
  await writeLocalAsset(harness, "admin/capture-pending.png", PNG_319_BY_240);

  const first = await enrollAndApprove(harness, "qualification-a");
  const second = await enrollAndApprove(harness, "qualification-b");
  assert.equal((await first.simulator.heartbeat(true)).status, 200);
  assert.equal((await second.simulator.heartbeat(true)).status, 200);
  const captureID = await createSite(harness);
  await assignProvider(harness, captureID, "qualification-a");

  const firstJobID = await runCapture(harness, captureID);
  const hostileJobID = `${firstJobID}' OR 1=1 --`;
  writeLocalDatabase(harness, "UPDATE capture_jobs SET status = 'failed' WHERE job_id = ?", hostileJobID);
  assert.equal(harness.query<{ status: string }>("SELECT status FROM capture_jobs WHERE job_id = ?", firstJobID)[0]?.status,
    "running", "an ID-shaped SQL payload remains a bound value and cannot mutate the live job");
  const claim = await first.simulator.claim();
  assert.equal(claim.status, 200);
  const firstJob = claim.json<{ job: { job_id: string; generation: number; render: { viewport: { width: number; height: number } } } | null }>().job;
  assert.ok(firstJob);
  assert.equal(firstJob.job_id, firstJobID);
  assert.equal(firstJob.render.viewport.width, 320);
  assert.equal(firstJob.render.viewport.height, 240);

  const displayIdentity = createCaptureNodeIdentity("qualification-enrolled-display-device");
  const displayPublicKey = displayIdentity.publicKey;
  writeLocalDatabase(harness,
    "INSERT INTO devices (device_id, token_hash, public_key, enabled, created_at) VALUES (?, NULL, ?, 1, ?)",
    displayIdentity.nodeID, displayPublicKey, Date.now());
  const displayDevice = new CaptureNodeSimulator(harness.baseURL, displayIdentity, { ca: harness.ca });
  assert.equal((await displayDevice.heartbeat(true)).status, 403,
    "a real enrolled display-device public key cannot authenticate as a capture node");

  const heartbeatBody = Buffer.from(JSON.stringify({
    protocol_version: "v1", software_version: "qualification", available: true, active_job_id: firstJobID,
  }));
  const replayProof = signCaptureNodeRequest({ identity: first.identity, method: "POST",
    target: "/v1/capture-nodes/heartbeat", body: heartbeatBody });
  assert.equal((await first.simulator.sendSigned("/v1/capture-nodes/heartbeat", heartbeatBody, replayProof)).status, 200);
  assert.equal((await first.simulator.sendSigned("/v1/capture-nodes/heartbeat", heartbeatBody, replayProof)).status, 401,
    "a valid nonce is single use");

  const validPNG = new Uint8Array(PNG_320_BY_240);
  const completePath = `/v1/capture-nodes/jobs/${firstJobID}/complete/${firstJob.generation}/1200`;
  const signatureProof = signCaptureNodeRequest({ identity: first.identity, method: "POST", target: completePath, body: validPNG });
  const signature = signatureProof.headers["X-Ribbonfish-Signature"];
  const wrongSignature = { ...signatureProof, headers: { ...signatureProof.headers,
    "X-Ribbonfish-Signature": `${signature[0] === "A" ? "B" : "A"}${signature.slice(1)}` } };
  assert.equal((await first.simulator.sendSigned(completePath, validPNG, wrongSignature, "image/png")).status, 401,
    "a modified signature is rejected");

  const wrongDigestProof = signCaptureNodeRequest({ identity: first.identity, method: "POST", target: completePath, body: validPNG });
  const digestTamperedPNG = new Uint8Array(validPNG);
  digestTamperedPNG[digestTamperedPNG.byteLength - 10] ^= 1;
  assert.equal((await first.simulator.sendSigned(completePath, digestTamperedPNG, wrongDigestProof, "image/png")).status, 401,
    "a body that differs from its signed digest is rejected");

  const wrongDimensionProof = signCaptureNodeRequest({ identity: first.identity, method: "POST", target: completePath, body: PNG_319_BY_240 });
  assert.equal((await first.simulator.sendSigned(completePath, PNG_319_BY_240, wrongDimensionProof, "image/png")).status, 400,
    "a valid PNG with the wrong dimensions is rejected");

  assert.equal((await second.simulator.complete(firstJobID, firstJob.generation, 1200, validPNG)).status, 409,
    "a second approved node cannot complete another node's durable lease");
  const completed = await first.simulator.complete(firstJobID, firstJob.generation, 1200, validPNG);
  assert.equal(completed.status, 200, await completed.text());
  assert.equal((await first.simulator.complete(firstJobID, firstJob.generation, 1200, validPNG)).status, 409,
    "a duplicate completion cannot publish twice");

  const digest = createHash("sha256").update(validPNG).digest("hex");
  const firstState = harness.query<{
    job_status: string; target_sha256: string | null; history_sha256: string | null; provider: string; node_id: string;
    elapsed_ms: number; elapsed_source: string; browser_ms: number; slot_owner: string | null;
    queue_attempts: number; dispatch_after: number | null; dispatch_lease: number | null; history_count: number;
  }>(
    "SELECT j.status AS job_status, t.current_sha256 AS target_sha256, h.sha256 AS history_sha256, " +
    "h.capture_provider AS provider, h.capture_node_id AS node_id, h.provider_elapsed_ms AS elapsed_ms, " +
    "h.provider_elapsed_source AS elapsed_source, h.browser_ms, s.owner_id AS slot_owner, " +
    "j.queue_dispatch_attempts AS queue_attempts, j.queue_dispatch_after_at AS dispatch_after, " +
    "j.queue_dispatch_lease_until AS dispatch_lease, " +
    "(SELECT COUNT(*) FROM capture_history all_history WHERE all_history.job_id = j.job_id) AS history_count " +
    "FROM capture_jobs j " +
    "JOIN capture_targets t ON t.capture_id = j.capture_id JOIN capture_history h ON h.job_id = j.job_id " +
    "JOIN capture_execution_slot s ON s.singleton = 1 WHERE j.job_id = ?", firstJobID,
  )[0];
  assert.ok(firstState);
  assert.equal(firstState.job_status, "succeeded");
  assert.equal(firstState.history_count, 1, "replaying completion creates exactly one durable capture history row");
  assert.equal(harness.query<{ count: number }>("SELECT COUNT(*) AS count FROM capture_jobs WHERE capture_id = ?", captureID)[0]?.count, 1,
    "duplicate completion does not relaunch or create another capture job");
  assert.equal(firstState.target_sha256, digest);
  assert.equal(firstState.history_sha256, digest);
  assert.equal(firstState.provider, "capture_node");
  assert.equal(firstState.node_id, "qualification-a");
  assert.equal(firstState.elapsed_ms, 1200);
  assert.equal(firstState.elapsed_source, "capture_node");
  assert.equal(firstState.browser_ms, 0, "Archerfish timing never contributes to Browser Run accounting");
  assert.equal(firstState.slot_owner, null, "successful completion releases the global execution slot");
  assert.equal(firstState.dispatch_after, null);
  assert.equal(firstState.dispatch_lease, null);
  assert.ok(firstState.queue_attempts >= 1, "the real local Queue outbox recorded a publication attempt");
  const registeredAsset = harness.query<{ state: string }>("SELECT state FROM managed_assets WHERE sha256 = ?", digest)[0];
  assert.equal(registeredAsset?.state, "live");
  assert.equal(harness.query<{ count: number }>("SELECT COUNT(*) AS count FROM managed_assets WHERE sha256 = ?", digest)[0]?.count, 1,
    "duplicate completion does not register a duplicate asset");
  assert.deepEqual(await readLocalAsset(harness, `assets/${digest}`), Buffer.from(validPNG), "the local R2 object matches the captured PNG hash");

  const staleJobID = await runCapture(harness, captureID);
  const staleInitialClaim = await first.simulator.claim();
  const staleInitialJob = staleInitialClaim.json<{ job: { generation: number } | null }>().job;
  assert.ok(staleInitialJob);
  assert.equal(staleInitialJob.generation, 2);
  writeLocalDatabase(harness, "UPDATE capture_jobs SET lease_until = 0 WHERE job_id = ?", staleJobID);
  const scheduledRecovery = await harness.request("/__scheduled?cron=*+*+*+*+*", { method: "GET" });
  assert.equal(scheduledRecovery.status, 200);
  assert.equal(harness.query<{ status: string; recovery_attempts: number }>(
    "SELECT status, recovery_attempts FROM capture_jobs WHERE job_id = ?", staleJobID)[0]?.recovery_attempts, 1,
  "expired work is staged through the actual scheduled recovery path");
  writeLocalDatabase(harness, "UPDATE capture_jobs SET retry_after_at = 0 WHERE job_id = ?", staleJobID);
  await assignProvider(harness, captureID, "qualification-b");
  const republished = await harness.request("/__scheduled?cron=*+*+*+*+*", { method: "GET" });
  assert.equal(republished.status, 200);
  await harness.waitFor(() => harness.query<{ status: string; generation: number }>(
    "SELECT status, execution_generation AS generation FROM capture_jobs WHERE job_id = ?", staleJobID)
    .some((row) => row.status === "running" && row.generation > staleInitialJob.generation),
  15_000, "outbox recovery did not redeliver the same job in a new generation");
  const recoveredAssignment = await second.simulator.claim();
  const recoveredJob = recoveredAssignment.json<{ job: { job_id: string; generation: number } | null }>().job;
  assert.ok(recoveredJob);
  assert.equal(recoveredJob.job_id, staleJobID, "recovery reuses the original durable job");
  assert.ok(recoveredJob.generation > staleInitialJob.generation, "generation fencing advanced on recovery");
  assert.equal((await first.simulator.complete(staleJobID, staleInitialJob.generation, 1300, validPNG)).status, 409,
    "the old node/generation cannot overwrite a reassigned capture");
  assert.equal((await first.simulator.fail(staleJobID, staleInitialJob.generation, "internal_error")).status, 409,
    "the old node/generation cannot fail a reassigned capture");
  assert.equal((await second.simulator.complete(staleJobID, recoveredJob.generation, 1300, validPNG)).status, 200);

  const thirdJobID = await runCapture(harness, captureID);
  const thirdClaim = await second.simulator.claim();
  const thirdJob = thirdClaim.json<{ job: { generation: number } | null }>().job;
  assert.ok(thirdJob);
  assert.ok(thirdJob.generation > recoveredJob.generation);
  const paused = await requestJSON(harness, "/admin/api/capture-nodes/qualification-b/pause", { method: "POST", body: {} });
  assert.equal(paused.status, 200);
  assert.ok([403, 409].includes((await second.simulator.complete(thirdJobID, thirdJob.generation, 1400, validPNG)).status),
    "a paused node cannot publish its in-flight assignment");
  const lastGood = harness.query<{ current_sha256: string; provider: string }>(
    "SELECT t.current_sha256, h.capture_provider AS provider FROM capture_targets t " +
    "JOIN capture_history h ON h.capture_id = t.capture_id WHERE t.capture_id = ? " +
    "ORDER BY h.captured_at DESC LIMIT 1", captureID,
  )[0];
  assert.equal(lastGood?.current_sha256, digest, "a failed or paused capture keeps the last good R2 asset");
  assert.equal(lastGood?.provider, "capture_node");

  const revoked = await requestJSON(harness, "/admin/api/capture-nodes/qualification-a/revoke", { method: "POST", body: {} });
  assert.equal(revoked.status, 200);
  assert.equal((await first.simulator.heartbeat(true)).status, 403, "a revoked identity cannot heartbeat or claim more work");
  const nodes = harness.query<{ node_id: string; status: string }>(
    "SELECT node_id, status FROM capture_nodes ORDER BY node_id").map((node) => ({ node_id: node.node_id, status: node.status }));
  assert.deepEqual(nodes, [{ node_id: "qualification-a", status: "revoked" }, { node_id: "qualification-b", status: "paused" }]);
});

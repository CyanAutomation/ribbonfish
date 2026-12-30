import assert from "node:assert/strict";
import { createHash, createPublicKey, randomUUID, verify, type KeyObject } from "node:crypto";
import { connect as netConnect, isIPv4 } from "node:net";
import { createServer as createHTTPSServer, type Server as HTTPSServer } from "node:https";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createRestrictedConnectProxy } from "../../capture-node/src/egress-proxy.ts";
import { CaptureNodeSimulator, createCaptureNodeIdentity } from "./capture-node-simulator.ts";
import {
  LocalWorkerHarness,
  makeQualificationCertificate,
  readLocalAsset,
  writeLocalAsset,
  writeLocalDatabase,
} from "./capture-node-local-harness.ts";
import {
  assertQualificationDockerResourceRemoved,
  canBindEmulatorIdentity,
  closeQualificationServer,
  createQualificationCleanup,
  independentPNGDimensions,
  redactQualificationSecret,
  trackQualificationServer,
  type QualificationCleanup,
} from "./capture-node-emulator-fixtures.ts";

const DEVICE_SYNC_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPOSITORY_ROOT = resolve(DEVICE_SYNC_ROOT, "../..");
const SECcomp_PROFILE = join(REPOSITORY_ROOT, "workers/capture-node/archerfish-seccomp-profile.json");
const CONTROL_HOST = "control.synthetic.example";
const CAPTURE_HOST = "capture.synthetic.example";
const PNG_320_BY_240 = Uint8Array.from(Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAUAAAADwAQAAAABZVoDGAAAAIElEQVR4nO3BgQAAAADDoPlTH+ECVQEAAAAAAAAAAMA3JnAAAUpU78EAAAAASUVORK5CYII=",
  "base64",
));
const PNG_PLACEHOLDER_319_BY_240 = Uint8Array.from(Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAT8AAADwAQAAAABeFF7TAAAAIElEQVR4nO3BgQAAAADDoPlTH+ECVQEAAAAAAAAAAMA3JnAAAUpU78EAAAAASUVORK5CYII=",
  "base64",
));

function safeEnvironment(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    TZ: "UTC",
    CI: "true",
    DOCKER_CONFIG: join(tmpdir(), "ribbonfish-qualification-docker-config"),
  };
}

function run(command: string, args: string[], options: { cwd?: string; timeout?: number; allowFailure?: boolean } = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? REPOSITORY_ROOT,
    env: safeEnvironment(),
    encoding: "utf8",
    timeout: options.timeout ?? 120_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (!options.allowFailure && result.status !== 0) {
    throw new Error(`${command} ${args[0] ?? ""} exited ${String(result.status)}: ` +
      `${result.stderr ?? ""}\n${result.stdout ?? ""}`.trim().slice(-8000));
  }
  return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

async function listen(server: HTTPSServer | ReturnType<typeof createRestrictedConnectProxy>, host: string) {
  if (!isIPv4(host) || host === "0.0.0.0") throw new Error("qualification_listener_requires_specific_ipv4_address");
  trackQualificationServer(server);
  await new Promise<void>((resolveListen, reject) => {
    const onListening = () => {
      server.removeListener("error", onError);
      resolveListen();
    };
    const onError = (error: Error) => {
      server.removeListener("listening", onListening);
      reject(error);
    };
    server.once("listening", onListening);
    server.once("error", onError);
    try {
      server.listen(0, host);
    } catch (error) {
      onError(error instanceof Error ? error : new Error(String(error)));
    }
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  assert.equal(address.address, host, "fixture listeners must bind only to their explicitly selected interface");
  return address.port;
}

function readRequestBody(request: import("node:http").IncomingMessage) {
  return new Promise<Buffer>((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    let length = 0;
    request.on("data", (chunk: Buffer | string) => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      length += bytes.byteLength;
      if (length > 32 * 1024 * 1024) {
        request.destroy(new Error("qualification request too large"));
        return;
      }
      chunks.push(bytes);
    });
    request.on("end", () => resolveBody(Buffer.concat(chunks)));
    request.on("error", reject);
  });
}

function responseJSON(response: import("node:http").ServerResponse, status: number, body: unknown) {
  const bytes = Buffer.from(JSON.stringify(body));
  response.writeHead(status, { "Content-Type": "application/json", "Content-Length": String(bytes.byteLength), Connection: "close" });
  response.end(bytes);
}

function rawPublicKey(encoded: string) {
  const raw = Buffer.from(encoded, "base64url");
  return createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), raw]), format: "der", type: "spki" });
}

interface IndependentSignedRequest {
  nodeID: string;
  timestamp: string;
  nonce: string;
  signature: string;
  publicKey: KeyObject;
  body: Buffer;
}

function verifyIndependentRequest(request: import("node:http").IncomingMessage, body: Buffer, publicKey: KeyObject): IndependentSignedRequest | null {
  const nodeID = request.headers["x-ribbonfish-node-id"];
  const timestamp = request.headers["x-ribbonfish-timestamp"];
  const nonce = request.headers["x-ribbonfish-nonce"];
  const encodedSignature = request.headers["x-ribbonfish-signature"];
  if (typeof nodeID !== "string" || typeof timestamp !== "string" || typeof nonce !== "string" ||
      typeof encodedSignature !== "string" || !request.method || !request.url || !/^\d{13}$/.test(timestamp) ||
      Math.abs(Date.now() - Number(timestamp)) > 300_000 || !/^[A-Za-z0-9_-]{22,64}$/.test(nonce)) return null;
  const digest = createHash("sha256").update(body).digest("hex");
  const canonical = ["ribbonfish-capture-node-v1", request.method.toUpperCase(), request.url, nodeID,
    timestamp, nonce, digest].join("\n");
  let signature: Buffer;
  try { signature = Buffer.from(encodedSignature, "base64url"); } catch { return null; }
  if (!verify(null, Buffer.from(canonical), publicKey, signature)) return null;
  return { nodeID, timestamp, nonce, signature: encodedSignature, publicKey, body };
}

function parseEnrollmentIdentity(body: Buffer): { nodeID: string; publicKey: string } | null {
  try {
    const value = JSON.parse(body.toString("utf8")) as { node_id?: unknown; public_key?: unknown };
    if (typeof value.node_id !== "string" || !value.node_id || typeof value.public_key !== "string" || !value.public_key) return null;
    return { nodeID: value.node_id, publicKey: value.public_key };
  } catch {
    return null;
  }
}

function parseEnrollmentKey(encoded: string): KeyObject | null {
  try { return rawPublicKey(encoded); }
  catch { return null; }
}

function verifyEnrollmentProof(
  request: import("node:http").IncomingMessage,
  body: Buffer,
  nodeID: string,
  candidate: KeyObject,
  seenNonces: Set<string>,
) {
  const proof = verifyIndependentRequest(request, body, candidate);
  if (!proof || proof.nodeID !== nodeID || seenNonces.has(`${proof.nodeID}:${proof.nonce}`)) return null;
  return proof;
}

function respondToEnrollment(response: import("node:http").ServerResponse, nodeID: string, approved: boolean) {
  const status = approved ? "approved" : "pending";
  return responseJSON(response, approved ? 200 : 202,
    { protocol_version: "v1", status, requestID: `emulator-${nodeID}`, expiresAt: Date.now() + 86_400_000 });
}

interface EmulatorJob {
  protocol_version: "v1";
  job_id: string;
  capture_id: string;
  generation: number;
  lease_until: number;
  provider_scope: string;
  render: { url: string; allowed_hosts: string[]; viewport: { width: number; height: number }; wait_for_selector: string | null; timeout_ms: number };
}

class IndependentControlPlaneEmulator {
  readonly server: HTTPSServer;
  readonly seenNonces = new Set<string>();
  readonly requests: string[] = [];
  readonly failures: string[] = [];
  readonly uploadedDigests: string[] = [];
  readonly violations: string[] = [];
  readonly jobID = "qualification-replay-job";
  readonly captureID = "qualification-capture";
  readonly timeoutJobID = "qualification-timeout-job";
  private publicKey: KeyObject | null = null;
  private nodeID: string | null = null;
  private approved = false;
  private expiredGenerationIssued = false;
  private expiredCompletionRejected = false;
  private replayUploadStored = false;
  private replayAckLost = false;
  private replayCompleted = false;
  private timeoutFailureRecorded = false;
  private unauthorizedFailureRecorded = false;
  private readonly heartbeatFaults = ["503", "429", "malformed"];
  private readonly claimFaults = ["429", "malformed", "drop"];
  private resetRetryBackoffOnNextEmptyClaim = false;
  private readonly enrollmentIDs = new Set<string>();
  private readonly enrollmentBindingMismatches: string[] = [];
  private activeRequests = 0;
  private emptyClaims = 0;

  constructor(key: Buffer, cert: Buffer) {
    this.server = createHTTPSServer({ key, cert }, (request, response) => {
      void this.handle(request, response).catch(() => response.destroy());
    });
  }

  approve() { this.approved = true; }
  get pendingEnrollments() { return this.enrollmentIDs.size; }
  get completedReplay() { return this.replayCompleted; }
  get expiredRejected() { return this.expiredCompletionRejected; }
  get timeoutFailed() { return this.timeoutFailureRecorded; }
  get unauthorizedFailed() { return this.unauthorizedFailureRecorded; }
  get replayCount() { return this.uploadedDigests.length; }
  get transientFaultsDrained() { return this.heartbeatFaults.length === 0 && this.claimFaults.length === 0; }
  get bindingMismatches() { return this.enrollmentBindingMismatches; }
  get inFlightRequests() { return this.activeRequests; }
  get emptyClaimCount() { return this.emptyClaims; }

  private async handle(request: import("node:http").IncomingMessage, response: import("node:http").ServerResponse) {
    this.activeRequests += 1;
    let released = false;
    const releaseRequest = () => {
      if (released) return;
      released = true;
      this.activeRequests -= 1;
    };
    response.once("finish", releaseRequest);
    response.once("close", releaseRequest);
    const body = await readRequestBody(request);
    const path = request.url ?? "";
    this.requests.push(`${request.method ?? ""} ${path}`);
    if (path === "/v1/capture-nodes/enrollment-requests" && request.method === "POST") {
      return this.handleEnrollment(request, response, body);
    }
    if (!this.authenticateRequest(request, response, body)) return;
    if (request.method !== "POST") return responseJSON(response, 404, { error: "not found" });
    if (path === "/v1/capture-nodes/heartbeat") return this.handleHeartbeat(response);
    if (path === "/v1/capture-nodes/jobs/claim") return this.handleClaim(response);
    const completion = path.match(/^\/v1\/capture-nodes\/jobs\/([^/]+)\/complete\/(\d+)\/(\d+)$/);
    if (completion) return this.handleCompletion(response, body, completion);
    const failure = path.match(/^\/v1\/capture-nodes\/jobs\/([^/]+)\/failure$/);
    if (failure) return this.handleFailure(response, body, failure[1]!);
    return responseJSON(response, 404, { error: "not found" });
  }

  private handleEnrollment(
    request: import("node:http").IncomingMessage,
    response: import("node:http").ServerResponse,
    body: Buffer,
  ) {
    const enrollment = parseEnrollmentIdentity(body);
    if (!enrollment) return responseJSON(response, 400, { error: "invalid enrollment identity" });
    const candidate = parseEnrollmentKey(enrollment.publicKey);
    if (!candidate) return responseJSON(response, 400, { error: "invalid public key" });
    const proof = verifyEnrollmentProof(request, body, enrollment.nodeID, candidate, this.seenNonces);
    if (!proof) {
      this.violations.push("enrollment signature rejected");
      return responseJSON(response, 401, { error: "independent enrollment proof rejected" });
    }
    const currentIdentity = this.publicKey && this.nodeID ? {
      nodeID: this.nodeID,
      publicKey: Buffer.from(this.publicKey.export({ format: "der", type: "spki" })),
    } : null;
    const proposedIdentity = {
      nodeID: enrollment.nodeID,
      publicKey: Buffer.from(candidate.export({ format: "der", type: "spki" })),
    };
    if (!canBindEmulatorIdentity(currentIdentity, proposedIdentity)) {
      const fingerprint = (key: Uint8Array) => createHash("sha256").update(key).digest("hex").slice(0, 16);
      this.enrollmentBindingMismatches.push(`${enrollment.nodeID}:${fingerprint(proposedIdentity.publicKey)}!=` +
        `${currentIdentity ? `${currentIdentity.nodeID}:${fingerprint(currentIdentity.publicKey)}` : "unbound"}`);
      return responseJSON(response, 409, { error: "emulator enrollment identity is already bound" });
    }
    this.seenNonces.add(`${proof.nodeID}:${proof.nonce}`);
    if (!this.publicKey) {
      this.publicKey = candidate;
      this.nodeID = enrollment.nodeID;
    }
    this.enrollmentIDs.add(enrollment.nodeID);
    return respondToEnrollment(response, enrollment.nodeID, this.approved);
  }

  private authenticateRequest(
    request: import("node:http").IncomingMessage,
    response: import("node:http").ServerResponse,
    body: Buffer,
  ) {
    if (!this.publicKey || !this.nodeID) {
      responseJSON(response, 401, { error: "not enrolled" });
      return false;
    }
    const proof = verifyIndependentRequest(request, body, this.publicKey);
    if (!proof || proof.nodeID !== this.nodeID || this.seenNonces.has(`${proof.nodeID}:${proof.nonce}`)) {
      this.violations.push("signed request rejected");
      responseJSON(response, 401, { error: "independent request proof rejected" });
      return false;
    }
    this.seenNonces.add(`${proof.nodeID}:${proof.nonce}`);
    return true;
  }

  private handleHeartbeat(response: import("node:http").ServerResponse) {
    if (!this.approved) return responseJSON(response, 403, { error: "pending approval" });
    if (this.resetRetryBackoffOnNextEmptyClaim) {
      return responseJSON(response, 200, { protocol_version: "v1", server_time: Date.now(), lease_seconds: 90, node_status: "approved" });
    }
    const fault = this.heartbeatFaults.shift();
    if (fault === "503" || fault === "429") {
      this.resetRetryBackoffOnNextEmptyClaim = true;
      return responseJSON(response, Number(fault), { error: "injected transient response" });
    }
    if (fault === "malformed") {
      this.resetRetryBackoffOnNextEmptyClaim = true;
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end("{");
      return;
    }
    return responseJSON(response, 200, { protocol_version: "v1", server_time: Date.now(), lease_seconds: 90, node_status: "approved" });
  }

  private handleClaim(response: import("node:http").ServerResponse) {
    if (!this.approved) return responseJSON(response, 403, { error: "pending approval" });
    if (this.resetRetryBackoffOnNextEmptyClaim) {
      this.resetRetryBackoffOnNextEmptyClaim = false;
      return responseJSON(response, 200, { protocol_version: "v1", server_time: Date.now(), job: null });
    }
    const fault = this.claimFaults.shift();
    if (fault === "429") {
      this.resetRetryBackoffOnNextEmptyClaim = true;
      return responseJSON(response, 429, { error: "injected rate limit" });
    }
    if (fault === "malformed") {
      this.resetRetryBackoffOnNextEmptyClaim = true;
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end("{\"protocol_version\":");
      return;
    }
    if (fault === "drop") {
      this.resetRetryBackoffOnNextEmptyClaim = true;
      response.socket?.destroy();
      return;
    }
    const job = this.nextJob();
    if (!job) this.emptyClaims += 1;
    return responseJSON(response, 200, { protocol_version: "v1", server_time: Date.now(), job });
  }

  private handleCompletion(
    response: import("node:http").ServerResponse,
    body: Buffer,
    completion: RegExpMatchArray,
  ) {
    const jobID = completion[1]!;
    const generation = Number(completion[2]);
    const elapsedMs = Number(completion[3]);
    if (!this.approved || elapsedMs > 120_000) return responseJSON(response, 400, { error: "invalid completion" });
    if (jobID === this.jobID && generation === 1 && !this.expiredCompletionRejected) {
      this.expiredCompletionRejected = true;
      return responseJSON(response, 409, { error: "expired lease" });
    }
    if (jobID === this.jobID && generation !== 2) return responseJSON(response, 409, { error: "stale generation" });
    if (jobID !== this.jobID) return responseJSON(response, 409, { error: "unknown job" });
    const dimensions = independentPNGDimensions(body);
    if (!dimensions || dimensions.width !== 320 || dimensions.height !== 240) return responseJSON(response, 400, { error: "invalid PNG" });
    this.uploadedDigests.push(createHash("sha256").update(body).digest("hex"));
    if (this.replayUploadStored) {
      this.replayCompleted = true;
      this.replayAckLost = false;
      return responseJSON(response, 200, { status: "published" });
    }
    this.replayUploadStored = true;
    this.replayAckLost = true;
    response.socket?.destroy();
  }

  private handleFailure(
    response: import("node:http").ServerResponse,
    body: Buffer,
    jobID: string,
  ) {
    let bodyJSON: { generation?: number; code?: string };
    try { bodyJSON = JSON.parse(body.toString("utf8")) as { generation?: number; code?: string }; }
    catch { return responseJSON(response, 400, { error: "invalid failure JSON" }); }
    if (jobID === this.jobID && bodyJSON.generation === 1 && bodyJSON.code === "internal_error") {
      return responseJSON(response, 409, { error: "old generation is already fenced" });
    }
    if (jobID === this.timeoutJobID && bodyJSON.code === "selector_timeout") {
      this.timeoutFailureRecorded = true;
      return responseJSON(response, 200, { status: "recorded" });
    }
    if (jobID === "qualification-unauthorized-job" && bodyJSON.code === "egress_denied") {
      this.unauthorizedFailureRecorded = true;
      return responseJSON(response, 200, { status: "recorded" });
    }
    return responseJSON(response, 409, { error: "unknown or fenced failure" });
  }

  private nextJob(): EmulatorJob | null {
    const common = {
      protocol_version: "v1" as const,
      capture_id: this.captureID,
      provider_scope: `capture-node/${this.nodeID}/v1`,
    };
    if (!this.expiredGenerationIssued) {
      this.expiredGenerationIssued = true;
      return { ...common, job_id: this.jobID, generation: 1, lease_until: Date.now() - 1,
        render: { url: `https://${CAPTURE_HOST}/fixture`, allowed_hosts: [CAPTURE_HOST], viewport: { width: 320, height: 240 },
          wait_for_selector: "#ready", timeout_ms: 5000 } };
    }
    if (!this.replayCompleted) {
      return { ...common, job_id: this.jobID, generation: 2, lease_until: Date.now() + 90_000,
        render: { url: `https://${CAPTURE_HOST}/fixture`, allowed_hosts: [CAPTURE_HOST], viewport: { width: 320, height: 240 },
          wait_for_selector: "#ready", timeout_ms: 5000 } };
    }
    if (!this.timeoutFailureRecorded) {
      return { ...common, job_id: this.timeoutJobID, generation: 1, lease_until: Date.now() + 90_000,
        render: { url: `https://${CAPTURE_HOST}/fixture`, allowed_hosts: [CAPTURE_HOST], viewport: { width: 320, height: 240 },
          wait_for_selector: "#never-visible", timeout_ms: 1000 } };
    }
    if (!this.unauthorizedFailureRecorded) {
      return { ...common, job_id: "qualification-unauthorized-job", generation: 1, lease_until: Date.now() + 90_000,
        render: { url: "https://not-allowlisted.synthetic.example/should-not-egress", allowed_hosts: ["not-allowlisted.synthetic.example"],
          viewport: { width: 320, height: 240 }, wait_for_selector: null, timeout_ms: 1000 } };
    }
    return null;
  }
}

function createFixtureOrigin(certificate: { leafCert: string; leafKey: string }) {
  let failNextNavigation = false;
  let pageRequests = 0;
  let secureConnections = 0;
  const tlsErrors: string[] = [];
  const server = createHTTPSServer({ key: readFileSync(certificate.leafKey), cert: readFileSync(certificate.leafCert) }, (request, response) => {
    if (request.url === "/fixture") {
      pageRequests += 1;
      if (failNextNavigation) {
        failNextNavigation = false;
        request.socket.destroy();
        return;
      }
      const html = "<!doctype html><meta charset='utf-8'><title>Qualification fixture</title>" +
        "<style>body{margin:0;background:#163047;color:#fff;font:24px sans-serif}main{padding:24px}</style>" +
        "<main id='ready'>Ribbonfish synthetic qualification page</main><img alt='pixel' src='/pixel.png'>";
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      response.end(html);
      return;
    }
    if (request.url === "/pixel.png") {
      response.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "no-store" });
      response.end(PNG_320_BY_240);
      return;
    }
    response.writeHead(404, { "Content-Length": "0" }).end();
  });
  server.on("secureConnection", () => { secureConnections += 1; });
  server.on("tlsClientError", (error) => { tlsErrors.push((error as NodeJS.ErrnoException).code ?? error.name); });
  return { server, get pageRequests() { return pageRequests; }, get secureConnections() { return secureConnections; },
    get tlsErrors() { return tlsErrors; }, failNext() { failNextNavigation = true; } };
}

function createFixtureProxy(ports: Record<string, number>, connectHost: string) {
  const connects: string[] = [];
  const connectFailures: string[] = [];
  const proxy = createRestrictedConnectProxy({
    allowedHosts: [CONTROL_HOST, CAPTURE_HOST],
    resolve: async (hostname) => hostname === CONTROL_HOST ? [{ address: "8.8.8.8", family: 4 }] :
      hostname === CAPTURE_HOST ? [{ address: "1.1.1.1", family: 4 }] : [],
    connect: ((options: { host?: string }) => {
      const host = options.host ?? "";
      const destination = host === "8.8.8.8" ? CONTROL_HOST : host === "1.1.1.1" ? CAPTURE_HOST : "unknown";
      connects.push(destination);
      const port = ports[destination];
      const socket = port ? netConnect({ host: connectHost, port }) : netConnect({ host: connectHost, port: 1 });
      socket.once("error", (error) => connectFailures.push(`${destination}:${(error as NodeJS.ErrnoException).code ?? error.name}`));
      return socket;
    }) as typeof netConnect,
  });
  return { server: proxy, connects, connectFailures };
}

async function buildTrustedTestImage(root: string, baseImage: string, caCert: Buffer, cleanup: QualificationCleanup) {
  await (await import("node:fs/promises")).mkdir(join(tmpdir(), "ribbonfish-qualification-docker-config"),
    { recursive: true, mode: 0o700 });
  const context = join(root, "trusted-test-image");
  await (await import("node:fs/promises")).mkdir(context, { recursive: true });
  await writeFile(join(context, "ribbonfish-qualification-ca.crt"), caCert, { mode: 0o644 });
  await writeFile(join(context, "archerfish-qualification-entrypoint.sh"),
    await readFile(join(DEVICE_SYNC_ROOT, "scripts/fixtures/archerfish-qualification-entrypoint.sh")), { mode: 0o755 });
  await writeFile(join(context, "Dockerfile"), `FROM ${baseImage}\nUSER root\n` +
    "COPY ribbonfish-qualification-ca.crt /usr/local/share/ca-certificates/ribbonfish-qualification-ca.crt\n" +
    "COPY archerfish-qualification-entrypoint.sh /usr/local/bin/archerfish-qualification-entrypoint\n" +
    "RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates libnss3-tools && " +
    "update-ca-certificates && chmod 0755 /usr/local/bin/archerfish-qualification-entrypoint && " +
    "install -d -o node -g node /run/secrets && rm -rf /var/lib/apt/lists/*\n" +
    "USER 1000:1000\n");
  const image = `ribbonfish-archerfish-qualification:${randomUUID().slice(0, 12)}`;
  cleanup.defer(`remove trusted fixture image ${image}`, () => {
    removeQualificationDockerResource("image", image);
  });
  run("docker", ["build", "--pull=false", "--tag", image, "--file", join(context, "Dockerfile"), context], { timeout: 300_000 });
  return image;
}

async function createAgentNetwork(cleanup: QualificationCleanup) {
  const name = `ribbonfish-qualification-${randomUUID().slice(0, 12)}`;
  cleanup.defer(`remove network ${name}`, () => {
    removeQualificationDockerResource("network", name);
  });
  run("docker", ["network", "create", "--internal", "--driver", "bridge", name]);
  const gateway = run("docker", ["network", "inspect", name, "--format", "{{(index .IPAM.Config 0).Gateway}}"]).stdout.trim();
  if (!isIPv4(gateway)) throw new Error("qualification_network_gateway_ipv4_missing");
  const networkDetails = run("docker", ["network", "inspect", name, "--format", "{{.Driver}} {{.Internal}}"]).stdout.trim();
  assert.equal(networkDetails, "bridge true", "qualification proxy must use a dedicated internal bridge");
  return { name, gateway };
}

async function writeEphemeralKey(path: string) {
  const identity = createCaptureNodeIdentity(`qualification-${randomUUID().slice(0, 8)}`);
  const privateKeyPEM = identity.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  await writeFile(path, privateKeyPEM, { mode: 0o600, flag: "wx" });
  return { identity, privateKeyPEM };
}

function prepareAgentKeyForContainer(image: string, keyPath: string, cleanup: QualificationCleanup) {
  const path = "/run/secrets/capture-node.key";
  const helperName = agentContainerName("key-owner");
  cleanup.defer(`remove key ownership helper ${helperName}`, () => {
    removeQualificationDockerResource("container", helperName);
  });
  const setup = run("docker", ["run", "--rm", "--name", helperName, "--network", "none", "--read-only", "--user", "0:0",
    "--mount", `type=bind,src=${keyPath},dst=${path}`, "--entrypoint", "node", image, "-e",
    `const fs = require("node:fs"); fs.chownSync(${JSON.stringify(path)}, 1000, 1000); ` +
    `const stat = fs.statSync(${JSON.stringify(path)}); ` +
    `process.stdout.write(stat.uid + ":" + stat.gid + ":" + (stat.mode & 0o777).toString(8));`], { timeout: 15_000 });
  assert.equal(setup.stdout.trim(), "1000:1000:600", "the ephemeral 0600 key must be readable only by the nonroot Archerfish uid");
}

function startAgent(image: string, network: string, options: {
  name: string; keyPath: string; nodeID: string; proxyPort: number; hostGateway: string; allowedHosts?: string;
}) {
  const seccompPath = SECcomp_PROFILE;
  const args = ["run", "--detach", "--name", options.name, "--init", "--network", network,
    `--add-host=host.docker.internal:${options.hostGateway}`, "--read-only", "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges:true", "--security-opt", `seccomp=${seccompPath}`,
    "--memory", "2g", "--cpus", "2", "--pids-limit", "128",
    "--tmpfs", "/tmp:rw,nosuid,size=128m", "--tmpfs", "/dev/shm:rw,nosuid,nodev,size=256m",
    "--env", "HOME=/tmp/archerfish-home", "--env", "CAPTURE_NODE_ENABLED=true",
    "--env", "NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/ribbonfish-qualification-ca.crt",
    "--env", `CAPTURE_NODE_ID=${options.nodeID}`, "--env", `RIBBONFISH_API_BASE_URL=https://${CONTROL_HOST}`,
    "--env", "CAPTURE_NODE_PRIVATE_KEY_FILE=/run/secrets/capture-node.key",
    "--env", `CAPTURE_NODE_EGRESS_PROXY=http://host.docker.internal:${options.proxyPort}`,
    "--env", `CAPTURE_NODE_ALLOWED_HOSTS=${options.allowedHosts ?? `${CONTROL_HOST},${CAPTURE_HOST}`}`,
    "--env", "CAPTURE_NODE_POLL_INTERVAL_MS=1000", "--mount", `type=bind,src=${options.keyPath},dst=/run/secrets/capture-node.key,readonly`,
    "--entrypoint", "/usr/local/bin/archerfish-qualification-entrypoint", image];
  const result = run("docker", args);
  const id = result.stdout.trim();
  assert.match(id, /^[0-9a-f]{12,64}$/);
  return id;
}

function dockerLogs(container: string) {
  const result = run("docker", ["logs", "--tail", "200", container], { timeout: 10_000, allowFailure: true });
  return `${result.stdout}\n${result.stderr}`.slice(-40_000);
}

function agentDiagnostics(container: string, secret: string) {
  let state = "container state unavailable";
  try {
    const status = run("docker", ["inspect", "--format={{.State.Status}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}} error={{.State.Error}} finished={{.State.FinishedAt}}", container],
      { timeout: 5_000, allowFailure: true });
    state = status.stdout.trim() || status.stderr.trim() || state;
  } catch {
    // Preserve the original wait failure if the daemon cannot return state.
  }
  let output = "container logs unavailable";
  try {
    const logs = run("docker", ["logs", "--tail", "200", container], { timeout: 8_000, allowFailure: true });
    output = `${logs.stdout}\n${logs.stderr}`.trim() || "[no container output]";
  } catch (error) {
    output = `docker logs failed: ${error instanceof Error ? error.message : String(error)}`;
  }
  const safeOutput = redactQualificationSecret(output, secret).slice(-12_000);
  return `container=${container} state=${state}\n${safeOutput}`;
}

function workerAgentDiagnostics(
  harness: LocalWorkerHarness,
  container: string,
  secret: string,
  proxy: ReturnType<typeof createFixtureProxy>,
  origin: ReturnType<typeof createFixtureOrigin>,
  jobID?: string,
) {
  const workerState = jobID ? [
    `job_state=${JSON.stringify(harness.query<{ status: string; execution_generation: number; retry_after_at: number | null;
      queue_dispatch_attempts: number; queue_dispatch_after_at: number | null; queue_dispatch_lease_until: number | null }>(
      "SELECT status, execution_generation, retry_after_at, queue_dispatch_attempts, queue_dispatch_after_at, " +
      "queue_dispatch_lease_until FROM capture_jobs WHERE job_id = ?", jobID))}`,
    `lease_state=${JSON.stringify(harness.query<{ generation: number; status: string; lease_until: number }>(
      "SELECT generation, status, lease_until FROM capture_node_job_leases WHERE job_id = ?", jobID))}`,
    `slot_state=${JSON.stringify(harness.query<{ owner_type: string | null; owner_id: string | null;
      generation: number; lease_until: number | null }>(
      "SELECT owner_type, owner_id, generation, lease_until FROM capture_execution_slot WHERE singleton = 1"))}`,
    `node_state=${JSON.stringify(harness.query<{ status: string; available: number; active_job_id: string | null;
      last_heartbeat_at: number | null }>("SELECT status, available, active_job_id, last_heartbeat_at " +
      "FROM capture_nodes WHERE node_id = ?", harness.query<{ node_id: string }>(
        "SELECT capture_node_id AS node_id FROM capture_targets WHERE capture_id = (SELECT capture_id FROM capture_jobs WHERE job_id = ?)",
        jobID)[0]?.node_id ?? ""))}`,
  ].join("\n") : "";
  const workerLogs = redactQualificationSecret(harness.logs.join(""), secret).slice(-8_000);
  return [agentDiagnostics(container, secret), `proxy_destinations=${proxy.connects.join(",")}`,
    `proxy_connect_failures=${proxy.connectFailures.join(",")}`, `synthetic_origin_secure_connections=${origin.secureConnections}`,
    `synthetic_origin_tls_errors=${origin.tlsErrors.join(",")}`, `synthetic_origin_page_requests=${origin.pageRequests}`,
    workerState, `wrangler_logs:\n${workerLogs}`]
    .filter(Boolean).join("\n");
}

function stopAgent(container: string, secret: string) {
  const processes = run("docker", ["top", container], { timeout: 5_000, allowFailure: true });
  let stopResult = { status: 1, stdout: "", stderr: "" };
  let stopFailure = "";
  try {
    stopResult = run("docker", ["stop", "--time", "10", container], { timeout: 15_000, allowFailure: true });
  } catch (error) {
    stopFailure = error instanceof Error ? error.message : String(error);
  }
  const rawLogs = dockerLogs(container);
  const logs = redactQualificationSecret(rawLogs, secret);
  const secretLeaked = logs !== rawLogs;
  const state = run("docker", ["inspect", "--format={{.State.Status}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}} error={{.State.Error}} finished={{.State.FinishedAt}}", container],
    { timeout: 5_000, allowFailure: true });
  const status = run("docker", ["inspect", "--format={{.State.ExitCode}}", container], { timeout: 5_000, allowFailure: true });
  removeQualificationDockerResource("container", container);
  assert.equal(status.stdout.trim(), "0", `SIGTERM should shut down the Archerfish main loop cleanly; ` +
    `state=${state.stdout.trim()} stop_status=${stopResult.status} stop_failure=${stopFailure} ` +
    `processes=${processes.stdout.trim()}\nlogs: ${logs}`);
  assert.equal(secretLeaked, false, "ephemeral private key material must never appear in agent logs");
  return logs;
}

function deferContainerCleanup(cleanup: QualificationCleanup, name: string) {
  cleanup.defer(`remove Archerfish container ${name}`, () => {
    removeQualificationDockerResource("container", name);
  });
}

function removeQualificationDockerResource(kind: "container" | "image" | "network", name: string) {
  const commands = {
    container: {
      remove: ["container", "rm", "--force", name],
      list: ["container", "ls", "--all", "--filter", `name=^/${name}$`, "--format", "{{.Names}}"],
    },
    image: {
      remove: ["image", "rm", "--force", name],
      list: ["image", "ls", "--filter", `reference=${name}`, "--format", "{{.Repository}}:{{.Tag}}"],
    },
    network: {
      remove: ["network", "rm", name],
      list: ["network", "ls", "--filter", `name=^${name}$`, "--format", "{{.Name}}"],
    },
  }[kind];
  const removal = run("docker", commands.remove, { timeout: 10_000, allowFailure: true });
  const remaining = run("docker", commands.list, { timeout: 5_000 }).stdout.split(/\r?\n/)
    .map((entry) => entry.trim()).filter(Boolean);
  assertQualificationDockerResourceRemoved(kind, name, removal.status, remaining);
}

function agentContainerName(kind: string) {
  return `ribbonfish-${kind}-${randomUUID().slice(0, 12)}`;
}

async function waitFor(
  predicate: () => Promise<boolean> | boolean,
  message: string,
  timeoutMs = 120_000,
  options: { diagnostics?: () => string } = {},
) {
  const deadline = Date.now() + timeoutMs;
  let lastError = "";
  while (Date.now() < deadline) {
    try { if (await predicate()) return; }
    catch (error) { lastError = error instanceof Error ? error.message : String(error); }
    await delay(200);
  }
  const diagnostics = qualificationWaitDiagnostics(options.diagnostics);
  throw new Error(`${message}${lastError ? `: ${lastError}` : ""}${diagnostics ? `\n${diagnostics}` : ""}`);
}

function qualificationWaitDiagnostics(diagnostics: (() => string) | undefined) {
  if (!diagnostics) return "";
  try { return diagnostics(); }
  catch (error) { return `qualification diagnostics failed: ${error instanceof Error ? error.message : String(error)}`; }
}

function baseTestImage() {
  const value = process.env.ARCHERFISH_TEST_IMAGE ?? "cyanautomation/archerfish:ci-amd64";
  if (!/^[a-zA-Z0-9._:/-]+$/.test(value)) throw new Error("qualification image name is invalid");
  return value;
}

function startWorkerProxy(harness: LocalWorkerHarness, originPort: number, connectHost: string) {
  const fixture = createFixtureProxy({ [CONTROL_HOST]: Number(harness.baseURL.port), [CAPTURE_HOST]: originPort }, connectHost);
  return fixture;
}

test("real Archerfish main/client/Chromium runs against an independently verified fault-injecting control-plane emulator", async (t) => {
  const cleanup = createQualificationCleanup(t);
  const root = await mkdtemp(join(tmpdir(), "ribbonfish-archerfish-emulator-"));
  cleanup.defer("remove emulator fixture directory", () => rm(root, { recursive: true, force: true }));
  const network = await createAgentNetwork(cleanup);
  const hostGateway = network.gateway;
  const certificate = await makeQualificationCertificate(root);
  const baseImage = baseTestImage();
  const ca = await readFile(certificate.caCert);
  const image = await buildTrustedTestImage(root, baseImage, ca, cleanup);
  const emulator = new IndependentControlPlaneEmulator(await readFile(certificate.leafKey), await readFile(certificate.leafCert));
  cleanup.defer("close control-plane emulator", () => closeQualificationServer(emulator.server));
  const origin = createFixtureOrigin(certificate);
  cleanup.defer("close synthetic HTTPS origin", () => closeQualificationServer(origin.server));
  const emulatorPort = await listen(emulator.server, "127.0.0.1");
  const originPort = await listen(origin.server, "127.0.0.1");
  const proxy = createFixtureProxy({ [CONTROL_HOST]: emulatorPort, [CAPTURE_HOST]: originPort }, "127.0.0.1");
  cleanup.defer("close restricted egress proxy", () => closeQualificationServer(proxy.server));
  const proxyPort = await listen(proxy.server, hostGateway);
  const nodeID = `qualification-${randomUUID().slice(0, 8)}`;
  const keyPath = join(root, "ephemeral-node-key.pem");
  const identity = createCaptureNodeIdentity(nodeID);
  const privateKeyPEM = identity.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  await writeFile(keyPath, privateKeyPEM,
    { mode: 0o600, flag: "wx" });
  prepareAgentKeyForContainer(image, keyPath, cleanup);
  const containerName = agentContainerName("agent");
  deferContainerCleanup(cleanup, containerName);
  const container = startAgent(image, network.name, { name: containerName, keyPath, nodeID, proxyPort, hostGateway });

  const diagnostics = () => `${agentDiagnostics(container, privateKeyPEM)}\n` +
    `proxy_destinations=${proxy.connects.join(",")}\nproxy_connect_failures=${proxy.connectFailures.join(",")}\n` +
    `synthetic_origin_secure_connections=${origin.secureConnections}\n` +
    `synthetic_origin_tls_errors=${origin.tlsErrors.join(",")}\nsynthetic_origin_page_requests=${origin.pageRequests}`;
  await waitFor(() => emulator.pendingEnrollments > 0, "Archerfish did not create a pending enrollment", 30_000, { diagnostics });
  const emulatorProbe = new CaptureNodeSimulator(`https://127.0.0.1:${emulatorPort}`, identity, { ca });
  assert.equal((await emulatorProbe.enroll()).status, 202, "same-key enrollment retry remains idempotently pending");
  const secondIdentity = createCaptureNodeIdentity(`qualification-other-${randomUUID().slice(0, 6)}`);
  assert.equal((await new CaptureNodeSimulator(`https://127.0.0.1:${emulatorPort}`, secondIdentity, { ca }).enroll()).status, 409,
    "a different identity cannot replace the emulator's enrolled key");
  emulator.approve();
  await waitFor(() => emulator.completedReplay && emulator.timeoutFailed && emulator.unauthorizedFailed,
    "Archerfish did not complete emulator faults, expired-lease fencing, replay, timeout, and egress rejection", 90_000,
    { diagnostics: () => `${diagnostics()}\nemulator_requests=${JSON.stringify(emulator.requests)}\n` +
      `emulator_faults_drained=${emulator.transientFaultsDrained}\n` +
      `emulator_binding_mismatches=${emulator.bindingMismatches.join(",")}` });
  await waitFor(() => emulator.emptyClaimCount >= 2 && emulator.inFlightRequests === 0,
    "Archerfish did not return to an acknowledged idle poll boundary before shutdown", 10_000,
    { diagnostics: () => `${diagnostics()}\nemulator_empty_claims=${emulator.emptyClaimCount}\n` +
      `emulator_in_flight_requests=${emulator.inFlightRequests}` });

  assert.equal(emulator.violations.length, 0, `independent signature verifier rejected no valid agent requests: ${emulator.violations.join(",")}`);
  assert.equal(emulator.expiredRejected, true, "an expired first lease was rejected by the emulator");
  assert.equal(emulator.transientFaultsDrained, true, "each injected transient fault reached the real client");
  assert.equal(emulator.replayCount, 2, "lost completion acknowledgement caused exactly one duplicate upload");
  assert.equal(emulator.uploadedDigests[0], emulator.uploadedDigests[1], "replayed upload bytes have the same digest");
  assert.ok(emulator.requests.some((request) => request.startsWith("POST /v1/capture-nodes/heartbeat")));
  assert.ok(emulator.requests.some((request) => request.startsWith("POST /v1/capture-nodes/jobs/claim")));
  assert.ok(emulator.requests.some((request) => request.includes("/complete/")));
  assert.equal(origin.pageRequests >= 3, true, "the actual Chromium process loaded the synthetic HTTPS origin");
  assert.equal(proxy.connects.includes("unknown"), false, "the injected strict proxy never dialed an unknown public destination");
  assert.ok(proxy.connects.every((host) => host === CONTROL_HOST || host === CAPTURE_HOST));
  const logs = stopAgent(container, privateKeyPEM);
  assert.match(logs, /"status":503/, "the emulator's transient 5xx response reached the actual client");
  assert.match(logs, /"status":429/, "the emulator's rate limit reached the actual client");
  assert.match(logs, /"event":"capture_node_job_failed"/, "selector timeout and denied egress were reported by the real entry point");
  const heartbeatCount = emulator.requests.filter((request) => request.startsWith("POST /v1/capture-nodes/heartbeat")).length;
  const restartName = agentContainerName("agent-restart");
  deferContainerCleanup(cleanup, restartName);
  const restartContainer = startAgent(image, network.name, { name: restartName,
    keyPath, nodeID, proxyPort, hostGateway });
  await waitFor(() => emulator.requests.filter((request) => request.startsWith("POST /v1/capture-nodes/heartbeat")).length > heartbeatCount,
    "restarted agent did not resume its approved heartbeat", 30_000, { diagnostics: () => agentDiagnostics(restartContainer, privateKeyPEM) });
  const restartLogs = stopAgent(restartContainer, privateKeyPEM);
  assert.equal(restartLogs.includes("capture_node_enrollment_rejected"), false);
  assert.equal(emulator.replayCount, 2, "agent restart must not duplicate the completed replay publication");
});

test("real Ribbonfish Worker and sandboxed Archerfish complete, fail, recover, replay, and clean up locally", async (t) => {
  const cleanup = createQualificationCleanup(t);
  const network = await createAgentNetwork(cleanup);
  const hostGateway = network.gateway;
  const harness = await LocalWorkerHarness.start({ captureAllowedHosts: CAPTURE_HOST });
  cleanup.defer("stop disposable Worker and clean its D1/R2 state", () => harness.close());
  assert.equal(harness.listenHost, "127.0.0.1", "the real disposable Worker is not exposed on host interfaces");
  await writeLocalAsset(harness, "admin/capture-pending.png", PNG_PLACEHOLDER_319_BY_240);
  const baseImage = baseTestImage();
  const image = await buildTrustedTestImage(harness.root, baseImage, harness.ca, cleanup);
  const origin = createFixtureOrigin(harness.certificate);
  cleanup.defer("close synthetic HTTPS origin", () => closeQualificationServer(origin.server));
  const originPort = await listen(origin.server, "127.0.0.1");
  const proxy = startWorkerProxy(harness, originPort, "127.0.0.1");
  cleanup.defer("close restricted egress proxy", () => closeQualificationServer(proxy.server));
  const proxyPort = await listen(proxy.server, hostGateway);
  const keyPath = join(harness.root, "ephemeral-e2e-node-key.pem");
  const { identity, privateKeyPEM } = await writeEphemeralKey(keyPath);
  const nodeID = identity.nodeID;
  prepareAgentKeyForContainer(image, keyPath, cleanup);
  const containerName = agentContainerName("e2e-agent");
  deferContainerCleanup(cleanup, containerName);
  const container = startAgent(image, network.name, { name: containerName, keyPath, nodeID, proxyPort, hostGateway });

  await waitFor(async () => {
    const response = await harness.request("/admin/api/capture-nodes/enrollment-requests");
    return response.status === 200 && response.json<Array<{ node_id: string }>>().some((node) => node.node_id === nodeID);
  }, "real agent enrollment did not reach the actual Ribbonfish control plane", 30_000,
  { diagnostics: () => workerAgentDiagnostics(harness, container, privateKeyPEM, proxy, origin) });
  const pendingResponse = await harness.request("/admin/api/capture-nodes/enrollment-requests");
  const pending = pendingResponse.json<Array<{ request_id: string; node_id: string }>>().find((entry) => entry.node_id === nodeID);
  assert.ok(pending);
  const approval = await harness.request(`/admin/api/capture-nodes/enrollment-requests/${pending.request_id}/approve`, {
    method: "POST", body: "{}", contentType: "application/json",
  });
  assert.equal(approval.status, 200, approval.text());
  await waitFor(() => harness.query<{ available: number }>(
    "SELECT available FROM capture_nodes WHERE node_id = ?", nodeID).some((row) => row.available === 1),
  "real Archerfish did not heartbeat after approval", 30_000,
  { diagnostics: () => workerAgentDiagnostics(harness, container, privateKeyPEM, proxy, origin) });

  const siteResponse = await harness.request("/admin/api/capture-sites", {
    method: "POST", body: JSON.stringify({ url: `https://${CAPTURE_HOST}/fixture`, viewport: { width: 320, height: 240 } }),
    contentType: "application/json",
  });
  assert.equal(siteResponse.status, 201, siteResponse.text());
  const captureID = siteResponse.json<{ capture_id: string }>().capture_id;
  const provider = await harness.request(`/admin/api/captures/${captureID}/provider`, {
    method: "PATCH", body: JSON.stringify({ provider: "capture_node", node_id: nodeID }), contentType: "application/json",
  });
  assert.equal(provider.status, 200, provider.text());

  const normalRun = await harness.request(`/admin/api/captures/${captureID}/run`, {
    method: "POST", body: "{}", contentType: "application/json",
  });
  assert.equal(normalRun.status, 202, normalRun.text());
  const normalJobID = normalRun.json<{ job_id: string }>().job_id;
  await waitFor(() => harness.query<{ status: string }>("SELECT status FROM capture_jobs WHERE job_id = ?", normalJobID)
    .some((job) => job.status === "succeeded"), "real Archerfish did not publish the normal capture", 90_000,
  { diagnostics: () => workerAgentDiagnostics(harness, container, privateKeyPEM, proxy, origin, normalJobID) });
  const normal = harness.query<{ sha256: string; history_sha256: string; size: number; browser_ms: number; provider_ms: number; generation: number }>(
    "SELECT t.current_sha256 AS sha256, h.sha256 AS history_sha256, t.current_size AS size, h.browser_ms, " +
    "h.provider_elapsed_ms AS provider_ms, j.execution_generation AS generation FROM capture_targets t " +
    "JOIN capture_history h ON h.capture_id = t.capture_id JOIN capture_jobs j ON j.job_id = h.job_id " +
    "WHERE h.job_id = ?", normalJobID)[0];
  assert.ok(normal);
  assert.equal(normal.sha256, normal.history_sha256);
  assert.ok(normal.size > 45);
  assert.equal(normal.browser_ms, 0);
  assert.ok(normal.provider_ms >= 0);
  const renderedAsset = await readLocalAsset(harness, `assets/${normal.sha256}`);
  assert.equal(createHash("sha256").update(renderedAsset).digest("hex"), normal.sha256);
  assert.equal((await new CaptureNodeSimulator(
    harness.baseURL,
    { nodeID, publicKey: harness.query<{ public_key: string }>("SELECT public_key FROM capture_nodes WHERE node_id = ?", nodeID)[0]!.public_key,
      privateKey: identity.privateKey }, { ca: harness.ca,
      timeoutMs: 10_000 }).complete(normalJobID, normal.generation, normal.provider_ms, renderedAsset)).status, 409,
  "a signed replay through the real Worker cannot republish a completed job");

  origin.failNext();
  const failedRun = await harness.request(`/admin/api/captures/${captureID}/run`, {
    method: "POST", body: "{}", contentType: "application/json",
  });
  assert.equal(failedRun.status, 202, failedRun.text());
  const failedJobID = failedRun.json<{ job_id: string }>().job_id;
  await waitFor(() => harness.query<{ status: string; lease_status: string }>(
    "SELECT j.status, l.status AS lease_status FROM capture_jobs j JOIN capture_node_job_leases l ON l.job_id = j.job_id WHERE j.job_id = ?",
    failedJobID).some((job) => job.status === "queued" && job.lease_status === "failed"),
  "real Archerfish failure did not reach durable Worker failure/retry state", 60_000,
  { diagnostics: () => workerAgentDiagnostics(harness, container, privateKeyPEM, proxy, origin, failedJobID) });
  assert.equal(harness.query<{ current_sha256: string }>(
    "SELECT current_sha256 FROM capture_targets WHERE capture_id = ?", captureID)[0]?.current_sha256, normal.sha256,
  "a failed capture must keep the last good object");

  await waitFor(() => harness.query<{ available: number; active_job_id: string | null }>(
    "SELECT available, active_job_id FROM capture_nodes WHERE node_id = ?", nodeID)
    .some((node) => node.available === 1 && node.active_job_id === null),
  "real Archerfish did not return to an available state after the failed capture", 20_000,
  { diagnostics: () => workerAgentDiagnostics(harness, container, privateKeyPEM, proxy, origin, failedJobID) });

  writeLocalDatabase(harness, "UPDATE capture_jobs SET retry_after_at = 0 WHERE job_id = ?", failedJobID);
  const recovery = await harness.request("/__scheduled?cron=*+*+*+*+*", { method: "GET" });
  assert.equal(recovery.status, 200);
  await waitFor(() => harness.query<{ status: string }>("SELECT status FROM capture_jobs WHERE job_id = ?", failedJobID)
    .some((job) => job.status === "succeeded"), "real agent did not recover the retried durable job", 90_000,
  { diagnostics: () => workerAgentDiagnostics(harness, container, privateKeyPEM, proxy, origin, failedJobID) });
  const recovered = harness.query<{ generation: number; history_count: number; sha256: string; slot_owner: string | null }>(
    "SELECT j.execution_generation AS generation, (SELECT COUNT(*) FROM capture_history h WHERE h.capture_id = t.capture_id) AS history_count, " +
    "t.current_sha256 AS sha256, s.owner_id AS slot_owner FROM capture_jobs j JOIN capture_targets t ON t.capture_id = j.capture_id " +
    "JOIN capture_execution_slot s ON s.singleton = 1 WHERE j.job_id = ?", failedJobID)[0];
  assert.ok(recovered);
  assert.ok(recovered.generation > normal.generation);
  assert.ok(recovered.history_count >= 2);
  assert.equal(recovered.slot_owner, null);
  assert.equal((await readLocalAsset(harness, `assets/${recovered.sha256}`)).byteLength > 45, true);
  const lastHeartbeat = harness.query<{ last_heartbeat_at: number | null }>(
    "SELECT last_heartbeat_at FROM capture_nodes WHERE node_id = ?", nodeID)[0]?.last_heartbeat_at;
  assert.ok(lastHeartbeat !== undefined && lastHeartbeat !== null);
  await waitFor(() => harness.query<{ last_heartbeat_at: number | null; available: number; active_job_id: string | null }>(
    "SELECT last_heartbeat_at, available, active_job_id FROM capture_nodes WHERE node_id = ?", nodeID)
    .some((node) => node.last_heartbeat_at !== null && node.last_heartbeat_at > lastHeartbeat &&
      node.available === 1 && node.active_job_id === null),
  "real Archerfish did not return to idle after the successful recovery before shutdown", 20_000,
  { diagnostics: () => workerAgentDiagnostics(harness, container, privateKeyPEM, proxy, origin, failedJobID) });
  assert.ok(proxy.connects.includes(CONTROL_HOST));
  assert.ok(proxy.connects.includes(CAPTURE_HOST));
  assert.equal(proxy.connects.includes("unknown"), false);

  const logs = stopAgent(container, privateKeyPEM);
  assert.ok(harness.query<{ status: string }>("SELECT status FROM capture_jobs WHERE job_id = ?", normalJobID).length > 0);
});

import { createHash, createPrivateKey, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { request as httpsRequest, type RequestOptions } from "node:https";
import { resolve } from "node:path";

interface CaptureNodeSimulatorIdentity {
  nodeID: string;
  publicKey: string;
  privateKey: KeyObject;
}

interface SignedCaptureNodeRequest {
  bodyDigest: string;
  headers: Record<string, string>;
}

export interface CaptureNodeSimulatorResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
  text(): string;
  json<T = unknown>(): T;
}

export function collectCaptureNodeResponse(incoming: IncomingMessage, maxBytes: number, errorCode: string) {
  return new Promise<CaptureNodeSimulatorResponse>((resolveResponse, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    incoming.on("data", (part: Buffer | string) => {
      const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part);
      total += chunk.byteLength;
      if (total > maxBytes) {
        incoming.destroy(new Error(errorCode));
        return;
      }
      chunks.push(chunk);
    });
    incoming.on("end", () => {
      const responseBody = Buffer.concat(chunks);
      resolveResponse({
        status: incoming.statusCode ?? 0,
        headers: incoming.headers,
        body: responseBody,
        text() { return responseBody.toString("utf8"); },
        json<T = unknown>() { return JSON.parse(responseBody.toString("utf8")) as T; },
      });
    });
    incoming.on("error", reject);
  });
}

export function createCaptureNodeIdentity(nodeID: string): CaptureNodeSimulatorIdentity {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(nodeID)) throw new Error("capture_node_simulator_id_invalid");
  const pair = generateKeyPairSync("ed25519");
  const encoded = pair.publicKey.export({ format: "der", type: "spki" });
  const publicKey = encoded.subarray(-32).toString("base64url");
  return { nodeID, publicKey, privateKey: pair.privateKey };
}

export function signCaptureNodeRequest(input: {
  identity: CaptureNodeSimulatorIdentity;
  method: string;
  target: string;
  body: Uint8Array;
  timestamp?: string;
  nonce?: string;
}): SignedCaptureNodeRequest {
  if (!input.target.startsWith("/") || input.target.includes("#") || input.target.startsWith("//")) {
    throw new Error("capture_node_simulator_target_invalid");
  }
  const timestamp = input.timestamp ?? String(Date.now());
  const nonce = input.nonce ?? randomBytes(24).toString("base64url");
  if (!/^\d{13}$/.test(timestamp) || !/^[A-Za-z0-9_-]{22,64}$/.test(nonce)) {
    throw new Error("capture_node_simulator_proof_invalid");
  }
  const bodyDigest = createHash("sha256").update(input.body).digest("hex");
  const payload = ["ribbonfish-capture-node-v1", input.method.toUpperCase(), input.target, input.identity.nodeID,
    timestamp, nonce, bodyDigest].join("\n");
  const signature = sign(null, Buffer.from(payload), input.identity.privateKey).toString("base64url");
  return {
    bodyDigest,
    headers: {
      "Content-Length": String(input.body.byteLength),
      "X-Ribbonfish-Node-ID": input.identity.nodeID,
      "X-Ribbonfish-Timestamp": timestamp,
      "X-Ribbonfish-Nonce": nonce,
      "X-Ribbonfish-Signature": signature,
    },
  };
}

export class CaptureNodeSimulator {
  private readonly baseURL: URL;
  private readonly identity: CaptureNodeSimulatorIdentity;
  private readonly ca?: Buffer;
  private readonly timeoutMs: number;

  constructor(baseURL: string | URL, identity: CaptureNodeSimulatorIdentity, options: { ca?: Buffer; timeoutMs?: number } = {}) {
    const parsed = new URL(baseURL);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== "/") {
      throw new Error("capture_node_simulator_https_url_required");
    }
    this.baseURL = parsed;
    this.identity = identity;
    this.ca = options.ca;
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  async request(path: string, body: Uint8Array = new Uint8Array(), contentType: string | null = "application/json"):
  Promise<CaptureNodeSimulatorResponse> {
    const url = new URL(path, this.baseURL);
    if (url.origin !== this.baseURL.origin || url.search || url.hash || !path.startsWith("/")) {
      throw new Error("capture_node_simulator_target_invalid");
    }
    const signed = signCaptureNodeRequest({ identity: this.identity, method: "POST", target: url.pathname, body });
    return await this.sendSigned(url.pathname, body, signed, contentType);
  }

  async sendSigned(path: string, body: Uint8Array, signed: SignedCaptureNodeRequest, contentType: string | null = "application/json"):
  Promise<CaptureNodeSimulatorResponse> {
    const url = new URL(path, this.baseURL);
    if (url.origin !== this.baseURL.origin || url.search || url.hash || !path.startsWith("/") || url.pathname !== path) {
      throw new Error("capture_node_simulator_target_invalid");
    }
    const headers: Record<string, string> = { ...signed.headers, Accept: "application/json" };
    if (contentType) headers["Content-Type"] = contentType;
    const requestOptions: RequestOptions = {
      method: "POST",
      headers,
      timeout: this.timeoutMs,
      rejectUnauthorized: true,
      ...(this.ca ? { ca: this.ca } : {}),
    };
    return await new Promise((resolveResponse, reject) => {
      const outgoing = httpsRequest(url, requestOptions, (incoming) => {
        void collectCaptureNodeResponse(incoming, 64 * 1024, "capture_node_simulator_response_too_large")
          .then(resolveResponse, reject);
      });
      outgoing.on("timeout", () => outgoing.destroy(new Error("capture_node_simulator_request_timeout")));
      outgoing.on("error", reject);
      if (body.byteLength) outgoing.write(Buffer.from(body));
      outgoing.end();
    });
  }

  async enroll(softwareVersion = "qualification") {
    return await this.json("/v1/capture-nodes/enrollment-requests", {
      protocol_version: "v1", node_id: this.identity.nodeID, public_key: this.identity.publicKey,
      software_version: softwareVersion,
    });
  }

  async heartbeat(available: boolean, activeJobID: string | null = null) {
    return await this.json("/v1/capture-nodes/heartbeat", {
      protocol_version: "v1", software_version: "qualification", available, active_job_id: activeJobID,
    });
  }

  async claim() {
    return await this.json("/v1/capture-nodes/jobs/claim", null);
  }

  async complete(jobID: string, generation: number, elapsedMs: number, png: Uint8Array) {
    return await this.request(`/v1/capture-nodes/jobs/${encodeURIComponent(jobID)}/complete/${generation}/${elapsedMs}`, png, "image/png");
  }

  async fail(jobID: string, generation: number, code: string) {
    return await this.json(`/v1/capture-nodes/jobs/${encodeURIComponent(jobID)}/failure`, {
      protocol_version: "v1", generation, code,
    });
  }

  private async json(path: string, value: unknown) {
    const body = value === null ? new Uint8Array() : new TextEncoder().encode(JSON.stringify(value));
    return await this.request(path, body, value === null ? null : "application/json");
  }
}

function parseOptions(args: string[]): Map<string, string> {
  const result = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index];
    const value = args[index + 1];
    if (!key?.startsWith("--") || !value || result.has(key.slice(2))) throw new Error("capture_node_simulator_arguments_invalid");
    result.set(key.slice(2), value);
  }
  return result;
}

function localHTTPSURL(value: string): URL {
  const url = new URL(value);
  if (url.protocol !== "https:" || !(url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]" || url.hostname.endsWith(".test"))) {
    throw new Error("capture_node_simulator_requires_local_test_https");
  }
  return url;
}

function printUsage() {
  process.stdout.write("Usage: capture-node-simulator.ts generate --node-id ID --key-file PATH\n" +
    "       capture-node-simulator.ts enroll|heartbeat|claim --base-url HTTPS_URL --node-id ID --key-file PATH --public-key BASE64URL [--ca PATH]\n");
}

async function generateIdentity(nodeID: string, keyPath: string) {
  const identity = createCaptureNodeIdentity(nodeID);
  const absolutePath = resolve(keyPath);
  await writeFile(absolutePath, identity.privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600, flag: "wx" });
  process.stdout.write(JSON.stringify({ node_id: nodeID, public_key: identity.publicKey, private_key_file: absolutePath }) + "\n");
}

async function runRequestOperation(operation: string, options: Map<string, string>, nodeID: string, keyPath: string) {
  const publicKey = options.get("public-key") ?? "";
  const baseURL = options.get("base-url") ?? "";
  if (!publicKey || !baseURL || !["enroll", "heartbeat", "claim"].includes(operation)) {
    throw new Error("capture_node_simulator_arguments_invalid");
  }
  if (!/^[A-Za-z0-9_-]{43}$/.test(publicKey)) throw new Error("capture_node_simulator_public_key_invalid");
  const privateKey = createPrivateKey(await readFile(resolve(keyPath)));
  const identity: CaptureNodeSimulatorIdentity = { nodeID, publicKey, privateKey };
  const caPath = options.get("ca");
  const simulator = new CaptureNodeSimulator(localHTTPSURL(baseURL), identity, caPath ? { ca: await readFile(resolve(caPath)) } : {});
  const response = operation === "enroll" ? await simulator.enroll() :
    operation === "heartbeat" ? await simulator.heartbeat(true) : await simulator.claim();
  process.stdout.write(JSON.stringify({ status: response.status, body: response.json() }) + "\n");
  if (response.status < 200 || response.status >= 300) process.exitCode = 1;
}

async function runCLI(args: string[]) {
  const [operation, ...rest] = args;
  if (!operation || operation === "help" || operation === "--help") return printUsage();
  const options = parseOptions(rest);
  const nodeID = options.get("node-id") ?? "";
  const keyPath = options.get("key-file") ?? "";
  if (!nodeID || !keyPath) throw new Error("capture_node_simulator_identity_required");
  if (operation === "generate") return await generateIdentity(nodeID, keyPath);
  return await runRequestOperation(operation, options, nodeID, keyPath);
}

if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]) {
  await runCLI(process.argv.slice(2)).catch((error: unknown) => {
    const code = error instanceof Error ? error.message : "capture_node_simulator_failed";
    process.stderr.write(JSON.stringify({ event: code }) + "\n");
    process.exitCode = 1;
  });
}

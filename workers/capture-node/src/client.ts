import { createHash, randomBytes, sign, type KeyObject } from "node:crypto";
import { request as httpsRequest } from "node:https";
import { HttpsProxyAgent } from "https-proxy-agent";
import {
  canonicalCaptureNodeSignaturePayload,
  type AssignedCaptureJob,
  type CaptureNodeFailureCode,
  type CaptureNodeHeartbeatResponse,
} from "../../device-sync/src/capture-node/protocol.ts";
import type { CaptureRenderResult } from "../../device-sync/src/capture-provider.ts";

export class CaptureNodeRemoteError extends Error {
  readonly status: number;
  constructor(status: number) {
    super("capture_node_remote_error");
    this.status = status;
  }
}

export class CaptureNodeClient {
  private readonly agent: HttpsProxyAgent<string>;
  private readonly apiBaseURL: URL;
  private readonly nodeID: string;
  private readonly privateKey: KeyObject;
  private readonly publicKey: string;
  private readonly softwareVersion: string;

  constructor(
    apiBaseURL: URL,
    proxyURL: URL,
    nodeID: string,
    privateKey: KeyObject,
    publicKey: string,
    softwareVersion: string,
  ) {
    this.apiBaseURL = apiBaseURL;
    this.nodeID = nodeID;
    this.privateKey = privateKey;
    this.publicKey = publicKey;
    this.softwareVersion = softwareVersion;
    this.agent = new HttpsProxyAgent(proxyURL);
  }

  async enroll(): Promise<"approved" | "pending" | "rejected"> {
    const response = await this.postJSON("/v1/capture-nodes/enrollment-requests", {
      protocol_version: "v1", node_id: this.nodeID, public_key: this.publicKey, software_version: this.softwareVersion,
    });
    if (response.status !== "approved" && response.status !== "pending" && response.status !== "rejected") {
      throw new Error("capture_node_enrollment_response_invalid");
    }
    return response.status;
  }

  async heartbeat(available: boolean, activeJobID: string | null): Promise<CaptureNodeHeartbeatResponse> {
    return await this.postJSON("/v1/capture-nodes/heartbeat", {
      protocol_version: "v1", software_version: this.softwareVersion, available, active_job_id: activeJobID,
    }) as CaptureNodeHeartbeatResponse;
  }

  async claim(): Promise<AssignedCaptureJob | null> {
    const result = await this.postJSON("/v1/capture-nodes/jobs/claim", null);
    if (result.protocol_version !== "v1" || (result.job !== null && typeof result.job !== "object")) {
      throw new Error("capture_node_claim_response_invalid");
    }
    return result.job as AssignedCaptureJob | null;
  }

  async complete(job: AssignedCaptureJob, rendered: CaptureRenderResult): Promise<void> {
    const result = await this.send(`/v1/capture-nodes/jobs/${encodeURIComponent(job.job_id)}/complete/${job.generation}/${rendered.elapsed_ms}`, rendered.png,
      "image/png");
    if (result.status !== 200) throw new CaptureNodeRemoteError(result.status);
  }

  async fail(job: AssignedCaptureJob, code: CaptureNodeFailureCode): Promise<void> {
    const result = await this.postJSON(`/v1/capture-nodes/jobs/${encodeURIComponent(job.job_id)}/failure`, {
      protocol_version: "v1", generation: job.generation, code,
    });
    if (!result.status) throw new Error("capture_node_failure_response_invalid");
  }

  private async postJSON(path: string, value: unknown): Promise<Record<string, any>> {
    const body = value === null ? new Uint8Array() : new TextEncoder().encode(JSON.stringify(value));
    const result = await this.send(path, body, value === null ? null : "application/json");
    if (result.status < 200 || result.status >= 300) throw new CaptureNodeRemoteError(result.status);
    try { return JSON.parse(result.body.toString("utf8")) as Record<string, any>; }
    catch { throw new Error("capture_node_response_invalid_json"); }
  }

  private async send(path: string, body: Uint8Array, contentType: string | null, additionalHeaders: Record<string, string> = {}) {
    const url = new URL(path, this.apiBaseURL);
    if (url.origin !== this.apiBaseURL.origin || url.protocol !== "https:") throw new Error("capture_node_controller_url_invalid");
    const timestamp = String(Date.now());
    const nonce = randomBytes(24).toString("base64url");
    const digest = createHash("sha256").update(body).digest("hex");
    const payload = canonicalCaptureNodeSignaturePayload({
      method: "POST", target: url.pathname + url.search, nodeID: this.nodeID, timestamp, nonce, bodyDigest: digest,
    });
    const signature = sign(null, Buffer.from(payload), this.privateKey).toString("base64url");
    const headers: Record<string, string> = {
      "Content-Length": String(body.byteLength),
      "X-Ribbonfish-Node-ID": this.nodeID,
      "X-Ribbonfish-Timestamp": timestamp,
      "X-Ribbonfish-Nonce": nonce,
      "X-Ribbonfish-Signature": signature,
      ...additionalHeaders,
    };
    if (contentType) headers["Content-Type"] = contentType;
    return await new Promise<{ status: number; body: Buffer }>((resolve, reject) => {
      const outgoing = httpsRequest(url, { method: "POST", agent: this.agent, headers, timeout: 60_000 }, (incoming) => {
        const chunks: Buffer[] = [];
        let total = 0;
        incoming.on("data", (chunk: Buffer | string) => {
          const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += part.byteLength;
          if (total > 64 * 1024) { incoming.destroy(new Error("capture_node_response_too_large")); return; }
          chunks.push(part);
        });
        incoming.on("end", () => resolve({ status: incoming.statusCode ?? 0, body: Buffer.concat(chunks) }));
        incoming.on("error", reject);
      });
      outgoing.on("timeout", () => outgoing.destroy(new Error("capture_node_request_timeout")));
      outgoing.on("error", reject);
      if (body.byteLength) outgoing.write(Buffer.from(body));
      outgoing.end();
    });
  }
}

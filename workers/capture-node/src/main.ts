import { loadCaptureNodeConfig } from "./config.ts";
import { CaptureNodeClient, CaptureNodeRemoteError } from "./client.ts";
import { CaptureNodeRenderError, renderAssignedCapture } from "./render.ts";
import { nextCaptureNodeRetryAt } from "../../device-sync/src/capture-node/lease.ts";

function delay(milliseconds: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
}

let shutdownRequested = false;
process.once("SIGINT", () => { shutdownRequested = true; });
process.once("SIGTERM", () => { shutdownRequested = true; });

async function main() {
  let config;
  try {
    config = await loadCaptureNodeConfig(process.env);
  } catch (error) {
    const code = error instanceof Error ? error.message : "capture_node_configuration_invalid";
    process.stderr.write(JSON.stringify({ event: code }) + "\n");
    process.exitCode = code === "capture_node_disabled" ? 0 : 1;
    return;
  }
  const client = new CaptureNodeClient(config.apiBaseURL, config.egressProxyURL, config.nodeID,
    config.privateKey, config.publicKey, config.softwareVersion);
  let failures = 0;
  while (!shutdownRequested) {
    try {
      const enrollment = await client.enroll();
      if (enrollment === "rejected") {
        process.stderr.write(JSON.stringify({ event: "capture_node_enrollment_rejected", node_id: config.nodeID }) + "\n");
        return;
      }
      if (enrollment === "pending") {
        await delay(config.pollIntervalMs);
        continue;
      }
      await client.heartbeat(true, null);
      const job = await client.claim();
      if (!job) {
        failures = 0;
        await delay(config.pollIntervalMs);
        continue;
      }
      await client.heartbeat(false, job.job_id);
      try {
        const rendered = await renderAssignedCapture(job, config.allowedHosts, config.egressProxyURL.toString());
        await client.complete(job, rendered);
        failures = 0;
      } catch (error) {
        const failureCode = error instanceof CaptureNodeRenderError ? error.code : "internal_error";
        await client.fail(job, failureCode);
        process.stderr.write(JSON.stringify({ event: "capture_node_job_failed", node_id: config.nodeID,
          job_id: job.job_id, code: failureCode }) + "\n");
      }
    } catch (error) {
      failures += 1;
      const status = error instanceof CaptureNodeRemoteError ? error.status : null;
      process.stderr.write(JSON.stringify({ event: "capture_node_poll_failed", node_id: config.nodeID, status }) + "\n");
      const retryAt = nextCaptureNodeRetryAt(failures, Date.now());
      await delay(Math.max(0, retryAt - Date.now()));
    }
  }
}

if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]) {
  await main().catch(() => {
    process.stderr.write(JSON.stringify({ event: "capture_node_start_failed" }) + "\n");
    process.exitCode = 1;
  });
}

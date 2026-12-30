import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("simulator and Worker paths preserve the versioned OpenAPI v1 route and signed-media contract", async () => {
  const contract = await readFile(new URL("../openapi.capture-node.yaml", import.meta.url), "utf8");
  assert.match(contract, /^openapi:\s*3\.1\.0/m);
  assert.match(contract, /^  version:\s*1\.0\.0/m);
  assert.match(contract, /^x-feature-default:\s*disabled/m);
  for (const path of [
    "/v1/capture-nodes/enrollment-requests",
    "/v1/capture-nodes/heartbeat",
    "/v1/capture-nodes/jobs/claim",
    "/v1/capture-nodes/jobs/{job_id}/complete/{generation}/{elapsed_ms}",
    "/v1/capture-nodes/jobs/{job_id}/failure",
  ]) assert.ok(contract.includes(`  ${path}:`), `versioned contract must retain ${path}`);
  assert.match(contract, /signature covers method, path and query,[\s\S]*?SHA-256 of the exact body bytes/i);
  assert.match(contract, /image\/png:/);
  assert.match(contract, /capabilities: \{ type: array/);
  assert.match(contract, /capture_claim/);
  assert.match(contract, /capture_publish/);
});

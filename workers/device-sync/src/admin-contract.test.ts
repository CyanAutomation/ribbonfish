import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { parse } from "yaml";
import { handleAdminRequest } from "./admin.ts";

const contractURL = new URL("../openapi.management.yaml", import.meta.url);
const pathParameterExamples: Record<string, string> = {
  capture_id: "00000000-0000-4000-8000-000000000000",
  dashboard_id: "00000000-0000-4000-8000-000000000000",
  device_id: "contract-device",
  playlist_id: "contract-playlist",
  request_id: "a".repeat(64),
  revision: "contract-revision",
  sha256: "b".repeat(64),
};

// Snapshot of the route declarations in admin.ts. The runtime probe below also
// checks the method guards that the Worker actually dispatches.
const implementedOperations = [
  ["get", "/admin/api/overview"],
  ["get", "/admin/api/capture-forecast"],
  ["get", "/admin/api/intervals"],
  ["get", "/admin/api/capture-decisions"],
  ["post", "/admin/api/jev/capture-assessment"],
  ["post", "/admin/api/jev/playlist-readiness-assessment"],
  ["get", "/admin/api/enrollment-requests"],
  ["post", "/admin/api/enrollment-requests/{request_id}/approve"],
  ["post", "/admin/api/enrollment-requests/{request_id}/reject"],
  ["post", "/admin/api/enrollment-codes"],
  ["get", "/admin/api/api-dashboards"],
  ["post", "/admin/api/api-dashboards"],
  ["patch", "/admin/api/api-dashboards/{dashboard_id}"],
  ["post", "/admin/api/capture-sites"],
  ["get", "/admin/api/captures/{capture_id}/duration-samples"],
  ["post", "/admin/api/captures/{capture_id}/quality-review"],
  ["post", "/admin/api/captures/{capture_id}/skip-once"],
  ["patch", "/admin/api/captures/{capture_id}/name"],
  ["patch", "/admin/api/captures/{capture_id}/readiness"],
  ["patch", "/admin/api/captures/{capture_id}"],
  ["delete", "/admin/api/captures/{capture_id}"],
  ["post", "/admin/api/captures/{capture_id}/run"],
  ["post", "/admin/api/assets"],
  ["get", "/admin/api/assets/{sha256}"],
  ["post", "/admin/api/playlists"],
  ["get", "/admin/api/playlists/{playlist_id}/{revision}/readiness"],
  ["get", "/admin/api/playlists/{playlist_id}/{revision}"],
  ["delete", "/admin/api/playlists/{playlist_id}"],
  ["put", "/admin/api/active-playlist"],
  ["get", "/admin/api/devices/{device_id}/health-history"],
  ["get", "/admin/api/devices/{device_id}/health"],
  ["post", "/admin/api/devices/{device_id}/rotate"],
  ["patch", "/admin/api/devices/{device_id}"],
  ["delete", "/admin/api/devices/{device_id}"],
].map(([method, path]) => `${method} ${path}`);

function concretePath(path: string) {
  return path.replace(/\{([^}]+)\}/g, (_match, name: string) => {
    const value = pathParameterExamples[name];
    assert.ok(value, `missing safe route probe value for {${name}}`);
    return value;
  });
}

async function loadContract() {
  const specification = parse(await readFile(contractURL, "utf8")) as {
    openapi?: string;
    info?: { description?: string };
    paths?: Record<string, Record<string, unknown>>;
  };
  assert.equal(specification.openapi, "3.1.0");
  assert.ok(specification.paths);
  return specification;
}

type ContractOperation = {
  path: string;
  method: string;
  operation: {
    summary?: string;
    description?: string;
    requestBody?: { content?: Record<string, unknown> };
    responses?: Record<string, unknown>;
  };
};

function operationEntries(paths: Record<string, Record<string, unknown>>): ContractOperation[] {
  return Object.entries(paths).flatMap(([path, item]) =>
    Object.keys(item)
      .filter((method) => ["get", "post", "put", "patch", "delete"].includes(method))
      .map((method) => ({ path, method, operation: item[method] as ContractOperation["operation"] })),
  );
}

test("privileged OpenAPI contract declares the implemented admin operations", async () => {
  const specification = await loadContract();
  const paths = specification.paths!;
  assert.match(specification.info?.description ?? "", /ADMIN_ALLOWED_EMAILS/);
  assert.match(specification.info?.description ?? "", /ADMIN_ENABLED=false/);
  const declaredOperations = operationEntries(paths)
    .map(({ method, path }) => `${method} ${path}`)
    .sort();
  assert.deepEqual(declaredOperations, [...implementedOperations].sort());
});

test("every declared operation has a summary, behavior, and common error responses", async () => {
  const specification = await loadContract();
  const commonStatuses = ["401", "403", "405", "500"];
  for (const { method, path, operation } of operationEntries(specification.paths!)) {
    assert.ok(operation.summary, `${method.toUpperCase()} ${path} needs a summary`);
    assert.ok(operation.description, `${method.toUpperCase()} ${path} needs side-effect or read behavior notes`);
    assert.ok(operation.responses, `${method.toUpperCase()} ${path} needs response definitions`);
    for (const status of commonStatuses) {
      assert.ok(operation.responses?.[status], `${method.toUpperCase()} ${path} needs ${status}`);
    }
  }
});

test("JSON request operations document body size and media type errors", async () => {
  const specification = await loadContract();
  const jsonRequestOperations = operationEntries(specification.paths!).filter(({ operation }) =>
    Boolean(operation.requestBody?.content?.["application/json"]),
  );
  for (const { method, path, operation } of jsonRequestOperations) {
    assert.ok(operation.responses?.["413"], `${method.toUpperCase()} ${path} needs the JSON body limit response`);
    assert.ok(operation.responses?.["415"], `${method.toUpperCase()} ${path} needs the JSON media-type response`);
  }
});

test("management asset responses declare the complete private cache policy", async () => {
  const specification = await loadContract();
  const assetRead = specification.paths!["/admin/api/assets/{sha256}"]!.get as {
    responses: Record<string, {
      headers?: Record<string, { schema?: { const?: string } }>;
    }>;
  };
  assert.equal(
    assetRead.responses["200"]?.headers?.["Cache-Control"]?.schema?.const,
    "private, no-store",
  );
});

test("declared methods match the Worker method guards", async () => {
  const specification = await loadContract();
  const paths = Object.entries(specification.paths!);
  for (const [path, item] of paths) {
    const methods = Object.keys(item)
      .filter((method) => ["get", "post", "put", "patch", "delete"].includes(method))
      .sort();
    const response = await handleAdminRequest(
      new Request(`https://worker.test${concretePath(path)}`, { method: "OPTIONS" }),
      { ADMIN_ENABLED: "true", ADMIN_ACCESS_REQUIRED: "false" },
    );
    assert.equal(response.status, 405, `route should be recognized: ${path}`);
    assert.deepEqual(
      response.headers.get("Allow")?.split(/,\s*/).map((method) => method.toLowerCase()).sort(),
      methods,
      `OpenAPI methods should match the Worker method guard: ${path}`,
    );
  }
});

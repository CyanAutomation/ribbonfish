import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { parse } from "yaml";
import { handleAdminRequest } from "./admin.ts";

const contractURL = new URL("../openapi.management.yaml", import.meta.url);
const adminSourceURL = new URL("./admin.ts", import.meta.url);
const pathParameterExamples: Record<string, string> = {
  capture_id: "00000000-0000-4000-8000-000000000000",
  dashboard_id: "00000000-0000-4000-8000-000000000000",
  device_id: "contract-device",
  playlist_id: "contract-playlist",
  request_id: "a".repeat(64),
  revision: "contract-revision",
  sha256: "b".repeat(64),
};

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

function normalizeRoutePath(path: string) {
  return path.replace(/\{[^/{}]+\}/g, "{}");
}

function pathFromRouteRegex(literal: string) {
  const match = literal.match(/^\/\^(.*)\$\/[a-z]*$/i);
  assert.ok(match, `admin route regex must be anchored: ${literal}`);
  const pattern = match[1]!.replace(/\\\//g, "/");
  let paths = [""];
  let cursor = 0;
  for (const group of pattern.matchAll(/\(([^()]*)\)/g)) {
    const index = group.index!;
    const prefix = pattern.slice(cursor, index);
    paths = paths.map((path) => `${path}${prefix}`);
    const alternatives = group[1]!.split("|");
    if (alternatives.every((value) => /^[A-Za-z0-9._-]+$/.test(value))) {
      paths = paths.flatMap((path) => alternatives.map((value) => `${path}${value}`));
    } else {
      paths = paths.map((path) => `${path}{}`);
    }
    cursor = index + group[0].length;
  }
  paths = paths.map((path) => `${path}${pattern.slice(cursor)}`);
  for (const path of paths) {
    const segments = path.split("/").slice(1);
    assert.ok(path.startsWith("/admin/api/"), `admin route regex must target /admin/api: ${literal}`);
    assert.ok(segments.every((segment) => segment === "{}" || /^[A-Za-z0-9._-]+$/.test(segment)),
      `unsupported admin route regex pattern: ${literal}`);
  }
  return paths;
}

function adminApiRoutePaths(sourceText: string) {
  const paths = new Set<string>();
  const addPath = (path: string) => {
    if (path === "/admin/api" || path.startsWith("/admin/api/")) paths.add(normalizeRoutePath(path));
  };

  for (const match of sourceText.matchAll(/\bcase\s*(["'])(\/admin\/api\/[^"'\\]*)\1\s*:/g)) {
    addPath(match[2]!);
  }
  for (const match of sourceText.matchAll(/\burl\.pathname\s*===?\s*(["'])([^"'\\]*)\1/g)) {
    addPath(match[2]!);
  }
  for (const match of sourceText.matchAll(/\burl\.pathname\.match\((\/.*?\/[a-z]*)\)/g)) {
    const literal = match[1]!;
    for (const path of pathFromRouteRegex(literal)) addPath(path);
  }

  const pathReads = [...sourceText.matchAll(/\burl\.pathname\b/g)].length;
  const recognizedPathReads = [
    /\burl\.pathname\s*===?\s*(["'])/g,
    /\burl\.pathname\.match\((\/.*?\/[a-z]*)\)/g,
    /\bswitch\s*\(\s*url\.pathname\s*\)/g,
    /\burl\.pathname\.startsWith\s*\(\s*(["'])/g,
    /fetchAdminAsset\([^)]*\burl\.pathname\b/g,
  ].reduce((count, expression) => count + [...sourceText.matchAll(expression)].length, 0);
  assert.equal(pathReads, recognizedPathReads, "admin.ts contains an unsupported url.pathname route declaration");

  return [...paths].sort();
}

function assertRoutePathsMatch(documentedPaths: string[], sourcePaths: string[]) {
  assert.deepEqual(
    sourcePaths.map(normalizeRoutePath).sort(),
    documentedPaths.map(normalizeRoutePath).sort(),
    "OpenAPI paths must match admin.ts route declarations",
  );
}

/*
 * Route source forms are intentionally kept small and explicit here: literal
 * equality and switch cases, plus anchored regexes whose capture groups map to
 * one OpenAPI path parameter each. Unknown url.pathname uses fail closed so a
 * newly introduced routing form cannot silently escape the contract check.
 */

test("privileged OpenAPI contract paths match literal and regex routes in admin.ts", async () => {
  const specification = await loadContract();
  assert.match(specification.info?.description ?? "", /ADMIN_ALLOWED_EMAILS/);
  assert.match(specification.info?.description ?? "", /ADMIN_ENABLED=false/);
  const source = await readFile(adminSourceURL, "utf8");
  assertRoutePathsMatch(Object.keys(specification.paths!), adminApiRoutePaths(source));
});

test("service-token-only Access authentication is documented as unverified", async () => {
  const specification = await loadContract();
  const description = specification.info?.description ?? "";
  assert.match(description, /service-token-only request has not been verified/i);
  assert.doesNotMatch(description, /service-token flow/i);
});

test("an added admin route fails the source-derived contract completeness check", async () => {
  const specification = await loadContract();
  const source = await readFile(adminSourceURL, "utf8");
  const addedRouteSource = `${source}\nfunction undocumentedRoute(url: URL) {\n  if (url.pathname === "/admin/api/contract-probe") return null;\n}\n`;
  assert.throws(
    () => assertRoutePathsMatch(Object.keys(specification.paths!), adminApiRoutePaths(addedRouteSource)),
    /OpenAPI paths must match admin\.ts route declarations/,
  );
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

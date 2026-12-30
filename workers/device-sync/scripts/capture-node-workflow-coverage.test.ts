import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { parse } from "yaml";

const root = new URL("../../../", import.meta.url);

interface WorkflowStep {
  name?: string;
  uses?: string;
  "timeout-minutes"?: number;
  with?: Record<string, unknown>;
}

interface QualificationWorkflow {
  on: {
    pull_request?: { paths?: string[] };
    push?: { branches?: string[]; paths?: string[] };
  };
  permissions?: Record<string, string>;
  jobs: Record<string, { "timeout-minutes"?: number; steps?: WorkflowStep[] }>;
}

const requiredPatterns = [
  "workers/capture-node/**",
  "workers/device-sync/src/**",
  "workers/device-sync/migrations/**",
  "workers/device-sync/schema.sql",
  "workers/device-sync/openapi.capture-node.yaml",
  "workers/device-sync/scripts/capture-node-*.ts",
  "workers/device-sync/scripts/fixtures/**",
  "workers/device-sync/package.json",
  "workers/device-sync/package-lock.json",
  "workers/device-sync/wrangler*.toml",
  "docs/capture-node-phase2.md",
  ".github/workflows/capture-node-image.yml",
];

async function loadWorkflow() {
  const source = await readFile(new URL(".github/workflows/capture-node-image.yml", root), "utf8");
  return parse(source, { uniqueKeys: true }) as QualificationWorkflow;
}

function assertFilterIncludesInputs(event: string, paths: string[]) {
  const missing = requiredPatterns.filter((pattern) => !paths.includes(pattern));
  assert.deepEqual(missing, [], `${event} path filters omit qualification inputs`);
}

test("native Archerfish qualification runs for all transitive inputs on pull requests and main", async () => {
  const workflow = await loadWorkflow();
  assertFilterIncludesInputs("pull_request", workflow.on.pull_request?.paths ?? []);
  assertFilterIncludesInputs("push to main", workflow.on.push?.paths ?? []);
  assert.deepEqual(workflow.on.push?.branches, ["main"]);
});

test("native Archerfish qualification retains read-only, local-only and bounded workflow controls", async () => {
  const workflow = await loadWorkflow();
  assert.deepEqual(workflow.permissions, { contents: "read" });
  const job = workflow.jobs.build;
  assert.ok(job);
  assert.equal(job["timeout-minutes"], 50, "each native architecture job stays bounded");
  const build = job.steps?.find((step) => step.uses?.startsWith("docker/build-push-action@"));
  assert.ok(build);
  assert.equal(build.with?.push, false, "qualification images remain local to the runner");
  assert.equal(build["timeout-minutes"], 20);
  const qualification = job.steps?.find((step) => step.name === "Run simulator, emulator, and Worker sandbox qualification");
  assert.ok(qualification);
  assert.equal(qualification["timeout-minutes"], 20, "native qualification remains bounded");
});

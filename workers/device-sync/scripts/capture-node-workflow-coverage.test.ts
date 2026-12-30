import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { parse } from "yaml";

const root = new URL("../../../", import.meta.url);

interface WorkflowStep {
  name?: string;
  uses?: string;
  if?: string;
  run?: string;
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

interface PinnedCompose {
  services: Record<string, {
    image?: string;
    build?: unknown;
    profiles?: string[];
    pull_policy?: string;
    user?: string;
    read_only?: boolean;
    cap_drop?: string[];
    security_opt?: string[];
    networks?: string[];
    environment?: Record<string, string>;
    tmpfs?: string[];
    mem_limit?: string;
    cpus?: number;
    pids_limit?: number;
    shm_size?: string;
    ports?: unknown[];
    expose?: unknown[];
  }>;
  networks: Record<string, { internal?: boolean }>;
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
  "docs/archerfish-linux-operator-runbook.md",
  ".github/workflows/capture-node-image.yml",
  ".github/workflows/publish-archerfish.yml",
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
  const composeSmoke = job.steps?.find((step) => step.name === "Verify pinned Compose security on native ARM64");
  assert.ok(composeSmoke, "the packaged Compose security settings run in native ARM64 CI");
  assert.equal(composeSmoke.if, "matrix.architecture == 'arm64'");
  assert.match(composeSmoke.run ?? "", /compose-sandbox-smoke\.sh/);
  const chromiumSmoke = job.steps?.find((step) => step.name === "Run sandboxed nonroot headless Chromium smoke");
  assert.ok(chromiumSmoke);
  assert.match(chromiumSmoke.run ?? "", /--tmpfs \/tmp:rw,noexec,nosuid,size=256m/);
  assert.match(chromiumSmoke.run ?? "", /--user 1000:1000/);

  const publishWorkflow = await readFile(new URL(".github/workflows/publish-archerfish.yml", root), "utf8");
  assert.match(publishWorkflow, /--tmpfs \/tmp:rw,noexec,nosuid,size=256m/);
  assert.match(publishWorkflow, /--user 1000:1000/);
});

test("the Linux install package requires an immutable image pin and preserves the node isolation boundary", async () => {
  const composeSource = await readFile(new URL("workers/capture-node/compose.pinned.yaml", root), "utf8");
  const compose = parse(composeSource, { uniqueKeys: true }) as PinnedCompose;
  const agent = compose.services["archerfish-agent"];
  const proxy = compose.services["archerfish-egress"];
  assert.ok(agent);
  assert.ok(proxy);
  assert.equal(agent.image, "${ARCHERFISH_IMAGE:?set a verified immutable sha256 image reference}");
  assert.equal(proxy.image, agent.image, "agent and proxy use the same release image");
  assert.deepEqual(agent.profiles, ["capture"], "the node is not started by a default Compose up");
  assert.deepEqual(proxy.profiles, ["capture"]);
  assert.equal(agent.pull_policy, "never", "offline runs cannot pull a different image");
  assert.equal(proxy.pull_policy, "never");
  assert.equal(agent.build, undefined, "the installation package never builds a mutable local image");
  assert.equal(proxy.build, undefined, "the proxy also uses the immutable release image");
  assert.equal(agent.user, "1000:1000");
  assert.equal(proxy.user, "1000:1000");
  assert.equal(agent.read_only, true);
  assert.equal(proxy.read_only, true);
  assert.deepEqual(agent.cap_drop, ["ALL"]);
  assert.deepEqual(proxy.cap_drop, ["ALL"]);
  assert.ok(agent.security_opt?.includes("no-new-privileges:true"));
  assert.ok(proxy.security_opt?.includes("no-new-privileges:true"));
  assert.ok(agent.security_opt?.includes("seccomp:./archerfish-seccomp-profile.json"));
  assert.ok(agent.tmpfs?.some((mount) => mount.startsWith("/tmp:rw,noexec,nosuid,")),
    "the agent's writable temporary storage must not be executable");
  assert.ok(proxy.tmpfs?.some((mount) => mount.startsWith("/tmp:rw,noexec,nosuid,")),
    "the proxy's writable temporary storage must not be executable");
  assert.equal(agent.mem_limit, "2g");
  assert.equal(agent.cpus, 2.0);
  assert.equal(agent.pids_limit, 128);
  assert.equal(agent.shm_size, "256m");
  assert.equal(proxy.mem_limit, "256m");
  assert.equal(proxy.cpus, 0.25);
  assert.equal(proxy.pids_limit, 32);
  assert.deepEqual(agent.networks, ["capture_internal"]);
  assert.deepEqual(proxy.networks, ["capture_internal", "capture_outbound"]);
  assert.equal(compose.networks.capture_internal?.internal, true);
  assert.equal(agent.environment?.CAPTURE_NODE_ENABLED, "${CAPTURE_NODE_ENABLED:-false}");
  for (const service of [agent, proxy]) {
    assert.equal(service.ports, undefined, "no host ports are published");
    assert.equal(service.expose, undefined, "no container ports are exposed by Compose");
  }
  assert.doesNotMatch(composeSource, /network_mode:\s*host|privileged:\s*true|cap_add:|\/var\/run\/docker\.sock/);

  const runbook = await readFile(new URL("docs/archerfish-linux-operator-runbook.md", root), "utf8");
  assert.match(runbook, /REPLACE_AFTER_APPROVED_PUBLICATION/);
  assert.match(runbook, /offline.*qualification/i);
  assert.match(runbook, /memory cgroup/i);
  assert.match(runbook, /0400/);
  assert.match(runbook, /# tests 15/);
  assert.match(runbook, /# pass 15/);
  assert.match(runbook, /# fail 0/);
  assert.match(runbook, /# skipped 0/);
  assert.match(runbook, /#228.{0,120}14/i);
  assert.match(runbook, /compose-pinned-up\.sh/);
  assert.match(runbook, /do not visit a real site|synthetic HTTPS/i);
});

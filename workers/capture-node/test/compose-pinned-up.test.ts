import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

const repoRoot = new URL("../../../", import.meta.url);
const helperPath = new URL("./workers/capture-node/compose-pinned-up.sh", repoRoot);
const pinnedImage = `docker.io/cyanautomation/archerfish@sha256:${"a".repeat(64)}`;

async function runHelper(options: {
  images?: string;
  platform?: string;
  repoDigests?: string;
}) {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "archerfish-pinned-compose-"));
  const fakeBin = path.join(tempDir, "bin");
  await mkdir(fakeBin);
  const marker = path.join(tempDir, "started");
  const dockerStub = `#!/usr/bin/env bash
set -eu
if [[ "$1" == "compose" && " $* " == *" --profile capture config --images "* ]]; then
  printf '%s\\n' "\${FAKE_IMAGES}"
elif [[ "$1" == "compose" && " $* " == *" --profile capture up -d "* ]]; then
  : > "\${FAKE_START_MARKER}"
elif [[ "$1" == "image" && "$2" == "inspect" ]]; then
  case "$5" in
    *Os*Architecture*) printf '%s\\n' "\${FAKE_PLATFORM}" ;;
    *RepoDigests*) printf '%s\\n' "\${FAKE_REPO_DIGESTS}" ;;
    *) exit 91 ;;
  esac
else
  exit 92
fi
`;
  const dockerPath = path.join(fakeBin, "docker");
  await writeFile(dockerPath, dockerStub, { mode: 0o700 });
  await chmod(dockerPath, 0o700);
  const envFile = path.join(tempDir, "archerfish.env");
  const composeFile = path.join(tempDir, "compose.pinned.yaml");
  await writeFile(envFile, "fixture only\n");
  await writeFile(composeFile, "fixture only\n");
  const result = spawnSync(helperPath.pathname, [envFile, composeFile], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
      FAKE_IMAGES: options.images ?? `${pinnedImage}\n${pinnedImage}`,
      FAKE_PLATFORM: options.platform ?? "linux/arm64",
      FAKE_REPO_DIGESTS: options.repoDigests ?? pinnedImage,
      FAKE_START_MARKER: marker,
    },
  });
  const started = await readFile(marker, "utf8").then(() => true, () => false);
  await rm(tempDir, { recursive: true, force: true });
  return { ...result, started };
}

test("pinned Compose start validates the exact ARM64 digest before starting services", async () => {
  const result = await runHelper({});
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.started, true);
});

test("pinned Compose start accepts Docker's canonical RepoDigest without the docker.io prefix", async () => {
  const result = await runHelper({ repoDigests: pinnedImage.slice("docker.io/".length) });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.started, true);
});

test("pinned Compose start rejects mutable tags and the publication placeholder", async () => {
  const cases = [
    "docker.io/cyanautomation/archerfish:sha-6841ad4",
    "docker.io/cyanautomation/archerfish@sha256:REPLACE_AFTER_APPROVED_PUBLICATION",
  ];
  for (const image of cases) {
    const result = await runHelper({ images: `${image}\n${image}` });
    assert.equal(result.error, undefined, result.error?.message);
    assert.notEqual(result.status, 0, `unexpectedly accepted ${image}`);
    assert.equal(result.started, false, `unexpectedly started services with ${image}`);
  }
});

test("pinned Compose start rejects missing or malformed SHA-256 references", async () => {
  const cases = [
    "docker.io/cyanautomation/archerfish",
    `docker.io/cyanautomation/archerfish@sha256:${"A".repeat(64)}`,
    `docker.io/cyanautomation/archerfish@sha256:${"a".repeat(63)}`,
  ];
  for (const image of cases) {
    const result = await runHelper({ images: `${image}\n${image}` });
    assert.equal(result.error, undefined, result.error?.message);
    assert.notEqual(result.status, 0, `unexpectedly accepted ${image}`);
    assert.equal(result.started, false);
  }
});

test("pinned Compose start rejects a different registry or repository", async () => {
  const image = `ghcr.io/cyanautomation/archerfish@sha256:${"a".repeat(64)}`;
  const result = await runHelper({ images: `${image}\n${image}` });
  assert.equal(result.error, undefined, result.error?.message);
  assert.notEqual(result.status, 0);
  assert.equal(result.started, false);
});

test("pinned Compose start rejects a wrong platform or unavailable local digest", async () => {
  for (const options of [
    { platform: "linux/amd64" },
    { repoDigests: "docker.io/cyanautomation/archerfish:local" },
  ]) {
    const result = await runHelper(options);
    assert.equal(result.error, undefined, result.error?.message);
    assert.notEqual(result.status, 0);
    assert.equal(result.started, false);
  }
});

test("pinned Compose start rejects different images across the agent and proxy", async () => {
  const otherImage = `docker.io/cyanautomation/archerfish@sha256:${"b".repeat(64)}`;
  const result = await runHelper({ images: `${pinnedImage}\n${otherImage}` });
  assert.equal(result.error, undefined, result.error?.message);
  assert.notEqual(result.status, 0);
  assert.equal(result.started, false);
});

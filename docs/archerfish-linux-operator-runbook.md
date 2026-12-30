# Archerfish Linux operator runbook

This package is for a later ARM64 physical qualification. It does not enable the Ribbonfish feature, enroll a node, publish an image, or select a live site. The pinned Compose services are opt-in and `CAPTURE_NODE_ENABLED` defaults to `false`.

At this revision, the native dry-run image artifacts exist, but no registry digest has been published. The `archerfish-docker-hub` Actions environment is not configured. Keep actual publication blocked until its required reviewer, `main` deployment restriction, Docker Hub username variable, and token secret are verified in GitHub Settings. Do not replace the placeholders below with guessed digests.

## Read-only Rurilab preflight

The reported Rurilab host is Debian 13, ARM64, Docker Engine 26.1.5, with memory cgroups enabled. Those host details have not been read from the physical machine in this task. Run these checks there before testing:

```sh
set -eu
test "$(uname -m)" = aarch64
grep -E '^(PRETTY_NAME|VERSION_ID)=' /etc/os-release
docker version --format 'server={{.Server.Version}}'
docker compose version
docker info --format 'cgroup={{.CgroupVersion}} driver={{.CgroupDriver}}'
test "$(stat -fc %T /sys/fs/cgroup)" = cgroup2fs
grep -qw memory /sys/fs/cgroup/cgroup.controllers
free -h
```

The runtime needs ARM64 Linux, Docker Compose v2, a working cgroup v2 memory controller, Chromium user/PID/network namespace support, and outbound HTTPS through the egress proxy. It does not need host Node.js, Chromium, a host port, Docker socket access inside the service, or Cloudflare credentials. The full local qualification harness needs Node 26 and its locked npm dependencies; do not migrate the host package source or add a Homebrew dependency to get them.

## Pre-publication offline qualification

Use the ARM64 artifact from a successful `Publish Archerfish` run in `dry-run` mode. Its archive and `.sha256` sidecar are retained for one day, so transfer both through the approved offline path before expiry. Transfer `archerfish-seccomp-profile.json` from the same reviewed commit too. The archive tag is `docker.io/cyanautomation/archerfish:ci-<reviewed-commit-sha>-arm64`.

From the directory containing the transferred files, verify and load the exact tested image:

```sh
sha256sum --check archerfish-arm64.tar.sha256
docker load --input archerfish-arm64.tar
docker image inspect docker.io/cyanautomation/archerfish:ci-<reviewed-commit-sha>-arm64 \
  --format '{{.Os}}/{{.Architecture}} {{.Id}}'
```

Run the same offline, sandboxed production-helper smoke used by the release workflow:

```sh
docker run --rm --init --network none --read-only \
  --cap-drop ALL --security-opt no-new-privileges:true \
  --security-opt seccomp="$PWD/archerfish-seccomp-profile.json" \
  --memory 2g --cpus 2 --pids-limit 128 \
  --tmpfs /tmp:rw,noexec,nosuid,size=256m \
  --tmpfs /dev/shm:rw,nosuid,nodev,size=256m \
  --user 1000:1000 \
  --env HOME=/tmp/archerfish-home \
  --entrypoint node docker.io/cyanautomation/archerfish:ci-<reviewed-commit-sha>-arm64 \
  scripts/chromium-sandbox-smoke.ts
```

For the complete synthetic offline fixture, use Node 26 with the repository checkout and dependencies already available. The tests use loopback Worker/control-plane/origin fixtures, generated Ed25519 keys, disposable local D1/R2/Queue state, and Docker resources; they do not visit a real site or contact production Cloudflare:

```sh
npm ci --offline --prefix workers/device-sync
ARCHERFISH_TEST_IMAGE=docker.io/cyanautomation/archerfish:ci-<reviewed-commit-sha>-arm64 \
  npm --prefix workers/device-sync run test:capture-node-qualification
```

Stage the Node 26 runtime and complete locked npm cache before taking the host offline. If `npm ci --offline` cannot satisfy the lockfile, stop and stage those inputs through an approved path; do not point the physical host at a real capture site.

Require TAP to report `# tests 15`, `# pass 15`, `# fail 0`, and `# skipped 0`. The suite exercises the real agent, Chromium sandbox, signed replay, restart/shutdown, lost acknowledgements, lease recovery, retry/replay, Worker state, install-package coverage, and fixture cleanup. A failure or skip is a failed qualification; do not proceed to enrollment.

The #228 baseline recorded 14 passing tests. The reviewed #229 head added one install-package test and recorded `# tests 15`, `# pass 15`, `# fail 0`, `# skipped 0`; use the current 15-test result for this package.

The native GitHub-hosted result proves builds and qualification on hosted ARM64 Linux. It does not prove the Rurilab kernel or Docker host. This local synthetic run is the physical-host gate.

## Registry pin gate

Only after the separate publication approval and a successful protected `publish` job, record the Docker Hub multi-architecture index digest and its `linux/arm64` child manifest digest from that exact publication. The release record must also tie the immutable `sha-<full-commit-sha>` index and `-arm64` child tags back to the approved commit. Do not use the dry-run tar SHA as a registry manifest digest.

Set `ARCHERFISH_IMAGE` to the verified ARM64 child manifest reference in the root-owned Compose environment file, using exactly `docker.io/cyanautomation/archerfish@sha256:` followed by 64 lowercase hexadecimal characters. For example:

```sh
ARCHERFISH_IMAGE=docker.io/cyanautomation/archerfish@sha256:REPLACE_AFTER_APPROVED_PUBLICATION
```

The placeholder is deliberately invalid. The Compose file sets `pull_policy: never`; pull and verify the exact child digest while registry access is available, then conduct the fixture run with the host offline. Keep the published index and AMD64 child digests in the release record too. The dry-run `ci-<commit>-arm64` tag and tar checksum are only for pre-publication archive qualification; never use them as the pinned registry image.

## Pinned Compose start integrity

Copy `compose-pinned-up.sh` alongside `compose.pinned.yaml`. The helper checks the effective Compose image list and requires both services to use the exact Docker Hub repository and a 64-character lowercase SHA-256 digest. It then inspects the local image for `linux/arm64` and confirms that the same repository digest is available in Docker's local `RepoDigests`. It performs only `docker compose config --images` and `docker image inspect` before starting; it does not pull, build, mutate settings, or start services when any check fails. This also rejects a dry-run tag, an unfilled placeholder, a missing digest, an unavailable local digest, or a wrong-architecture image.

Native ARM64 CI runs short-lived smoke containers using the agent and proxy service definitions from the pinned Compose package. A test-only override substitutes the locally built image and disables outbound networking; each service command is replaced by a security probe. It verifies UID/GID 1000, zero effective capabilities, `no-new-privileges`, read-only root filesystems, exact memory/CPU/PID limits, agent shared-memory size, and `/tmp` mounted `noexec,nosuid`. Each smoke tries to execute a script from `/tmp` and requires the kernel to return `EACCES`. The CI image is identified by its local immutable image config ID; it is not a published registry digest. Registry pin availability remains gated on approved publication.

## Per-node identity and Compose

Create a fresh Ed25519 key for each separately approved node. Keep the private key out of the repository, Compose file, shell history, and logs. The host source file must be owned by numeric UID/GID `1000:1000` and have mode `0400`; the local file-backed Compose secret uses that source ownership and is mounted read-only. The agent rejects group/world-readable key files.

Only after a separate enrollment approval, generate the node key from the reviewed checkout and check its on-disk owner and mode. The command prints the public key for the approved enrollment record; never copy the private key into the record:

```sh
NODE_ID='replace-with-approved-node-id'
NODE_BIN="$(command -v node)"
sudo install -d -o root -g 1000 -m 0750 /etc/archerfish/keys
sudo "$NODE_BIN" workers/device-sync/scripts/capture-node-simulator.ts generate \
  --node-id "$NODE_ID" --key-file "/etc/archerfish/keys/$NODE_ID.ed25519"
sudo chown 1000:1000 "/etc/archerfish/keys/$NODE_ID.ed25519"
sudo chmod 0400 "/etc/archerfish/keys/$NODE_ID.ed25519"
stat -c '%u:%g %a %n' "/etc/archerfish/keys/$NODE_ID.ed25519"
```

After the offline physical gate, copy `compose.pinned.yaml`, `compose-pinned-up.sh`, and `archerfish-seccomp-profile.json` into a root-owned `/etc/archerfish` directory; copying the package does not enroll or start a node. Install the helper root-owned and executable. Populate a root-owned mode-`0600` environment file and start the capture profile only after the separate pilot approval. Keep `CAPTURE_NODE_ENABLED=false` until the approved test actually needs the agent. Do not put Queue, R2, D1, or general Cloudflare credentials in this file.

From the reviewed checkout, install the package files without installing or migrating host packages:

```sh
sudo install -d -o root -g root -m 0755 /etc/archerfish
sudo install -o root -g root -m 0644 workers/capture-node/compose.pinned.yaml /etc/archerfish/compose.pinned.yaml
sudo install -o root -g root -m 0755 workers/capture-node/compose-pinned-up.sh /etc/archerfish/compose-pinned-up.sh
sudo install -o root -g root -m 0644 workers/capture-node/archerfish-seccomp-profile.json /etc/archerfish/archerfish-seccomp-profile.json
```

Render the effective Compose configuration before starting anything:

```sh
docker compose --project-name archerfish --env-file /etc/archerfish/archerfish.env \
  -f /etc/archerfish/compose.pinned.yaml config --quiet
```

Confirm the resolved image is the verified ARM64 `@sha256:` child reference, the private-key source is the approved node’s file, and the allowlist has only the controller and approved public page hosts. The agent has only the internal network; only the restricted proxy has outbound networking. Neither service publishes or exposes a port. The helper below repeats the image and local digest checks before starting the `capture` profile:

```sh
sudo /etc/archerfish/compose-pinned-up.sh \
  /etc/archerfish/archerfish.env /etc/archerfish/compose.pinned.yaml
docker compose --project-name archerfish --env-file /etc/archerfish/archerfish.env \
  -f /etc/archerfish/compose.pinned.yaml ps
```

Review the agent and proxy logs for a healthy heartbeat and successful synthetic result. Keep the physical offline fixture separate from any live-site assignment. A future single-site pilot requires a separately approved public, non-authenticated target, an approved node identity, a healthy heartbeat, explicit site assignment, and explicit feature activation; do not infer pilot approval from image publication or host qualification.

## Cleanup and result record

The synthetic qualification harness must finish with all 15 tests passing and asserts that its scoped containers and networks are gone. After any Compose run, stop and remove only this named project, then confirm no project container or network remains:

```sh
docker compose --project-name archerfish --env-file /etc/archerfish/archerfish.env \
  -f /etc/archerfish/compose.pinned.yaml down --remove-orphans
docker compose --project-name archerfish --env-file /etc/archerfish/archerfish.env \
  -f /etc/archerfish/compose.pinned.yaml ps --all
docker ps -a --filter label=com.docker.compose.project=archerfish
docker network ls --filter label=com.docker.compose.project=archerfish
```

Record the commit SHA, dry-run artifact names and checksums, host preflight output, image platform/config ID, smoke result, 15-test TAP summary, and cleanup output. Keep per-node key material only for an approved enrollment; revoke through the Access-protected management path before retiring an enrolled identity.

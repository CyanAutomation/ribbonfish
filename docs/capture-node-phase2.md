# Archerfish agents: capture provider Phase 2

Ribbonfish is the control plane. Ribbonfish agents are the existing display nodes. Archerfish agents are separately packaged remote browser capture nodes; the current implementation source remains in this Ribbonfish GitHub repository. The internal `capture-node` role, schema, and signed v1 route names remain stable for compatibility.

Phase 2 adds an opt-in self-hosted provider for browser screenshot sites. Cloudflare Browser Run remains the default. The feature is disabled unless `CAPTURE_NODE_ENABLED=true`; while it is false, signed node endpoints, enrollment, management endpoints, and provider changes return not found. A local assignment also requires an exact public HTTPS host allowlist and an explicit operator choice of one approved, healthy Archerfish agent. API dashboards never expose the provider selector.

## Provider and durable work

The shared provider contract is `CaptureRenderSpec` and `CaptureRenderResult` in `workers/device-sync/src/capture-provider.ts`. A render spec contains `url`, `allowed_hosts`, `viewport`, `wait_for_selector`, and `timeout_ms`; a result contains PNG bytes, dimensions, `elapsed_ms`, and optional provider-specific `usage`. The Archerfish assignment envelope adds protocol version, job and capture IDs, a durable fencing generation, lease expiry, and provider scope. Local `elapsed_ms` is recorded with source `capture_node`; it never enters Cloudflare `browser_ms`, account budget, or Browser Run forecast calculations.

Both providers use the same workflow-level D1 claim and `capture_execution_slot`. The slot has one owner across cloud and local work; each claim changes its generation. The native Queue consumer stays in place. For a local job, D1 records the named agent lease and execution generation before the Queue message is ACKed. The Archerfish agent then polls only for its own durable work. Completion checks agent status, provider and target identity, generation, and both lease expiries before staging a validated PNG through the common publisher. Final job, history, asset registry, and current screenshot updates are fenced together. Stale, cross-agent, duplicate, revoked, paused, expired, or reassigned completions cannot replace the current screenshot. Offline work preserves the last good image; there is no automatic Cloudflare fallback.

Multiple individually approved Archerfish agents may be enrolled and heartbeating at once. In this phase, each site names one approved agent and each job gets one durable assignment. The shared slot permits only one active capture across providers. The system does not automatically switch to another agent or to Cloudflare when the selected agent is unavailable. A later, deliberate node-pool routing and failover phase must check approved identity, required capabilities, health and availability, keep exactly one active assignment per job, and fence every expired or reassigned result. It must never fall back to Cloudflare or an unapproved agent implicitly.

## Identity and API

The versioned API is documented in [`openapi.capture-node.yaml`](../workers/device-sync/openapi.capture-node.yaml). A separate capture-node registry and Ed25519 role carry only `capture_claim` and `capture_publish`. The signed v1 request binds method, exact path, node ID, timestamp, single-use nonce, and exact body digest. Enrollment waits for the existing Access-protected administrator to approve the public key. Pause, resume, and revoke are also Access-protected; resume requires a fresh heartbeat, while revoke is terminal. Display-device identities cannot use capture routes, and capture-node identities cannot use administrator or playlist routes. The protocol has no generic URL, shell, Queue, D1, or R2 operation.

The Ribbonfish admin overview reports whether the feature flag is active. The Sites section then loads the documented management endpoints, shows pending and registered Archerfish agents, health and last outcome, and offers approval, pause/resume, revoke, and a per-site provider dropdown. Provider changes clear browser validators so conditional-fetch state does not cross provider scopes. Enrollment private keys are generated and held by agent operators; this change creates no credentials.

## Egress and runtime

The Archerfish agent is separately packaged under `workers/capture-node`; the lightweight Ribbonfish display binary/container does not gain Chromium or permissions. It polls over outbound HTTPS through the restricted CONNECT proxy. There is no incoming browser port, host network, Docker socket, Cloudflare credential, or D1, Queue, or R2 binding. The agent is nonroot with a read-only root filesystem, dropped capabilities, no-new-privileges, and fixed CPU, memory, PID, and one-job bounds. Chromium runs with its sandbox; startup fails if the host cannot support it. Each job receives a fresh browser context with service workers and downloads disabled.

Worker validation rejects non-HTTPS targets and requires each page, redirect, and subresource hostname to match the exact allowlist. The proxy independently enforces the host list, resolves all addresses, rejects loopback, private, link-local, reserved, and metadata ranges, and dials the validated IP to prevent DNS rebinding. This supports public pages only. Private LAN pages, authenticated pages, and credential forwarding are outside this phase.

The container uses Node `26.15.1-bookworm-slim`, Playwright `1.66.0`, and the matching Chromium install from the locked package. Playwright's sandbox option defaults to false, so production launch passes `chromiumSandbox: true` explicitly. Browser download timeout is set to two minutes to tolerate slow mirrors. The pinned Playwright v1.66.0 seccomp profile keeps `SCMP_ACT_ERRNO` as its default and retains CAP_SYS_ADMIN gates for mount, umount, and BPF operations. The only profile change removes the CAP_SYS_CHROOT condition from the `chroot` rule so seccomp passes that syscall to the kernel. Linux still requires CAP_SYS_CHROOT in the calling user namespace, and the outer Archerfish process has no effective capabilities because the container drops all capabilities. This lets Chromium's nested user namespace make its namespace-local chroot call without granting CAP_SYS_CHROOT to the container.

The native smoke checks that the outer process cannot chroot and that a temporary process with namespace-local CAP_SYS_ADMIN still cannot mount under the CAP_SYS_ADMIN-gated seccomp rule. It then launches Chromium through the production helper, checks the live process argv for sandbox-disabling flags, creates an offline renderer, and reads the renderer's kernel state from `/proc`: no-new-privileges is enabled, its seccomp filter count exceeds the outer container's, and its user, PID, and network namespaces differ from Archerfish's. The headless browser build rejects navigation to `chrome://sandbox/`, so the smoke uses these kernel-visible checks and fails closed if any are missing. It also captures an offline PNG. Hosted native AMD64 and ARM64 smoke checks passed; this does not qualify Raspberry Pi hosts, which require later physical testing.

The Dockerfile copies only the shared capture protocol/runtime modules needed by the Archerfish package. The sample Compose file uses `cyanautomation/archerfish:local`, has no published port, and bounds agent and proxy resources. The future manual publisher is main-only, defaults to a dry run, requires the explicit `publish` input, and is protected by the `archerfish-docker-hub` GitHub environment. The qualification workflow builds on native AMD64 and ARM64 runners with `push: false`, runs the sandbox smoke, then runs both emulators and the local Worker/agent workflow against that local image. Those jobs do not use the publisher or registry credentials. This does not qualify Raspberry Pi hosts; no physical node has been enrolled.

## Qualification paths

The three paths use separate fixtures and share only small transport, certificate, and local-resource helpers:

1. `capture-node-contract.test.ts` checks the versioned OpenAPI v1 paths and PNG/signed-body contract; `capture-node-simulator.test.ts` checks independent Ed25519 signature construction. `capture-node-worker-qualification.test.ts` starts the real Worker through Wrangler with disposable D1, Miniflare's native Queue emulation, and local R2. It bootstraps the historical pre-migration tables, applies every checked-in migration, and checks the migration ledger before using the actual HTTPS API. It covers pending enrollment and approval, heartbeat, two approved identities, explicit assignment and reassignment, a signed request from an enrolled display-device public key, modified signature, altered body digest, nonce replay, wrong PNG dimensions, cross-node and duplicate completion, expiry recovery, generation fencing, pause and revoke, queue dispatch state, slot release, provider timing/accounting, the last-good object, exact capture-history count, and the R2 bytes/hash.
2. `capture-node-container-qualification.ts` runs the production `workers/capture-node/src/main.ts`, client, renderer, and restricted CONNECT proxy with a real sandboxed Chromium container. Its independent HTTPS control-plane emulator validates the signed protocol itself and injects pending/approved enrollment, heartbeat, claim, malformed responses, 5xx, 429, lost completion acknowledgements, an expired lease, duplicate upload, selector timeout, and an unallowlisted target. It checks restart/shutdown, output hashes, signed PNG bytes, fixture teardown with an active connection, and that no key material appears in the agent log.
3. The same container qualification script also runs the real Ribbonfish Worker and real Archerfish against a generated CA, an allowlisted synthetic HTTPS page, a disposable D1/R2/Queue configuration, and an internal Docker network. It checks a normal capture and signed replay, a failed page navigation with the previous asset retained, and scheduled/outbox retry recovery into a newer fenced generation. It verifies D1 state and R2 bytes, then stops the agent and removes the temporary network and state.

The fixture resolver returns public test addresses to the real proxy policy and redirects those TCP connections only to local HTTPS fixture servers. The Worker, control-plane emulator, and synthetic origin bind only to `127.0.0.1`. The CONNECT proxy alone binds to the verified gateway address of a dedicated internal Docker bridge, and `host.docker.internal` is mapped to that exact gateway. Container enrollment, polling, and Chromium page loading verify proxy reachability; the listener checks confirm fixture services did not bind to all host interfaces. Test-only lease and retry clock adjustments use parameterized SQLite statements against the same Wrangler Miniflare D1 backing file, after migrations; lifecycle changes, triggers, queue dispatch, and accounting still run through the real Worker. Miniflare's Queue consumer drives a queued job to its durable `running` lease, and the test checks recorded dispatch attempts and cleared outbox lease fields. The local emulator does not prove Cloudflare's production broker acknowledgement, redelivery timing, or broker failure behavior; scheduled outbox recovery and generation fencing are exercised separately through the real Worker. The agent container uses no published port or production credentials, a read-only root filesystem, the production seccomp profile, dropped capabilities, and the same sandbox settings as the image smoke. The allowed host list is exact. No production proxy rule, signature check, or localhost exception is changed. The synthetic origin has no external scripts or customer data. The independent PNG oracle validates chunk bounds and CRCs, the IHDR and IEND structure, and dimensions, with corrupt-byte regression cases.

Run the simulator/Worker integration in the full Device Sync suite with Node 26:

```sh
npm ci --prefix workers/device-sync
npm --prefix workers/device-sync test
```

The qualification workflow additionally builds the existing image locally on each native architecture, installs only the Worker test dependencies, and runs:

```sh
ARCHERFISH_TEST_IMAGE=cyanautomation/archerfish:ci-amd64 \
  npm --prefix workers/device-sync run test:capture-node-qualification
```

The workflow substitutes its matrix architecture for `amd64`. The command runs nine top-level named tests across the contract, simulator, emulator, Worker, and container paths. One of those tests launches a child test that deliberately fails after opening a CONNECT tunnel, then asserts prompt cleanup and a nonzero child exit. The two container tests require the real sandboxed image. It has no conditional skips; a missing image, Docker engine, local D1/R2 capability, or sandbox support is a test failure. For a local run, build the unmodified Archerfish Dockerfile first and set `ARCHERFISH_TEST_IMAGE` to that local tag. No generated test image is published.

The qualification runner uses TAP output and a 300-second limit per test; the hosted qualification step is limited to 20 minutes and each architecture job to 50 minutes. Container wait failures include bounded Docker state and recent agent logs after private-key redaction. Cleanup actions have individual deadlines, and the deliberate-failure child test verifies that assertion failures still exit nonzero after closing an active tunnel.

For manual protocol probes against a disposable local HTTPS Worker, the simulator CLI is:

Run these commands from `workers/device-sync` and replace the public-key placeholder with the value printed by `generate`.

```sh
node scripts/capture-node-simulator.ts help
node scripts/capture-node-simulator.ts generate --node-id qualification-a --key-file /tmp/qualification-a.key
PUBLIC_KEY='replace-with-printed-public-key'
node scripts/capture-node-simulator.ts enroll --base-url https://127.0.0.1:8792 --node-id qualification-a --key-file /tmp/qualification-a.key --public-key "$PUBLIC_KEY" --ca /tmp/qualification-test-ca.crt
node scripts/capture-node-simulator.ts heartbeat --base-url https://127.0.0.1:8792 --node-id qualification-a --key-file /tmp/qualification-a.key --public-key "$PUBLIC_KEY" --ca /tmp/qualification-test-ca.crt
node scripts/capture-node-simulator.ts claim --base-url https://127.0.0.1:8792 --node-id qualification-a --key-file /tmp/qualification-a.key --public-key "$PUBLIC_KEY" --ca /tmp/qualification-test-ca.crt
```

Use a disposable local CA and Worker port. The CLI only accepts HTTPS loopback or `.test` test hosts and writes its private key with mode 0600.

## Migration and rollout

The additive migrations `0031_capture_nodes.sql`, `0032_capture_node_completion_witness.sql`, and `0033_capture_node_failure_witness.sql` are part of the current schema and were applied in the earlier default-off release. The initial capture-admission hold migration `0030_capture_admission_hold.sql` remains in place. Existing target and history rows default to `cloudflare` and `cloudflare-browser-run/v1`; target constraints prevent an Archerfish provider scope from crossing node identity. `capture_execution_slot` starts free, and provider selection defaults unchanged. Local provider timings stay in separate provider columns and Cloudflare history guards reject local measurements. Migration 0032 adds a one-shot completion witness. Migration 0033 adds a one-shot failure witness. Both are cleared only when a new durable generation is assigned. `schema.sql` mirrors the complete current schema for fresh local databases.

The lease table references `capture_jobs`, `capture_targets`, and `capture_nodes` without cascading deletes. Existing retention removes old `capture_history` rows and unreferenced managed assets; it does not delete capture jobs or target rows. The current “remove site” operation disables capture and preserves saved references. There is no job purge or target hard-delete API. A direct delete after a capture lease exists is rejected by SQLite foreign keys. Any future archival or deletion policy must explicitly handle this durable identity before changing those relationships. A local D1 migration test preserves an old Cloudflare target/history row, recovers a paused Archerfish lease into a new generation, completes a screenshot, and checks retention and delete constraints.

### Current release state and future gates

The repaired main branch is `74a88881ec285379fe07d9fce2621465b098c233` (`#227`). It restored normal capture transitions by checking direct-row D1 witnesses because SQLite trigger writes contribute to `meta.changes`. The Archerfish migrations are already applied. Production `CAPTURE_NODE_ENABLED` remains `false`, so the signed node API and management routes remain unavailable there; existing Cloudflare captures remain the default. This qualification change does not apply schema, alter Cloudflare configuration, enroll agents, or change the feature flag.

Activation remains a separate reviewed operation. Before a future activation, verify the migration ledger contains 0030–0033 exactly once, confirm the repaired Worker and existing Cloudflare accounting/Queue behavior, and complete the physical host qualification for the actual deployment hardware. Keep the feature flag false until those gates and a distinct activation approval are complete. Do not reapply migrations 0031–0033; the schema is already applied. No automatic node-pool failover is part of this phase.

To roll back provider use after a future activation, first return every Archerfish-assigned site to Cloudflare through the Access-protected management API while `CAPTURE_NODE_ENABLED=true`. Verify assignments and Cloudflare readiness, then disable the feature flag. Leave additive schema in place. If an application rollback occurs while the hold is still active, keep the hold active and restore a hold-capable Worker before resuming admission; older Workers' job inserts are still fenced by the database trigger. Do not run a destructive down migration.

Image publication is separate and requires its own main/environment approval. Physical Agentlab and Raspberry Pi qualification, node enrollment, and any feature activation are later tasks. The current PR performs none of these operations.

## Validation boundary

Unit tests, the local Wrangler Worker simulator path, the independent control-plane emulator, and the real local Worker/Archerfish workflow use disposable state and synthetic HTTPS pages. They do not test a public capture site, production credentials/resources, a physical Agentlab/Mac mini, or Raspberry Pi kernel and Chromium support. Hosted native AMD64/ARM64 sandbox qualification does not replace those physical-host checks.

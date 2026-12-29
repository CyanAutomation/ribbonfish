# Capture node Phase 2 design

This is a default-off, additive implementation slice for a separately packaged
Ribbonfish capture node. It does not change the existing Cloudflare Browser Run
default, existing device identity, Queue consumer, R2 publisher, or display
binary. The Worker API and UI control modules are not mounted into the live
Worker entrypoints while Phase 1 is extracting the common provider and PNG
publication boundaries.

## Trust and roles

Capture nodes use a separate `capture_nodes` registry and Ed25519 public key.
The private key remains on that node in a read-only mounted file. Enrollment is
a signed request that stays pending until an administrator approves the exact
public key through the existing Access-protected management identity. Pause
stops assignment. Revoke is terminal and rejects future signed requests. A
resumed node remains unavailable until its next signed heartbeat.

The fixed capture-node capabilities are `capture_claim` and `capture_publish`.
Display devices cannot claim or publish captures. Capture nodes cannot manage
playlists, administer devices, or use `/admin/api`. The v1 signature has its own
domain string and binds HTTP method, path, node ID, 13-digit timestamp, one-time
nonce, and SHA-256 of the exact body bytes. The Worker claims the nonce
atomically after signature validation. Clock skew is five minutes; nonce rows
expire after ten minutes. Responses use private no-store headers and contain no
raw failure details.

## API and assignment

The versioned external contract is
[`openapi.capture-node.yaml`](../workers/device-sync/openapi.capture-node.yaml).
Nodes submit enrollment, heartbeat, poll for one job, and post a bounded failure
or PNG completion. No generic URL or shell endpoint exists. The job response
contains only Worker-validated site configuration: HTTPS URL, exact hostname
allowlist, viewport, optional readiness selector, and a bounded timeout. The
failure body is an enum; logs omit URLs, cookies, query strings, screenshots,
and raw browser messages.

Assignment must be persisted before a claim response is returned. Each node has
one in-flight job. `capture_execution_slot` is the durable global fence shared
by Cloudflare and node attempts; every owner change increments its generation.
Completion checks node identity, approval, job owner, generation, and lease
expiry. Late and duplicate results cannot publish. Retry times are bounded. The
new schema includes the storage model, and the pure lease module exercises the
fencing rules. The existing Queue consumer does not yet acquire this slot; that
call-site change is deliberately waiting for Phase 1's merged provider
interface.

The intended provider-facing boundary is:

```ts
type CaptureNodeRenderSpec = {
  url: string;
  allowed_hosts: string[];
  viewport: { width: number; height: number };
  wait_for_selector: string | null;
  timeout_ms: number;
};

type CaptureNodeOutput = {
  png: Uint8Array;
  width: number;
  height: number;
  generation: number;
};
```

The local node returns raw PNG bytes to the Worker. The Worker rechecks the PNG
signature, digest, dimensions, assignment, and fencing generation, then sends
the bytes through Phase 1's common validation and publication boundary. The
node never writes to R2. Provider identity and approved node ID must enter the
render variant and history/metrics scope so a provider switch cannot reuse
validators or mix local elapsed time with Browser Run usage. Local timings must
not be counted against the Cloudflare daily budget or JEV Browser Run forecasts.

## Egress and runtime

The node package is under `workers/capture-node`; the lightweight display agent
is unchanged. Its container has no host port, host network, Docker socket,
Cloudflare credential, Queue binding, D1 binding, or R2 credential. It polls the
Worker using outbound HTTPS through a separate CONNECT proxy. The node container
is attached only to an internal Docker network. The proxy container accepts
internal CONNECT requests only on port 443 and checks an exact configured host
allowlist. It resolves each host, fails closed if any answer is private,
loopback, link-local, reserved, or metadata space, and dials a validated numeric
IP to prevent DNS rebinding. Chromium requests are also checked per navigation,
redirect, and subresource. Browser contexts are new for each job; service workers
are blocked and downloads are disabled.

The image pins Node `26.15.1` on Debian Bookworm and Playwright `1.66.0` in the
lockfile. The official Node image publishes that exact tag for `linux/amd64` and
`linux/arm64/v8` ([Node image tags](https://hub.docker.com/_/node/tags?name=26.15.1-bookworm-slim)).
Playwright installs the matching Chromium build at image build time.
The Chromium launch does not pass `--no-sandbox`; the process runs as UID 1000
with a read-only root filesystem, dropped capabilities, `no-new-privileges`,
bounded CPU/memory/PIDs, and a separate egress proxy. The host must support the
Chromium user-namespace sandbox under its seccomp policy; launch failure is a
capture failure. Do not add `SYS_ADMIN` or disable the browser sandbox to make
it start.

Playwright documents Linux x64 and arm64 support and requires its package and
browser versions to match. Its official Docker image documentation recommends
non-root execution and a seccomp profile for untrusted pages, so this design
builds a custom Node image and uses the browser sandbox instead of adopting that
test-focused image. See [Playwright Docker guidance](https://playwright.dev/docs/docker)
and [supported browsers](https://playwright.dev/docs/browsers). The hosted CI
plan is an amd64/arm64 Buildx build without push; only CI can qualify image
buildability here. Mac mini, Agentlab, LAN, physical ARM hosts, and local Docker
are not available in this workspace. Native physical qualification stays in a
later phase.

## Migration and rollout

Migration `0030_capture_nodes.sql` creates the separate enrollment, role,
nonce, lease, and shared-slot tables; adds target provider and node assignment
columns; defaults every existing target to Cloudflare; and rejects node
assignment for API dashboards or unapproved nodes. Capture history stores the
provider and node identity, with local elapsed time in its own bounded field;
the existing `browser_ms` measurement remains the Cloudflare Browser Run
accounting input. It adds no Queue or Durable Object. The matching `schema.sql`
supports fresh local D1 initialization.

Migration-first rollout is: review and run local migration tests; apply the
additive migration before code that reads it; deploy Worker/API and assets with
`CAPTURE_NODE_ENABLED=false`; enroll and approve a node through Access; verify
heartbeat/version/health; then explicitly select the node for one browser
screenshot site. An offline or revoked assignment keeps the last good image and
reports unavailable; there is no automatic Cloudflare fallback and no hidden
Browser Run spend. API dashboards never receive a provider selector.

Rollback sets the feature flag false and explicitly assigns affected browser
sites back to Cloudflare through the Access-protected management API. Keep the
additive tables and columns during rollback; do not run a destructive down
migration. The migration has not been applied to any remote database in this
work.

## Integration still waiting on Phase 1

The API handlers, management API, migration, protocol modules, and UI controls
are additive files. They are not yet wired into `index.ts`, `admin.ts`, the
existing site renderer, the shared capture scheduler, or the common PNG
publisher. Those are the exact integration points that need Phase 1's final
provider request/result names. Phase 2 should rebase on merged Phase 1, then wire
the global slot into both the native Queue and local assignment paths, use the
common publisher for atomic D1/history/current-asset updates, and mount the
provider selector only when the feature flag is enabled. Until then this is a
focused disabled component slice, not a deployable end-to-end provider.

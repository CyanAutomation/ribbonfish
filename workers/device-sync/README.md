# Device synchronization and capture management

The service delivers a globally active playlist to enrolled devices. A
database stores versioned playlists, enrollment state, audit events and
scheduled capture state. Private object storage holds content-addressed images
from uploads, browser captures and API-rendered dashboards. Devices keep their
private keys; the service stores only their public keys.

## Services and environment configuration

`wrangler.toml` configures the device synchronization surface with management
routes disabled by default. The separate management surface enables them only
with the required identity controls. Deployment names, hostnames, account and
resource identifiers are environment-specific and are not listed in this guide.

The generic `wrangler.management.example.toml` file uses placeholders and is
not deployable as-is. Replace resource bindings in protected deployment
configuration; the template contains no live host or resource identifiers.

`wrangler.management.toml` configures a separate management surface with
database and object-storage bindings. Management requests require an identity
from the configured access provider and an authorized administrator allowlist.
Missing identity or allowlist configuration denies access. Keep the provider
policy and application allowlist aligned; audit events record the authenticated
identity.

Capture host allowlists are configured per environment and checked again
before a browser capture starts. Browser navigation may follow redirects and
load subresources, so the browser network must also block private and metadata
addresses across those requests before capture is enabled.

Screenshot renderers use the internal typed provider boundary documented in
[`docs/capture-provider-contract.md`](docs/capture-provider-contract.md). The
Cloudflare Browser Run implementation and its account budget policy remain the
default; API-dashboard rendering stays on its separate generated-capture path.

Local development uses Wrangler's `--local` mode and local database and object
storage state. The local command bypasses external identity checks only for
localhost. A remote browser binding can still consume the configured account's
usage.

## Local development

Install the pinned Wrangler dependency and run the tests and configuration
checks:

```sh
npm ci
npm run typecheck
npm test
npm run check:config
```

The type check emits temporary Worker declarations and checks TypeScript tests against Node globals, so Worker-only globals do not silently appear in the Node test environment. Worker sources are checked separately against Cloudflare bindings.

The type check verifies that the generated management Worker bindings match `wrangler.management.toml`. After changing those bindings, regenerate them with `npx wrangler types src/management-bindings.d.ts --config wrangler.management.toml --env-interface ManagementBindings --include-runtime=false --strict-vars=false`.

Initialize local D1, then start the local Worker:

```sh
npm run init:local
npm run dev
```

`npm run dev` places the panel files in local R2 storage before starting the
Worker. It bundles the browser app before publishing those files. Open
`http://localhost:8787/admin/`. Upload PNG files through the panel, stage a
playlist, then activate the revision. These commands use local D1 and R2 only.

The overview uses deterministic fleet findings for missing playlists, device
health and sync issues, active playlist assets, failed captures, unreviewed
schedules, and pending enrollments. Each finding includes its evidence, the
latest available timestamp, and a link to the relevant management list. The
overview reports when its snapshot was generated. The former fleet-wide model
advisory has been removed because its broad labels did not explain the signals
or provide a useful next step.

The management panel uses a shared, bounded A2UI v1.0 catalog and native DOM
adapter for the fleet summary, capture workbench, playlist-readiness, and Capture
Efficiency evidence summary surfaces. Reusable metric-card builders compose
cards, columns, and text across the fleet and Capture Efficiency views. The fleet
and Capture Efficiency summaries remain read-only; links are fixed in application
code. The playlist-readiness surface presents deterministic checks and the JEV
shadow assessment, with only a revision-bound action to request another
assessment.

Each screenshot site also has a capture intelligence workbench. It presents
next due time, screenshot age, up to ten recent change markers, measured and
reserve-estimated Browser Run p50/p90, failures, retries, the latest scheduled
JEV suggestion, risk, reason, and observed result. The workbench uses a separate
fixed A2UI template and allowlisted `Button` actions: assess current signals or
confirm an eligible one-time skip. Manual on-demand assessments remain
advisory; an operator must confirm those skips. Scheduled background assessment
can apply one due-time skip automatically when both JEV confidences are at
least 0.8, risk is at most 0.5, recent screenshot hashes are stable, the image
is fresh and present, and no failure or active capture job exists. The scheduler
rechecks these conditions at the due time, audits the decision, and cancels the
skip if any safeguard changes. Applying it advances the next due time by one
configured interval; persistent intervals, reserves, selectors, and playlist
activation remain operator-controlled.

JEV receives bounded, sanitized operational summaries through a separate
server-side adapter. It does not receive screenshot pixels, device identifiers,
playlist identifiers, raw error details, or URL query or fragment values. The
capture assessment validates answer types, choices, probabilities, confidence,
and score ranges. JEV can suggest an operator review of the accounting reserve
only when at least 20 measured samples, 80% measured-header coverage, measured
p90 at most half the reserve, and JEV confidence of at least 0.8 support the
cue. Duration metrics are usage evidence, not proof that visible page content
was complete. The JEV reserve suggestion never applies a new value.

Playlist versions include a deterministic readiness panel before activation.
It reports missing assets, capture freshness, disabled capture items,
unreviewed schedules, and enabled devices that would receive the revision. An
on-demand typed JEV readiness assessment is recorded as shadow evidence and
compared with later activation and device-sync outcomes; it cannot approve or
block activation. The Worker checks readiness again during activation and
rejects deterministic blockers. Apply migration
`0021_playlist_readiness_assessments.sql` along with the capture migrations
below before deploying the management Worker and admin assets.

Screenshot site cards also let an administrator review the latest stored
screenshot as complete, incomplete, or uncertain. Reviews are tied to a
specific retained capture, include the reviewer and timestamp in the audit
trail, and do not change the capture schedule. Capture Efficiency reports the
three review-label counts separately from JEV's changed, unchanged, validator,
budget, failed, and unobserved outcomes. It also counts reviewed screenshots for
JEV skip suggestions only when the successful screenshot job matches the
suggestion's scheduled due time. Validator-only results, failures, budget
deferrals, and unmatched screenshots do not count as reviewed JEV outcomes.
These summaries are observational; quality labels are not yet sent to JEV and
do not enable JEV to change readiness settings.

Configure `OPENROUTER_API_KEY` as a secret on the management Worker before using
JEV. The key is read only by the Worker. Requests use the pinned
`~typesafe/jev-latest` model and send structured state objects with server-owned
question schemas. The fleet A2UI renderer is bundled with esbuild and keeps its
navigation targets fixed in application code.

Background capture assessment uses the effective `CAPTURE_ANALYSIS_MODE`
binding on the deployed management Worker. Verify that value in Cloudflare's
Workers & Pages dashboard under `ribbonfish-mgmt` → **Settings** → **Variables
and Secrets**, checking the deployed Worker configuration. Do not infer the
live value from `wrangler.management.toml`: the checked-in value is `shadow`,
while the management deployment command currently overrides it to `automatic`.

In `shadow` mode JEV continues recording decisions but cannot execute automatic
schedule actions. At due-time dispatch, any already-staged automatic one-time
skip is cancelled with an audit reason and removed; the screenshot remains
eligible for the normal queue gates. Switching back to `automatic` does not
restore a cancelled approval. Operator-confirmed one-time skips remain usable
in `shadow` mode. To roll back automatic actions, set the deployed management
Worker's `CAPTURE_ANALYSIS_MODE` to `shadow` through the normal configuration
and deployment process, then verify the effective value in Cloudflare. The next
due dispatcher tick cancels staged automatic skips and queues eligible captures.

The scheduled management Worker assesses up to three active
playlist targets per tick during the five minutes before they are due and
stores one decision per target and due time for 30 days. Its bounded state
includes up to 500 duration attempts from the trailing 30-day review window,
split by measured, reserve-estimated, and unknown source, with measured p50/p90,
failure and retry counts, and readiness mode. The duration API includes the exact
admin-configured selector for each attempt; JEV receives only whether a selector
was configured. In automatic mode, only a gated `defer_once` recommendation can
advance one due opportunity; other decisions and errors leave the normal
capture in place. The latest
assessment appears in each target's schedule details. The stored record
contains the bounded input summary, provider response and model for evaluation;
no screenshot pixels are sent. Apply migrations `0010_capture_decisions.sql`,
`0015_capture_duration_samples.sql`, `0024_capture_intelligence_evaluation.sql`,
and `0025_capture_automatic_schedule_actions.sql` before deploying this code.
Current high-confidence gates remain strict; the
production evidence is still too sparse to reduce them or to enable persistent
interval changes.

Background recommendations also require both JEV answer confidences to be at
least 0.8 in addition to the existing freshness, hash-stability, asset, and
error checks. Each scheduled job records its due time so a completed screenshot
can label the matching shadow suggestion as followed by changed or unchanged
content. Validator shortcuts, failures, and budget deferrals are reported
separately because they do not verify screenshot content. This feedback remains
automated one-time skip only after deterministic due-time checks pass. Persistent
interval and reserve changes remain disabled. The management panel has a
separate Capture efficiency and Browser Run usage module that reports these
outcomes alongside daily accounted Browser Run time and total durations
across retries, separated between `X-Browser-Ms-Used` and the reserve estimate.
The module now also shows per-site measured p50/p90 and header coverage,
reserve-estimated totals, failure/retry counts, current reserve, readiness mode,
and a possible-overestimate review cue. The cue requires at least 20 measured
samples, 80% header coverage, and measured p90 at most half the configured
reserve. It is not an automatic reserve change. Existing jobs have no
per-attempt timing rows and remain unavailable to the duration API. Apply
migrations `0013_capture_efficiency_audit.sql` and
`0015_capture_duration_samples.sql` before deploying these changes.

Migration `0011_interval_defaults.sql` sets existing capture targets to 24 hours
and playlist rotations to 90 seconds. It assigns the active playlist a new
revision token so agents fetch the migrated rotation interval.

`init:local` is only for a fresh local database. It applies `schema.sql` and
records the migrations already represented by that schema. Production schema
changes use `npm run migrate:management`.

Migration `0030_capture_admission_hold.sql` adds the default-open durable
maintenance hold that blocks new capture-job inserts while leaving accepted
Queue work drainable. Its API, compatibility guarantees, and future drain
procedure are documented in [`docs/capture-admission-hold.md`](docs/capture-admission-hold.md).
Migrations `0006_asset_reconciliation.sql` and `0007_capture_validators.sql` add
the asset registry and sweep cursors, then nullable source-validator metadata.
Apply migrations with `npm run migrate:management` before deploying code that
uses those features.

Migration `0008_device_health.sql` adds latest device reports, five-minute
history samples, and health transition events. Apply it with
`npm run migrate:management` before deploying device-health reporting.

Migration `0009_capture_skip_approvals.sql` adds one-time, due-time-bound
operator approvals for screenshot skips. Apply it with
`npm run migrate:management` before deploying code that confirms screenshot
skips.

Migration `0012_site_schedule_review.sql` records whether each site schedule
has been reviewed, while preserving existing sites as reviewed. Apply it with
`npm run migrate:management` before deploying the site-first admin flow.

Migration `0015_capture_duration_samples.sql` stores per-attempt Browser Run
duration, source, reserve snapshot, elapsed times, outcome, and readiness mode
for 90 days. Apply it with `npm run migrate:management` before deploying the
duration API, Capture Efficiency summary, or JEV duration advisory.

Migration `0016_capture_intervals.sql` adds the 3-hour and 12-hour screenshot
schedules while preserving existing capture targets and their related records.
Apply it with `npm run migrate:management` before deploying code that accepts
the expanded interval set.

Migration `0022_capture_quality_reviews.sql` stores audited completeness
labels for retained browser screenshots and removes a label when its screenshot
history row is pruned. Apply it with `npm run migrate:management` before
deploying the screenshot review control or the quality-label summary.

Migration `0024_capture_intelligence_evaluation.sql` adds capture-policy
versions, Browser Run usage-header status per attempt, and structured reasons
for incomplete screenshot reviews. Capture Efficiency uses these fields to
report JEV advice separately from gated actions, observed and mature-unobserved
outcomes, review reasons, and readiness failures. The daily forecast keeps its
existing total and adds separate measured, reserve-estimated, and unclassified
projections. Apply it with `npm run migrate:management` before deploying the
updated management Worker or admin assets. Existing timing rows are preserved
with `legacy_unknown` header status and are not retroactively treated as
measured.

API driven dashboards use the shared capture queue, target/history records, R2
asset store and playlist delivery flow. Uptime Kuma and Atlassian Statuspage
sources normalize into a common model and render to PNG with resvg WebAssembly
inside the management Worker. These captures bypass Browser Run budgets and
duration accounting. `API_STATUS_ALLOWED_HOSTS` is empty by default, allowing
hostnames that pass the adapter's syntax checks; a nonempty comma-separated
list restricts sources to those exact hostnames. The management Worker keeps
Cloudflare's `global_fetch_strictly_public` compatibility flag enabled for
public Internet routing. Apply
`0017_api_dashboards.sql` and `0027_api_dashboard_host_request_stats.sql`
before deploying the host-aware request limiter. Setup, request
volume, source rules, rendering proof and limitations are in
[`docs/api-driven-dashboards.md`](../../docs/api-driven-dashboards.md).

The local management config uses a remote browser binding so screenshot Quick
Actions can run during development. Queue messages and database/object storage
state remain local, while remote browser requests consume the configured
account's usage. The capture placeholder image is included with management assets.

Continuous integration runs build, test and configuration checks. Deployment
credentials and environment-specific resources are managed outside this guide.
Apply each database migration through the approved process before deploying
code that depends on it. Keep environment identifiers and access credentials
in protected deployment configuration, and enable captures only after the
browser binding, queues, host policy and usage limits are ready.

Capture jobs are written to a database outbox before they are sent to the
capture queue. The once-per-minute dispatcher retries failed queue
publishes with a capped backoff and republishes queued jobs that have not been
claimed within five minutes initially, increasing to a thirty-minute cap for
later resends. Republishes keep the same job ID, so duplicate deliveries are
safe. Capture retries and interrupted queue deliveries are also staged in D1
with bounded recovery backoff. The dead-letter queue consumer only records
recovery state; it never renders or captures. Keep the main consumer at batch
size one and concurrency one so scheduled, manual, and recovered work all use
the same serial capture path. The management dashboard marks captures stale
after two missed intervals and shows pending recovery attempts.

## Management API

The browser panel at `/admin/` and the JSON routes share the same production
authorization boundary. The complete privileged API contract is
[`openapi.management.yaml`](openapi.management.yaml). It records request and
response shapes, status codes, validation limits, pagination, side effects, and
retry guidance. It covers only `/admin/api` on the separate management Worker;
it is not a public device API specification.

In production, Cloudflare Access must admit the request and the Worker must
read an identity whose email exactly matches `ADMIN_ALLOWED_EMAILS`
(case-insensitive). The administrator surface has no independent API token or
per-route OAuth scopes. Missing Access identity returns plain-text 401, and an
identity outside the allowlist returns plain-text 403. Local development
bypasses the external identity check only in Wrangler's local mode. The main
device-sync Worker keeps `ADMIN_ENABLED=false`, so its `/admin` paths return
404.

A service-token-only request has not been verified to provide the Access
identity email required by the Worker, so it is not a documented alternate
credential.

JSON application errors are `{ "error": "..." }`; Access and method errors
are plain text. API responses use private, no-store headers. There is no
`Idempotency-Key` support: GETs are safe to retry, but check current state or
the audit trail before replaying a state-changing request after a timeout.
Uploading identical PNG bytes is content-addressed and returns the existing
digest with 200.

| Method and path | Behavior |
| --- | --- |
| `GET /admin/api/overview` | Devices, playlist revisions, current pointer, missing active assets, unresolved asset integrity issues, recent audit events, and capture usage forecast |
| `GET /admin/api/capture-forecast` | Current daily Ribbonfish Browser Run usage, free-plan quota, and per-site forecast; read-only |
| `GET /admin/api/capture-admission` | Read the durable maintenance hold; fails closed if control state is unavailable |
| `PATCH /admin/api/capture-admission` | Pause or resume new capture admission with `{ "paused": boolean }`; real transitions are actor-attributed and audited |
| `GET /admin/api/intervals` | Supported capture and rotation values and defaults |
| `GET /admin/api/capture-decisions` | Latest non-pending decision for enabled capture targets; at most 1,000 rows |
| `POST /admin/api/jev/capture-assessment` | Request an advisory assessment for `{capture_id}`; rate limited and recorded, with no schedule mutation |
| `POST /admin/api/jev/playlist-readiness-assessment` | Record an advisory assessment for `{playlist_id, revision}`; deterministic blockers still control activation |
| `GET /admin/api/enrollment-requests` | List unexpired pending device requests, including the physical fingerprint |
| `POST /admin/api/enrollment-requests/{request_id}/approve` | Approve the exact pending public key; body `{}` |
| `POST /admin/api/enrollment-requests/{request_id}/reject` | Reject the exact pending request; body `{}` |
| `POST /admin/api/enrollment-codes` | Create a legacy one-time code with `{"expires_in_minutes":30}`; returned once |
| `GET /admin/api/api-dashboards` | List at most 100 API-rendered dashboards and bounded recent metrics |
| `POST /admin/api/api-dashboards` | Create an API-rendered dashboard from a name, source configuration, viewport, optional layout/comparison mapping, and 60/300-second interval |
| `PATCH /admin/api/api-dashboards/{dashboard_id}` | Update dashboard name, enabled state, interval, viewport, sources, layout, or comparison mapping |
| `POST /admin/api/capture-sites` | Register or restore a URL/viewport target; a new target starts at 24 hours pending schedule review |
| `GET /admin/api/captures/{capture_id}/duration-samples` | Bounded per-attempt Browser Run duration samples and source-separated summary; read-only |
| `POST /admin/api/captures/{capture_id}/quality-review` | Upsert a retained screenshot quality label, optionally with a reason for `incomplete` |
| `POST /admin/api/captures/{capture_id}/skip-once` | Confirm an eligible screenshot skip bound to the exact due timestamp; returns 202. Do not use on API-dashboard targets: the current dispatcher ignores their skip approvals |
| `PATCH /admin/api/captures/{capture_id}/name` | Set or clear a site's optional display name |
| `PATCH /admin/api/captures/{capture_id}/readiness` | Set or clear an optional CSS readiness selector without changing schedule |
| `PATCH /admin/api/captures/{capture_id}` | Review or change a target schedule; body `{"capture_interval_seconds":21600}` |
| `DELETE /admin/api/captures/{capture_id}` | Disable a screenshot site or API dashboard and cancel queued work; existing playlist images and history remain |
| `POST /admin/api/captures/{capture_id}/run` | Queue a screenshot or dashboard render now; response confirms acceptance only and queue/rate/budget controls still apply |
| `POST /admin/api/assets` | Upload one PNG body with `Content-Type: image/png`; returns SHA-256 and byte size |
| `GET /admin/api/assets/{sha256}` | Read a private PNG referenced by a playlist, target, or retained capture history |
| `POST /admin/api/playlists` | Stage an immutable revision from PNG assets and/or reviewed capture site IDs |
| `GET /admin/api/playlists/{playlist_id}/{revision}/readiness` | Read deterministic activation blockers, device update needs, and stored assessment |
| `GET /admin/api/playlists/{playlist_id}/{revision}` | Read a revision and its ordered image and capture references |
| `DELETE /admin/api/playlists/{playlist_id}` | Delete every revision of an inactive playlist and its D1 references; active playlist is protected |
| `PUT /admin/api/active-playlist` | Activate or roll back to an existing revision; readiness is checked again |
| `GET /admin/api/devices/{device_id}/health` | Latest validated report, current derived health status, and up to 50 recent health transitions |
| `GET /admin/api/devices/{device_id}/health-history?limit=100&since={unix_ms}` | Five-minute health samples and health transitions; default window is 30 days, maximum 500 rows per stream |
| `POST /admin/api/devices/{device_id}/rotate` | Replace a legacy token and return it once; key-based devices need a new approval |
| `PATCH /admin/api/devices/{device_id}` | Enable or disable a device; body: `{"enabled":false}` |
| `DELETE /admin/api/devices/{device_id}` | Permanently remove a device and health history; pending enrollment requests for its ID are rejected |

The browser panel uses these same routes and server-side validators:

| UI flow | Programmatic routes |
| --- | --- |
| Fleet overview, forecast summary, recent decisions, enrollment queue, and dashboard list | `GET /admin/api/overview`, `/admin/api/capture-decisions`, `/admin/api/enrollment-requests`, `/admin/api/api-dashboards`, `/admin/api/intervals` |
| Site registration and settings | `POST /admin/api/capture-sites`; `PATCH /admin/api/captures/{capture_id}`, `/name`, and `/readiness`; `DELETE /admin/api/captures/{capture_id}` |
| Capture workbench | `POST /admin/api/captures/{capture_id}/run`, `/quality-review`, and `/skip-once`; `POST /admin/api/jev/capture-assessment` |
| Playlist editing and activation | `POST /admin/api/assets`, `POST /admin/api/playlists`, `GET /admin/api/playlists/{playlist_id}/{revision}`, `GET .../readiness`, `GET /admin/api/assets/{sha256}`, `POST /admin/api/jev/playlist-readiness-assessment`, `PUT /admin/api/active-playlist`, `DELETE /admin/api/playlists/{playlist_id}` |
| Device health and administration | `GET /admin/api/devices/{device_id}/health` and `/health-history`; `PATCH` or `DELETE /admin/api/devices/{device_id}`; `POST /admin/api/devices/{device_id}/rotate` |
| API dashboard setup and maintenance | `GET` and `POST /admin/api/api-dashboards`; `PATCH /admin/api/api-dashboards/{dashboard_id}`; `POST /admin/api/captures/{capture_id}/run`; `DELETE /admin/api/captures/{capture_id}` |
| Enrollment decisions | `GET /admin/api/enrollment-requests`; `POST /admin/api/enrollment-requests/{request_id}/approve` or `/reject`; legacy provisioning through `POST /admin/api/enrollment-codes` |

Tabs, selected rows, expanded panels, image zoom, confirmation dialogs, and
unsaved form drafts are browser presentation state; they do not represent
server-side domain changes. The UI consumes the forecast projection from the
overview, so the standalone `GET /admin/api/capture-forecast` is also useful
for API clients. The detailed cursor-based `GET
/admin/api/captures/{capture_id}/duration-samples` is API-only; the panel shows
its bounded summary through the overview instead. These are presentation/read
choices, not missing management actions.

Confirmed follow-up proposal, outside this documentation-only contract change:
thread the authenticated operator through manual capture queue requests and
append an audit event for `POST /admin/api/captures/{capture_id}/run` (also used
by API dashboard Quick Actions). The current handler creates or reuses a
queued job but does not attribute that request in `audit_events`. The route
exists and is Access-protected; only the audit trail needs a separately scoped
change.

Also scope a follow-up to reject API-dashboard targets in
`POST /admin/api/captures/{capture_id}/skip-once` (or deliberately implement
dashboard skip consumption). The current route can accept and audit a
qualifying API-dashboard approval, but the dispatcher consumes skip approvals
only for browser-screenshot targets; API-dashboard renders therefore continue
on schedule. The browser UI only offers this action for screenshot targets.

The router applies `ADMIN_ENABLED`, Access identity, and
`ADMIN_ALLOWED_EMAILS` checks in `src/admin.ts` before dispatch. Request size
and JSON parsing are shared through `src/admin-request.ts`; capture URL,
viewport, selector, and interval validation live in the shared capture and
interval modules. Playlist payloads, dashboard sources, and device signatures
are validated by their server modules. Browser controls do not replace those
checks.

### Device synchronization boundary

The separate Worker configured by `wrangler.toml` serves the device protocol;
it keeps `/admin` disabled. `GET /healthz` is an existing minimal readiness
check and is unauthenticated. The device data routes use enrollment credentials
or per-device authentication:

- `POST /v1/enroll` consumes a legacy one-time provisioning code.
- `POST /v1/enrollment-requests` verifies an Ed25519-signed device request;
  it grants no content access until an administrator approves the exact key.
- `POST /v1/telemetry`, `GET /v2/playlist`, and `GET /v3/playlist` authenticate
  each enabled device using its Ed25519 signature or legacy bearer token.
- `GET /v2/assets/{sha256}` applies the same per-device authentication and only
  serves assets assigned to the active playlist. R2 is not public.

The management `GET /admin/api/assets/{sha256}` has a separate Access and
allowlist boundary and only returns an asset that is referenced by a playlist,
capture target, or retained capture history. Neither route grants direct R2
access. `GET /healthz` reports only `{ "status": "ok" }` or
`{ "status": "degraded" }`; a degraded response has status 503.

`GET /admin/api/capture-forecast` returns `generated_at`, `plan`, `quota_scope`,
`other_account_usage_included`, `daily_usage`, and a `forecast` object. The
forecast includes a daily total, completeness flag, quota and Worker-budget
limits, and one entry per reviewed site in the active playlist. Each entry
reports its interval, expected captures per day, runtime estimate, sample count,
runtime source, and predicted milliseconds per day. The runtime is the average
of that site's retained successful screenshot samples (up to 10 per site and
30 days). Sites without samples use the active sites' weighted runtime average;
the forecast stays incomplete until some active site has a sample. Changing a
site interval through `PATCH /admin/api/captures/{capture_id}` changes the next
forecast response. The overview API includes the same projection under
`capture_efficiency.forecast`.

The free-plan allowance is 600,000 ms per UTC day. The reported `daily_usage`
and projection cover Ribbonfish's captures only; Cloudflare shares browser
hours across the account, and usage from other Browser Run workloads is not
included. The projection assumes every scheduled capture starts Browser Run;
trusted unchanged validators may reduce real usage, while manual runs and
failures can increase it. Cloudflare's Browser Run dashboard remains the
account-wide source of actual usage.

`GET /admin/api/captures/{capture_id}/duration-samples` accepts `since` as Unix
milliseconds, `limit` from 1 to 100, and the paired pagination cursor
`before` plus `before_sample_id`. `since` is clamped to the retained 90-day
window. The response includes one row for every attempt that started Browser
Run, including failed attempts, measured or reserve-estimated milliseconds,
the reserve value in force, Browser Run and capture elapsed time, readiness
mode and configured selector, and outcome. Validator hits and budget deferrals
do not start Browser Run and therefore do not create duration rows. Its source-separated summary is
capped at 50,000 rows and reports whether the cap was reached. The overview's
per-site duration summary covers the most recent 30 days.

`browser_ms` is the Browser Run usage header or the configured reserve fallback.
`browser_run_elapsed_ms` is Worker-measured wall time around the Quick Action;
`capture_elapsed_ms` also includes receiving and storing the screenshot. Neither
includes queue wait, and none of these timing values proves that important page
content had finished rendering. To establish a safe faster readiness policy,
compare repeated candidate screenshots with a reviewed settled screenshot and
check the page-specific content that must be visible.

`GET /admin/api/intervals` returns the seven supported values and defaults:
capture values are 900, 1800, 3600, 10800, 21600, 43200, and 86400 seconds (default 86400);
rotation values are `30s`, `60s`, `90s`, `120s`, and `5m` (default `90s`).
Playlist staging accepts `rotation_interval` and defaults it to `90s` when
omitted. Register a site first with `POST /admin/api/capture-sites`, then review
or amend its schedule with `PATCH /admin/api/captures/{capture_id}`; saving the
default interval confirms the schedule. Playlist staging accepts existing
`capture_id` values only after their schedules have been reviewed. The target is
shared by every playlist revision that references the same canonical URL and
screenshot size, so changing its interval changes that shared schedule. The
shortest supported interval is 15 minutes
(up to 96 captures per target per day); frequent schedules share the daily
browser runtime budget and queue capacity. To change rotation, stage a new
playlist revision with the desired value and activate it with
`PUT /admin/api/active-playlist`. Read current values through the overview,
playlist revision, or device playlist APIs.

Each site can optionally set a CSS selector that Browser Run waits for before
taking the screenshot. Leave it blank to keep the existing
`domcontentloaded` behavior. Use a selector only when it marks the content that
must be visible; waiting for that element does not change the capture interval.

The Sites section manages page URLs and schedules independently. Playlist
editing selects from reviewed sites in that library. Registering a site does
not start scheduled captures; the Worker schedules targets referenced by the
active playlist. Removing a site disables its scheduler and hides it from the
library while retaining saved playlist images and capture history. Registering
the same URL and screenshot size again restores the site and its existing
schedule.

Playlist staging verifies every referenced object exists in R2 with the declared
size. A webpage slot references a reusable URL/viewport capture target and
starts with a bundled holding PNG. The first scheduled capture runs after the
playlist is activated. The Worker only schedules targets referenced by the
active playlist. Capture settings accept public HTTPS URLs without embedded
credentials, intervals of 900, 1800, 3600, 10800, 21600, 43200, or 86400 seconds, and viewports up to
3840×2160. Authenticated pages and browser interaction are not supported.

Activation updates the single global pointer only after a revision exists.
Editing a revision creates a new immutable revision. You can keep or remove its
existing images and webpage items, then add uploads or reviewed sites; the source
revision stays unchanged. Uploads, holding images, and screenshots share the
same PNG validation, SHA-256 naming, size limit, and R2 storage helper. When a
capture succeeds, the playlist slot points at the new digest, so devices receive
a changed playlist ETag and download the screenshot through their existing
asset route. Failed captures keep displaying the last successful image. Each
target retains at most 10 images for up to 30 days, then returns to its holding
image.

Cron runs each minute and queues due captures from D1. Leased, cursor-based asset
reconciliation checks up to 40 R2 objects and 40 distinct D1 references per
pass, then resumes from the saved cursors on the next minute until both
inventories are scanned. After a complete scan it waits 15 minutes before
starting another by default (`ASSET_RECONCILIATION_INTERVAL_SECONDS`); history
cleanup runs when a scan completes. Set the variable to `0` to scan continuously.
This reduces repeated full-inventory work when the bucket is small while keeping
large scans moving one bounded page per minute. It checks
all playlist revisions plus holding/current images and capture history. Untracked
legacy objects get a 24-hour grace period; unattached uploads are staged for up
to seven days. Missing current screenshots are cleared, a missing holding PNG is
restored when the published source matches its recorded hash and size, and
missing playlist images appear as integrity issues without changing immutable
revisions. It handles up to three missing D1 references per pass and resumes
before any remaining issues. R2 deletion failures remain claimed and are retried
on later passes.
The consumer uses one message and one concurrent capture, coalesces each target
to one open job, caps pending jobs at 100, spaces Browser Run requests by 10
seconds, and applies a daily browser-time budget (10 minutes by default,
reserving 60 seconds for a capture when Browser Run usage is unavailable).
Transient errors retry at
60 and 180 seconds; budget/rate deferrals wait for a later Cron tick. Check
current account Browser Run quotas before enabling production capture.
Deleting a playlist removes its revisions and image references from D1, while
content-addressed PNG objects remain in R2 for reuse. The UI uses text-only DOM
rendering and applies a restrictive content security policy. The approval UI
shows the complete device fingerprint and asks the operator to compare it with
the code physically displayed by that device. Approval binds that exact key to
the device ID, disables any previous token for that device, and records an
audit event. Rejection leaves the device unable to sync. Secrets and raw public
keys are never returned by management APIs or written to audit metadata.

Device sync and health reporting use the following device API:

- `POST /v1/enrollment-requests` verifies a request signed by the device's
  Ed25519 key and creates or polls a pending approval. It grants no content
  access. Pending requests expire after 24 hours; the device retries with the
  same identity. Enrollment requests are rate limited to 30 per minute per
  source IP as an abuse-control measure.
- `GET /v2/playlist` returns the original active playlist shape with conditional
  ETags for strict legacy clients.
- `GET /v3/playlist` returns the active playlist with conditional ETags and an
  optional UTC Unix-millisecond `captured_at` on fresh browser screenshot
  assets. Capture timestamps are included in v3 revisions; they do not alter
  asset bytes or SHA-256 values.
- `GET /v2/assets/{sha256}` returns an asset only when it is in the active playlist.
- `POST /v1/telemetry` accepts an authenticated, schema-versioned health report up to 8 KiB. Reports include agent lifecycle/version, sync status and applied revision, per-display connector and last-frame status, and optional host uptime, one-minute load, available memory, state-volume free space, and CPU temperature. Error fields use a fixed code list; reports never include logs, credentials, or raw error text.

Agents send a report at startup, after a health transition, once every five minutes, and
at shutdown when they can reach the Worker. The management Worker timestamps
receipt, keeps the latest report, records at most one sample per five-minute
bucket, and stores transition/restart events. Samples and events older than 30
days are removed by the hourly scheduled cleanup. Dashboard health is derived
from server receipt time: a report is stale after 15 minutes and offline after 25
minutes; reported output or sync failures show as degraded. Disabled devices
show as disabled, and devices that have never reported show as unknown.
The one-minute scheduled pass records stale/offline transitions and the next
report records recovery in that same event history.

The admin `last_seen_at` value is derived from the latest health report,
normally received every five minutes. Playlist polling does not write device
activity to D1. For static playlists, a matching ETag is checked from the
active playlist row and capture-slot existence before loading the asset lists.
Dynamic capture playlists still resolve their current screenshot state before
returning `304`.

Before every capture, the Worker sends a bounded `HEAD` request to the recorded
target URL with its saved ETag and Last-Modified validators. Any recorded target
whose URL passes `CAPTURE_ALLOWED_HOSTS` is checked; no separate validator-host
configuration is required. Browser Run is skipped only when the response says
the resource is unchanged and the current R2 image is present and intact.
Redirects, errors, missing validators, changed validators, and missing or
inconsistent cached images fall back to a screenshot. A validator may not track
all changes that affect a rendered page, so validator-only results are reported
separately from screenshot-verified outcomes.

The management UI uses private browser caching: HTML is fresh for 60 seconds,
JavaScript and CSS for five minutes, and the holding image for one hour. Each
asset has an R2 ETag; stale browser entries can revalidate with a metadata-only
R2 `HEAD` and receive `304` without reading the object body. API responses remain
`no-store`, and private assets are not shared through a public edge cache.

New devices enroll automatically when `RIBBONFISH_SYNC_URL` and
`RIBBONFISH_DEVICE_ID` are configured and no legacy device token exists. The
agent creates a persistent Ed25519 identity in `/var/lib/ribbonfish/device-key`
with mode `0600`, displays the device ID and grouped fingerprint on its output,
and retries the signed request if the Worker is temporarily unreachable. An
operator opens the production console, compares the complete fingerprint with
the physical display, then approves or rejects the request. After approval the
device begins polling and downloads the active playlist. Existing token-based
devices continue to work with their token file. If an existing device has lost
that file, its new key request is marked as a replacement in the console, and
approval replaces the token with key-based authentication. Legacy
`POST /v1/enroll` remains available for devices already provisioned with
one-time codes.

The rate-limit binding uses Cloudflare's per-location rate limiter, which is
approximate rather than a globally exact quota. It complements signature
validation and the approval step.

## Playlist publishing

The panel can stage and activate playlist revisions. A trusted Wrangler script
is also available for scripted releases:

```sh
```sh
node scripts/publish-playlist.ts defaults/default-playlist.json --activate \
  --config "$SERVICE_CONFIG" \
  --database "$DATABASE_BINDING" \
  --bucket "$ASSET_BUCKET_BINDING"
```

The script calculates SHA-256 hashes and sizes, uploads immutable objects under
`assets/<sha256>`, and records a new D1 revision before moving the active
pointer. Objects stay available while any revision references them. The
scheduled asset sweep removes an object after its final D1 reference is removed.

## Existing environment provisioning

Apply pending database migrations through the environment's approved
deployment process before deploying code that depends on them. The device
synchronization surface keeps management routes disabled; the management
surface requires the configured identity controls.

Use the authorized management interface to issue or revoke device credentials.
Keep databases private and do not place enrollment credentials in logs, issues,
or chat.

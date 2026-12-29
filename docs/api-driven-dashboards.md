# API driven status dashboards

API dashboards use the existing Ribbonfish capture queue, D1 capture targets,
capture history, R2 content addressed asset store, and playlist capture slots.
They do not use Browser Run, a browser binding, a separate image service, or a
second device delivery path. The Raspberry Pi agent receives the generated PNG
as an ordinary playlist asset.

## Configure

`API_STATUS_ALLOWED_HOSTS` on the management Worker is an optional comma
separated list of exact hostnames. When it is empty or unset, any hostname that
passes the adapter's hostname syntax checks is accepted. As soon as one or
more hostnames are listed, they form an exact-match allowlist. Keep any
configured list in Worker settings or local environment configuration rather
than source control. Requests use HTTPS, manual redirect handling, an 8 second
timeout, a 1 MB response limit, and schema/workload caps. The adapters reject
IP addresses, single-label hosts, and local or reserved host suffixes.

The management Worker enables Cloudflare's `global_fetch_strictly_public`
compatibility flag. This routes global `fetch()` requests as public Internet
requests instead of using a zone's origin-routing path; the Worker has no
private-network VPC binding. Keep this flag enabled when the host allowlist is
empty. The empty list is intentionally permissive for hostnames; populate it
when administrators should be limited to a known set of source hosts. See
[Cloudflare's compatibility flag documentation](https://developers.cloudflare.com/workers/configuration/compatibility-flags/#global-fetch-strictly-public).
No API credentials are supported or needed.

In **Capture dashboards**, choose **Add an API status dashboard**. Add sources
with the structured editor, choose 1920 by 1080 or another supported resolution,
and select a one or five minute interval. The optional advanced JSON editor is
available for bulk edits. A source entry looks like:

```json
{
  "id": "region-a",
  "provider": "uptime-kuma",
  "display_name": "Production region A",
  "enabled": true,
  "hostname": "monitor.example.org",
  "slug": "production-a",
  "poll_interval_seconds": 300
}
```

`poll_interval_seconds` is optional, accepts `60` or `300`, and defaults to
`60`. Kuma definition polling can also be reduced by the worker's 15-minute
cache when the origin's cache directives allow it.

Exact duplicate provider/hostname/slug entries share one fetch. Distinct
sources on the same hostname use a shared per-capture request queue: at most
one request, including response-body reads, is active for that hostname, with
at least 250 ms between request starts. Different hostnames can still be
queried concurrently. This also serializes Kuma's status-page and heartbeat
requests so they do not produce a two-request burst.

Atlassian Statuspage sources use `"provider": "atlassian-statuspage"` and a
`hostname`; they do not need a slug. See
[`examples/api-dashboard/config.example.json`](../examples/api-dashboard/config.example.json)
for a generic seven source configuration. Replace example hostnames and slugs
with the values managed by your organization. Source names, actual hostnames,
and customer identifiers are deliberately absent from this repository.

Capture sites is reserved for Browser Run webpage screenshots. API dashboards
have a separate home tile and page. The structured editor validates fields as
you edit; saving preserves source IDs, order, enabled state and optional JSON
properties. Individual sources can be disabled without treating them as failed
or stale. A dashboard can be manually refreshed, enabled or disabled, removed,
and added to any playlist using the existing playlist editor. Playlist
assignment starts normal scheduled captures on the management Worker’s one
minute Cron.

### Display layouts

API dashboards default to **Source cards**, preserving the existing layout for
stored dashboards and unrelated source sets. Choose **Service comparison grid**
when two or more sources describe explicitly matched services across regions or
providers. The grid uses configured group and row order, then configured source
order for columns. It never matches by display name. Each row maps an explicit
provider component ID to each source ID; omitting a source mapping displays
`Not mapped`, and a mapped ID absent from a successful response displays
`Missing service`. A non-fresh source displays `Unconfirmed` or `Feed
unavailable` for every mapped cell, so cached health is not shown as current.
Provider services that are not mapped appear in a source-specific `Other
services` group. Provider groups are retained where available; extra service
rows are ordered by name and then provider ID. The full source cards render
when a comparison cannot fit the viewport or has fewer than two
active sources, keeping heterogeneous sets readable. At the minimum 640 by 360
viewport, a dense grid falls back to cards to preserve the minimum cell height.
The admin source-health section exposes provider component IDs in a collapsed
list for mapping edits. In the dashboard editor, select **Service comparison
grid**, expand that ID list for each source, and enter one comparison row per
logical service. Copy each exact provider ID into that row's `component_ids`
map under the configured source ID. Saving and re-opening the editor uses the
same `layout` and `comparison` values that the create and patch APIs accept.
Service names are never used as an implicit mapping.

Comparison layout is configured through the existing authenticated
`POST /admin/api/api-dashboards` and `PATCH /admin/api/api-dashboards/{dashboard_id}`
routes. No new authorization boundary or database migration is required. An
example create request is:

```json
{
  "name": "Synthetic operations status",
  "capture_interval_seconds": 300,
  "width": 1920,
  "height": 1080,
  "layout": "comparison",
  "sources": [
    { "id": "west", "provider": "atlassian-statuspage", "display_name": "West", "enabled": true, "hostname": "west.example.org" },
    { "id": "north", "provider": "uptime-kuma", "display_name": "North", "enabled": true, "hostname": "north.example.org", "slug": "public" }
  ],
  "comparison": {
    "groups": [{
      "id": "customer-facing",
      "name": "Customer-facing services",
      "rows": [{
        "id": "search",
        "label": "Search",
        "component_ids": { "west": "cmp_a17", "north": "42" }
      }]
    }]
  }
}
```

Component IDs are exact provider IDs from the source data, not service names.
Use a unique row for each service identity; two identically named but distinct
components remain distinct unless an administrator deliberately maps both to
one row. Every row must explicitly map at least one source, while mappings may
be partial; omitted source cells are shown as **Not mapped**. IDs, labels,
groups and mapping references are validated by the Worker on create and update.
The admin editor exposes the same JSON configuration and saves it through the
same PATCH route; the API and admin configuration models have the same layout
and mapping fields. No API or storage schema change is needed for comparison.
To return to cards, PATCH
`{"layout":"cards","comparison":null}`. Existing stored configurations
without a `layout` field are interpreted as cards, so no migration is needed.

## Providers and status rules

Uptime Kuma reads the public status page configuration and heartbeat JSON. It
keeps public group and monitor order, maps documented status codes and cached
normalized health values, chooses the latest valid heartbeat, and reports
`ping` only when it is a valid non-negative measurement. Heartbeats older than
15 minutes are marked stale. Statuspage reads the public summary endpoint,
retains parent group relationships, and excludes group components from leaf
service health aggregation.

Both adapters persist independent endpoint metadata and send `If-None-Match`
and/or `If-Modified-Since` on later polls when the prior response supplied those
validators. A valid 304 reuses the matching cached data. Kuma keeps separate
metadata for status-page configuration and heartbeat data; a 304 heartbeat
keeps its original sample times, so revalidation cannot make an old heartbeat
look current. `Cache-Control: no-store` disables validator reuse for that
endpoint. Kuma's status-page definitions are reused for up to 15 minutes;
heartbeat data continues to refresh according to the configured source polling
interval. Sources accept `poll_interval_seconds` values of 60 or 300, defaulting
to 60. When a dashboard capture happens before the next source poll, the worker
reuses cached normalized status data when the origin's cache directives permit
it; `no-store` and `no-cache` always force revalidation. `max-age` and
`s-maxage` bound the reuse period, with `s-maxage` taking precedence;
`must-revalidate` and `proxy-revalidate` prevent reuse when the response has no
explicit freshness lifetime. Data older than 15 minutes is marked stale. A
source host or Kuma slug change invalidates its prior cache. Missing
validators cause a normal fetch. An unsolicited 304 or a response without
usable cached content is an unavailable source, never a healthy one.

### Bounded Uptime Kuma history

The adapter keeps current status, latency, transition time, and history as
separate values. It reduces actual heartbeat observations to versioned,
UTC-aligned two-hour buckets and stores the worst observed state in each bucket
in this order: down, degraded, maintenance, pending, unknown, operational. An
empty bucket means no observation; an observed `Unknown` remains a filled,
distinct state. The reducer does not fill gaps from current status or aggregate
uptime. New records are ordered and deduplicated by timestamp before reduction;
overlapping polls merge idempotently into existing buckets. Malformed and
future records are ignored, and bucket expiry runs even when a poll returns 304
or a monitor has no new data. A missing monitor keeps only its previously
verified summary.

The display uses 13 UTC buckets. The first bucket is aligned to UTC and can
begin up to two hours before the rolling 24-hour cutoff; the current bucket is
partial. Wide source strips show the UTC source-check time beside the axis,
while the shared key labels the direction as oldest to latest check. Accessible
strip labels include the exact UTC range and edge semantics. This is not an
exact rolling 24-hour sample window. Group strips use only observed monitor
data, retain each bucket's worst observed state, and show both how many windows
have observations and how many monitors were observed in those windows. A
partially observed group window is marked partial and cannot imply all monitors
were up.

Each Kuma heartbeat response remains capped at 1,000,000 bytes and 8,000
records; normalized configuration remains capped at 500 monitors. No raw
heartbeat history is written back to the API status JSON. At the 500-monitor
cap, a synthetic full 13-bucket component snapshot contains 6,500 bucket
summaries and serializes to 415,175 UTF-8 bytes. The generated 51-monitor and
9-monitor fixtures use 42,993 and 8,271 component JSON bytes respectively.
Each normal poll reduces at most 8,000 new heartbeat records plus 6,500 prior
summaries at the configured monitor cap. The one-time backward-compatibility
read can also reduce up to 8,000 old normalized observations; that raw history
is dropped after conversion. The existing 2,000-component dashboard limit
bounds the number of status rows and summaries the Worker renders. The
versioned summaries fit the existing status JSON; no D1 schema migration is
required. When reading older cached JSON, verified legacy observation values
are preserved where possible; old corrupted `Unknown` values stay `Unknown`,
and discarded history cannot be reconstructed.

When a dashboard captures every minute, a source configured for five-minute
polling is assigned a stable minute slot based on its source key. The five
slots spread those requests over the five-minute cycle; a poll can therefore
run up to four minutes after its minimum interval. Five-minute dashboards do
not need this staggering. Initial requests are paced by the shared per-host
queue described above.

If an upstream request fails, the dashboard retains the last successful source
data and marks it stale with the latest error. Transient failures use persisted
60/180/300-second cooldowns; a larger upstream `Retry-After` value is honored.
Transient errors also start a host-wide cooldown, so queued sibling sources on
that hostname are skipped and retain the same retry time rather than adding
more load. Non-retryable schema errors wait 15 minutes at the source level.
Poll duration is wall-clock time for the source fetch. HTTP 304 responses and
worker cache hits are counted separately.

The code and tests cover ETag, Last-Modified, independent Kuma endpoint
validators, `no-store`, changed source configuration and unsolicited 304s. A
live probe of the seven public source hosts could not complete from the
development environment: its outbound proxy rejected HTTPS CONNECT with HTTP
403. Therefore validator support for those specific origins remains unverified;
the adapters use conditional fetching only when each origin advertises
validators.

Both providers map into the same normalized component, group, health, incident,
maintenance, fetch-time and freshness model. Unknown status strings stay
`Unknown`; pending is not healthy; failed sources are unavailable. No uptime
percentages or missing response times are inferred. A partial source failure is
rendered alongside successful sources. When every source fails, Ribbonfish
keeps the prior image, records source errors and retries through the queue; an
all-failed poll cannot publish a healthy-looking replacement. The management
card makes source freshness and errors visible. A device continues displaying
the last playlist image until a newer successful capture is available.

Queue retries apply to transient request failures (timeouts, HTTP 408, 425, 429,
and 5xx responses) and unexpected rendering or storage failures. Invalid stored
configuration, disabled sources, provider schema errors, and configured
workload-limit violations fail without immediate queue retries. Individual
source failures remain visible in a partial dashboard and are polled again at
the next configured interval.

## Rendering and runtime proof

The renderer builds escaped, deterministic SVG and converts it to PNG with
`@resvg/resvg-wasm` inside the management Worker runtime. It embeds a 53 KB
subset of DejaVu Sans and loads no external fonts or decorative assets. The
renderer rejects resolutions outside 640 by 360 through 3840 by 2160, images
above the existing 32 MiB asset limit, more than 30 sources, or more than 2,000
components. Long names are shortened to fit each service row. Output has no
cosmetic current-time stamp, so an unchanged status image is byte stable.

The header uses a large operational summary, e.g. `All systems operational ·
12/12`, and promotes the most recent successful source update. Cards use matte
neutral surfaces and stronger text contrast for large displays. Stale and
unavailable inputs have explicit text labels and never contribute to a healthy
headline. Active incidents and maintenance get prominent event treatment, with
severity ordering before normal source order. The headline keeps confirmed
source totals available and calls out unknown source totals. Cards and the grid
preserve individual-service visibility and source freshness.

Source cards share the available vertical space and center an incomplete final
row. Sparse cards enlarge service and status text within the available card
height; dense cards keep a bounded text size and reserve room for an explicit
overflow summary. The header separates confirmed service health from monitoring freshness:
unconfirmed readings are counted as stale data, stale feeds and unavailable
feeds have separate counts, and the overall badge says when monitoring data is
delayed or unavailable. Each source card shows its operational count against
that source's monitored-service total (for example, `51/51 operational` or
`49/51 operational · 1 down · 1 unknown`). A stale feed says how many services
are unconfirmed, and an unavailable feed is labelled separately. Cached service
states from a non-fresh source are shown
as unconfirmed with their last known state, rather than as current health.
Unavailable sources report the number of cached records and say their source
total is unknown; the dashboard aggregate counts only known records and names
unavailable sources with unknown totals.
Unavailable sources show a reusable notice with the feed error, the last
successful cached-data time when available, and an explanation that service
health cannot be confirmed; feed failures use the stale-data accent,
while red remains reserved for confirmed service outages. Stale service rows
show a compact age beside the last-known state glyph; accessible row labels
include the full sample age. Narrow source cards put the freshness label on
its own line so it does not crowd the source hostname. The complete status key
remains available at lower visual weight. Statuspage
groups list affected components first and show healthy component names when
the card has room; overflow is calculated from rows that actually fit. Healthy
Kuma groups list each monitor with
its state when there are at most 16 monitors; larger groups list the first 16
and mark healthy overflow as `N more operational`. If omitted rows contain
exceptions, the overflow shows the exact hidden count and status breakdown. A
stale or unavailable source labels hidden rows as unconfirmed. These summaries
never fold exceptions into healthy overflow. Kuma rows do not include response
times. Rows for down, degraded, or maintenance states show a compact
`since HH:mm` cue when heartbeat history contains a transition time. Other
states rely on the shared glyph key, while stale rows show a compact age.
Group summaries show 13 UTC-aligned history slots from available Kuma
heartbeats. Wide, non-compact Kuma cards show a full timeline on each monitor
row; compact cards use a labelled group strip with observed-window coverage.
The shared shape-led key distinguishes operational, degraded, down,
maintenance, pending, observed unknown, stale, unavailable, no data, and
partial data. Hollow rectangles mark no observations and outlined, filled
markers distinguish an observed unknown state. Color and shape both convey
status. Wide source strips label their UTC check time; the shared key gives
the oldest-to-latest direction and bucket size without repeating the axis on
each row. Compact cards use the key's concise axis label. Incident panels use
the same glyph family and concise elapsed age. A stale monitor in a fresh
source shows its sample age; when the whole source is stale, rows omit repeated
ages and one source-level notice gives the full UTC time of the last successful
check, or says that it is unknown. Compact stale cards keep this timestamp in
the source status line. Non-fresh cards also suppress cached incidents as
active work, and accessible row labels preserve last-known health separately
from freshness. The strip does not claim
an uptime percentage. Service rows
prioritize exceptions, then use configured component order; ties without a
provider order use service name and component ID for deterministic display.
Groups also prioritize the most severe current service state, then use
configured group order and stable name/ID ties. Comparison row, group, and
source-column order remains the explicit administrator order. Shared SVG
components in
`src/api-dashboard/render-components.ts` provide escaped status dots, badges,
panels, service rows, group summaries, event panels, a named status key,
check-history strips, source-freshness notices, and exception-overflow
summaries. Their glyph geometry stays visible at 1080p, 720p and compact
640×360 captures, while long source names and status labels have measured
reserved columns. No-data rectangles are hollow, observed unknown markers are
filled and outlined, and partial group markers have a diagonal slash.
Incidents have a dedicated high-contrast area on each source card. Fresh
scheduled maintenance is de-duplicated across sources into a shared agenda
below the source cards. Its cards show status, countdown, start and end times,
impact, affected services, source names, and last update when available. The
agenda gives active work priority and summarizes additional events. It only
reserves space while maintenance is present, so source cards reclaim the full
height when there is none. Event clocks remain in UTC. Major incidents use a
stronger severity color, while event labels preserve meaning without color.

`npm run render:api-dashboard-samples` writes 32 deterministic synthetic PNGs
to [`examples/api-dashboard/visual-samples/`](../examples/api-dashboard/visual-samples/)
and updates [`examples/api-dashboard/status-dashboard.png`](../examples/api-dashboard/status-dashboard.png).
They cover operational, degraded, down, incident, maintenance, stale, failed,
missing and unmapped services, long labels, provider-order changes, and both
layout types. Comparison fixtures include 1920 by 1080, 1280 by 720, 1600 by
1200, 640 by 480, 640 by 360, and 3840 by 2160. All example service names and
hostnames are synthetic.

`npm run render:kuma-history-samples` drives synthetic Kuma configuration and
overlapping heartbeat polls through the adapter, then renders the resulting
sources through the local Worker capture endpoint. The populated pair has 51
and 9 monitors with observed gaps, mixed states and one stale feed. The suite
also captures an all-operational 51/9 pair with its mixed historical buckets,
and an unavailable feed beside a retained 51-monitor region.

| Kuma history sample | Image |
| --- | --- |
| Sparse initial warmup at 720p | [`kuma-history-sparse-warmup-1280x720.png`](../examples/api-dashboard/visual-samples/kuma-history-sparse-warmup-1280x720.png) |
| Healthy 51/9 history and active incident glyphs at 1080p | [`kuma-history-healthy-51-9-1920x1080.png`](../examples/api-dashboard/visual-samples/kuma-history-healthy-51-9-1920x1080.png) |
| Populated 51/9 at 1080p | [`kuma-history-populated-51-9-1920x1080.png`](../examples/api-dashboard/visual-samples/kuma-history-populated-51-9-1920x1080.png) |
| Populated 51/9 at 720p | [`kuma-history-populated-51-9-1280x720.png`](../examples/api-dashboard/visual-samples/kuma-history-populated-51-9-1280x720.png) |
| Populated 51/9 at compact 360p | [`kuma-history-populated-51-9-640x360.png`](../examples/api-dashboard/visual-samples/kuma-history-populated-51-9-640x360.png) |
| Unavailable feed beside retained 51-monitor region at 720p | [`kuma-history-unavailable-51-9-1280x720.png`](../examples/api-dashboard/visual-samples/kuma-history-unavailable-51-9-1280x720.png) |

`npm test` also runs a `wrangler dev --local` integration test against
Wrangler’s Cloudflare Workers runtime. It initializes the bundled Wasm module
and font, rasterizes synthetic 51-service and 9-service Uptime Kuma cards,
healthy and many-exception/mixed-history states, and explicitly mapped
Statuspage-to-Statuspage and six-service comparison cases at 1920 by 1080,
1280 by 720, and compact 640 by 360 sizes. It validates PNG format and
dimensions.
This verifies the real Worker renderer rather than a mocked SVG component. The
Node tests also check deterministic output and SVG escaping. Synthetic visual
evidence includes a 72-service large monitor group with the overall badge in
[`large-monitor-group.png`](../examples/api-dashboard/visual-samples/large-monitor-group.png),
the earlier blue office baseline in
[`office-statuspage-before.png`](../examples/api-dashboard/visual-samples/office-statuspage-before.png),
and the restored blue card and comparison renders below.

`npm run render:wallboard-followup-samples` writes twelve PNGs from
[`wallboard-followup.json`](../workers/device-sync/src/api-dashboard/fixtures/wallboard-followup.json).
That fixture uses synthetic `.example.org` hosts, a Uptime Kuma 51/9 pair,
Statuspage cards with many exceptions, mixed observed and missing history, and
two explicitly mapped Statuspage regions whose provider orders differ. It does
not read customer or office data.

| Follow-up synthetic sample | Image |
| --- | --- |
| 51-service cards at 1080p | [`wallboard-followup-healthy-cards-1920x1080.png`](../examples/api-dashboard/visual-samples/wallboard-followup-healthy-cards-1920x1080.png) |
| 51-service cards at 720p | [`wallboard-followup-healthy-cards-1280x720.png`](../examples/api-dashboard/visual-samples/wallboard-followup-healthy-cards-1280x720.png) |
| Compact 360p cards | [`wallboard-followup-healthy-cards-640x360.png`](../examples/api-dashboard/visual-samples/wallboard-followup-healthy-cards-640x360.png) |
| Kuma 51/9 at 1080p | [`wallboard-followup-kuma-51-9-1920x1080.png`](../examples/api-dashboard/visual-samples/wallboard-followup-kuma-51-9-1920x1080.png) |
| Kuma 51/9 at 720p | [`wallboard-followup-kuma-51-9-1280x720.png`](../examples/api-dashboard/visual-samples/wallboard-followup-kuma-51-9-1280x720.png) |
| Many exceptions and mixed history | [`wallboard-followup-many-exceptions-mixed-history-1280x720.png`](../examples/api-dashboard/visual-samples/wallboard-followup-many-exceptions-mixed-history-1280x720.png) |
| Stale and unavailable feeds | [`wallboard-followup-stale-unavailable-1280x720.png`](../examples/api-dashboard/visual-samples/wallboard-followup-stale-unavailable-1280x720.png) |
| Explicit Statuspage comparison at 1080p | [`wallboard-followup-statuspage-comparison-1920x1080.png`](../examples/api-dashboard/visual-samples/wallboard-followup-statuspage-comparison-1920x1080.png) |
| Explicit Statuspage comparison at 720p | [`wallboard-followup-statuspage-comparison-1280x720.png`](../examples/api-dashboard/visual-samples/wallboard-followup-statuspage-comparison-1280x720.png) |
| Explicit six-service comparison at 1080p | [`wallboard-followup-symmetric-comparison-1920x1080.png`](../examples/api-dashboard/visual-samples/wallboard-followup-symmetric-comparison-1920x1080.png) |
| Explicit six-service comparison at 720p | [`wallboard-followup-symmetric-comparison-1280x720.png`](../examples/api-dashboard/visual-samples/wallboard-followup-symmetric-comparison-1280x720.png) |
| Explicit six-service comparison at 360p | [`wallboard-followup-symmetric-comparison-640x360.png`](../examples/api-dashboard/visual-samples/wallboard-followup-symmetric-comparison-640x360.png) |

| Synthetic layout | 1920 × 1080 | 1280 × 720 |
| --- | --- | --- |
| Statuspage cards | [`office-statuspage-cards-1920x1080.png`](../examples/api-dashboard/visual-samples/office-statuspage-cards-1920x1080.png) | [`office-statuspage-cards-1280x720.png`](../examples/api-dashboard/visual-samples/office-statuspage-cards-1280x720.png) |
| Uptime Kuma cards | [`office-uptime-kuma-cards-1920x1080.png`](../examples/api-dashboard/visual-samples/office-uptime-kuma-cards-1920x1080.png) | [`office-uptime-kuma-cards-1280x720.png`](../examples/api-dashboard/visual-samples/office-uptime-kuma-cards-1280x720.png) |
| Statuspage + Uptime Kuma comparison | [`office-statuspage-kuma-comparison-1920x1080.png`](../examples/api-dashboard/visual-samples/office-statuspage-kuma-comparison-1920x1080.png) | [`office-statuspage-kuma-comparison-1280x720.png`](../examples/api-dashboard/visual-samples/office-statuspage-kuma-comparison-1280x720.png) |

The current renderer uses a shared 48-pixel safe inset at 1920 by 1080, scaled
to 32 pixels at 1280 by 720. These comparison images use the same synthetic
fixture to show the former 24-pixel top / 48-pixel right inset beside the
current 48-pixel top and right option:

| Safe-area option | 1920 × 1080 | 1280 × 720 |
| --- | --- | --- |
| Current: 48 top / 48 right | [`office-statuspage-kuma-comparison-1920x1080.png`](../examples/api-dashboard/visual-samples/office-statuspage-kuma-comparison-1920x1080.png) | [`office-statuspage-kuma-comparison-1280x720.png`](../examples/api-dashboard/visual-samples/office-statuspage-kuma-comparison-1280x720.png) |
| Reference: 24 top / 48 right | [`office-statuspage-kuma-comparison-top24-right48-1920x1080.png`](../examples/api-dashboard/visual-samples/office-statuspage-kuma-comparison-top24-right48-1920x1080.png) | [`office-statuspage-kuma-comparison-top24-right48-1280x720.png`](../examples/api-dashboard/visual-samples/office-statuspage-kuma-comparison-top24-right48-1280x720.png) |

The comparison regression set also includes
[`comparison-incidents-1280x720.png`](../examples/api-dashboard/visual-samples/comparison-incidents-1280x720.png).
Physical monitor scaling, glare, and viewing-distance checks still need to be
completed on the intended office display; Cloud preview images do not validate
those conditions.

Before these changes, the local baseline for one fixture was about 246 ms for
Node rendering and 1.8 seconds for Wrangler Worker startup plus rendering. These
are local wall-clock timings and include Wasm initialization; they are not
Cloudflare CPU time or production resource measurements. The runtime test
renders synthetic Worker responses in one process to verify compatibility
across the card and comparison scenarios. It does not claim a production CPU or
peak-memory improvement.
No production deployment was performed.

## Scheduling, traffic, and Browser Run cost

API captures share the existing serial capture queue and history retention. The
default is five minutes; one minute is available because the management Cron
already runs every minute. Existing browser screenshot intervals are unchanged.
API jobs bypass screenshot validators, Browser Run request throttling and daily
browser-budget deferrals. They do not call Browser Run, add browser duration
samples, or contribute to Browser Run usage and forecasts. API fetch and render
milliseconds, last successful source fetch, last changed image time, source
freshness, and asset reuse are recorded separately and shown in management.

The seven source example contains five Kuma pages and two Statuspage pages. If
the Kuma origins permit the worker's 15-minute definition cache, a one-minute
capture cadence averages about 7.3 requests per poll rather than 12. At a
five-minute capture cadence, the average is about 8.7 requests per poll because
definitions are refreshed every third capture. Both estimates are before
retries. A longer source poll interval further reduces requests when captures
run more often and the origin's cache directives permit reuse. Conditional
requests reduce transfer bytes when a source supports them. A dashboard must be in the active playlist
to receive recurring captures. The table is per active dashboard and assumes
no retries.

| Refresh interval | Upstream requests / day | Upstream requests / 30 days | Queue capture deliveries / day | Queue capture deliveries / 30 days |
| --- | ---: | ---: | ---: | ---: |
| 1 minute | about 10,560 | about 316,800 | 1,440 | 43,200 |
| 5 minutes | about 2,496 | about 74,880 | 288 | 8,640 |

The management Worker already runs a shared one-minute Cron for scheduling; the
queue-delivery counts above are the additional per-dashboard capture jobs. At
most one rasterization and one new content-addressed R2 object can occur per
capture cycle. In practice, the existing SVG content hash skips rasterization
when visible content is unchanged, and the PNG content digest reuses an already
stored object. Storage depends on PNG size and history retention, so this model
does not project GB-months from sample images. Browser Run use for an API-only
playlist is zero browser minutes.

Current published Cloudflare pricing is listed in the linked product pages;
this workload table is not an account bill estimate. Workers Paid Standard
includes 10 million Worker requests and 30 million CPU milliseconds per month,
then charges for excess requests and CPU. Workers Free limits are daily. R2
Standard includes 10 GB-month storage, 1 million Class A operations and 10
million Class B operations monthly. D1 Free includes 5 million rows read and
100,000 rows written daily; Paid includes 25 billion rows read and 50 million
rows written monthly. These are account-wide allowances, and actual plan,
account usage, API dashboard image changes and retries affect billing. See
[Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/),
[D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) and
[R2 pricing](https://developers.cloudflare.com/r2/pricing/) for current terms.

## Efficiency measurements and baseline comparison

The dashboard management card exposes the latest successful capture, last image
change, latest PNG size and resolution, latest run timings, per-source freshness
and endpoint cache validators. Its expanded efficiency view summarizes at most
100 recent capture jobs in the last 30 days: successes and terminal failures,
retry attempts, partial/all-source failures, upstream requests and 304s,
response body bytes, API fetch/render and capture-work wall-time p50/p90,
render failures, content-hash render skips, R2 asset reuse, and per-host request
pressure. Per-host summaries report requests, worker-cache hits, peak
concurrency, queued calls, limiter wait, and cooldown-skipped calls. Response body
bytes are counted after reading by the Worker; they are not compressed wire
bytes, and a 304 contributes no body bytes. Job measurements remain in the
existing capture job history; the summary adds no separate event store. Source
cache/freshness details show the last request data available in the normalized
snapshot.

| Measurement | Before | After |
| --- | --- | --- |
| Seven-source upstream requests | 12 per successful poll | Still 12; 304 can reduce response bytes where the origin supports validators |
| Kuma persisted validators | None | Independent ETag/Last-Modified metadata per endpoint |
| Unchanged visible dashboard | Existing content hash skipped PNG work | Still skips rendering; request and byte totals are now recorded |
| Worker render timing | Local wall-clock baseline only | Per-job fetch/render/capture-work wall duration, render failure count and p50/p90 summaries |
| Production Worker CPU/memory, D1 and R2 usage | Not available in app | Still requires Cloudflare Analytics; never inferred from wall time |

The local repeated-capture test measures one rasterization followed by a
content-hash match that skips rasterization and reuses the same R2 asset. No live
origin responses were available to measure byte savings, and no production CPU,
D1, R2 operations or billed cost was measured. Queue captures bypass Browser
Run and continue contributing zero Browser Run minutes.

## Migrations and validation

Migration `0017_api_dashboards.sql` widens the shared capture interval check,
adds API source/status/content hash fields and API job timing fields. Migration
`0018_api_dashboard_metrics.sql` adds per-job API counters and the index used
for recent summaries. Migration `0026_api_dashboard_cache_hits.sql` adds
per-job worker cache-hit accounting, and migration
`0027_api_dashboard_host_request_stats.sql` stores bounded per-host request
measurements. These migrations preserve prior job data and existing
capture/playlist references. Apply pending migrations through the existing
management migration command:

```sh
cd workers/device-sync
npm ci
npm run migrate:management
npm run typecheck
npm test
npm run check:config
```

The migration changes the D1 schema only; deploying Worker code remains a
separate operation. The standalone rendering runtime test is:

```sh
node --test src/api-dashboard/render-worker.test.ts
```

Troubleshooting details appear in the dashboard source list and latest job
state. Check hostname syntax and, if configured, the exact host allowlist,
then confirm public API access from the management Worker, and review whether
a source’s heartbeat data is older than the 15 minute freshness threshold.
Browser screenshot diagnostics and JEV
recommendations remain scoped to browser targets.

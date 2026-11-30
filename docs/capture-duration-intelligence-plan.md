# Capture duration intelligence plan

**As of:** 30 November 2026

## Assessment

Ribbonfish currently records three different things that should stay distinct:

| Signal | Current meaning | What it can tell us |
| --- | --- | --- |
| Screenshot readiness | Browser Run waits for `domcontentloaded`, then optionally for a configured CSS selector. | When the current request is allowed to take the screenshot. |
| Measured browser time | `X-Browser-Ms-Used` from a Browser Run Quick Action response. | Browser Run usage for that request; it is not a direct measure of whether page content was complete. |
| Reserve estimate | `CAPTURE_BUDGET_RESERVE_MS`, currently 60 seconds. Used for budget preflight and when the response has no measured duration. | A conservative accounting value, not a page wait or measured runtime. |

`gotoOptions.timeout` is a 45-second navigation failure ceiling. It does not set a 45-second wait. The optional readiness selector is added after `domcontentloaded`, so it can ensure relevant content is present but does not currently let a capture proceed before that event.

The current configuration has no adjustable post-navigation delay: its generic baseline is already `domcontentloaded`. JEV cannot make a capture faster by lowering a wait value that does not exist. Safe savings currently come from trusted validator hits or reducing the source page's work; any earlier Browser Run readiness condition must first be confirmed as supported and checked against reviewed screenshots.

Before this work, the read-only `/admin/api/capture-forecast` and overview API exposed per-site averages and counts, but the forecast averaged successful history rows across measured, reserve-estimated, and older unknown sources. The overview exposed source totals only across the fleet. There was no API for individual duration samples. Screenshot history retains at most 10 successful capture records per target within a 30-day age window, and `capture_jobs` stores Browser Run time totals across retries rather than one row per attempt.

JEV already has a pre-due assessment path. It receives a bounded summary of measured samples and recent screenshot hashes and can suggest a one-time skip. It does not receive screenshot pixels or quality labels. Earlier shadow-mode observations were too sparse and incomplete to estimate deferral quality; see [jev-shadow-mode-assessment-2026-11-04.md](jev-shadow-mode-assessment-2026-11-04.md).

The 4 November JEV assessment figures above are a dated snapshot. The November 23 implementation adds an audited control for labeling recent screenshots as complete, incomplete, or uncertain, plus separate 30-day label counts. Those labels are not yet used as JEV input; enough reviewed examples must be collected first.

The existing conditional ETag/Last-Modified check can reuse a valid cached screenshot and avoid Browser Run when the server confirms the resource is unchanged. This is useful only when those validators track all changes that affect the rendered page.

### Evidence review — 30 November 2026

The latest evidence review found that raw skip suggestions had not passed the
server's confidence gate, and too few suggestions had complete outcomes to
estimate deferral quality. Timing history lacked measured response-header
coverage, so it could not calibrate Browser Run usage or support a reserve
change. New per-attempt header status records whether future responses include
a valid usage header, omit it, return an invalid value, or fail before a
response is available; older rows remain marked `legacy_unknown`.

Screenshot completeness labels and readiness outcomes were also sparse. The
review control now records a reason for incomplete screenshots, such as
loading, missing content, access screens, or layout problems. Existing
observations do not compare equivalent target cohorts or establish that one
readiness mode is safer.

Capture Efficiency now reports raw JEV skip advice separately from the
server-gated action, observed screenshot outcomes, mature unobserved decisions,
policy versions, quality-review reasons, header-status coverage, and readiness
outcomes. The daily forecast also preserves its aggregate estimate while
showing the measured, reserve-estimated, and unclassified portions separately.
The Browser Run Quick Actions documentation defines `X-Browser-Ms-Used` as the
usage header; elapsed request time is deliberately not substituted for it.

## Design decisions

1. Treat page readiness policy and Browser Run budget accounting as separate controls. Do not present the reserve as a wait duration.
2. Keep measured, reserve-estimated, and unknown samples separate in APIs, analysis, and the Capture Efficiency page.
3. Let JEV recommend only among server-defined, admin-approved policy IDs. It must not supply arbitrary timeouts, CSS selectors, or browser code.
4. Use shadow recommendations and labelled outcomes before enabling automatic per-target changes. A changed screenshot hash is not evidence that a screenshot is complete or incomplete.
5. Keep current settings when evidence is missing, stale, or mixed, or when JEV is unavailable.

## Updated implementation plan

### Implemented in this change

- Added `GET /admin/api/captures/{capture_id}/duration-samples`. It pages through per-attempt rows, clamps queries to 90-day retention, and returns source-separated p50/p90, sample coverage, reserve totals, failure and retry counts. Summary work is capped at 50,000 rows.
- Added one sample for each attempt that started Browser Run, including failed attempts. Rows record measured versus reserve-estimated usage, reserve snapshot, attempt number, elapsed Browser Run and capture operation time, result, readiness mode, and the exact configured selector. Validator hits and budget deferrals do not create a Browser Run attempt row. JEV receives the readiness mode but not the selector text.
- Added a trailing-30-day per-site summary to the overview API and Capture Efficiency page. It separates measured p50/p90 and coverage from reserve estimates, reports failures/retries and readiness mode, and flags a possible reserve overestimate when p90 is at most half the configured reserve or a possible underestimate when p90 exceeds the reserve. Both cues require at least 20 measured attempts and 80% measured-header coverage.
- Extended the existing pre-due JEV assessment with the latest 500 duration attempts from the trailing 30-day review window. It can recommend `review_overestimate` or `review_underestimate`; the server returns a review suggestion only when it matches the deterministic evidence direction and JEV confidence is at least 0.8. This reserve-review cue cannot change reserve, readiness settings, screenshot scheduling, or queue behavior; screenshot advice uses the separately gated one-time skip policy.
- Added migration `0015_capture_duration_samples.sql`; apply it before deploying the Worker and management assets.

The daily forecast's compatible aggregate still includes each successful-history row, including legacy values. Its added per-site and fleet projections now show how much of that estimate comes from response-header measurements, reserve estimates, and unclassified history, so unknown values remain visible instead of being presented as measured.

### Implemented 23 November 2026

- Added a reusable A2UI component builder set and a shared bounded catalog for the fleet summary, capture workbench, playlist-readiness, and Capture Efficiency evidence summary surfaces. The fleet and Capture Efficiency views share the metric-card builder; the playlist-readiness assessment action is bound to the current playlist revision.
- Added an accessible screenshot completeness review control to recent browser screenshots. Labels are stored against the retained capture and job, with reviewer, time, and audit history. Capture Efficiency reports label counts and correlates reviewed screenshots to a JEV skip suggestion only when the completed screenshot job matches that suggestion's scheduled due time. Validator-only results, failures, budget deferrals, and unmatched screenshots are excluded.
- The review controls and correlation summary collect evidence only. Labels are not yet sent to JEV, and they do not establish a reviewed set for any candidate readiness policy or enable JEV page-readiness recommendations.

### Implemented 30 November 2026

- Added a pure evaluation primitive for JEV decision cohorts, maturity, confidence gates, structured incomplete-review reasons, runtime-header status, screenshot readiness outcomes, and playlist-readiness assessment cohorts. The overview API exposes bounded summaries by policy/model and evidence type; the admin UI presents them as reusable metric cards and table rows.
- Added `policy_version` to each claimed background decision, and records response-header status as present, missing, invalid, unavailable, or legacy unknown. A zero-millisecond header value counts as measured rather than falling back to the reserve.
- Extended screenshot reviews with a structured reason for incomplete results. The API remains compatible with older label-only review requests.
- Split the daily forecast into measured, reserve-estimated, and unclassified source projections while retaining the existing aggregate response fields. New targets use the active-site source mix; unknown historical values remain visible as unclassified.
- Added migration `0024_capture_intelligence_evaluation.sql`; apply it before deploying these APIs and admin assets.

### 1. Add queryable duration evidence

- [x] Add a read-only admin API with bounded date and page-size filters.
- [x] Return per-attempt outcomes, retry number, source, reserve snapshot, elapsed durations, and readiness mode; measured percentiles exclude reserve and unknown samples.
- [x] Retain compact timing rows for 90 days independently of screenshot asset retention.
- [x] Document the endpoint and distinguish Browser Run usage, capture operation elapsed time, and page readiness.

### 2. Expand Capture Efficiency

- [x] Show source-separated per-target p50/p90, sample counts, header coverage, failure/retry counts, readiness mode, and configured reserve.
- [x] Add possible-overestimate and possible-underestimate review cues; each requires 20 measured samples and 80% measured-header coverage. Cues do not change the reserve and do not infer measured runtime for headerless attempts.
- [x] Split the daily forecast projection into measured, reserve-estimated, and unclassified source totals.

### 3. Calibrate readiness settings with reviewed captures

- [x] Record the readiness mode and exact admin-authored selector with each timing sample; keep JEV input limited to the readiness mode.
- [x] Keep selectors admin-authored and target-specific.
- [x] Add a review control that labels a retained recent screenshot complete, incomplete, or uncertain, tied to its capture and audited reviewer.
- Confirm and benchmark the options supported by the deployed Browser Run Quick Actions version. The current `domcontentloaded` policy is already an early generic condition; `networkidle0`/`networkidle2` can wait longer. Do not lower the navigation timeout as a speed optimization: that can turn slow successes into failures without making successful captures faster.
- Build a small reviewed set of screenshots for each candidate policy. The review UI and 30-day evidence counters are implemented, but the reviewed set and comparison with settled views still need to be collected. Mark whether key visible content is complete, incomplete, or uncertain; compare the candidate with a reviewed settled view and representative content changes. Use visual comparison or page-specific content markers. Hash equality alone is insufficient.
- Only retain a faster policy for a target when repeated reviewed captures show the same required visible content and no new failure or placeholder pattern.

### 4. Extend JEV pre-capture advice, then add readiness recommendations

- [x] Extend the pre-due JEV schema with an advisory to keep the current reserve or request direction-specific operator review. Include measured timing distribution, source coverage, attempt failures/retries, and readiness mode; omit URLs, selectors, and screenshot pixels.
- [x] Save background JEV advice with the due-time decision. In automatic mode, only a high-confidence, low-risk one-time skip can advance the due time, after deterministic checks both before staging and at the due time; low confidence, insufficient evidence, provider failure, or changed safeguards keep the normal capture scheduled.
- [ ] Collect enough reviewed screenshot completeness outcomes before adding those labels to JEV input or asking it to advise page-readiness policy. The label storage and counters are implemented; outcome collection is still pending.
- [ ] Only compare recommendations with completed, content-verified or human-reviewed outcomes; validator-only skips, budget deferrals, and failures do not verify screenshot quality.

### 5. Enable bounded one-time actions; defer persistent schedule tuning

- [x] Enable an automatic one-time skip for a single due opportunity when both JEV confidences are at least 0.8, risk is at most 0.5, and stable recent screenshot hashes, image freshness, asset presence, no failures, no active jobs, and active playlist membership all pass.
- [x] Recheck those conditions immediately before the due capture, persist pending/applied/cancelled execution state, audit each action, and keep `CAPTURE_ANALYSIS_MODE=shadow` as a rollback mode.
- Keep persistent per-target interval or reserve changes disabled until repeated automatic skips have representative, content-reviewed outcomes. The available sample had too few eligible suggestions and measured timing observations to support broad tuning.
- Keep global reserve changes separate. Adjust the reserve only from measured coverage and budget-overrun analysis because it affects preflight deferrals and accounting for every target; JEV should not tune it directly.

## Acceptance criteria

- [x] The duration API returns raw samples with unambiguous source labels and a recorded reserve; its measured percentiles exclude estimated and unknown values.
- [x] Capture Efficiency shows which targets have meaningful measured coverage and which high values are reserve estimates.
- [x] JEV reserve-review suggestions require a bounded evidence threshold and confidence; they do not alter reserve or readiness settings.
- [ ] A page-readiness recommendation cannot alter a target without reviewed quality evidence and a valid, bounded policy ID; failures fall back to the existing setting.
- Shadow and canary evaluations separately report screenshot-quality outcomes, validator shortcuts, budget deferrals, failures, and unobserved captures.
- Production automation remains disabled until reviewed outcomes demonstrate both a duration reduction and stable screenshot completeness.

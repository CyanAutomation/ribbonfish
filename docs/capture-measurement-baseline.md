# Capture measurement and read-only policy baseline

This change leaves the deployed mode override and capture execution paths unchanged. `X-Browser-Ms-Used` is a provider-reported measurement when it is a valid non-negative integer; zero is valid. Missing, malformed, and unavailable headers remain separate statuses. A configured reserve is reported as an estimate, and `browser_run_elapsed_ms` is wall-clock request time, not Browser Run usage. HTTP validator reuse is reported as `validator_unchanged` and is never counted as a screenshot comparison.

The aggregate Capture Efficiency API reports header status counts, provider-reported milliseconds, reserve-estimated milliseconds, request elapsed milliseconds, and `null` for unknown and billable usage where response headers do not establish either value. It reports candidate assessment opportunities, deterministic ineligibility reason counts, provider failures, recommendations, automatic skips pending/applied/cancelled, and observed outcomes. These fields contain aggregates only; target URLs, screenshots, hashes, and per-target identifiers are excluded. JEV skip outcomes count `changed` and `unchanged` only when a real screenshot was captured for the matching due opportunity; validator-only reuse remains separate.

Within the decision aggregate, `recommendations.skip_once` and `skip_suggestions.total` intentionally report the same number: all recommendations to skip once, regardless of policy qualification or action. `recorded_defer_actions` and the automatic action counts separately report whether policy recorded or applied an action. This keeps recommendation volume distinct from action execution.

## Measurement limits and Cloudflare reconciliation

The response header establishes the Browser Run usage value returned for that request. It does not independently prove Cloudflare's final billable amount, account-wide quota consumption, or usage outside this Worker. A reserve fallback is an internal budget guard, not a measurement. Elapsed request time includes provider and transport latency and must not be substituted for usage.

To reconcile, compare UTC-day sums of valid `X-Browser-Ms-Used` values with Cloudflare's account-level Browser Rendering / Browser Run usage analytics for the same account and period. Check the Cloudflare billing or usage export for billable totals, accounting for other Workers and consumers sharing the account. Record the dashboard/export period and account scope with the comparison. If Cloudflare does not expose a per-request or per-Worker billable breakdown, keep the per-request billable value unknown; do not allocate account totals to requests. Missing or malformed response headers cannot be reconstructed from elapsed time. The aggregate endpoint therefore uses `null` rather than a fabricated billable measurement.

## Read-only comparison baseline

`compareCaptureBaseline` is a pure helper. It labels a real screenshot fresh through two configured intervals, stale after that threshold, and stable only when three history hashes match the current screenshot. Missing history is `unknown` and ineligible. A validator-only reuse has no new screenshot comparison and reports freshness and stability as `unknown`. The result is observational and does not change scheduling, selectors, cadence, mode, or capture behavior.

## Proposed staging rollback rehearsal

Do not run this rehearsal against production. In staging only, first record the effective deployed `CAPTURE_ANALYSIS_MODE` and the current staged automatic skip count. Deploy the same code with the management mode set to `shadow`; verify the effective setting in the Cloudflare Worker configuration, confirm staged automatic skips are cancelled with audit events, and confirm eligible due screenshots continue through normal queue gates. Restore `automatic` only after the rollback evidence is saved if the staging rehearsal requires a full round trip.

Pass criteria: effective mode reads `shadow`; no automatic skip is applied after the mode change; due screenshots remain queue eligible; cancellation events identify the due-time safeguard; and manual one-time skips still follow their existing path. Stop and keep staging in `shadow` if any automatic skip applies, an eligible screenshot is lost, or audit evidence is missing or inconsistent. This PR does not execute the rehearsal.

## Proposed bounded holdback pilot

A later, separate PR may define a time-bounded staging or explicitly approved non-production holdback with a small fixed target cohort and no selector or cadence changes. Keep the cohort and duration fixed before start. Compare held-back screenshot outcomes with the next real screenshot, while reporting validator-only outcomes separately. Require sufficient valid-header coverage and Cloudflare reconciliation before drawing a usage conclusion.

Pass criteria: every applied skip is bounded to one due opportunity; no stale, missing-history, unstable, faulted, or validator-only case is eligible; no material changed screenshot is missed; all outcomes are attributable to a real screenshot or explicitly unobserved; and aggregate privacy checks reveal no target URL or screenshot data. Stop immediately on a missed material change, an applied skip outside the gates, a missing audit event, a provider failure rate above the pre-registered limit, or header coverage below the pre-registered minimum. Set numeric thresholds and cohort size in that follow-up PR after staging evidence exists. Do not use this proposal to enable new automatic actions.

## Test evidence

Focused capture and admin tests cover measured zero, malformed/missing headers, measured versus reserve summaries, request elapsed aggregation, unknown billable usage, stale real screenshots, missing history, validator-only reuse, redacted policy aggregates, provider failures, and observed outcomes. Final validation passed: `npm test` (516/516), `npm run typecheck`, and `npm run check:config` (both Workers plus the automatic-mode config override dry run). The test suite used subprocess permissions because the sandbox otherwise blocks the repository's Node-spawning tests with `EPERM`.

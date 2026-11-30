# JEV schedule-action evidence review

**Scope:** Historical assessment evidence and safeguards

**Source:** An aggregate review of schedule recommendations and observed outcomes. Hostnames, deployment identifiers, target names, credentials, and raw assessment payloads are excluded.

## Summary

Historical shadow observations were too sparse and incomplete to judge whether JEV can safely identify screenshots to defer. Candidate deferrals had insufficient labelled outcomes, and the available records did not support a reliable estimate of deferral quality.

The observations also predated or did not satisfy the current confidence safeguards. Continue collecting labelled observations and require current confidence and deterministic safety checks before any automatic action.

## Data

| Measure | Finding |
| --- | --- |
| Recommendation coverage | Too limited to estimate deferral quality. |
| Labelled outcomes | Sparse; many candidate actions remain unobserved. |
| Runtime evidence | Insufficient measured response-header coverage to calibrate usage. |
| Readiness evidence | Insufficient reviewed examples to compare policies. |

## Interpretation

- **Deferral quality remains uncertain.** Incomplete outcomes cannot establish that a skipped screenshot would have been unchanged. Budget deferrals, validator shortcuts, failures, and unobserved results are not quality labels.
- **Historical recommendations do not demonstrate eligibility.** Automatic actions require both answer confidences to meet the configured threshold, a bounded risk score, and deterministic freshness, asset, hash-stability, active-playlist, and error safeguards.
- **Runtime measurements are not yet representative.** Reserve estimates and missing usage headers cannot calibrate actual Browser Run consumption.
- **Readiness comparisons need reviewed captures.** Hash changes alone do not establish completeness; compare content-verified or human-reviewed screenshots.
- **Shadow collection is advisory.** It records recommendations and outcomes without changing schedules.

## Recommendation

Continue shadow collection with the current confidence and deterministic safeguards. Do not use this sample to enable automatic deferrals or to lower the confidence threshold. Reassess after there are substantially more `skip_once` candidates with completed screenshot outcomes across different targets and content-change patterns. Track `changed` and `unchanged` screenshot results separately from budget deferrals, validator shortcuts, failures, and still-unobserved records.

## Method and limits

The review used aggregate decision, outcome, runtime-source, and quality-label summaries. It excluded target URLs and names, screenshot pixels, raw assessment state, provider usage and cost, and deployment history. This is directional operational evidence, not a statistically meaningful model evaluation.

The implementation records bounded recommendations, deterministic outcomes, and review labels in separate service modules and migrations.

## Implementation follow-through

The management overview now reports deferred-candidate outcomes separately for changed screenshots, unchanged screenshots, validator-only results, Browser Run budget deferrals, failed captures, and outcomes not yet observed. The admin panel uses a tested presentation helper for that breakdown. The existing combined `unverified` API metric remains available for compatibility. The confidence gate and shadow-only scheduling behavior were unchanged at the time of this assessment.

## 30 November 2026 implementation update

Subsequent evidence remained too sparse to lower the confidence gate or support persistent interval, reserve, or readiness changes. The implementation therefore supports a bounded, reversible one-time schedule action only when both confidence scores meet the threshold, risk remains within its limit, and deterministic freshness, image, stability, active-playlist, failure, and job checks pass both before staging and at the due time. Advisory collection remains available as a rollback mode.

The implementation change is source-only; operational rollout is separate. Local verification covers the package tests, admin build, and typecheck.

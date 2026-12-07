import test from 'node:test';
import assert from 'node:assert/strict';
import { decideCapturePolicy } from './capture-intelligence.ts';

const now = 1_000_000;
const target = { capture_interval_seconds: 60, last_success_at: now - 60_000, next_due_at: now,
  current_asset_present: true, current_sha256: 'x', failure_count: 0, last_error: null, job_status: null,
  history: [{ sha256: 'x', browser_ms: 0, browser_ms_source: null }, { sha256: 'x', browser_ms: 0, browser_ms_source: null }, { sha256: 'x', browser_ms: 0, browser_ms_source: null }] };
const decision = { answers: {
  recommendation: { type: 'choice' as const, choice: 'skip_once', confidence: 0.9 },
  risk: { type: 'score' as const, score: 0, confidence: 0.9 },
} };

test('stable captures can be proposed for one bounded deferral', () => {
  assert.deepEqual(decideCapturePolicy(target, decision, now), { action: 'defer_once', next_due_at: now + 60_000, reason: 'Three recent screenshots are identical and the current image is available.', ineligibility_reasons: [] });
});

test('uncertain, stale, missing or failed captures always retain their schedule', () => {
  for (const changed of [
    { last_success_at: now - 120_001 }, { current_asset_present: false }, { failure_count: 1 },
    { job_status: 'running' }, { history: [{ sha256: 'x', browser_ms: 0, browser_ms_source: null }, { sha256: 'y', browser_ms: 0, browser_ms_source: null }, { sha256: 'x', browser_ms: 0, browser_ms_source: null }] },
  ]) assert.equal(decideCapturePolicy({ ...target, ...changed }, decision, now).action, 'capture');
  assert.ok(decideCapturePolicy({ ...target, current_asset_present: false }, decision, now).ineligibility_reasons.includes('missing_screenshot'));
  assert.ok(decideCapturePolicy({ ...target, history: [] }, decision, now).ineligibility_reasons.includes('missing_history'));
  assert.equal(decideCapturePolicy(target, null, now).action, 'capture');
  assert.equal(decideCapturePolicy(target, { answers: { recommendation: { type: 'choice' as const, choice: 'capture_now' } } }, now).action, 'capture');
  for (const uncertain of [
    { recommendation: { type: 'choice' as const, choice: 'skip_once' }, risk: { type: 'score' as const, score: 0, confidence: 0.9 } },
    { recommendation: { type: 'choice' as const, choice: 'skip_once', confidence: 0.79 }, risk: { type: 'score' as const, score: 0, confidence: 0.9 } },
    { recommendation: { type: 'choice' as const, choice: 'skip_once', confidence: 0.9 }, risk: { type: 'score' as const, score: 0, confidence: 0.79 } },
  ]) {
    assert.equal(decideCapturePolicy(target, { answers: uncertain }, now).action, 'capture');
  }
});

test('a repeated deferral cannot exceed two configured intervals of image age', () => {
  assert.equal(decideCapturePolicy({ ...target, last_success_at: now - 120_000 }, decision, now).action, 'capture');
});

test('malformed schedules and recent failures always keep the normal capture schedule', () => {
  for (const changed of [
    { capture_interval_seconds: 0 },
    { capture_interval_seconds: 60.5 },
    { next_due_at: now - 1 },
    { last_success_at: now + 1 },
    { last_error: 'Browser Run timed out' },
    { current_sha256: null },
  ]) {
    assert.equal(decideCapturePolicy({ ...target, ...changed }, decision, now).action, 'capture');
  }
});

test('the documented confidence and risk boundaries are inclusive', () => {
  const boundaryDecision = { answers: {
    recommendation: { type: 'choice' as const, choice: 'skip_once', confidence: 0.8 },
    risk: { type: 'score' as const, score: 0.5, confidence: 0.8 },
  } };
  assert.equal(decideCapturePolicy(target, boundaryDecision, now).action, 'defer_once');
  assert.equal(decideCapturePolicy(target, { answers: {
    recommendation: boundaryDecision.answers.recommendation,
    risk: { ...boundaryDecision.answers.risk, score: 0.5001 },
  } }, now).action, 'capture');
});

test('automatic skip policy rejects out-of-range confidence and risk values', () => {
  for (const answers of [
    { recommendation: { ...decision.answers.recommendation, confidence: 1.01 }, risk: decision.answers.risk },
    { recommendation: decision.answers.recommendation, risk: { ...decision.answers.risk, confidence: 1.01 } },
    { recommendation: decision.answers.recommendation, risk: { ...decision.answers.risk, score: -0.01 } },
  ]) {
    assert.equal(decideCapturePolicy(target, { answers }, now).action, 'capture');
  }
});

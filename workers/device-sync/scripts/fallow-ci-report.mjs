import { execFileSync } from 'node:child_process';
import console from 'node:console';
import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const count = value => Number.isSafeInteger(value) && value >= 0;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const recordOrEmpty = value => record(value) ? value : {};
const rows = value => Array.isArray(value) && value.every(record);
const strings = value => Array.isArray(value) && value.every(item => typeof item === 'string');
const sha = /^[0-9a-f]{40}$/;
const supportedVersions = new Set(['3.59.1', '4.0.1']);
const unmeasuredArchitectureDiagnostics = new Set(['boundaries-not-configured', 'rule-packs-not-configured']);
const maxExamples = 10;
const maxArtifactFindings = 200;

function matchesHead(value, head) {
  return typeof value === 'string' && /^[0-9a-f]{7,40}$/.test(value) && head.startsWith(value);
}

function diagnostics(value) {
  return Array.isArray(value) && value.every(item => record(item)
    && typeof item.kind === 'string'
    && (item.path === undefined || typeof item.path === 'string')
    && (item.message === undefined || typeof item.message === 'string')
    && (item.degrades_analysis === undefined || typeof item.degrades_analysis === 'boolean'));
}

function hasV3DeadCode(section) {
  return record(section) && section.schema_version === 13 && count(section.total_issues)
    && record(section.summary) && diagnostics(section.workspace_diagnostics);
}

function hasV3Complexity(section) {
  return record(section) && section.schema_version === 14 && rows(section.findings)
    && record(section.summary) && record(section.vital_signs);
}

function hasV3Duplication(section) {
  return record(section) && section.schema_version === 10 && rows(section.clone_groups)
    && record(section.stats);
}

function hasV3Version(report) {
  return report.version === '3.59.1' && report.schema_version === 15
    && report.protocol_version === undefined
    && hasV3DeadCode(report.dead_code)
    && hasV3Complexity(report.complexity)
    && hasV3Duplication(report.duplication);
}

function v4Findings(value) {
  return rows(value) && value.every(finding => typeof finding.rule === 'string'
    && (finding.details === undefined || record(finding.details))
    && (finding.location === undefined || record(finding.location)));
}

function hasV4Section(section) {
  if (!record(section) || section.schema_version !== 1 || !v4Findings(section.findings)
    || !record(section.summary)) return false;
  return count(section.summary.total_findings) && section.summary.total_findings === section.findings.length;
}

function hasV4Health(health, stylingMode) {
  if (!hasV4Section(health) || !strings(health.sections)) return false;
  const hasCoreSections = health.sections.includes('complexity') && health.sections.includes('vital-signs');
  const hasCss = health.sections.includes('css');
  return hasCoreSections && (stylingMode === 'enabled' ? hasCss : !hasCss);
}

function hasV4DeadCode(section) {
  return hasV4Section(section) && count(section.total_findings)
    && section.total_findings === section.findings.length;
}

function hasV4TypeAware(value) {
  return record(value) && typeof value.enabled === 'boolean'
    && (value.version === null || typeof value.version === 'string');
}

function hasV4Sections(report, stylingMode) {
  const summary = report.summary;
  const validSkipped = report.skipped === undefined || (Array.isArray(report.skipped) && report.skipped.length === 0);
  const validDiffRisk = report.diff_risk === undefined
    || (record(report.diff_risk) && v4Findings(report.diff_risk.findings));
  return [
    hasV4DeadCode(report.dead_code),
    hasV4Health(report.health, stylingMode),
    hasV4Section(report.duplication), hasV4Section(report.architecture),
    record(summary), count(summary?.total_findings), record(summary?.by_rule),
    hasV4TypeAware(report.type_aware), validDiffRisk,
    diagnostics(report.workspace_diagnostics), report.base_snapshot_skipped !== true, validSkipped,
  ].every(Boolean);
}

function hasV4Version(report, stylingMode) {
  return report.version === '4.0.1' && report.protocol_version === 1 && report.schema_version === 1
    && hasV4Sections(report, stylingMode) && count(report.exit_code) && report.exit_code <= 1;
}

function hasExpectedVersion(report, version, stylingMode) {
  if (version === '3.59.1') return hasV3Version(report);
  return version === '4.0.1' && hasV4Version(report, stylingMode);
}

function isAudit(report, base, head, version, stylingMode) {
  if (!record(report) || !supportedVersions.has(version)) return false;
  return [
    report.kind === 'audit', report.command === 'audit',
    hasExpectedVersion(report, version, stylingMode),
    ['pass', 'warn', 'fail'].includes(report.verdict),
    count(report.changed_files_count), report.base_ref === base,
    matchesHead(report.head_sha, head),
    record(report.attribution) && report.attribution.gate === 'new-only',
  ].every(Boolean);
}

function hasValidAttribution(attribution, version, stylingMode) {
  if (!record(attribution)) return false;
  const coreCounts = ['dead_code', 'complexity', 'duplication'].every(key =>
    ['introduced', 'inherited'].every(suffix => count(attribution[key + '_' + suffix])));
  if (!coreCounts || version === '3.59.1') return coreCounts;
  const v4Counts = ['invalid_suppression_marker', 'invalid_threshold_override'].every(key =>
    ['introduced', 'inherited'].every(suffix => count(attribution[key + '_' + suffix])));
  const stylingCounts = stylingMode === 'disabled'
    || ['introduced', 'inherited'].every(suffix => count(attribution['styling_' + suffix]));
  return v4Counts && stylingCounts && count(attribution.duplication_demoted)
    && count(attribution.diff_risk_introduced);
}

function isGateOutcome(outcome) {
  return record(outcome) && ['pass', 'warn', 'fail', 'skipped'].includes(outcome.status)
    && typeof outcome.enforced === 'boolean';
}

function hasConsistentGates(report, status, version) {
  const gates = report.gate_outcomes;
  if (!record(gates) || !Object.values(gates).every(isGateOutcome)) return false;
  const verdictGate = gates['audit-verdict'];
  const additionalFailure = Object.entries(gates).some(([key, outcome]) =>
    key !== 'audit-verdict' && ['fail', 'skipped'].includes(outcome.status) && outcome.enforced);
  return [
    status === (report.verdict === 'fail' ? 1 : 0),
    version !== '4.0.1' || report.exit_code === status,
    verdictGate?.status === report.verdict, verdictGate?.enforced === true, !additionalFailure,
  ].every(Boolean);
}

function hasDegradedAnalysis(report, version) {
  const items = version === '4.0.1'
    ? report.workspace_diagnostics
    : report.dead_code?.workspace_diagnostics;
  return Array.isArray(items) && items.some(item => item?.degrades_analysis === true);
}

export function classifyAudit(report, status, base, head, expectedVersion = '4.0.1', stylingMode = 'enabled') {
  const error = reason => ({ label: 'Audit execution error', reason, exit: 2 });
  if (status !== 0 && status !== 1) return error('Fallow exited with status ' + (Number.isSafeInteger(status) ? status : 'unknown') + '.');
  if (!sha.test(base) || !sha.test(head)) return error('Invalid comparison SHA.');
  if (!supportedVersions.has(expectedVersion) || !['enabled', 'disabled'].includes(stylingMode)
    || !isAudit(report, base, head, expectedVersion, stylingMode)) {
    return error('Invalid or incomplete changed-code audit JSON or unexpected Fallow version.');
  }
  if (!hasValidAttribution(report.attribution, expectedVersion, stylingMode)) return error('Missing or invalid finding attribution.');
  if (hasDegradedAnalysis(report, expectedVersion)) return error('Fallow reported degraded analysis; the audit is unverified.');
  if (!hasConsistentGates(report, status, expectedVersion)) return error('Fallow exit status or analysis gates disagree with the audit verdict.');
  return {
    label: { pass: 'Clean', warn: 'Warnings', fail: 'Introduced findings' }[report.verdict],
    reason: { pass: 'No counted findings in the audited scope.', warn: 'Advisory warnings require review.', fail: 'Introduced findings require review (advisory, not a merge gate).' }[report.verdict],
    exit: 0,
    report: normalizeAudit(report, expectedVersion, stylingMode),
    rawReport: report,
  };
}

const list = value => Array.isArray(value) ? value : [];
const attributionCounts = [
  'dead_code_introduced', 'dead_code_inherited', 'architecture_introduced', 'architecture_inherited',
  'complexity_introduced', 'complexity_inherited', 'complexity_worsened',
  'duplication_introduced', 'duplication_inherited', 'duplication_demoted',
  'styling_introduced', 'styling_inherited', 'diff_risk_introduced',
  'invalid_suppression_marker_introduced', 'invalid_suppression_marker_inherited',
  'invalid_threshold_override_introduced', 'invalid_threshold_override_inherited',
];

// Encode punctuation/control characters rather than letting PR-controlled
// identifiers inject Markdown or workflow commands.
function displayIdentifier(value) {
  if (typeof value !== 'string' || !value) return 'unknown';
  return value.slice(0, 160).replace(/[^A-Za-z0-9_./ -]/gu,
    character => '\\u{' + character.codePointAt(0).toString(16) + '}');
}

function location(file, line) {
  return { path: displayIdentifier(file), line: count(line) ? line : null };
}

function formatLocation(value) {
  return '`' + value.path + (value.line === null ? '' : ':' + value.line) + '`';
}

function* v3ComplexityIdentities(report) {
  for (const finding of list(report.complexity?.findings)) {
    if (finding?.introduced === true || finding?.attribution === 'worsened') {
      yield {
        kind: 'complexity',
        attribution: finding.attribution === 'worsened' ? 'worsened' : 'introduced',
        name: displayIdentifier(finding.name),
        ...location(finding.path ?? finding.file, finding.line),
      };
    }
  }
}

function* v3DuplicationIdentities(report) {
  for (const group of list(report.duplication?.clone_groups)) {
    if (group?.introduced !== true) continue;
    const locations = list(group.instances).filter(instance => typeof instance?.file === 'string').slice(0, 2);
    if (locations.length) {
      yield { kind: 'duplication', attribution: 'introduced', locations: locations.map(instance =>
        location(instance.file, instance.start_line)) };
    }
  }
}

function* v3DeadCodeIdentities(report) {
  for (const [rule, issues] of Object.entries(record(report.dead_code) ? report.dead_code : {})) {
    for (const issue of list(issues)) {
      if (issue?.introduced !== true || typeof (issue.path ?? issue.file) !== 'string') continue;
      yield {
        kind: 'dead_code', attribution: 'introduced', rule: displayIdentifier(rule),
        ...location(issue.path ?? issue.file, issue.line),
      };
    }
  }
}

function v4Severity(finding, details) {
  if (typeof finding.severity === 'string') return displayIdentifier(finding.severity);
  if (typeof details.effective_severity === 'string') return displayIdentifier(details.effective_severity);
  return null;
}

function v4Attribution(finding, details) {
  if (finding.attribution === 'worsened' || details.attribution === 'worsened') return 'worsened';
  if (finding.introduced === true || details.introduced === true
    || finding.attribution === 'introduced' || details.attribution === 'introduced') return 'introduced';
  return null;
}

function v4Location(finding, details) {
  const locationInfo = recordOrEmpty(finding.location);
  return location(locationInfo.path ?? details.path, locationInfo.line ?? details.line);
}

function v4HealthIdentity(rawFinding) {
  if (!record(rawFinding) || typeof rawFinding.rule !== 'string') return null;
  const details = recordOrEmpty(rawFinding.details);
  const attribution = v4Attribution(rawFinding, details);
  if (attribution === null) return null;
  const isStyling = rawFinding.rule.startsWith('css-');
  return {
    kind: isStyling ? 'styling' : 'complexity', attribution,
    rule: displayIdentifier(rawFinding.rule), name: displayIdentifier(details.name ?? rawFinding.rule),
    ...v4Location(rawFinding, details),
    severity: v4Severity(rawFinding, details),
  };
}

function* v4HealthIdentities(report) {
  for (const finding of list(report.health?.findings)) {
    const identity = v4HealthIdentity(finding);
    if (identity) yield identity;
  }
}

function* v4DuplicationIdentities(report) {
  for (const rawFinding of list(report.duplication?.findings)) {
    if (!record(rawFinding) || rawFinding.rule !== 'code-duplication') continue;
    const details = recordOrEmpty(rawFinding.details);
    if (details.introduced !== true) continue;
    const locations = list(details.instances).filter(instance => record(instance) && typeof instance.file === 'string').slice(0, 2);
    if (locations.length) {
      yield {
        kind: 'duplication', attribution: 'introduced', severity: v4Severity(rawFinding, details),
        locations: locations.map(instance => location(instance.file, instance.start_line)),
      };
    }
  }
}

function v4CodeIdentity(rawFinding, kind) {
  if (!record(rawFinding) || typeof rawFinding.rule !== 'string') return null;
  const details = recordOrEmpty(rawFinding.details);
  const attribution = v4Attribution(rawFinding, details);
  const locationInfo = recordOrEmpty(rawFinding.location);
  const file = locationInfo.path ?? details.path;
  if (attribution !== 'introduced' || typeof file !== 'string') return null;
  return {
    kind, attribution: 'introduced', rule: displayIdentifier(rawFinding.rule),
    ...location(file, locationInfo.line ?? details.line), severity: v4Severity(rawFinding, details),
  };
}

function* v4DeadCodeIdentities(report) {
  for (const finding of list(report.dead_code?.findings)) {
    const identity = v4CodeIdentity(finding, 'dead_code');
    if (identity) yield identity;
  }
}

function* v4ArchitectureIdentities(report) {
  for (const finding of list(report.architecture?.findings)) {
    const identity = v4CodeIdentity(finding, 'architecture');
    if (identity) yield identity;
  }
}

function isV4Inherited(finding, details) {
  return finding?.introduced === false || details.introduced === false
    || finding?.attribution === 'inherited' || details.attribution === 'inherited';
}

function v4ArchitectureAttribution(report) {
  if (list(report.workspace_diagnostics).some(diagnostic =>
    unmeasuredArchitectureDiagnostics.has(diagnostic?.kind))) return null;
  const findings = list(report.architecture?.findings);
  let introduced = 0;
  let inherited = 0;
  for (const finding of findings) {
    const details = recordOrEmpty(finding?.details);
    const attribution = v4Attribution(finding, details);
    if (attribution === 'introduced') {
      introduced++;
      continue;
    }
    if (attribution === 'worsened') continue;
    if (isV4Inherited(finding, details)) {
      inherited++;
      continue;
    }
    return null;
  }
  return { introduced, inherited };
}

function* findingIdentities(report, version) {
  if (version === '3.59.1') {
    yield* v3ComplexityIdentities(report);
    yield* v3DuplicationIdentities(report);
    yield* v3DeadCodeIdentities(report);
    return;
  }
  yield* v4HealthIdentities(report);
  yield* v4DuplicationIdentities(report);
  yield* v4DeadCodeIdentities(report);
  yield* v4ArchitectureIdentities(report);
}

function normalizeAudit(report, version, stylingMode) {
  const attribution = { ...report.attribution };
  if (version === '4.0.1') {
    const architecture = v4ArchitectureAttribution(report);
    if (architecture) {
      attribution.architecture_introduced = architecture.introduced;
      attribution.architecture_inherited = architecture.inherited;
    }
  }
  return {
    version,
    adapter: version === '3.59.1' ? 'fallow-3.59.1-schema-15' : 'fallow-4.0.1-protocol-1-schema-1',
    source_protocol_version: count(report.protocol_version) ? report.protocol_version : null,
    source_schema_version: report.schema_version,
    styling_mode: version === '4.0.1' ? stylingMode : null,
    verdict: report.verdict,
    changed_files_count: report.changed_files_count,
    base_ref: report.base_ref,
    head_sha: report.head_sha,
    attribution,
    findings: [...findingIdentities(report, version)],
  };
}

function formatFinding(finding) {
  const attribution = finding.attribution === 'worsened' ? 'Worsened' : 'Introduced';
  const rule = typeof finding.rule === 'string' ? ' (`' + finding.rule + '`)' : '';
  const severity = typeof finding.severity === 'string' ? ' [' + finding.severity + ']' : '';
  const at = formatLocation(finding);
  const formatted = {
    complexity: attribution + ' complexity' + rule + severity + ': ' + at + ' — `' + String(finding.name) + '`',
    styling: attribution + ' styling (`' + String(finding.rule) + '`): ' + at,
    duplication: 'Introduced duplication: ' + list(finding.locations).map(formatLocation).join(' and '),
    dead_code: 'Introduced dead code (`' + String(finding.rule) + '`): ' + at,
    architecture: 'Introduced architecture (`' + String(finding.rule) + '`): ' + at,
  };
  return formatted[finding.kind] ?? 'Introduced finding: ' + at;
}

// Retain only bounded, sanitized finding identities rather than source fragments,
// arbitrary diagnostics or suggested commands from the raw report.
export function artifactReport(result, base, head) {
  const { report } = result;
  if (!report) throw new Error('Cannot retain an invalid audit.');
  const findings = report.findings.slice(0, maxArtifactFindings);
  return {
    kind: 'fallow-ci-audit-summary', schema_version: 2,
    adapter: report.adapter,
    source_protocol_version: report.source_protocol_version,
    source_schema_version: report.source_schema_version,
    styling_mode: report.styling_mode,
    fallow_version: report.version,
    verdict: report.verdict, base_ref: base, head_sha: head,
    changed_files_count: report.changed_files_count,
    attribution: Object.fromEntries(attributionCounts.filter(key => count(report.attribution[key]))
      .map(key => [key, report.attribution[key]])),
    findings, findings_truncated: report.findings.length > maxArtifactFindings,
  };
}

export function summarize(result) {
  const lines = ['## Fallow: ' + result.label, '', result.reason];
  if (result.report) {
    const { attribution, changed_files_count } = result.report;
    lines.push('', 'Changed files: ' + changed_files_count, '',
      '| Analysis | Introduced | Inherited |', '| --- | ---: | ---: |');
    for (const [key, label] of [
      ['dead_code', 'Dead code'], ['architecture', 'Architecture'], ['complexity', 'Complexity'],
      ['duplication', 'Duplication'], ['styling', 'Styling'],
    ]) {
      const measured = suffix => count(attribution[key + '_' + suffix]) ? attribution[key + '_' + suffix] : 'Not reported';
      lines.push('| ' + label + ' | ' + measured('introduced') + ' | ' + measured('inherited') + ' |');
    }
    if (count(attribution.complexity_worsened)) lines.push('', 'Worsened complexity: ' + attribution.complexity_worsened);
    if (count(attribution.diff_risk_introduced)) lines.push('', 'Introduced diff risks: ' + attribution.diff_risk_introduced);
    const examples = result.report.findings.slice(0, maxExamples).map(formatFinding);
    if (examples.length) lines.push('', 'Examples of introduced or worsened findings (up to 10):', '', ...examples.map(example => '- ' + example));
    lines.push('', 'See the audit log for all findings and the seven-day validated artifact for bounded finding identities; inherited debt remains advisory.');
  }
  return lines.join('\n') + '\n';
}

function hasUniqueHead(prefix, expected) {
  try {
    // Fallow reports abbreviated heads. Resolve the prefix as a commit so
    // non-commit objects with the same prefix do not create false ambiguity.
    const resolved = execFileSync('git', ['rev-parse', '--verify', prefix + '^{commit}'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return resolved === expected;
  } catch {
    return false;
  }
}

function logSummary(summary) {
  console.log(summary);
  if (!process.env.GITHUB_STEP_SUMMARY) return;
  try {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  } catch {
    console.log('::warning::Could not write Fallow job summary; verdict preserved in the audit log.');
  }
}

function logProtected(value) {
  const token = randomUUID();
  console.log('::stop-commands::' + token);
  try {
    console.log(value);
  } finally {
    console.log('::' + token + '::');
  }
}

function validatedResult(file, statusText, base, head, expectedVersion, stylingMode) {
  let report;
  try { report = JSON.parse(readFileSync(file, 'utf8')); } catch { /* classify incomplete output */ }
  const status = /^\d+$/.test(statusText) ? Number(statusText) : 2;
  const result = classifyAudit(report, status, base, head, expectedVersion, stylingMode);
  if (result.report && !hasUniqueHead(result.report.head_sha, head)) {
    return { label: 'Audit execution error', reason: 'Reported head SHA does not uniquely resolve to the expected commit.', exit: 2 };
  }
  return result;
}

function retainArtifact(result, artifact, base, head) {
  if (!result.report || !artifact) return result;
  try {
    writeFileSync(artifact, JSON.stringify(artifactReport(result, base, head), null, 2) + '\n', {
      mode: 0o600, flag: 'wx',
    });
    return result;
  } catch {
    return { label: 'Audit execution error', reason: 'Cannot retain validated audit report.', exit: 2 };
  }
}

function logDiagnostics(file) {
  if (!file) return true;
  try {
    const diagnosticText = readFileSync(file, 'utf8');
    if (diagnosticText) logProtected(diagnosticText);
    return true;
  } catch {
    return false;
  }
}

function main() {
  const [file = '', status = '', base = '', head = '', artifact = '', diagnosticFile = '',
    expectedVersion = '4.0.1', stylingMode = 'enabled'] = process.argv.slice(2);
  const result = logDiagnostics(diagnosticFile)
    ? retainArtifact(validatedResult(file, status, base, head, expectedVersion, stylingMode), artifact, base, head)
    : { label: 'Audit execution error', reason: 'Cannot read audit diagnostics.', exit: 2 };
  logSummary(summarize(result));
  if (result.rawReport) logProtected(JSON.stringify(result.rawReport, null, 2));
  if (result.exit) console.log('::error::' + result.reason);
  else if (result.label !== 'Clean') console.log('::warning::Fallow ' + result.label + '. Review the audit report.');
  process.exitCode = result.exit;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();

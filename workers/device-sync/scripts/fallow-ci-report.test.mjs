import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { artifactReport, classifyAudit, summarize } from './fallow-ci-report.mjs';

const base = 'a'.repeat(40);
const head = 'b'.repeat(40);
const sample = verdict => ({
  kind: 'audit', command: 'audit', schema_version: 15, verdict,
  version: '3.59.1',
  changed_files_count: 2, base_ref: base, head_sha: head.slice(0, 7),
  attribution: {
    gate: 'new-only',
    dead_code_introduced: 0, dead_code_inherited: 12,
    complexity_introduced: 0, complexity_inherited: 3,
    duplication_introduced: 0, duplication_inherited: 5,
    complexity_worsened: 1, diff_risk_introduced: 0,
  },
  gate_outcomes: { 'audit-verdict': { status: verdict, enforced: true } },
  dead_code: {
    schema_version: 13, total_issues: 0, summary: { total_issues: 0 }, workspace_diagnostics: [],
  },
  complexity: { schema_version: 14, findings: [], summary: {}, vital_signs: {} },
  duplication: { schema_version: 10, clone_groups: [], stats: {} },
});

const classifyV3 = (report, status, expectedBase = base, expectedHead = head) =>
  classifyAudit(report, status, expectedBase, expectedHead, '3.59.1');
const v3Fixture = JSON.parse(readFileSync(new URL('./fixtures/fallow-v3-3.59.1.json', import.meta.url), 'utf8'));
const v4Fixture = JSON.parse(readFileSync(new URL('./fixtures/fallow-v4-4.0.1.json', import.meta.url), 'utf8'));
const sampleV4 = verdict => {
  const exitCode = verdict === 'fail' ? 1 : 0;
  const emptySection = () => ({ schema_version: 1, findings: [], summary: { total_findings: 0 } });
  return {
    kind: 'audit', protocol_version: 1, schema_version: 1, version: '4.0.1', command: 'audit', verdict,
    changed_files_count: 1, base_ref: base, head_sha: head.slice(0, 7), exit_code: exitCode,
    summary: { total_findings: 0, by_rule: {} },
    attribution: {
      gate: 'new-only', dead_code_introduced: 0, dead_code_inherited: 0,
      complexity_introduced: 0, complexity_inherited: 0, complexity_worsened: 0,
      duplication_introduced: 0, duplication_inherited: 0, duplication_demoted: 0,
      styling_introduced: 0, styling_inherited: 0, diff_risk_introduced: 0,
      invalid_suppression_marker_introduced: 0, invalid_suppression_marker_inherited: 0,
      invalid_threshold_override_introduced: 0, invalid_threshold_override_inherited: 0,
    },
    gate_outcomes: { 'audit-verdict': { status: verdict, enforced: true } },
    dead_code: { ...emptySection(), total_findings: 0 },
    duplication: { ...emptySection(), near_clone_groups: [], clone_families: [], stats: {} },
    architecture: { ...emptySection() },
    health: { ...emptySection(), sections: ['complexity', 'vital-signs', 'css'], vital_signs: {} },
    type_aware: { enabled: false, version: null },
    workspace_diagnostics: [],
  };
};

test('declared, locked, installed, and executable Fallow versions are exactly 4.0.1', () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
  const installed = JSON.parse(readFileSync(new URL('../node_modules/fallow/package.json', import.meta.url), 'utf8'));
  const cli = spawnSync(fileURLToPath(new URL('../node_modules/.bin/fallow', import.meta.url)), ['--version'], { encoding: 'utf8' });
  assert.equal(manifest.devDependencies.fallow, '4.0.1');
  assert.equal(lock.packages['node_modules/fallow'].version, '4.0.1');
  assert.equal(installed.version, '4.0.1');
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(cli.stdout.split('\n', 1)[0], 'fallow 4.0.1');
});

test('clean, warnings and introduced findings are distinct advisory outcomes', () => {
  for (const [verdict, status, label] of [['pass', 0, 'Clean'], ['warn', 0, 'Warnings'], ['fail', 1, 'Introduced findings']]) {
    const result = classifyV3(sample(verdict), status);
    assert.equal(result.label, label);
    assert.equal(result.exit, 0);
    assert.match(summarize(result), /Dead code \| 0 \| 12/);
  }
});

test('genuine captured v3 CLI report validates against its exact protocol version', () => {
  const result = classifyAudit(v3Fixture.report, v3Fixture.process_status,
    v3Fixture.expected_base_sha, v3Fixture.expected_head_sha, v3Fixture.expected_version);
  assert.equal(result.exit, 0, result.reason);
  assert.equal(result.report.version, v3Fixture.expected_version);
  assert.equal(result.report.base_ref, v3Fixture.expected_base_sha);
  assert.equal(result.report.head_sha, v3Fixture.report.head_sha);
  assert.equal(v3Fixture.report.schema_version, 15);
});

test('genuine captured v4 CLI report validates against protocol 1 and schema 1', () => {
  const result = classifyAudit(v4Fixture.report, v4Fixture.process_status,
    v4Fixture.expected_base_sha, v4Fixture.expected_head_sha, v4Fixture.expected_version, 'enabled');
  assert.equal(result.exit, 0, result.reason);
  assert.equal(result.report.version, '4.0.1');
  assert.equal(result.report.adapter, 'fallow-4.0.1-protocol-1-schema-1');
  assert.equal(result.report.source_protocol_version, 1);
  assert.equal(result.report.source_schema_version, 1);
  assert.equal(v4Fixture.report.protocol_version, 1);
  assert.equal(v4Fixture.report.schema_version, 1);
});

test('protocol and declared Fallow versions cannot be substituted', () => {
  assert.equal(classifyAudit(v3Fixture.report, v3Fixture.process_status,
    v3Fixture.expected_base_sha, v3Fixture.expected_head_sha, '4.0.1').exit, 2);
  assert.equal(classifyAudit(sampleV4('pass'), 0, base, head, '3.59.1').exit, 2);
  assert.equal(classifyAudit(v4Fixture.report, v4Fixture.process_status,
    v4Fixture.expected_base_sha, v4Fixture.expected_head_sha, '3.59.1').exit, 2);
  const wrongVersion = { ...sampleV4('pass'), version: '4.0.0' };
  assert.equal(classifyAudit(wrongVersion, 0, base, head, '4.0.1').exit, 2);
});

test('v4 verdicts agree with both the process status and the report exit code', () => {
  const passing = sampleV4('pass');
  assert.equal(classifyAudit(passing, 0, base, head, '4.0.1').exit, 0);
  assert.equal(classifyAudit(passing, 1, base, head, '4.0.1').exit, 2);
  assert.equal(classifyAudit({ ...passing, exit_code: 1 }, 0, base, head, '4.0.1').exit, 2);
  assert.match(summarize(classifyAudit(passing, 0, base, head, '4.0.1')), /Architecture \| 0 \| 0/);
  assert.match(summarize(classifyAudit(passing, 0, base, head, '4.0.1')), /Styling \| 0 \| 0/);
  const unmeasured = structuredClone(passing);
  delete unmeasured.attribution.styling_introduced;
  delete unmeasured.attribution.styling_inherited;
  assert.equal(classifyAudit(unmeasured, 0, base, head, '4.0.1').exit, 2);
  unmeasured.health.sections = ['complexity', 'vital-signs'];
  const unmeasuredResult = classifyAudit(unmeasured, 0, base, head, '4.0.1', 'disabled');
  assert.equal(unmeasuredResult.exit, 0);
  assert.match(summarize(unmeasuredResult), /Styling \| Not reported \| Not reported/);
});

test('v4 finding summaries retain introduced, worsened, and architecture attribution details', () => {
  const report = sampleV4('fail');
  report.health.findings = [
    { rule: 'high-cognitive-complexity', details: { name: 'newHandler', path: 'src/new.js', line: 4, introduced: true, effective_severity: 'warn' }, location: { path: 'src/new.js', line: 4 } },
    { rule: 'high-crap-score', details: { name: 'changedHandler', path: 'src/changed.js', line: 7, attribution: 'worsened', effective_severity: 'warn' }, location: { path: 'src/changed.js', line: 7 } },
    { rule: 'css-selector-complexity', details: { path: 'public/admin/app.css', line: 8, introduced: true, effective_severity: 'warn' } },
    { rule: 'high-cyclomatic-complexity', details: { name: 'oldHandler', introduced: false } },
  ];
  report.health.summary.total_findings = report.health.findings.length;
  report.dead_code.findings = [{ rule: 'unused-file', details: { path: 'src/unused.js', introduced: true }, location: { path: 'src/unused.js' } }];
  report.dead_code.total_findings = report.dead_code.findings.length;
  report.dead_code.summary.total_findings = report.dead_code.findings.length;
  report.duplication.findings = [{ rule: 'code-duplication', details: { introduced: true, instances: [
    { file: 'src/a.js', start_line: 2 }, { file: 'src/b.js', start_line: 5 },
  ] } }];
  report.duplication.summary.total_findings = report.duplication.findings.length;
  report.architecture.findings = [
    { rule: 'boundary-violation', details: { introduced: true, path: 'src/new.js', line: 9 } },
    { rule: 'package-cycle', details: { introduced: false, path: 'src/old.js', line: 11 } },
    { rule: 'policy-violation', details: { attribution: 'worsened', path: 'src/changed.js', line: 12 } },
  ];
  report.architecture.summary.total_findings = report.architecture.findings.length;
  report.attribution.dead_code_introduced = 1;
  report.attribution.complexity_introduced = 1;
  report.attribution.complexity_worsened = 1;
  report.attribution.styling_introduced = 1;
  report.attribution.duplication_introduced = 1;
  report.attribution.diff_risk_introduced = 0;
  report.summary.total_findings = 8;

  const result = classifyAudit(report, 1, base, head, '4.0.1');
  assert.equal(result.exit, 0, result.reason);
  assert.equal(result.report.attribution.architecture_introduced, 1);
  assert.equal(result.report.attribution.architecture_inherited, 1);
  const summary = summarize(result);
  assert.match(summary, /Introduced complexity .*src\/new\.js:4/);
  assert.match(summary, /Worsened complexity .*src\/changed\.js:7/);
  assert.match(summary, /Introduced styling .*public\/admin\/app\.css:8/);
  assert.match(summary, /Introduced duplication: `src\/a\.js:2` and `src\/b\.js:5`/);
  assert.match(summary, /Introduced dead code .*src\/unused\.js/);
  assert.match(summary, /Introduced architecture .*src\/new\.js:9/);
  result.report.findings.push({ kind: 'unknown', path: 'src/other.js', line: null });
  assert.match(summarize(result), /Introduced finding: `src\/other\.js`/);
});

test('runner errors, malformed/missing reports and mismatched verdicts fail visibly', () => {
  for (const [report, status, actualBase, actualHead] of [
    [sample('pass'), 2, base, head],
    [sample('pass'), 127, base, head],
    [undefined, 0, base, head],
    [{ verdict: 'pass' }, 0, base, head],
    [{ ...sample('pass'), schema_version: 16 }, 0, base, head],
    [sample('pass'), 1, base, head],
    [sample('fail'), 0, base, head],
    [sample('pass'), 0, 'c'.repeat(40), head],
    [sample('pass'), 0, base, 'c'.repeat(40)],
    [{ ...sample('pass'), attribution: { gate: 'all' } }, 0, base, head],
    [{ ...sample('pass'), attribution: { gate: 'new-only' } }, 0, base, head],
    [{ ...sample('pass'), attribution: undefined }, 0, base, head],
    [{ ...sample('pass'), attribution: null }, 0, base, head],
    [{ ...sample('pass'), attribution: [] }, 0, base, head],
    [{ ...sample('pass'), gate_outcomes: [] }, 0, base, head],
    [{ ...sample('pass'), gate_outcomes: null }, 0, base, head],
    [{ ...sample('pass'), gate_outcomes: { 'audit-verdict': { status: 'pass', enforced: true }, extra: null } }, 0, base, head],
    [{ ...sample('pass'), gate_outcomes: { 'audit-verdict': { status: 'pass', enforced: true }, extra: {} } }, 0, base, head],
    [{ ...sample('pass'), gate_outcomes: { 'audit-verdict': { status: 'pass', enforced: true }, extra: { status: 'mystery', enforced: true } } }, 0, base, head],
    [{ ...sample('pass'), gate_outcomes: { 'audit-verdict': { status: 'pass', enforced: true }, extra: { status: 'pass', enforced: 'false' } } }, 0, base, head],
    [{ ...sample('pass'), gate_outcomes: { 'audit-verdict': { status: 'pass', enforced: true }, parse: { status: 'fail', enforced: true } } }, 0, base, head],
    [{ ...sample('pass'), gate_outcomes: { 'audit-verdict': { status: 'pass', enforced: true }, parse: { status: 'skipped', enforced: true } } }, 0, base, head],
  ]) {
    const result = classifyV3(report, status, actualBase, actualHead);
    assert.equal(result.exit, 2);
    assert.equal(result.label, 'Audit execution error');
  }
});

test('optional styling is shown as not reported, independently of a measured zero', () => {
  const report = sample('pass');
  assert.match(summarize(classifyV3(report, 0)), /Styling \| Not reported \| Not reported/);
  report.attribution.styling_introduced = 0;
  assert.match(summarize(classifyV3(report, 0)), /Styling \| 0 \| Not reported/);
});

test('known optional gate statuses permit explicitly unenforced or skipped outcomes', () => {
  const report = sample('pass');
  report.gate_outcomes.extra = { status: 'fail', enforced: false };
  report.gate_outcomes.skipped = { status: 'skipped', enforced: false };
  assert.equal(classifyV3(report, 0).label, 'Clean');
});

test('degrading analysis diagnostics fail closed without blocking informational diagnostics', () => {
  const report = sample('pass');
  report.dead_code.workspace_diagnostics = [{ kind: 'boundaries-not-configured' }];
  assert.equal(classifyV3(report, 0).exit, 0);
  report.dead_code.workspace_diagnostics.push({ kind: 'source-parse-degraded', degrades_analysis: true });
  assert.equal(classifyV3(report, 0).exit, 2);
});

test('missing diagnostic arrays fail closed without throwing on either report protocol', () => {
  const missingV3 = structuredClone(sample('pass'));
  delete missingV3.dead_code.workspace_diagnostics;
  assert.doesNotThrow(() => classifyV3(missingV3, 0));
  assert.equal(classifyV3(missingV3, 0).exit, 2);

  const missingV4 = sampleV4('pass');
  delete missingV4.workspace_diagnostics;
  assert.doesNotThrow(() => classifyAudit(missingV4, 0, base, head, '4.0.1'));
  assert.equal(classifyAudit(missingV4, 0, base, head, '4.0.1').exit, 2);

  const degraded = sampleV4('pass');
  degraded.workspace_diagnostics.push({ kind: 'source-parse-degraded', degrades_analysis: true });
  assert.equal(classifyAudit(degraded, 0, base, head, '4.0.1').exit, 2);

  const missingFindings = sampleV4('pass');
  delete missingFindings.dead_code.findings;
  assert.doesNotThrow(() => classifyAudit(missingFindings, 0, base, head, '4.0.1'));
  assert.equal(classifyAudit(missingFindings, 0, base, head, '4.0.1').exit, 2);
});

test('captured CLI reports keep measured zeros distinct from missing legacy categories', () => {
  const v3 = classifyAudit(v3Fixture.report, v3Fixture.process_status,
    v3Fixture.expected_base_sha, v3Fixture.expected_head_sha, '3.59.1');
  assert.match(summarize(v3), /Architecture \| Not reported \| Not reported/);
  const v4 = classifyAudit(v4Fixture.report, v4Fixture.process_status,
    v4Fixture.expected_base_sha, v4Fixture.expected_head_sha, '4.0.1', 'enabled');
  assert.match(summarize(v4), /Architecture \| Not reported \| Not reported/);
  assert.match(summarize(v4), /Styling \| 0 \| 0/);
  const artifact = artifactReport(v4, v4Fixture.expected_base_sha, v4Fixture.expected_head_sha);
  assert.equal(Object.hasOwn(artifact.attribution, 'architecture_introduced'), false);
  assert.equal(Object.hasOwn(artifact.attribution, 'architecture_inherited'), false);
});

test('unconfigured architecture checks remain unreported without degrading the audit', () => {
  const report = sampleV4('pass');
  report.workspace_diagnostics.push({ kind: 'boundaries-not-configured' });
  report.workspace_diagnostics.push({ kind: 'rule-packs-not-configured' });
  const result = classifyAudit(report, 0, base, head, '4.0.1');
  assert.equal(result.exit, 0, result.reason);
  assert.match(summarize(result), /Architecture \| Not reported \| Not reported/);
  assert.equal(Object.hasOwn(artifactReport(result, base, head).attribution, 'architecture_introduced'), false);
});

test('CLI keeps verdict on summary write failure and isolates raw JSON from workflow commands', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fallow-ci-report-'));
  const script = fileURLToPath(new URL('./fallow-ci-report.mjs', import.meta.url));
  try {
    // Real checkout, so the abbreviated SHA must uniquely resolve.
    const currentHead = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const path = join(dir, 'audit.json');
    const report = { ...sample('pass'), base_ref: currentHead, head_sha: currentHead.slice(0, 7),
      details: '##[error]untrusted diagnostic\n::error::untrusted diagnostic' };
    writeFileSync(path, JSON.stringify(report));
    // A directory cannot be appended to as a file, reliably including as root.
    const run = spawnSync(process.execPath, [script, path, '0', currentHead, currentHead, '', '', '3.59.1'], {
      encoding: 'utf8', env: { ...process.env, GITHUB_STEP_SUMMARY: dir },
    });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /## Fallow: Clean/);
    assert.match(run.stdout, /::warning::Could not write Fallow job summary/);
    const stop = run.stdout.match(/::stop-commands::([0-9a-f-]+)\n/);
    assert.ok(stop);
    const jsonStart = stop.index + stop[0].length;
    const resume = run.stdout.indexOf('\n::' + stop[1] + '::', jsonStart);
    assert.ok(resume > jsonStart);
    assert.match(run.stdout.slice(jsonStart, resume), /untrusted diagnostic/);

    const error = spawnSync(process.execPath, [script, path, '2', currentHead, currentHead, '', '', '3.59.1'], {
      encoding: 'utf8', env: { ...process.env, GITHUB_STEP_SUMMARY: dir },
    });
    assert.equal(error.status, 2, error.stderr);
    assert.match(error.stdout, /## Fallow: Audit execution error/);
    assert.match(error.stdout, /::error::Fallow exited with status 2/);

    // A matching prefix for a fictitious commit must not be considered valid.
    report.base_ref = base;
    report.head_sha = head.slice(0, 7);
    writeFileSync(path, JSON.stringify(report));
    const unresolved = spawnSync(process.execPath, [script, path, '0', base, head, '', '', '3.59.1'], { encoding: 'utf8', env: { ...process.env, GITHUB_STEP_SUMMARY: dir } });
    assert.equal(unresolved.status, 2);
    assert.match(unresolved.stdout, /does not uniquely resolve/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test('CLI logs captured tool diagnostics with workflow commands disabled', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fallow-ci-diag-'));
  const script = fileURLToPath(new URL('./fallow-ci-report.mjs', import.meta.url));
  const currentHead = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const input = join(dir, 'audit.json');
  const output = join(dir, 'artifact.json');
  const diagnostics = join(dir, 'stderr.txt');
  const env = { ...process.env, GITHUB_STEP_SUMMARY: join(dir, 'test-summary.md') };
  try {
    writeFileSync(input, JSON.stringify({ ...sample('pass'), base_ref: currentHead, head_sha: currentHead.slice(0, 7) }));
    writeFileSync(diagnostics, 'some message\n::error::untrusted diagnostic\n');
    const run = spawnSync(process.execPath, [script, input, '0', currentHead, currentHead, output, diagnostics, '3.59.1'], { encoding: 'utf8', env });
    assert.equal(run.status, 0);
    const stop = run.stdout.match(/::stop-commands::([0-9a-f-]+)\n/);
    assert.ok(stop);
    const diagStart = stop.index + stop[0].length;
    const resume = run.stdout.indexOf('\n::' + stop[1] + '::', diagStart);
    assert.ok(resume > diagStart);
    assert.match(run.stdout.slice(diagStart, resume), /::error::untrusted diagnostic/);
    assert.doesNotMatch(run.stdout.slice(0, stop.index), /::error::untrusted diagnostic/);
    assert.doesNotMatch(run.stdout.slice(resume), /::error::untrusted diagnostic/);
    const missing = spawnSync(process.execPath, [script, input, '0', currentHead, currentHead, join(dir, 'missing-output.json'), join(dir, 'missing-stderr'), '3.59.1'], { encoding: 'utf8', env });
    assert.equal(missing.status, 2);
    assert.equal(existsSync(join(dir, 'missing-output.json')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('head prefix verification ignores non-commit objects that share the prefix', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fallow-head-prefix-'));
  const script = fileURLToPath(new URL('./fallow-ci-report.mjs', import.meta.url));
  const currentHead = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const prefix = currentHead.slice(0, 7);
  const realGit = process.env.PATH.split(':').map(path => join(path, 'git')).find(existsSync);
  assert.ok(realGit);
  const input = join(dir, 'audit.json');
  const proxy = join(dir, 'git');
  try {
    writeFileSync(input, JSON.stringify({ ...sample('pass'), base_ref: currentHead, head_sha: prefix }));
    writeFileSync(proxy, [
      '#!/bin/sh',
      `if [ "$1" = "rev-parse" ] && [ "$2" = "--disambiguate=${prefix}" ]; then`,
      `  printf '%s\\n%s\\n' '${currentHead}' '0000000000000000000000000000000000000000'`,
      '  exit 0',
      'fi',
      `if [ "$1" = "rev-parse" ] && [ "$2" = "--verify" ] && [ "$3" = '${prefix}^{commit}' ]; then`,
      `  printf '%s\\n' '${currentHead}'`,
      '  exit 0',
      'fi',
      `exec '${realGit}' "$@"`,
      '',
    ].join('\n'));
    chmodSync(proxy, 0o755);
    const run = spawnSync(process.execPath,
      [script, input, '0', currentHead, currentHead, '', '', '3.59.1'],
      { encoding: 'utf8', env: { ...process.env, PATH: dir + ':' + process.env.PATH } });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /## Fallow: Clean/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('structured artifact and examples are bounded, attributed, and command-safe', () => {
  const report = sample('warn');
  report.version = '3.59.1';
  report.complexity = { ...report.complexity, findings: [
    { introduced: false, attribution: 'inherited', path: 'src/inherited.js', name: 'inherited' },
    { introduced: false, attribution: 'worsened', path: 'src/a.js', line: 4, name: 'f\n::error::bad`', raw: 'SECRET_FRAGMENT' },
    ...Array.from({ length: 210 }, (_, i) => ({ introduced: true, path: 'src/b.js', line: i + 1, name: 'newFn' + i })),
  ] };
  report.duplication = { ...report.duplication, clone_groups: [{ introduced: true, instances: [{ file: 'src/c.js', start_line: 3, fragment: 'SECRET_FRAGMENT' }] }] };
  report.dead_code.unused_files = [{ introduced: true, path: 'src/unused.js', actions: ['SECRET_FRAGMENT'] }];
  const result = classifyV3(report, 0);
  const artifact = artifactReport(result, base, head);
  assert.equal(artifact.head_sha, head);
  assert.equal(artifact.fallow_version, '3.59.1');
  assert.equal(artifact.verdict, 'warn');
  assert.equal(artifact.findings.length, 200);
  assert.equal(artifact.findings_truncated, true);
  assert.equal(artifact.findings[0].attribution, 'worsened');
  assert.equal(artifact.findings[0].path, 'src/a.js');
  assert.doesNotMatch(JSON.stringify(artifact), /SECRET_FRAGMENT|::error::|src\/inherited/);
  const summary = summarize(result);
  assert.equal(summary.match(/^- (?:Worsened|Introduced) complexity:/gm).length, 10);
  assert.doesNotMatch(summary, /SECRET_FRAGMENT|::error::|src\/inherited/);
});

test('real locked Fallow 4.0.1 audits verify clean, warnings, findings and execution errors in a disposable Git fixture', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fallow-ci-real-'));
  const script = fileURLToPath(new URL('./fallow-ci-report.mjs', import.meta.url));
  const fallow = fileURLToPath(new URL('../node_modules/fallow/bin/fallow', import.meta.url));
  const expectedVersion = '4.0.1';
  assert.equal(JSON.parse(readFileSync(new URL('../node_modules/fallow/package.json', import.meta.url), 'utf8')).version, expectedVersion);
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const path = name => join(dir, name);
  const env = { ...process.env, GITHUB_STEP_SUMMARY: path('summary.md') };
  const existing = [
    'function choose(x) {',
    ...Array.from({ length: 4 }, (_, i) => '  if (x === ' + i + ') return ' + i + ';'),
    '  return -1;',
    '}',
    'console.log(choose(Number(process.argv[2])));',
    '',
  ].join('\n');
  const commit = (name, source) => {
    writeFileSync(path('src/index.js'), source);
    git('add', 'src');
    git('commit', '-m', name);
    return git('rev-parse', 'HEAD');
  };
  const audit = ref => spawnSync(process.execPath,
    [fallow, 'audit', '--base', ref, '--gate', 'new-only', '--format', 'json', '--quiet'], { cwd: dir, encoding: 'utf8', env });
  const runReporter = (input, status, baseRef, headRef, artifact) =>
    spawnSync(process.execPath, [script, input, String(status), baseRef, headRef, artifact, '', '4.0.1', 'enabled'], { cwd: dir, encoding: 'utf8', env });
  try {
    git('init', '-q');
    git('config', 'user.email', 'test@example.test');
    git('config', 'user.name', 'Fallow fixture');
    mkdirSync(path('src'));
    mkdirSync(path('node_modules')); // no fixture dependencies
    writeFileSync(path('package.json'), JSON.stringify({ name: 'audit-fixture', private: true, type: 'module', main: 'src/index.js' }));
    writeFileSync(path('.fallowrc.json'), JSON.stringify({ entry: ['src/index.js'], health: { maxCognitive: 3, maxCyclomatic: 3 } }));
    git('add', 'package.json', '.fallowrc.json');
    const baseRef = commit('base', existing);

    const cases = [
      { label: 'clean', expected: 'pass', status: 0, source: existing.replace('console.log', 'console.info') },
      { label: 'warn', expected: 'warn', status: 0, source: existing.replace('  return -1;', '  if (x === 4) return 4;\n  return -1;') },
      { label: 'fail', expected: 'fail', status: 1, source: existing, orphan: true },
    ];
    for (const fixture of cases) {
      git('checkout', '--detach', baseRef);
      if (fixture.orphan) writeFileSync(path('src/unused.js'), 'export const unused = 1;\n');
      const headRef = commit(fixture.label, fixture.source);
      const run = audit(baseRef);
      assert.equal(run.status, fixture.status, run.stderr);
      const report = JSON.parse(run.stdout);
      assert.equal(report.verdict, fixture.expected);
      assert.equal(report.version, expectedVersion);
      const input = path(fixture.label + '.json');
      const output = path(fixture.label + '-artifact.json');
      writeFileSync(input, run.stdout);
      const classified = runReporter(input, run.status, baseRef, headRef, output);
      assert.equal(classified.status, 0, classified.stderr);
      const retained = JSON.parse(readFileSync(output, 'utf8'));
      assert.equal(retained.verdict, fixture.expected);
      assert.equal(retained.base_ref, baseRef);
      assert.equal(retained.head_sha, headRef);
      if (fixture.expected === 'warn') assert.ok(retained.findings.some(finding => finding.attribution === 'worsened' && finding.name === 'choose'));
      if (fixture.expected === 'fail') assert.ok(retained.findings.some(finding => finding.kind === 'dead_code' && finding.path === 'src/unused.js'));
      // Retention errors fail even when the underlying audit is valid.
      assert.equal(runReporter(input, run.status, baseRef, headRef, output).status, 2);
    }
    const invalid = audit('not-a-valid-ref');
    assert.equal(invalid.status, 2);
    const malformed = path('malformed.json');
    const invalidArtifact = path('invalid-artifact.json');
    writeFileSync(malformed, '{broken');
    assert.equal(runReporter(malformed, 0, baseRef, git('rev-parse', 'HEAD'), invalidArtifact).status, 2);
    assert.equal(runReporter(malformed, invalid.status, baseRef, git('rev-parse', 'HEAD'), invalidArtifact).status, 2);
    assert.equal(existsSync(invalidArtifact), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

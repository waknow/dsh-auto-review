import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_REVIEWER_CONFIG,
  resolveReviewerConfig,
  readCredentialRef,
  buildReviewerEnv,
  buildReviewPrompt,
  parseReviewReport,
  runReviewer
} from '../src/reviewer.js';

function makeTempDir(t, prefix = 'auto-review-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeScript(dir, name, source) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, source, 'utf8');
  return file;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

test('DEFAULT_REVIEWER_CONFIG matches the contract', () => {
  assert.deepEqual(DEFAULT_REVIEWER_CONFIG, {
    backend: 'dsh',
    command: 'dsh',
    args: [],
    profile: 'headless',
    permissionMode: 'workspace-write',
    approvalPolicy: 'never',
    apiKeyEnv: 'OPENCODE_GO_API_KEY',
    credentialsFile: '~/.dsh/.credentials.yaml',
    timeoutMs: 900000,
    reportDir: '.auto-review',
    reportFile: 'report.json',
    extraArgs: []
  });
});

test('resolveReviewerConfig merges defaults, overrides, and copies arrays', () => {
  const defaults = resolveReviewerConfig();
  assert.deepEqual(defaults, DEFAULT_REVIEWER_CONFIG);
  assert.notEqual(defaults.args, DEFAULT_REVIEWER_CONFIG.args);
  assert.notEqual(defaults.extraArgs, DEFAULT_REVIEWER_CONFIG.extraArgs);
  assert.deepEqual(resolveReviewerConfig(null), DEFAULT_REVIEWER_CONFIG);

  const raw = {
    backend: 'custom',
    command: '/usr/bin/env',
    args: ['node', 'fake.js'],
    timeoutMs: 1234,
    extraArgs: ['--x'],
    extraInstructions: 'keep this',
    profile: null
  };
  const cfg = resolveReviewerConfig(raw);
  assert.equal(cfg.backend, 'custom');
  assert.equal(cfg.command, '/usr/bin/env');
  assert.equal(cfg.timeoutMs, 1234);
  assert.deepEqual(cfg.args, ['node', 'fake.js']);
  assert.deepEqual(cfg.extraArgs, ['--x']);
  assert.equal(cfg.profile, 'headless');
  assert.equal(cfg.permissionMode, 'workspace-write');
  assert.equal(cfg.credentialsFile, '~/.dsh/.credentials.yaml');
  assert.equal(cfg.extraInstructions, 'keep this');
  // Mutating the result must not mutate the caller's arrays.
  cfg.args.push('mutated');
  cfg.extraArgs.push('mutated');
  assert.deepEqual(raw.args, ['node', 'fake.js']);
  assert.deepEqual(raw.extraArgs, ['--x']);
});

test('readCredentialRef reads only refs entries and handles YAML scalar forms', (t) => {
  const dir = makeTempDir(t);
  const credsPath = path.join(dir, '.credentials.yaml');
  fs.writeFileSync(credsPath, [
    'version: 1',
    'refs:',
    '  OPENCODE_GO_API_KEY: sk-test-secret-123',
    '  QUOTED_KEY: "quoted value: with colon"',
    "  SINGLE_QUOTED: 'it''s secret'",
    '  COMMENTED: abc123 # inline comment',
    '  EMPTY_VALUE:',
    'records:',
    '  OPENCODE_GO_API_KEY:',
    '    kind: other',
    '    value: should-not-be-read',
    '  RECORD_ONLY_KEY: nope',
    ''
  ].join('\n'), 'utf8');

  assert.equal(readCredentialRef('OPENCODE_GO_API_KEY', credsPath), 'sk-test-secret-123');
  assert.equal(readCredentialRef('QUOTED_KEY', credsPath), 'quoted value: with colon');
  assert.equal(readCredentialRef('SINGLE_QUOTED', credsPath), "it's secret");
  assert.equal(readCredentialRef('COMMENTED', credsPath), 'abc123');
  assert.equal(readCredentialRef('EMPTY_VALUE', credsPath), null);
  assert.equal(readCredentialRef('MISSING_KEY', credsPath), null);
  assert.equal(readCredentialRef('RECORD_ONLY_KEY', credsPath), null);
  assert.equal(readCredentialRef('', credsPath), null);
  assert.equal(readCredentialRef('OPENCODE_GO_API_KEY', path.join(dir, 'missing.yaml')), null);
});

test('readCredentialRef returns null when refs section is absent', (t) => {
  const dir = makeTempDir(t);
  const credsPath = path.join(dir, 'creds.yaml');
  fs.writeFileSync(credsPath, 'records:\n  OPENCODE_GO_API_KEY:\n    value: secret\n', 'utf8');
  assert.equal(readCredentialRef('OPENCODE_GO_API_KEY', credsPath), null);
});

test('buildReviewerEnv fills key from credentials file and strips all_proxy variants', (t) => {
  const dir = makeTempDir(t);
  const credsPath = path.join(dir, 'creds.yaml');
  fs.writeFileSync(credsPath, 'refs:\n  OPENCODE_GO_API_KEY: from-file-key\n', 'utf8');

  const baseEnv = {
    PATH: '/usr/bin:/bin',
    http_proxy: 'http://127.0.0.1:7890',
    https_proxy: 'http://127.0.0.1:7890',
    ALL_PROXY: 'socks5://127.0.0.1:7891',
    all_proxy: 'socks5://127.0.0.1:7891',
    KEEP_ME: 'yes'
  };
  const env = buildReviewerEnv({ config: { credentialsFile: credsPath }, baseEnv });
  assert.equal(env.OPENCODE_GO_API_KEY, 'from-file-key');
  assert.equal(env.http_proxy, 'http://127.0.0.1:7890');
  assert.equal(env.https_proxy, 'http://127.0.0.1:7890');
  assert.equal(env.KEEP_ME, 'yes');
  assert.equal('ALL_PROXY' in env, false);
  assert.equal('all_proxy' in env, false);
  // baseEnv must not be mutated.
  assert.equal(baseEnv.OPENCODE_GO_API_KEY, undefined);
  assert.equal(baseEnv.all_proxy, 'socks5://127.0.0.1:7891');
  assert.equal(baseEnv.ALL_PROXY, 'socks5://127.0.0.1:7891');

  // An existing environment variable wins over the credentials file.
  const envWithKey = buildReviewerEnv({
    config: { credentialsFile: credsPath },
    baseEnv: { ...baseEnv, OPENCODE_GO_API_KEY: 'from-env-key' }
  });
  assert.equal(envWithKey.OPENCODE_GO_API_KEY, 'from-env-key');
  assert.equal('all_proxy' in envWithKey, false);
  assert.equal('ALL_PROXY' in envWithKey, false);

  // Empty counts as unset and falls back to the file.
  const envEmptyKey = buildReviewerEnv({
    config: { credentialsFile: credsPath },
    baseEnv: { ...baseEnv, OPENCODE_GO_API_KEY: '' }
  });
  assert.equal(envEmptyKey.OPENCODE_GO_API_KEY, 'from-file-key');

  // Custom apiKeyEnv + credentials file.
  const otherCredsPath = path.join(dir, 'other.yaml');
  fs.writeFileSync(otherCredsPath, 'refs:\n  MY_REVIEW_KEY: custom-secret\n', 'utf8');
  const envCustomKey = buildReviewerEnv({
    config: { apiKeyEnv: 'MY_REVIEW_KEY', credentialsFile: otherCredsPath },
    baseEnv: { ...baseEnv }
  });
  assert.equal(envCustomKey.MY_REVIEW_KEY, 'custom-secret');
  assert.equal(envCustomKey.OPENCODE_GO_API_KEY, undefined);
});

test('buildReviewerEnv leaves the key unset when no credentials are available', (t) => {
  const dir = makeTempDir(t);
  const env = buildReviewerEnv({
    config: { credentialsFile: path.join(dir, 'does-not-exist.yaml') },
    baseEnv: {
      PATH: '/usr/bin',
      http_proxy: 'http://127.0.0.1:7890',
      ALL_PROXY: 'socks5://127.0.0.1:7891',
      all_proxy: 'socks5://127.0.0.1:7891'
    }
  });
  assert.equal(env.OPENCODE_GO_API_KEY, undefined);
  assert.equal(env.http_proxy, 'http://127.0.0.1:7890');
  assert.equal('ALL_PROXY' in env, false);
  assert.equal('all_proxy' in env, false);
});

test('buildReviewPrompt contains context, instructions, diff and report path', () => {
  const prompt = buildReviewPrompt({
    project: { path_with_namespace: 'rdc/pegasus' },
    branch: 'feature/fix-stats',
    baseSha: '1111111111111111111111111111111111111111',
    headSha: '2222222222222222222222222222222222222222',
    commits: [{
      sha: '2222222222222222222222222222222222222222',
      shortSha: '2222222',
      authorName: 'Alice',
      authorEmail: 'alice@example.com',
      date: '2026-12-16T10:00:00Z',
      subject: 'Fix average calculation',
      body: 'Handle empty arrays safely.'
    }],
    diff: 'diff --git a/src/stats.js b/src/stats.js\n-return sum / (len - 1)\n+return sum / len',
    worktree: '/tmp/review-worktree',
    reportPath: '/tmp/review-worktree/.auto-review/report.json',
    extraInstructions: 'Pay special attention to src/stats.js.',
    maxDiffBytes: 120000,
    bot: { name: 'auto-review-bot' }
  });
  assert.equal(typeof prompt, 'string');
  for (const expected of [
    'rdc/pegasus',
    'feature/fix-stats',
    '1111111111111111111111111111111111111111',
    '2222222222222222222222222222222222222222',
    '2222222',
    'Alice',
    'alice@example.com',
    'Fix average calculation',
    'Handle empty arrays safely.',
    'diff --git a/src/stats.js b/src/stats.js',
    '-return sum / (len - 1)',
    '/tmp/review-worktree',
    '/tmp/review-worktree/.auto-review/report.json',
    'Pay special attention to src/stats.js.',
    'auto-review-bot',
    'git show <sha>',
    'no_changes',
    'fixed',
    'needs_changes',
    'findings',
    'changed_files',
    'tests_run',
    'report.json'
  ]) {
    assert.ok(prompt.includes(expected), `prompt missing: ${expected}`);
  }
  const lower = prompt.toLowerCase();
  for (const concept of [
    'correctness',
    'security',
    'race condition',
    'error-handling',
    'data loss',
    'performance',
    'api misuse',
    'missing or inadequate tests',
    'git commit',
    'git push',
    'minimal',
    'unrelated files'
  ]) {
    assert.ok(lower.includes(concept), `prompt missing concept: ${concept}`);
  }
  assert.ok(prompt.includes('<<<DIFF_BEGIN>>>'));
  assert.ok(prompt.includes('<<<DIFF_END>>>'));
  assert.ok(!lower.includes('diff below is truncated'));
});

test('buildReviewPrompt flags truncated diffs and falls back for optional fields', () => {
  const commits = [
    { sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', shortSha: 'aaaaaaa', subject: 'first' },
    { sha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', shortSha: 'bbbbbbb', subject: 'second' }
  ];
  const prompt = buildReviewPrompt({
    project: { path_with_namespace: 'group/proj' },
    branch: 'main',
    baseSha: 'base',
    headSha: 'head',
    commits,
    diff: 'x'.repeat(500),
    worktree: '/tmp/wt',
    maxDiffBytes: 100
  });
  assert.match(prompt, /diff below is truncated/i);
  assert.ok(prompt.includes('git show <sha>'));
  assert.ok(prompt.includes('aaaaaaa'));
  assert.ok(prompt.includes('bbbbbbb'));
  assert.ok(prompt.includes('/tmp/wt/.auto-review/report.json'));
  assert.ok(!prompt.includes('Additional instructions from the user'));

  const markerPrompt = buildReviewPrompt({
    project: 'plain/project',
    branch: 'dev',
    commits: [],
    diff: 'diff --git ...\n[truncated 5000 bytes]',
    worktree: '/tmp/wt2'
  });
  assert.match(markerPrompt, /diff below is truncated/i);
  assert.ok(markerPrompt.includes('/tmp/wt2/.auto-review/report.json'));
  assert.ok(markerPrompt.includes('plain/project'));
  assert.ok(markerPrompt.includes('(no commit metadata provided'));

  // Normalized runner project objects use camelCase pathWithNamespace.
  const camelPrompt = buildReviewPrompt({
    project: { id: 145, pathWithNamespace: 'rdc/pegasus', name: 'pegasus' },
    branch: 'main',
    baseSha: 'base',
    headSha: 'head',
    commits: [],
    diff: '',
    worktree: '/tmp/wt-camel'
  });
  assert.ok(camelPrompt.includes('rdc/pegasus'));
  assert.ok(camelPrompt.includes('main'));

  // Runner truncation marker in Chinese must also be detected.
  const zhPrompt = buildReviewPrompt({
    project: 'group/proj',
    branch: 'main',
    baseSha: 'base',
    headSha: 'head',
    commits: [{ sha: 'cccccccccccccccccccccccccccccccccccccccc', shortSha: 'ccccccc' }],
    diff: 'diff --git a/x b/x\n... [diff 已截断，总长 150000 字符；请在 worktree 中用 git show <sha> 查看完整 diff]',
    worktree: '/tmp/wt3'
  });
  assert.match(zhPrompt, /diff below is truncated/i);
  assert.ok(zhPrompt.includes('git show <sha>'));
  assert.ok(zhPrompt.includes('ccccccc'));
});

test('parseReviewReport accepts and normalizes a valid report', () => {
  const report = {
    verdict: 'fixed',
    summary: 'Fixed division by zero in average().',
    findings: [
      {
        severity: 'high',
        file: 'src/stats.js',
        line: 12,
        title: 'Division by zero on empty input',
        detail: 'average([]) returns NaN instead of 0.',
        fixed: true
      },
      {
        severity: 'low',
        file: 'test/stats.test.js',
        line: null,
        title: 'Missing empty-array test',
        detail: 'Add coverage.',
        fixed: false
      }
    ],
    changed_files: ['src/stats.js', 'test/stats.test.js'],
    tests_run: ['npm test (pass)'],
    notes: 'All good now.'
  };
  assert.deepEqual(parseReviewReport(JSON.stringify(report)), report);
});

test('parseReviewReport fills optional fields and normalizes findings', () => {
  const parsed = parseReviewReport(JSON.stringify({
    verdict: 'no_changes',
    summary: 'Looks clean.',
    findings: [
      { severity: 'HIGH', file: 'a.js', line: '42', title: 'T', detail: 'D' },
      { file: 'b.js', line: 'not-a-number' }
    ]
  }));
  assert.deepEqual(parsed, {
    verdict: 'no_changes',
    summary: 'Looks clean.',
    findings: [
      { severity: 'high', file: 'a.js', line: 42, title: 'T', detail: 'D', fixed: false },
      { severity: 'medium', file: 'b.js', line: null, title: '', detail: '', fixed: false }
    ],
    changed_files: [],
    tests_run: [],
    notes: ''
  });

  const minimal = parseReviewReport('  { "verdict": "no_changes", "summary": "ok", "findings": [] }  ');
  assert.deepEqual(minimal, {
    verdict: 'no_changes',
    summary: 'ok',
    findings: [],
    changed_files: [],
    tests_run: [],
    notes: ''
  });
});

test('parseReviewReport rejects invalid reports', () => {
  assert.throws(() => parseReviewReport('not json'), /Invalid review report/);
  assert.throws(() => parseReviewReport(''), /Invalid review report/);
  assert.throws(() => parseReviewReport('   '), /Invalid review report/);
  assert.throws(() => parseReviewReport(42), /Invalid review report/);
  assert.throws(() => parseReviewReport('null'), /Invalid review report/);
  assert.throws(() => parseReviewReport('[]'), /Invalid review report/);
  assert.throws(() => parseReviewReport('"str"'), /Invalid review report/);
  assert.throws(() => parseReviewReport(JSON.stringify({ summary: 'x', findings: [] })), /verdict/);
  assert.throws(() => parseReviewReport(JSON.stringify({ verdict: 'unknown', summary: 'x', findings: [] })), /verdict/);
  assert.throws(() => parseReviewReport(JSON.stringify({ verdict: 'fixed', findings: [] })), /summary/);
  assert.throws(() => parseReviewReport(JSON.stringify({ verdict: 'fixed', summary: 5, findings: [] })), /summary/);
  assert.throws(() => parseReviewReport(JSON.stringify({ verdict: 'fixed', summary: 'x', findings: 'nope' })), /findings/);
  assert.throws(() => parseReviewReport(JSON.stringify({ verdict: 'fixed', summary: 'x', findings: [null] })), /findings\[0\]/);
  assert.throws(() => parseReviewReport(JSON.stringify({ verdict: 'fixed', summary: 'x', findings: [{ severity: 'major' }] })), /severity/);
  assert.throws(() => parseReviewReport(JSON.stringify({ verdict: 'fixed', summary: 'x', findings: [], changed_files: 'a.js' })), /changed_files/);
  assert.throws(() => parseReviewReport(JSON.stringify({ verdict: 'fixed', summary: 'x', findings: [], changed_files: [1] })), /changed_files/);
  assert.throws(() => parseReviewReport(JSON.stringify({ verdict: 'fixed', summary: 'x', findings: [], tests_run: {} })), /tests_run/);
  assert.throws(() => parseReviewReport(JSON.stringify({ verdict: 'fixed', summary: 'x', findings: [], notes: 1 })), /notes/);
});

test('runReviewer custom backend success passes prompt via stdin and reads report', async (t) => {
  const dir = makeTempDir(t);
  const worktree = path.join(dir, 'worktree');
  fs.mkdirSync(worktree, { recursive: true });
  const markerFile = path.join(dir, 'marker.json');
  const script = writeScript(dir, 'fake-success.mjs', [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "let stdin = '';",
    "process.stdin.setEncoding('utf8');",
    "process.stdin.on('data', (chunk) => { stdin += chunk; });",
    "process.stdin.on('end', () => {",
    "  const reportPath = process.env.AUTO_REVIEW_REPORT_PATH;",
    "  const marker = {",
    "    cwd: process.cwd(),",
    "    reportPath,",
    "    reportDirExisted: fs.existsSync(path.dirname(reportPath)),",
    "    hasAllProxy: Boolean(process.env.all_proxy || process.env.ALL_PROXY),",
    "    hasHttpProxy: Boolean(process.env.http_proxy),",
    "    key: process.env.TEST_API_KEY || '',",
    "    promptIncludesProject: stdin.includes('verify/custom-demo'),",
    "    promptIncludesReport: stdin.includes(reportPath),",
    "    promptIncludesExtra: stdin.includes('TOP-LEVEL-EXTRA-INSTRUCTIONS'),",
    "    promptLength: stdin.length",
    "  };",
    "  fs.writeFileSync(process.env.FAKE_MARKER_FILE, JSON.stringify(marker));",
    "  fs.mkdirSync(path.dirname(reportPath), { recursive: true });",
    "  fs.writeFileSync(reportPath, JSON.stringify({",
    "    verdict: 'fixed',",
    "    summary: 'Fixed the bug.',",
    "    findings: [{ severity: 'high', file: 'src/a.js', line: 1, title: 'Bug', detail: 'Fixed it', fixed: true }],",
    "    changed_files: ['src/a.js'],",
    "    tests_run: ['node --test (pass)'],",
    "    notes: 'done'",
    "  }));",
    "  process.stdout.write('fake-stdout-ok\\n');",
    "  process.stderr.write('fake-stderr-ok\\n');",
    "});",
    ""
  ].join('\n'));

  const baseEnv = {
    PATH: process.env.PATH || '/usr/bin:/bin',
    http_proxy: 'http://127.0.0.1:7890',
    https_proxy: 'http://127.0.0.1:7890',
    ALL_PROXY: 'socks5://127.0.0.1:7891',
    all_proxy: 'socks5://127.0.0.1:7891',
    TEST_API_KEY: 'from-env',
    FAKE_MARKER_FILE: markerFile
  };
  const result = await runReviewer({
    worktree,
    project: { path_with_namespace: 'verify/custom-demo' },
    branch: 'main',
    baseSha: 'base-sha',
    headSha: 'head-sha',
    commits: [{ sha: 'head-sha', shortSha: 'head-sh', subject: 'Introduce bug' }],
    diff: 'diff --git a/src/a.js b/src/a.js\n+const broken = true;',
    config: {
      backend: 'custom',
      command: process.execPath,
      args: [script],
      timeoutMs: 10000,
      apiKeyEnv: 'TEST_API_KEY',
      credentialsFile: path.join(dir, 'no-such-creds.yaml')
    },
    env: baseEnv,
    extraInstructions: 'TOP-LEVEL-EXTRA-INSTRUCTIONS'
  });

  assert.equal(result.ok, true, result.error || '');
  assert.equal(result.error, null);
  assert.equal(result.timedOut, false);
  assert.ok(result.durationMs >= 0);
  assert.ok(result.command.includes(script));
  assert.match(result.stdout, /fake-stdout-ok/);
  assert.match(result.stderr, /fake-stderr-ok/);
  assert.equal(result.report.verdict, 'fixed');
  assert.equal(result.report.summary, 'Fixed the bug.');
  assert.deepEqual(result.report.changed_files, ['src/a.js']);
  assert.deepEqual(result.report.findings, [{
    severity: 'high',
    file: 'src/a.js',
    line: 1,
    title: 'Bug',
    detail: 'Fixed it',
    fixed: true
  }]);

  const marker = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
  assert.equal(marker.cwd, fs.realpathSync(worktree));
  assert.equal(marker.reportPath, path.join(fs.realpathSync(worktree), '.auto-review', 'report.json'));
  assert.equal(marker.reportDirExisted, true);
  assert.equal(marker.hasAllProxy, false);
  assert.equal(marker.hasHttpProxy, true);
  assert.equal(marker.key, 'from-env');
  assert.equal(marker.promptIncludesProject, true);
  assert.equal(marker.promptIncludesReport, true);
  assert.equal(marker.promptIncludesExtra, true);
  assert.ok(fs.readFileSync(path.join(worktree, '.auto-review', 'report.json'), 'utf8').length > 0);
  assert.ok(marker.promptLength > 100);

  // Verify the report file actually exists on disk in the worktree.
  assert.equal(fs.existsSync(path.join(worktree, '.auto-review', 'report.json')), true);
});

test('runReviewer custom backend failure returns ok=false with exit details', async (t) => {
  const dir = makeTempDir(t);
  const worktree = path.join(dir, 'worktree');
  fs.mkdirSync(worktree, { recursive: true });
  const script = writeScript(dir, 'fake-fail.mjs', "process.stderr.write('boom-error\\n'); process.exit(3);\n");
  const result = await runReviewer({
    worktree,
    project: { path_with_namespace: 'verify/fail' },
    branch: 'main',
    baseSha: 'base',
    headSha: 'head',
    commits: [],
    diff: '',
    config: {
      backend: 'custom',
      command: process.execPath,
      args: [script],
      timeoutMs: 10000,
      credentialsFile: path.join(dir, 'no-such-creds.yaml')
    },
    env: { PATH: process.env.PATH || '/usr/bin:/bin' }
  });
  assert.equal(result.ok, false);
  assert.equal(result.timedOut, false);
  assert.equal(result.report, null);
  assert.match(result.error, /code 3/);
  assert.match(result.error, /not found/i);
  assert.match(result.stderr, /boom-error/);
});

test('runReviewer handles invalid report JSON and missing report', async (t) => {
  const dir = makeTempDir(t);
  const env = { PATH: process.env.PATH || '/usr/bin:/bin' };

  const invalidDir = path.join(dir, 'invalid');
  fs.mkdirSync(invalidDir, { recursive: true });
  const invalidScript = writeScript(dir, 'fake-invalid.mjs', [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "const reportPath = process.env.AUTO_REVIEW_REPORT_PATH;",
    "fs.mkdirSync(path.dirname(reportPath), { recursive: true });",
    "fs.writeFileSync(reportPath, '{ not valid json');",
    "process.exit(0);",
    ""
  ].join('\n'));
  const invalid = await runReviewer({
    worktree: invalidDir,
    project: { path_with_namespace: 'verify/invalid' },
    branch: 'main',
    baseSha: 'base',
    headSha: 'head',
    commits: [],
    diff: '',
    config: { backend: 'custom', command: process.execPath, args: [invalidScript], timeoutMs: 10000, credentialsFile: path.join(dir, 'none.yaml') },
    env
  });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.report, null);
  assert.match(invalid.error, /Invalid review report/);

  // A stale report from an earlier run must not be reused when the reviewer
  // exits without writing a new report.
  const missingDir = path.join(dir, 'missing');
  fs.mkdirSync(missingDir, { recursive: true });
  fs.mkdirSync(path.join(missingDir, '.auto-review'), { recursive: true });
  fs.writeFileSync(path.join(missingDir, '.auto-review', 'report.json'), JSON.stringify({ verdict: 'no_changes', summary: 'stale', findings: [] }), 'utf8');
  const silentScript = writeScript(dir, 'fake-silent.mjs', 'process.exit(0);\n');
  const missing = await runReviewer({
    worktree: missingDir,
    project: { path_with_namespace: 'verify/missing' },
    branch: 'main',
    baseSha: 'base',
    headSha: 'head',
    commits: [],
    diff: '',
    config: { backend: 'custom', command: process.execPath, args: [silentScript], timeoutMs: 10000, credentialsFile: path.join(dir, 'none.yaml') },
    env
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.report, null);
  assert.match(missing.error, /not found/i);
  assert.equal(fs.existsSync(path.join(missingDir, '.auto-review', 'report.json')), false);
});

test('runReviewer nonzero exit is a failure even when a report was written', async (t) => {
  const dir = makeTempDir(t);
  const worktree = path.join(dir, 'worktree');
  fs.mkdirSync(worktree, { recursive: true });
  const script = writeScript(dir, 'fake-report-then-fail.mjs', [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "const reportPath = process.env.AUTO_REVIEW_REPORT_PATH;",
    "fs.mkdirSync(path.dirname(reportPath), { recursive: true });",
    "fs.writeFileSync(reportPath, JSON.stringify({ verdict: 'no_changes', summary: 'ok', findings: [] }));",
    "process.exit(4);",
    ""
  ].join('\n'));
  const result = await runReviewer({
    worktree,
    project: { path_with_namespace: 'verify/nonzero' },
    branch: 'main',
    baseSha: 'base',
    headSha: 'head',
    commits: [],
    diff: '',
    config: { backend: 'custom', command: process.execPath, args: [script], timeoutMs: 10000, credentialsFile: path.join(dir, 'none.yaml') },
    env: { PATH: process.env.PATH || '/usr/bin:/bin' }
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /code 4/);
  assert.equal(result.report.verdict, 'no_changes');
});

test('runReviewer custom backend timeout kills the process tree and returns timedOut', async (t) => {
  const dir = makeTempDir(t);
  const worktree = path.join(dir, 'worktree');
  fs.mkdirSync(worktree, { recursive: true });
  const survivorFile = path.join(dir, 'survivor.txt');
  const grandchildScript = writeScript(dir, 'fake-grandchild.mjs', [
    "import fs from 'node:fs';",
    "setTimeout(() => { fs.writeFileSync(process.env.SURVIVOR_FILE, 'alive'); }, 600);",
    ""
  ].join('\n'));
  const hangScript = writeScript(dir, 'fake-hang.mjs', [
    "import { spawn } from 'node:child_process';",
    "spawn(process.execPath, [process.env.FAKE_GRANDCHILD_SCRIPT], { stdio: 'ignore', env: process.env });",
    "setInterval(() => {}, 1000);",
    ""
  ].join('\n'));
  const startedAt = Date.now();
  const result = await runReviewer({
    worktree,
    project: { path_with_namespace: 'verify/timeout' },
    branch: 'main',
    baseSha: 'base',
    headSha: 'head',
    commits: [],
    diff: '',
    config: { backend: 'custom', command: process.execPath, args: [hangScript], timeoutMs: 300, credentialsFile: path.join(dir, 'none.yaml') },
    env: {
      PATH: process.env.PATH || '/usr/bin:/bin',
      FAKE_GRANDCHILD_SCRIPT: grandchildScript,
      SURVIVOR_FILE: survivorFile
    }
  });
  const elapsed = Date.now() - startedAt;
  assert.equal(result.ok, false);
  assert.equal(result.timedOut, true);
  assert.equal(result.report, null);
  assert.match(result.error, /timed out/i);
  assert.ok(result.durationMs >= 250, `durationMs too small: ${result.durationMs}`);
  assert.ok(elapsed < 5000, `timeout took too long: ${elapsed}ms`);
  assert.ok(elapsed >= 250, `returned before timeout: ${elapsed}ms`);
  // Wait past the grandchild's timer: if the process tree was killed, it never runs.
  await sleep(900);
  assert.equal(fs.existsSync(survivorFile), false, 'grandchild process survived the timeout kill');
});

test('runReviewer dsh backend builds arguments, adds --add-dir and cleans env', async (t) => {
  const dir = makeTempDir(t);
  const worktree = path.join(dir, 'worktree');
  fs.mkdirSync(worktree, { recursive: true });
  const mirrorDir = path.join(dir, 'mirror.git');
  fs.mkdirSync(mirrorDir, { recursive: true });
  const credsPath = path.join(dir, 'creds.yaml');
  fs.writeFileSync(credsPath, 'refs:\n  TEST_DUMMY_KEY: dummy-key-from-file\n', 'utf8');
  const argsFile = path.join(dir, 'args.txt');
  const promptFile = path.join(dir, 'prompt.txt');
  const envFile = path.join(dir, 'env.txt');
  const reportPath = path.join(worktree, '.auto-review', 'report.json');
  const script = path.join(dir, 'fake-dsh.sh');
  fs.writeFileSync(script, [
    '#!/bin/sh',
    `printf '%s\\n' "$@" > ${shQuote(argsFile)}`,
    `cat > ${shQuote(promptFile)}`,
    `printf '%s|%s|%s' "\${TEST_DUMMY_KEY:-}" "\${all_proxy:-}" "\${http_proxy:-}" > ${shQuote(envFile)}`,
    `mkdir -p ${shQuote(path.dirname(reportPath))}`,
    `printf '%s' '{"verdict":"no_changes","summary":"clean","findings":[]}' > ${shQuote(reportPath)}`,
    ''
  ].join('\n'), 'utf8');
  fs.chmodSync(script, 0o755);

  const baseEnv = {
    PATH: process.env.PATH || '/usr/bin:/bin',
    http_proxy: 'http://127.0.0.1:7890',
    https_proxy: 'http://127.0.0.1:7890',
    ALL_PROXY: 'socks5://127.0.0.1:7891',
    all_proxy: 'socks5://127.0.0.1:7891'
  };
  const result = await runReviewer({
    worktree,
    mirrorDir,
    project: { path_with_namespace: 'verify/dsh-demo' },
    branch: 'main',
    baseSha: 'base-sha',
    headSha: 'head-sha',
    commits: [{ sha: 'head-sha', shortSha: 'head-sh', subject: 'Change' }],
    diff: 'diff --git a/a.js b/a.js\n+const x = 1;',
    config: {
      backend: 'dsh',
      command: script,
      profile: 'headless',
      permissionMode: 'workspace-write',
      approvalPolicy: 'never',
      extraArgs: ['--foo', 'bar'],
      timeoutMs: 10000,
      apiKeyEnv: 'TEST_DUMMY_KEY',
      credentialsFile: credsPath,
      extraInstructions: 'CONFIG-EXTRA-INSTRUCTIONS'
    },
    env: baseEnv
  });
  assert.equal(result.ok, true, result.error || '');
  assert.equal(result.report.verdict, 'no_changes');
  assert.deepEqual(fs.readFileSync(argsFile, 'utf8').trimEnd().split('\n'), [
    '--profile', 'headless',
    '--permission-mode', 'workspace-write',
    '--approval-policy', 'never',
    '--add-dir', mirrorDir,
    '--foo', 'bar',
    '-'
  ]);
  const promptText = fs.readFileSync(promptFile, 'utf8');
  assert.ok(promptText.includes('verify/dsh-demo'));
  assert.ok(promptText.includes(reportPath));
  assert.ok(promptText.includes('CONFIG-EXTRA-INSTRUCTIONS'));
  assert.equal(fs.readFileSync(envFile, 'utf8'), 'dummy-key-from-file||http://127.0.0.1:7890');
  assert.equal(result.timedOut, false);

  // Without mirrorDir, --add-dir must be omitted.
  const resultNoMirror = await runReviewer({
    worktree,
    project: { path_with_namespace: 'verify/dsh-demo' },
    branch: 'main',
    baseSha: 'base-sha',
    headSha: 'head-sha',
    commits: [],
    diff: '',
    config: {
      backend: 'dsh',
      command: script,
      extraArgs: [],
      timeoutMs: 10000,
      apiKeyEnv: 'TEST_DUMMY_KEY',
      credentialsFile: credsPath
    },
    env: baseEnv
  });
  assert.equal(resultNoMirror.ok, true, resultNoMirror.error || '');
  assert.deepEqual(fs.readFileSync(argsFile, 'utf8').trimEnd().split('\n'), [
    '--profile', 'headless',
    '--permission-mode', 'workspace-write',
    '--approval-policy', 'never',
    '-'
  ]);
});

test('runReviewer returns a clean error for unknown backend and spawn failure', async (t) => {
  const dir = makeTempDir(t);
  const worktree = path.join(dir, 'worktree');
  fs.mkdirSync(worktree, { recursive: true });
  const unknown = await runReviewer({
    worktree,
    project: { path_with_namespace: 'verify/unknown' },
    branch: 'main',
    baseSha: 'base',
    headSha: 'head',
    commits: [],
    diff: '',
    config: { backend: 'bogus' },
    env: { PATH: process.env.PATH || '/usr/bin:/bin' }
  });
  assert.equal(unknown.ok, false);
  assert.match(unknown.error, /Unknown reviewer backend/);

  const missing = await runReviewer({
    worktree,
    project: { path_with_namespace: 'verify/spawn' },
    branch: 'main',
    baseSha: 'base',
    headSha: 'head',
    commits: [],
    diff: '',
    config: {
      backend: 'custom',
      command: path.join(dir, 'definitely-not-a-command'),
      args: [],
      timeoutMs: 5000,
      credentialsFile: path.join(dir, 'none.yaml')
    },
    env: { PATH: process.env.PATH || '/usr/bin:/bin' }
  });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /Failed to start reviewer command/);
  assert.equal(missing.timedOut, false);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { buildReviewPrompt, parseReviewReport } from '../src/reviewer.js';

test('parseReviewReport normalizes a valid report', () => {
  const report = parseReviewReport(JSON.stringify({
    verdict: 'fixed',
    summary: 'Fixed a bug',
    findings: [
      { severity: 'HIGH', file: 'src/a.js', line: '42', title: 'Null deref', detail: 'Fixed', fixed: true },
    ],
    changed_files: ['src/a.js'],
    tests_run: ['npm test (pass)'],
    notes: 'note',
  }));
  assert.deepEqual(report, {
    verdict: 'fixed',
    summary: 'Fixed a bug',
    findings: [{ severity: 'high', file: 'src/a.js', line: 42, title: 'Null deref', detail: 'Fixed', fixed: true }],
    changed_files: ['src/a.js'],
    tests_run: ['npm test (pass)'],
    notes: 'note',
  });
});

test('parseReviewReport rejects invalid reports', () => {
  assert.throws(() => parseReviewReport(''), /empty report/);
  assert.throws(() => parseReviewReport('not json'), /JSON parse error/);
  assert.throws(() => parseReviewReport('[]'), /JSON object/);
  assert.throws(() => parseReviewReport(JSON.stringify({ verdict: 'maybe', summary: 'x' })), /verdict/);
  assert.throws(() => parseReviewReport(JSON.stringify({ verdict: 'no_changes' })), /summary/);
  assert.throws(() => parseReviewReport(JSON.stringify({ verdict: 'no_changes', summary: 'x', findings: {} })), /findings/);
  assert.throws(() => parseReviewReport(JSON.stringify({
    verdict: 'no_changes', summary: 'x', findings: [{ severity: 'blocker', title: 't' }],
  })), /severity/);
});

test('buildReviewPrompt includes context, report path, commits and diff', () => {
  const prompt = buildReviewPrompt({
    project: { pathWithNamespace: 'rdc/pegasus', path: '/repo/pegasus' },
    branch: 'main',
    baseSha: 'a'.repeat(40),
    headSha: 'b'.repeat(40),
    commits: [{ sha: 'b'.repeat(40), shortSha: 'bbbbbbbb', authorName: 'Tester', authorEmail: 't@example.com', subject: 'feat: x', body: 'body line' }],
    diff: 'diff --git a/a b/a\n+hello',
    worktree: '/tmp/worktree',
    reportPath: '/tmp/worktree/.auto-review/report.json',
    extraInstructions: '使用简体中文',
    maxDiffBytes: 120000,
    bot: { name: 'auto-review' },
  });
  assert.match(prompt, /Repository: rdc\/pegasus/);
  assert.match(prompt, /Commit range under review: a{40}\.\.b{40}/);
  assert.match(prompt, /Working tree \(also the current directory of this review session\): \/tmp\/worktree/);
  assert.match(prompt, /Required report file: \/tmp\/worktree\/\.auto-review\/report\.json/);
  assert.match(prompt, /使用简体中文/);
  assert.match(prompt, /bbbbbbbb/);
  assert.match(prompt, /\+hello/);
  assert.match(prompt, /Do NOT run git commit/);
});

test('buildReviewPrompt marks truncated diffs', () => {
  const diff = 'x'.repeat(200);
  const prompt = buildReviewPrompt({
    project: 'rdc/pegasus', branch: 'main', baseSha: 'a', headSha: 'b', commits: [], diff,
    worktree: '/tmp/wt', reportPath: '/tmp/wt/report.json', maxDiffBytes: 50,
  });
  assert.match(prompt, /diff below is truncated/);
});

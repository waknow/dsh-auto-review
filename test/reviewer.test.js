import test from 'node:test';
import assert from 'node:assert/strict';
import { buildReviewPrompt, buildReviewSessionPrompt, normalizeReviewReport, parseReviewReport } from '../src/reviewer.js';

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
    runId: 'run-123',
    extraInstructions: '使用简体中文',
    maxDiffBytes: 120000,
    bot: { name: 'auto-review' },
  });
  assert.match(prompt, /Repository: rdc\/pegasus/);
  assert.match(prompt, /Commit range under review: a{40}\.\.b{40}/);
  assert.match(prompt, /Working tree \(work only in this directory; it is not the session default cwd\): \/tmp\/worktree/);
  assert.match(prompt, /Run ID: run-123/);
  assert.match(prompt, /action "finish"/);
  assert.match(prompt, /auto_review\(\{ action: "finish", runId: "run-123"/);
  assert.match(prompt, /使用简体中文/);
  assert.match(prompt, /bbbbbbbb/);
  assert.match(prompt, /\+hello/);
  assert.match(prompt, /Do NOT run git commit/);
});

test('normalizeReviewReport validates an object and buildReviewSessionPrompt drives prepare/finish', () => {
  const normalized = normalizeReviewReport({ verdict: 'no_changes', summary: 'ok' });
  assert.equal(normalized.verdict, 'no_changes');
  assert.throws(() => normalizeReviewReport({ verdict: 'bad', summary: 'x' }), /verdict/);
  const prompt = buildReviewSessionPrompt({
    project: { workspaceId: 'ws-1', title: 'rdc/pegasus' },
    extraInstructions: '使用简体中文',
  });
  assert.match(prompt, /"action":"prepare"/);
  assert.match(prompt, /"projects":\["ws-1"\]/);
  assert.match(prompt, /"action":"finish"/);
  assert.match(prompt, /Do NOT run git commit/);
  assert.match(prompt, /使用简体中文/);
});

test('buildReviewPrompt marks truncated diffs', () => {
  const diff = 'x'.repeat(200);
  const prompt = buildReviewPrompt({
    project: 'rdc/pegasus', branch: 'main', baseSha: 'a', headSha: 'b', commits: [], diff,
    worktree: '/tmp/wt', reportPath: '/tmp/wt/report.json', maxDiffBytes: 50,
  });
  assert.match(prompt, /diff below is truncated/);
});

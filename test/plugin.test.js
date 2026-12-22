import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { createPluginEnv, runJob, createFakeLogger } from './helpers/plugin-env.js';
import { buildAutoReviewTool, renderAutoReviewValue } from '../host/tool.js';
import { handleAutoReviewRequest } from '../host/routes.js';
import * as plugin from '../index.js';

class TestRes extends Writable {
  constructor() {
    super();
    this.statusCode = 200;
    this.headers = {};
    this.chunks = [];
  }
  writeHead(status, headers) {
    this.statusCode = status;
    if (headers) Object.assign(this.headers, headers);
    return this;
  }
  _write(chunk, enc, cb) {
    this.chunks.push(Buffer.from(chunk));
    cb();
  }
  body() { return Buffer.concat(this.chunks).toString('utf8'); }
  json() { return JSON.parse(this.body()); }
}

async function callRoute(handler, { method = 'GET', url = '/auto-review/status', body, headers = {} } = {}) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
  req.method = method;
  req.url = url;
  req.headers = {
    host: 'localhost:3081',
    ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    ...headers,
  };
  const res = new TestRes();
  const finished = new Promise((resolve) => res.on('finish', resolve));
  await handler(req, res);
  await finished;
  return { status: res.statusCode, json: res.json(), body: res.body() };
}

async function baseline(env) {
  const job = await runJob(env, 'baseline');
  assert.equal(job.status, 'success', JSON.stringify(job));
  assert.equal(job.result.ok, true, JSON.stringify(job.result));
  return job;
}

function createTool(env) {
  return buildAutoReviewTool(env.service);
}

function fixReport() {
  return {
    verdict: 'fixed',
    summary: 'fixed the bug',
    findings: [{ severity: 'high', file: 'src/fixed.txt', line: 1, title: 'Bug', detail: 'Fixed bug', fixed: true }],
    changed_files: ['src/fixed.txt'],
    tests_run: [],
  };
}

function applyFix(worktree) {
  fs.mkdirSync(path.join(worktree, 'src'), { recursive: true });
  fs.writeFileSync(path.join(worktree, 'src', 'fixed.txt'), 'fixed\n');
}

function noChangesReport() {
  return { verdict: 'no_changes', summary: 'looks good', findings: [], changed_files: [], tests_run: [] };
}

test('baseline records remote branch tips from workspace projects', async (t) => {
  const env = await createPluginEnv(t);
  const job = await baseline(env);
  assert.equal(job.result.kind, 'baseline');
  assert.equal(job.result.baseline.projects, 1);
  assert.equal(job.result.baseline.branches, 1);
  const state = env.readState();
  const ps = state.projects['ws-1'];
  assert.ok(ps);
  assert.equal(ps.workspaceId, 'ws-1');
  assert.equal(ps.title, 'rdc/pegasus');
  assert.equal(ps.path, env.git.workDir);
  assert.equal(ps.pathWithNamespace, 'rdc/pegasus');
  assert.equal(ps.defaultBranch, 'main');
  assert.equal(ps.seenRefs.main, env.git.headSha('main'));
  assert.equal(ps.inScope, true);
  assert.equal(ps.lastError, null);
  assert.equal(env.reviewRuntime.created.length, 0, 'baseline must not create review sessions');
  assert.ok(fs.existsSync(job.result.logFile));
});

test('status reads legacy v1 state entries and baseline adopts them under the workspace project key', async (t) => {
  const env = await createPluginEnv(t, { startController: false });
  fs.mkdirSync(env.stateDir, { recursive: true });
  const legacyState = {
    version: 1,
    lastRunAt: '2026-12-17T08:00:00.000Z',
    lastBaselineAt: '2026-12-17T07:00:00.000Z',
    projects: {
      145: {
        id: 145,
        pathWithNamespace: 'rdc/pegasus',
        defaultBranch: 'main',
        seenRefs: { main: 'legacy-tip' },
        reviewedCommits: ['legacy-commit'],
        lastScannedAt: '2026-12-17T08:00:00.000Z',
        lastReviewedAt: null,
        inScope: true,
        lastError: null,
      },
    },
    pendingMrs: {},
    lastRunSummary: null,
  };
  fs.writeFileSync(path.join(env.stateDir, 'state.json'), JSON.stringify(legacyState, null, 2));

  const snapshot = await env.service.status();
  const project = snapshot.projects.find((p) => p.workspaceId === 'ws-1');
  assert.ok(project);
  assert.equal(project.inScope, true, 'legacy state is matched by GitLab path for status');
  assert.equal(project.branchCount, 1);
  assert.equal(project.reviewedCommits, 1);
  assert.equal(project.defaultBranch, 'main');
  assert.ok(project.lastScannedAt);

  await baseline(env);
  const state = env.readState();
  assert.equal(state.projects['145'], undefined, 'legacy entry is moved to the workspace project key');
  const migrated = state.projects['ws-1'];
  assert.ok(migrated);
  assert.equal(migrated.workspaceId, 'ws-1');
  assert.deepEqual(migrated.reviewedCommits, ['legacy-commit']);
  assert.equal(migrated.seenRefs.main, env.git.headSha('main'));
});

test('preview lists new commits without worktrees or state changes', async (t) => {
  const env = await createPluginEnv(t);
  await baseline(env);
  const before = env.readState();
  env.git.pushCommit({ 'src/app.js': 'export const x = 1;\n' }, 'feat: add app');
  const job = await runJob(env, 'preview', { dryRun: true });
  assert.equal(job.status, 'success');
  assert.equal(job.result.kind, 'preview');
  assert.equal(job.result.projects, 1);
  assert.equal(job.result.planned.length, 1);
  const branches = job.result.planned[0].branches;
  assert.equal(branches.length, 1);
  assert.equal(branches[0].branch, 'main');
  assert.equal(branches[0].commits.length, 1);
  assert.match(branches[0].commits[0].subject, /feat: add app/);
  assert.equal(env.reviewRuntime.created.length, 0, 'preview must not create a review session');
  assert.deepEqual(env.readState().projects['ws-1'].seenRefs, before.projects['ws-1'].seenRefs);
  assert.deepEqual(env.readState().projects['ws-1'].reviewedCommits, before.projects['ws-1'].reviewedCommits);
  assert.equal(env.readState().activeReviews && Object.keys(env.readState().activeReviews).length, 0);
});

test('prepare/report/finish protocol: session reviews in worktree, plugin delivers MR and cleans up', async (t) => {
  const env = await createPluginEnv(t);
  await baseline(env);
  const sha = env.git.pushCommit({ 'src/app.js': 'export const x = 1;\n' }, 'feat: add app');
  const tool = createTool(env);

  const prep = await tool.execute({ action: 'prepare', projects: ['ws-1'] });
  assert.equal(prep.ok, true, JSON.stringify(prep));
  assert.equal(prep.done, false);
  assert.equal(prep.branch, 'main');
  assert.equal(prep.headSha, sha);
  assert.ok(prep.runId);
  assert.ok(fs.existsSync(prep.worktree.path), 'worktree must exist');
  assert.match(prep.prompt, /Working tree \(work only in this directory/);
  assert.match(prep.prompt, new RegExp(`action \\"finish\\"|action "finish"`));
  assert.match(prep.prompt, /src\/app\.js[\s\S]*\+export const x/);
  assert.match(prep.prompt, /TEST-EXTRA/);
  assert.equal(env.reviewRuntime.created.length, 0, 'plugin must not create a nested review session');

  const statusDuring = await env.service.status();
  assert.equal(statusDuring.activeReviews.length, 1);
  assert.equal(statusDuring.activeReviews[0].runId, prep.runId);
  assert.equal(statusDuring.activeReviews[0].phase, 'prepared');
  const projectDuring = statusDuring.projects.find((p) => p.workspaceId === 'ws-1');
  assert.equal(projectDuring.activeReview.branch, 'main');

  const report = await tool.execute({ action: 'report', runId: prep.runId, phase: 'reviewing', message: 'inspecting diff' });
  assert.equal(report.ok, true);
  assert.equal(report.phase, 'reviewing');
  assert.equal((await env.service.status()).activeReviews[0].phase, 'reviewing');

  // Resumed prepare is idempotent and returns the same worktree.
  const resumed = await tool.execute({ action: 'prepare', projects: ['ws-1'], runId: prep.runId });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.done, false);
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.worktree.path, prep.worktree.path);

  applyFix(prep.worktree.path);
  const finished = await tool.execute({ action: 'finish', runId: prep.runId, ...fixReport() });
  assert.equal(finished.ok, true, JSON.stringify(finished));
  assert.equal(finished.verdict, 'fixed');
  assert.equal(finished.mrPending, false);
  assert.ok(finished.mr);
  assert.equal(env.mock.mergeRequests.length, 1);
  const mr = env.mock.mergeRequests[0];
  assert.match(mr.source_branch, /^auto-review\/main-\d{8}-\d{6}-[0-9a-f]{4}$/);
  assert.equal(mr.target_branch, 'main');
  assert.equal(mr.assignees?.[0]?.id ?? mr.assignee?.id, 42);
  assert.equal(env.git.remoteFile(mr.source_branch, 'src/fixed.txt'), 'fixed');
  assert.ok(!env.git.remoteFiles(mr.source_branch).some((f) => f.startsWith('.auto-review')));
  assert.equal(fs.existsSync(prep.worktree.path), false, 'worktree must be removed after finish');

  const state = env.readState();
  const ps = state.projects['ws-1'];
  assert.equal(ps.seenRefs.main, sha);
  assert.ok(ps.reviewedCommits.includes(sha));
  assert.equal(ps.lastError, null);
  assert.equal(ps.lastReviewStatus, 'ok');
  assert.equal(ps.lastReviewVerdict, 'fixed');
  assert.equal(ps.lastReviewRunId, prep.runId);
  assert.ok(ps.lastReviewedAt);
  assert.equal(Object.keys(state.activeReviews || {}).length, 0);

  const done = await tool.execute({ action: 'prepare', projects: ['ws-1'], runId: prep.runId });
  assert.equal(done.ok, true);
  assert.equal(done.done, true);
  assert.equal(done.branch, undefined);
  assert.match(tool.output.render({ action: 'prepare' }, done)[0].text, /done=true/);

  const runDir = path.join(env.stateDir, 'runs', prep.runId);
  assert.ok(fs.existsSync(path.join(runDir, 'report.json')));
  assert.ok(fs.existsSync(path.join(runDir, 'summary.md')));
  const runReport = JSON.parse(fs.readFileSync(path.join(runDir, 'report.json'), 'utf8'));
  assert.equal(runReport.reviews.length, 1);
  assert.equal(runReport.reviews[0].verdict, 'fixed');
  assert.equal(runReport.mrs.length, 1);

  const snapshot = await env.service.status();
  const projectAfter = snapshot.projects.find((p) => p.workspaceId === 'ws-1');
  assert.equal(projectAfter.lastReviewStatus, 'ok');
  assert.equal(projectAfter.activeReview, null);
});

test('prepare/finish loops across multiple branches with one runId and finishes when no branch remains', async (t) => {
  const env = await createPluginEnv(t);
  await baseline(env);
  env.git.pushCommit({ 'src/main.js': 'export const main = 1;\n' }, 'feat: main change');
  env.git.checkout('feature', { create: true, from: 'main' });
  env.git.pushCommit({ 'src/feature.js': 'export const feature = 1;\n' }, 'feat: feature change');
  env.git.checkout('main');
  const tool = createTool(env);

  const first = await tool.execute({ action: 'prepare', projects: ['ws-1'] });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.done, false);
  assert.equal(first.branch, 'main');
  const runId = first.runId;
  const finishFirst = await tool.execute({ action: 'finish', runId, ...noChangesReport() });
  assert.equal(finishFirst.ok, true, JSON.stringify(finishFirst));

  const second = await tool.execute({ action: 'prepare', projects: ['ws-1'], runId });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.done, false);
  assert.equal(second.branch, 'feature');
  assert.equal(second.runId, runId);
  const worktree = second.worktree.path;
  applyFix(worktree);
  const finishSecond = await tool.execute({ action: 'finish', runId, ...fixReport() });
  assert.equal(finishSecond.ok, true, JSON.stringify(finishSecond));
  assert.equal(finishSecond.mrPending, false);

  const third = await tool.execute({ action: 'prepare', projects: ['ws-1'], runId });
  assert.equal(third.ok, true, JSON.stringify(third));
  assert.equal(third.done, true);
  assert.equal(env.mock.mergeRequests.length, 1);
  assert.equal(env.git.remoteFile(env.mock.mergeRequests[0].source_branch, 'src/fixed.txt'), 'fixed');
  const state = env.readState();
  assert.equal(state.projects['ws-1'].seenRefs.main, env.git.headSha('main'));
  assert.equal(state.projects['ws-1'].seenRefs.feature, env.git.headSha('feature'));
  const runReport = JSON.parse(fs.readFileSync(path.join(env.stateDir, 'runs', runId, 'report.json'), 'utf8'));
  assert.equal(runReport.reviews.length, 2);
});

test('prepare/finish without source changes creates no MR or issue', async (t) => {
  const env = await createPluginEnv(t);
  await baseline(env);
  const sha = env.git.pushCommit({ 'README.md': '# changed\n' }, 'docs: change readme');
  const tool = createTool(env);
  const prep = await tool.execute({ action: 'prepare', projects: ['ws-1'] });
  assert.equal(prep.ok, true);
  const worktree = prep.worktree.path;
  const finished = await tool.execute({ action: 'finish', runId: prep.runId, ...noChangesReport() });
  assert.equal(finished.ok, true, JSON.stringify(finished));
  assert.equal(finished.mr, null);
  assert.equal(env.mock.mergeRequests.length, 0);
  assert.equal(env.mock.issues.length, 0);
  assert.equal(env.readState().projects['ws-1'].seenRefs.main, sha);
  assert.equal(fs.existsSync(worktree), false);
  assert.equal(env.reviewRuntime.created.length, 0);
});

test('needs_changes without a fix creates an issue', async (t) => {
  const env = await createPluginEnv(t);
  await baseline(env);
  env.git.pushCommit({ 'src/app.js': 'export const x = 1;\n' }, 'feat: risky');
  const tool = createTool(env);
  const prep = await tool.execute({ action: 'prepare', projects: ['ws-1'] });
  const finished = await tool.execute({
    action: 'finish',
    runId: prep.runId,
    verdict: 'needs_changes',
    summary: 'needs human review',
    findings: [{ severity: 'medium', file: 'src/app.js', line: 3, title: 'Risk', detail: 'Needs a product decision', fixed: false }],
    changed_files: [],
    tests_run: [],
  });
  assert.equal(finished.ok, true, JSON.stringify(finished));
  assert.ok(finished.issue);
  assert.equal(env.mock.issues.length, 1);
  assert.equal(env.mock.mergeRequests.length, 0);
  assert.match(env.mock.issues[0].title, /auto-review/);
  assert.equal(fs.existsSync(prep.worktree.path), false);
});

test('invalid finish report keeps the active review and worktree so the session can correct it', async (t) => {
  const env = await createPluginEnv(t);
  await baseline(env);
  const before = env.readState().projects['ws-1'].seenRefs.main;
  env.git.pushCommit({ 'src/app.js': 'export const x = 1;\n' }, 'feat: add app');
  const tool = createTool(env);
  const prep = await tool.execute({ action: 'prepare', projects: ['ws-1'] });
  const bad = await tool.execute({ action: 'finish', runId: prep.runId, verdict: 'maybe', summary: 'x' });
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, 'invalid-report');
  assert.equal(fs.existsSync(prep.worktree.path), true, 'worktree must remain for a corrected finish');
  assert.equal(Object.keys(env.readState().activeReviews || {}).length, 1);
  assert.equal(env.readState().projects['ws-1'].seenRefs.main, before);

  const good = await tool.execute({ action: 'finish', runId: prep.runId, ...noChangesReport() });
  assert.equal(good.ok, true, JSON.stringify(good));
  assert.equal(fs.existsSync(prep.worktree.path), false);
  assert.equal(Object.keys(env.readState().activeReviews || {}).length, 0);
});

test('finish failure cleans up and keeps seenRefs so a later run retries the branch', async (t) => {
  const env = await createPluginEnv(t);
  await baseline(env);
  const before = env.readState().projects['ws-1'].seenRefs.main;
  env.git.pushCommit({ 'src/app.js': 'export const x = 1;\n' }, 'feat: add app');
  const tool = createTool(env);
  const prep = await tool.execute({ action: 'prepare', projects: ['ws-1'] });
  fs.rmSync(prep.worktree.path, { recursive: true, force: true });
  const failed = await tool.execute({ action: 'finish', runId: prep.runId, ...fixReport() });
  assert.equal(failed.ok, false);
  assert.equal(failed.error.code, 'finish-failed');
  const state = env.readState();
  assert.equal(state.projects['ws-1'].seenRefs.main, before);
  assert.equal(Object.keys(state.activeReviews || {}).length, 0);
  assert.equal(state.projects['ws-1'].lastReviewStatus, 'failed');
  assert.ok(state.projects['ws-1'].lastError);
  const retry = await tool.execute({ action: 'prepare', projects: ['ws-1'] });
  assert.equal(retry.ok, true);
  assert.equal(retry.done, false);
  assert.ok(retry.worktree.path);
  assert.equal(retry.headSha, env.git.headSha('main'));
});

test('stale active reviews are cleaned up and per-project lock prevents overlapping reviews', async (t) => {
  const env = await createPluginEnv(t, { config: { review: { timeoutMs: 120 } } });
  await baseline(env);
  env.git.pushCommit({ 'src/app.js': 'export const x = 1;\n' }, 'feat: add app');
  const tool = createTool(env);
  const first = await tool.execute({ action: 'prepare', projects: ['ws-1'] });
  assert.equal(first.ok, true);
  const busy = await tool.execute({ action: 'prepare', projects: ['ws-1'] });
  assert.equal(busy.ok, false);
  assert.equal(busy.error.code, 'busy');
  assert.equal(fs.existsSync(first.worktree.path), true);
  await new Promise((resolve) => setTimeout(resolve, 180));
  const next = await tool.execute({ action: 'prepare', projects: ['ws-1'] });
  assert.equal(next.ok, true, JSON.stringify(next));
  assert.notEqual(next.runId, first.runId);
  assert.equal(fs.existsSync(first.worktree.path), false, 'stale worktree must be removed');
  assert.equal(fs.existsSync(next.worktree.path), true);
});

test('concurrent reviews across projects are allowed unless runtime.maxParallel caps them', async (t) => {
  const env = await createPluginEnv(t, { config: { runtime: { maxParallel: 1 } } });
  await baseline(env);
  env.git.pushCommit({ 'src/app.js': 'export const x = 1;\n' }, 'feat: add app');
  const tool = createTool(env);
  const stateFile = path.join(env.stateDir, 'state.json');
  const now = new Date().toISOString();
  const seedOther = () => {
    const state = env.readState();
    state.activeReviews = {
      'other-run': {
        runId: 'other-run', workspaceId: 'ws-2', projectTitle: 'other', branch: 'main',
        baseSha: 'a', headSha: 'b', startedAt: now, updatedAt: now, phase: 'reviewing',
      },
    };
    fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
  };
  seedOther();
  const capped = await tool.execute({ action: 'prepare', projects: ['ws-1'] });
  assert.equal(capped.ok, false);
  assert.equal(capped.error.code, 'busy');
  assert.match(capped.error.message, /maxParallel/);
  env.writeConfig({ runtime: { maxParallel: 0 } });
  seedOther();
  const allowed = await tool.execute({ action: 'prepare', projects: ['ws-1'] });
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  const snapshot = await env.service.status();
  assert.equal(snapshot.activeReviews.length, 2);
});

test('prepare on a fresh state performs baseline only', async (t) => {
  const env = await createPluginEnv(t);
  env.git.pushCommit({ 'src/app.js': 'export const x = 1;\n' }, 'feat: add app');
  const tool = createTool(env);
  const prep = await tool.execute({ action: 'prepare', projects: ['ws-1'] });
  assert.equal(prep.ok, true, JSON.stringify(prep));
  assert.equal(prep.done, true);
  assert.equal(prep.baselineOnly, true);
  assert.equal(env.reviewRuntime.created.length, 0);
  assert.equal(env.readState().projects['ws-1'].seenRefs.main, env.git.headSha('main'));
});

test('auto_review tool status/preview/sync/prepare/report/finish and render', async (t) => {
  const env = await createPluginEnv(t);
  await baseline(env);
  env.git.pushCommit({ 'src/app.js': 'export const x = 1;\n' }, 'feat: add app');
  const tool = createTool(env);
  const status = await tool.execute({ action: 'status' });
  assert.equal(status.ok, true);
  assert.equal(status.action, 'status');
  assert.equal(status.projects.length, 1);
  assert.equal(status.projects[0].title, 'rdc/pegasus');
  const rendered = tool.output.render({ action: 'status' }, status)[0].text;
  assert.match(rendered, /Workspace projects/);
  assert.match(rendered, /rdc\/pegasus/);
  const sync = await tool.execute({ action: 'sync' });
  assert.equal(sync.ok, true);
  assert.equal(sync.scheduler.tasks.length, 1);
  assert.match(renderAutoReviewValue(sync, { action: 'sync' }), /Automation tasks synced/);
  const preview = await tool.execute({ action: 'preview' });
  assert.equal(preview.ok, true);
  assert.equal(preview.kind, 'preview');
  assert.match(tool.output.render({ action: 'preview' }, preview)[0].text, /Preview/);

  const prep = await tool.execute({ action: 'prepare', projects: ['ws-1'] });
  assert.equal(prep.ok, true);
  const prepText = tool.output.render({ action: 'prepare' }, prep)[0].text;
  assert.match(prepText, new RegExp(prep.runId));
  assert.match(prepText, /Worktree:/);
  const report = await tool.execute({ action: 'report', runId: prep.runId, phase: 'testing' });
  assert.match(tool.output.render({ action: 'report' }, report)[0].text, /testing/);
  const unknown = await tool.execute({ action: 'report', runId: 'nope', phase: 'x' });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.code, 'not-found');
  const finish = await tool.execute({ action: 'finish', runId: prep.runId, ...noChangesReport() });
  assert.match(tool.output.render({ action: 'finish' }, finish)[0].text, /Auto review finished/);
});

test('routes expose status/config/sync with JSON envelopes and validation', async (t) => {
  const env = await createPluginEnv(t);
  const handler = (req, res) => handleAutoReviewRequest(env.service, req, res);
  const status = await callRoute(handler, { url: '/auto-review/status' });
  assert.equal(status.status, 200);
  assert.equal(status.json.ok, true);
  assert.equal(status.json.value.projects[0].title, 'rdc/pegasus');
  assert.ok(Array.isArray(status.json.value.activeReviews));
  const cfg = await callRoute(handler, { url: '/auto-review/config' });
  assert.equal(cfg.status, 200);
  assert.equal(cfg.json.value.config.gitlab.token, '');
  assert.equal(cfg.json.value.tokenConfigured, true);
  assert.ok(cfg.json.value.config.workspace);
  const sync = await callRoute(handler, { method: 'POST', url: '/auto-review/sync', body: {} });
  assert.equal(sync.status, 200);
  assert.equal(sync.json.value.scheduler.tasks.length, 1);
  const bad = await callRoute(handler, {
    method: 'POST', url: '/auto-review/config', body: { config: { schedule: { cron: 'nope' } } },
  });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.ok, false);
  const cross = await callRoute(handler, {
    method: 'POST', url: '/auto-review/sync', body: {}, headers: { origin: 'http://evil.example' },
  });
  assert.equal(cross.status, 403);
});

test('manual run launches one review session that drives prepare/finish without blocking the job', async (t) => {
  const env = await createPluginEnv(t);
  await baseline(env);
  env.git.pushCommit({ 'src/app.js': 'export const x = 1;\n' }, 'feat: add app');
  let handled = false;
  env.reviewRuntime.setHandler(async ({ prompt }) => {
    handled = true;
    assert.match(prompt, /"action":"prepare"/);
    assert.match(prompt, /rdc\/pegasus/);
  });
  const tool = createTool(env);
  const started = await tool.execute({ action: 'run', projects: ['ws-1'] });
  assert.equal(started.ok, true, JSON.stringify(started));
  assert.equal(started.sessions.length, 1);
  assert.equal(env.reviewRuntime.created.length, 1);
  const agent = env.reviewRuntime.created[0];
  assert.equal(agent.session.header.cwd, env.git.workDir);
  assert.ok(env.workspace.records[0].sessionIds.includes(agent.id));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(handled, true, 'manual session should receive the review workflow prompt');
  assert.match(tool.output.render({ action: 'run' }, started)[0].text, /1 个审查会话|Started 1 review session/);
});

test('project review switch persists, pauses the managed task and skips reviews until re-enabled', async (t) => {
  const env = await createPluginEnv(t);
  const handler = (req, res) => handleAutoReviewRequest(env.service, req, res);
  await baseline(env);
  await env.service.syncScheduler();
  let snapshot = await env.service.status();
  let project = snapshot.projects.find((p) => p.workspaceId === 'ws-1');
  assert.ok(project);
  assert.equal(project.reviewEnabled, true);
  assert.equal(project.taskStatus, 'active');
  assert.equal(snapshot.state.disabledProjects, 0);

  const disabled = await callRoute(handler, {
    method: 'POST', url: '/auto-review/project', body: { workspaceId: 'ws-1', enabled: false },
  });
  assert.equal(disabled.status, 200, disabled.body);
  assert.equal(disabled.json.ok, true);
  assert.equal(disabled.json.value.project.reviewEnabled, false);
  assert.equal(disabled.json.value.scheduler.tasks.length, 1);
  assert.equal(disabled.json.value.scheduler.tasks[0].status, 'paused');
  assert.equal(env.readState().projects['ws-1'].reviewEnabled, false);

  snapshot = await env.service.status();
  project = snapshot.projects.find((p) => p.workspaceId === 'ws-1');
  assert.equal(project.reviewEnabled, false);
  assert.equal(project.taskStatus, 'paused');
  assert.equal(snapshot.state.disabledProjects, 1);

  env.git.pushCommit({ 'src/app.js': 'export const x = 1;\n' }, 'feat: disabled project commit');
  const preview = await runJob(env, 'preview', { dryRun: true });
  assert.equal(preview.result.projects, 0);
  assert.equal(preview.result.planned.length, 0);
  assert.equal(env.reviewRuntime.created.length, 0);
  const run = await runJob(env, 'run');
  assert.equal(run.result.projects, 0);
  assert.equal(run.result.sessions.length, 0);
  assert.equal(env.reviewRuntime.created.length, 0);
  const skippedBaseline = await baseline(env);
  assert.equal(skippedBaseline.result.baseline.projects, 0);
  const tool = createTool(env);
  const prep = await tool.execute({ action: 'prepare', projects: ['ws-1'] });
  assert.equal(prep.ok, false);
  assert.equal(prep.error.code, 'review-disabled');
  const rendered = renderAutoReviewValue(await tool.execute({ action: 'status' }), { action: 'status' });
  assert.match(rendered, /review disabled/);

  const enabled = await callRoute(handler, {
    method: 'POST', url: '/auto-review/project', body: { workspaceId: 'ws-1', enabled: true },
  });
  assert.equal(enabled.status, 200, enabled.body);
  assert.equal(enabled.json.value.project.reviewEnabled, true);
  assert.equal(enabled.json.value.scheduler.tasks.length, 1);
  assert.equal(enabled.json.value.scheduler.tasks[0].status, 'active');
  assert.equal(env.readState().projects['ws-1'].reviewEnabled, true);
  const previewAgain = await runJob(env, 'preview', { dryRun: true });
  assert.equal(previewAgain.result.projects, 1);
  assert.equal(previewAgain.result.planned.length, 1);

  const bad = await callRoute(handler, {
    method: 'POST', url: '/auto-review/project', body: { workspaceId: 'ws-1', enabled: 'no' },
  });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.ok, false);
  const missing = await callRoute(handler, {
    method: 'POST', url: '/auto-review/project', body: { workspaceId: 'nope', enabled: false },
  });
  assert.equal(missing.status, 404);
  assert.equal(missing.json.ok, false);
});

test('status sorts enabled projects before disabled ones', async (t) => {
  const env = await createPluginEnv(t, { startController: false });
  fs.mkdirSync(env.stateDir, { recursive: true });
  fs.writeFileSync(path.join(env.stateDir, 'state.json'), JSON.stringify({
    version: 2,
    projects: {
      b: { workspaceId: 'b', reviewEnabled: false },
      a: { workspaceId: 'a' },
    },
  }, null, 2));
  env.service.listProjects = async () => [
    { workspaceId: 'b', id: 'b', title: 'beta', path: '/tmp/b', eligible: true },
    { workspaceId: 'c', id: 'c', title: 'gamma', path: '/tmp/c', eligible: true },
    { workspaceId: 'a', id: 'a', title: 'alpha', path: '/tmp/a', eligible: true },
    { workspaceId: 'd', id: 'd', title: 'delta', path: '/tmp/d', eligible: false, skipReason: 'not-git' },
  ];
  const snapshot = await env.service.status();
  assert.deepEqual(snapshot.projects.map((p) => p.workspaceId), ['a', 'c', 'b', 'd']);
});

test('plugin apply registers routes, tool and managed schedule sync', async (t) => {
  const env = await createPluginEnv(t, { startController: false });
  const routes = [];
  const tools = [];
  const logger = createFakeLogger();
  const ctxServices = env.fakeCtx.services;
  const ctx = {
    ...env.ctx,
    logger,
    webServer: { register(route) { routes.push(route); return () => {}; } },
    tools: { register(tool) { tools.push(tool); return () => {}; } },
    effect(cb) { return cb() || (() => {}); },
    inject(deps, cb) {
      const child = { ...ctx, effect(inner) { return inner() || (() => {}); } };
      return cb(child) || (() => {});
    },
    get(name) { return name === 'tools' ? ctx.tools : ctxServices[name]; },
    on() { return () => {}; },
  };
  plugin.apply(ctx, {
    configFile: env.configPath,
    scheduler: { enabled: true, cron: '', timeZone: '' },
  });
  assert.equal(routes.length, 1);
  assert.equal(routes[0].path, '/auto-review');
  assert.equal(tools.length, 1);
  assert.equal(tools[0].name, 'auto_review');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(env.schedule.tasks.size >= 1, 'apply should synchronize managed Schedule tasks');
});

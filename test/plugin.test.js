import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createPluginEnv,
  createFakeCtx,
  createFakeClock,
  createScheduler,
  createFakeLogger,
  waitForJobDone,
  PROJECT_ROOT,
} from './helpers/plugin-harness.js';
import { buildAutoReviewTool, renderAutoReviewValue } from '../host/tool.js';
import { CronScheduler } from '../host/scheduler.js';
import { AutoReviewService } from '../host/service.js';
import * as plugin from '../index.js';

const AUTO_REVIEW_BRANCH_RE = /^auto-review\/main-\d{8}-\d{6}-[0-9a-f]{4}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function assertIso(value, label) {
  assert.equal(typeof value, 'string', `${label} should be an ISO string, got ${JSON.stringify(value)}`);
  assert.ok(ISO_RE.test(value), `${label} should look like an ISO timestamp, got ${value}`);
  assert.ok(!Number.isNaN(Date.parse(value)), `${label} should be parseable: ${value}`);
}

function assertErrorEnvelope(res, status, code) {
  assert.equal(res.status, status, `expected HTTP ${status}, got ${res.status}: ${res.body}`);
  assert.ok(res.json, `response should be JSON: ${res.body}`);
  assert.equal(res.json.ok, false, `envelope ok should be false: ${res.body}`);
  assert.ok(res.json.error && typeof res.json.error === 'object', `error object missing: ${res.body}`);
  if (code) assert.equal(res.json.error.code, code, `unexpected error code: ${res.body}`);
  assert.equal(typeof res.json.error.code, 'string');
  assert.equal(typeof res.json.error.message, 'string');
  assert.ok(res.json.error.message.length > 0);
}

function assertOkEnvelope(res, status = 200) {
  assert.equal(res.status, status, `expected HTTP ${status}, got ${res.status}: ${res.body}`);
  assert.ok(res.json, `response should be JSON: ${res.body}`);
  assert.equal(res.json.ok, true, `envelope ok should be true: ${res.body}`);
  assert.ok(Object.prototype.hasOwnProperty.call(res.json, 'value'), 'envelope should carry value');
  return res.json.value;
}

function addMainProject(h, options = {}) {
  return h.addProject({
    id: options.id ?? 145,
    pathWithNamespace: options.pathWithNamespace || 'rdc/pegasus',
    defaultBranch: options.defaultBranch || 'main',
    ...options,
  });
}

async function runJob(env, kind, options = {}) {
  const started = env.service.startJob(kind, options);
  assert.equal(started.ok, true, `startJob(${kind}) should start: ${JSON.stringify(started)}`);
  assert.equal(started.job.status, 'running');
  const job = await waitForJobDone(env.service, 120000);
  return { started, job };
}

async function baselineEnv(t, harnessOptions = {}) {
  const env = await createPluginEnv(t, {
    harness: { reviewerMode: 'fix', ...harnessOptions },
    setup: (h) => { addMainProject(h); },
  });
  const { job } = await runJob(env, 'baseline');
  assert.equal(job.status, 'success', `baseline should succeed: ${JSON.stringify(job)}`);
  assert.equal(job.result.ok, true);
  return env;
}

// ---------------------------------------------------------------------------
// AutoReviewService.status()
// ---------------------------------------------------------------------------

test('AutoReviewService.status() returns the initial snapshot', async (t) => {
  const env = await createPluginEnv(t, {
    setup: (h) => { addMainProject(h); },
  });
  const snapshot = await env.service.status();
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));

  assert.equal(snapshot.plugin.name, '@local/dsh-auto-review');
  assert.equal(snapshot.plugin.version, pkg.version);
  assert.equal(snapshot.configError, null);
  assert.equal(snapshot.stateError, null);

  assert.equal(snapshot.config.configPath, env.h.configPath);
  assert.equal(snapshot.config.configExists, true);
  assert.equal(snapshot.config.gitlab.baseUrl, env.h.mock.baseUrl);
  assert.equal(snapshot.config.gitlab.username, 'zhumq');
  assert.equal(snapshot.config.gitlab.authorScope, 'all');
  assert.equal(snapshot.config.gitlab.projectLookbackDays, 30);
  assert.equal(snapshot.config.review.backend, 'custom');
  assert.equal(snapshot.config.review.timeoutMs, 15000);
  assert.equal(snapshot.config.review.maxCommitsPerReview, 20);
  assert.equal(snapshot.config.review.maxDiffBytes, 120000);
  assert.deepEqual(snapshot.config.output, {
    targetBranch: 'source',
    assignToSelf: true,
    requestSelfReview: true,
    createIssueWhenNoFix: true,
    branchPrefix: 'auto-review/',
  });
  assert.equal(snapshot.config.stateDir, env.h.stateDir);
  assert.equal(snapshot.config.logDir, env.h.logDir);

  assert.equal(snapshot.state.lastRunAt, null);
  assert.equal(snapshot.state.lastBaselineAt, null);
  assert.equal(snapshot.state.totalProjects, 0);
  assert.equal(snapshot.state.inScopeProjects, 0);
  assert.equal(snapshot.state.pendingMrs, 0);
  assert.ok(Object.prototype.hasOwnProperty.call(snapshot.state, 'lastRunSummary'));
  assert.deepEqual(snapshot.projects, []);
  assert.deepEqual(snapshot.pendingMrs, []);
  assert.deepEqual(snapshot.recent, []);
  assert.equal(snapshot.recentLimit, 5);

  assert.equal(snapshot.scheduler.enabled, true);
  assert.equal(snapshot.scheduler.cron, '30 2 * * *');
  assert.equal(snapshot.scheduler.timeZone, 'Asia/Shanghai');
  assertIso(snapshot.scheduler.nextRunAt, 'scheduler.nextRunAt');
  assert.equal(snapshot.scheduler.lastTriggeredAt, null);
  assert.equal(snapshot.scheduler.lastError, null);

  assert.equal(snapshot.job.status, 'idle');
  assert.equal(snapshot.job.kind, null);
  assert.equal(snapshot.job.startedAt, null);
  assert.equal(snapshot.job.finishedAt, null);
  assert.equal(snapshot.job.error, null);
  assert.deepEqual(snapshot.job.logs, []);
  assert.equal(snapshot.job.result, null);
});

test('AutoReviewService.status() reports config errors instead of throwing', async () => {
  const logger = createFakeLogger();
  const missing = path.join(PROJECT_ROOT, `test/__missing_config_${process.pid}.json`);
  const service = new AutoReviewService({
    rowConfig: { configFile: missing },
    packageRoot: PROJECT_ROOT,
    logger,
  });
  const missingSnapshot = await service.status();
  assert.equal(missingSnapshot.config, null);
  assert.match(missingSnapshot.configError, /不存在/);
  assert.equal(missingSnapshot.job.status, 'idle');
  assert.equal(missingSnapshot.scheduler.enabled, false);
  assert.equal(missingSnapshot.scheduler.nextRunAt, null);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-review-bad-config-'));
  try {
    const badConfig = path.join(tmpDir, 'config.json');
    fs.writeFileSync(badConfig, '{ this is not json');
    const badService = new AutoReviewService({ rowConfig: { configFile: badConfig }, packageRoot: PROJECT_ROOT, logger });
    const badSnapshot = await badService.status();
    assert.equal(badSnapshot.config, null);
    assert.match(badSnapshot.configError, /解析失败|JSON/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// baseline -> run
// ---------------------------------------------------------------------------

test('baseline then run reviews new commits, opens an MR and updates state', async (t) => {
  const env = await createPluginEnv(t, {
    harness: { reviewerMode: 'fix' },
    setup: (h) => { addMainProject(h); },
  });
  const { h, service } = env;
  const fixture = h.fixtures[0];
  const baselineSha = fixture.remoteHead('main');

  // --- baseline job ---
  const startedBaseline = service.startJob('baseline');
  assert.equal(startedBaseline.ok, true);
  assert.equal(startedBaseline.job.status, 'running');
  assert.equal(startedBaseline.job.kind, 'baseline');
  const baselineJob = await env.waitForJobDone(120000);
  assert.equal(baselineJob.status, 'success', `baseline failed: ${JSON.stringify(baselineJob)}`);
  assert.equal(baselineJob.error, null);
  assert.equal(baselineJob.kind, 'baseline');
  const baseResult = baselineJob.result;
  assert.equal(baseResult.ok, true);
  assert.equal(baseResult.kind, 'baseline');
  assert.ok(baseResult.baseline, 'baseline result should include baseline summary');
  assert.equal(baseResult.baseline.projects, 1);
  assert.equal(baseResult.baseline.branches, 1);
  assert.deepEqual(baseResult.baseline.errors, []);
  assert.equal(typeof baseResult.logFile, 'string');
  assert.ok(fs.existsSync(baseResult.logFile), `log file should exist: ${baseResult.logFile}`);
  assert.ok(baselineJob.logs.length > 0, 'baseline logs should be captured');
  assert.ok(baselineJob.logs.every((line) => typeof line === 'string'));

  const stateAfterBaseline = h.readState();
  assert.ok(stateAfterBaseline.projects['145'], 'state should contain project 145');
  assert.equal(stateAfterBaseline.projects['145'].seenRefs.main, baselineSha);
  assert.equal(stateAfterBaseline.projects['145'].inScope, true);
  assertIso(stateAfterBaseline.lastBaselineAt, 'state.lastBaselineAt');
  assertIso(stateAfterBaseline.lastRunAt, 'state.lastRunAt after baseline');
  assert.equal(h.mock.mrCreateAttempts().length, 0, 'baseline must not create MRs');
  assert.equal(h.reviewerInvocations().length, 0, 'baseline must not call the reviewer');

  // --- new commit after baseline ---
  const newSha = fixture.pushCommit(
    { 'src/app.js': 'export function add(a, b) { return a + b; } // changed\n' },
    'feat: change add helper',
  );
  assert.notEqual(newSha, baselineSha);

  const startedRun = service.startJob('run');
  assert.equal(startedRun.ok, true);
  assert.equal(startedRun.job.status, 'running');
  assert.equal(startedRun.job.kind, 'run');
  const runJobSnap = await env.waitForJobDone(180000);
  assert.equal(runJobSnap.status, 'success', `run failed: ${JSON.stringify(runJobSnap)}`);
  assert.equal(runJobSnap.error, null);
  assert.equal(runJobSnap.kind, 'run');

  const result = runJobSnap.result;
  assert.equal(result.ok, true);
  assert.equal(result.kind, 'run');
  assert.equal(result.dryRun, false);
  assert.match(result.runId, /^\d{8}-\d{6}-[0-9a-f]{4}$/);
  assertIso(result.startedAt, 'result.startedAt');
  assertIso(result.finishedAt, 'result.finishedAt');
  assert.equal(result.projects, 1);
  assert.equal(result.okProjects, 1);
  assert.equal(result.partialProjects, 0);
  assert.equal(result.failedProjects, 0);
  assert.equal(result.reviewedBranches, 1);
  assert.equal(result.mrCount, 1);
  assert.equal(result.issueCount, 0);
  assert.equal(result.pendingMrs, 0);
  assert.deepEqual(result.issues, []);
  assert.deepEqual(result.errors, []);
  assert.equal(result.baseline, null);
  assert.equal(result.planned, null);
  assert.equal(typeof result.logFile, 'string');
  assert.ok(fs.existsSync(result.logFile), `run log file should exist: ${result.logFile}`);
  assert.ok(fs.readFileSync(result.logFile, 'utf8').length > 0, 'run log file should not be empty');
  assert.ok(runJobSnap.logs.length > 0, 'run job logs should be captured');
  assert.ok(runJobSnap.logs.every((line) => typeof line === 'string'));

  assert.equal(result.mrs.length, 1);
  const mr = result.mrs[0];
  assert.equal(mr.project, 'rdc/pegasus');
  assert.equal(mr.branch, 'main');
  assert.match(mr.sourceBranch, AUTO_REVIEW_BRANCH_RE);
  assert.equal(mr.targetBranch, 'main');
  assert.equal(typeof mr.title, 'string');
  assert.ok(mr.title.length > 0);
  assert.equal(mr.iid, 1);
  assert.ok(mr.web_url.startsWith(env.h.mock.baseUrl), `mr url should use mock baseUrl: ${mr.web_url}`);

  // Mock GitLab saw exactly one MR and the remote branch contains the fix.
  assert.equal(h.mock.mrCreateAttempts().length, 1);
  assert.equal(h.mock.mergeRequests.length, 1);
  assert.equal(h.mock.mergeRequests[0].source_branch, mr.sourceBranch);
  assert.equal(h.mock.mergeRequests[0].target_branch, 'main');
  assert.ok(fixture.hasRemoteBranch(mr.sourceBranch), `origin should have branch ${mr.sourceBranch}`);
  assert.match(fixture.remoteDiff(mr.sourceBranch, newSha), /auto-review fix applied/);
  const invocations = h.reviewerInvocations();
  assert.equal(invocations.length, 1, 'reviewer should be invoked once');
  assert.equal(invocations[0].mode, 'fix');

  // State advanced after the review.
  const stateAfterRun = h.readState();
  assert.equal(stateAfterRun.projects['145'].seenRefs.main, newSha);
  assert.ok(stateAfterRun.projects['145'].reviewedCommits.includes(newSha));
  assert.equal(stateAfterRun.projects['145'].lastError, null);
  assertIso(stateAfterRun.projects['145'].lastScannedAt, 'project.lastScannedAt');
  assertIso(stateAfterRun.projects['145'].lastReviewedAt, 'project.lastReviewedAt');
  assertIso(stateAfterRun.lastRunAt, 'state.lastRunAt');
  assert.ok(Date.parse(stateAfterRun.lastRunAt) >= Date.parse(stateAfterBaseline.lastRunAt));
  assert.equal(stateAfterRun.lastRunSummary.mrs, 1);
  assert.equal(stateAfterRun.lastRunSummary.reviewedBranches, 1);
  assert.equal(stateAfterRun.lastRunSummary.issues, 0);
  assert.equal(stateAfterRun.lastRunSummary.errors, 0);
  assert.equal(stateAfterRun.lastRunSummary.pendingMrs, 0);
  assert.deepEqual(Object.keys(stateAfterRun.pendingMrs || {}), []);

  // Run artifacts written under runs/<runId>/report.json.
  const reportPath = path.join(h.stateDir, 'runs', result.runId, 'report.json');
  assert.ok(fs.existsSync(reportPath), `run report should exist: ${reportPath}`);
  const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  assert.equal(report.runId, result.runId);
  assert.equal(report.mrs.length, 1);
  assert.equal(report.mrs[0].web_url, mr.web_url);

  // Status snapshot after the run.
  const snapshot = await service.status();
  assert.equal(snapshot.state.totalProjects, 1);
  assert.equal(snapshot.state.inScopeProjects, 1);
  assert.equal(snapshot.state.pendingMrs, 0);
  assertIso(snapshot.state.lastRunAt, 'snapshot.state.lastRunAt');
  assertIso(snapshot.state.lastBaselineAt, 'snapshot.state.lastBaselineAt');
  assert.equal(snapshot.projects.length, 1);
  const project = snapshot.projects[0];
  assert.equal(project.id, 145);
  assert.equal(project.pathWithNamespace, 'rdc/pegasus');
  assert.equal(project.defaultBranch, 'main');
  assert.equal(project.branchCount, 1);
  assert.equal(project.reviewedCommits, 1);
  assert.equal(project.inScope, true);
  assertIso(project.lastScannedAt, 'project.lastScannedAt');
  assertIso(project.lastReviewedAt, 'project.lastReviewedAt');
  assert.equal(project.lastError, null);
  assert.deepEqual(snapshot.pendingMrs, []);
  assert.ok(snapshot.recent.length >= 1, 'recent runs should include the completed run');
  const recent = snapshot.recent[0];
  assert.equal(recent.runId, result.runId);
  assert.equal(recent.dryRun, false);
  assert.equal(recent.projects, 1);
  assert.equal(recent.reviewedBranches, 1);
  assert.equal(recent.mrs, 1);
  assert.equal(recent.issues, 0);
  assert.equal(recent.errors, 0);
  assert.equal(recent.mrsList.length, 1);
  assert.equal(recent.mrsList[0].project, 'rdc/pegasus');
  assert.equal(recent.mrsList[0].web_url, mr.web_url);
  assert.equal(recent.mrsList[0].iid, mr.iid);
  assert.equal(snapshot.job.status, 'success');
  assert.equal(snapshot.job.kind, 'run');
  assert.equal(snapshot.job.result.ok, true);
  assert.equal(snapshot.job.result.runId, result.runId);
  assert.ok(snapshot.job.logs.length > 0);
  assertIso(snapshot.job.startedAt, 'job.startedAt');
  assertIso(snapshot.job.finishedAt, 'job.finishedAt');
});

// ---------------------------------------------------------------------------
// preview
// ---------------------------------------------------------------------------

test('preview returns planned branches and commits without changing state', async (t) => {
  const env = await baselineEnv(t);
  const { h, service } = env;
  const fixture = h.fixtures[0];
  const baselineSha = fixture.remoteHead('main');
  const newSha = fixture.pushCommit(
    { 'src/app.js': 'export function add(a, b) { return a + b; } // preview\n' },
    'feat: preview candidate',
  );
  const stateBefore = h.stateRaw();
  const runsDir = path.join(h.stateDir, 'runs');
  const runsBefore = fs.existsSync(runsDir) ? fs.readdirSync(runsDir).sort() : [];
  const refsBefore = fixture.remoteRefs();
  const reviewerBefore = h.reviewerInvocations().length;
  const mrBefore = h.mock.mrCreateAttempts().length;

  const started = service.startJob('preview');
  assert.equal(started.ok, true);
  assert.equal(started.job.kind, 'preview');
  assert.equal(started.job.status, 'running');
  const job = await env.waitForJobDone(120000);
  assert.equal(job.status, 'success', `preview failed: ${JSON.stringify(job)}`);
  assert.equal(job.error, null);
  const result = job.result;
  assert.equal(result.ok, true);
  assert.equal(result.kind, 'preview');
  assert.equal(result.dryRun, true);
  assert.equal(result.mrCount, 0);
  assert.equal(result.issueCount, 0);
  assert.deepEqual(result.mrs, []);
  assert.deepEqual(result.issues, []);
  assert.deepEqual(result.errors, []);
  assert.equal(result.projects, 1);
  assert.equal(result.okProjects, 1);
  assert.equal(result.baseline, null);
  assert.ok(Array.isArray(result.planned), 'preview result.planned should be an array');
  assert.equal(result.planned.length, 1);
  const plan = result.planned[0];
  assert.equal(plan.project, 145);
  assert.equal(plan.pathWithNamespace, 'rdc/pegasus');
  assert.equal(plan.branches.length, 1);
  const branch = plan.branches[0];
  assert.equal(branch.branch, 'main');
  assert.equal(branch.headSha, newSha);
  assert.equal(branch.baseSha, baselineSha);
  assert.equal(branch.commits.length, 1);
  const commit = branch.commits[0];
  assert.equal(commit.sha, newSha);
  assert.equal(commit.shortSha, newSha.slice(0, 8));
  assert.equal(commit.subject, 'feat: preview candidate');
  assert.ok(job.logs.length > 0, 'preview logs should be captured');

  // No side effects: state, refs, reviewer, MRs and run artifacts untouched.
  assert.equal(h.stateRaw(), stateBefore, 'preview must not change state.json');
  assert.deepEqual(fixture.remoteRefs(), refsBefore, 'preview must not push branches');
  assert.equal(h.reviewerInvocations().length, reviewerBefore, 'preview must not call the reviewer');
  assert.equal(h.mock.mrCreateAttempts().length, mrBefore, 'preview must not create MRs');
  const runsAfter = fs.existsSync(runsDir) ? fs.readdirSync(runsDir).sort() : [];
  assert.deepEqual(runsAfter, runsBefore, 'preview must not write run reports');
});

// ---------------------------------------------------------------------------
// concurrency
// ---------------------------------------------------------------------------

test('service rejects concurrent jobs as busy and runScheduled skips while busy', async (t) => {
  const env = await createPluginEnv(t, {
    harness: { reviewerMode: 'clean' },
    setup: (h) => { addMainProject(h); },
  });
  const { service } = env;

  const first = service.startJob('baseline');
  assert.equal(first.ok, true);
  assert.equal(service.getJobSnapshot().status, 'running');

  const second = service.startJob('run');
  assert.equal(second.ok, false);
  assert.equal(second.error.code, 'busy');
  assert.equal(typeof second.error.message, 'string');
  assert.ok(second.error.message.length > 0);

  const third = service.startJob('preview');
  assert.equal(third.ok, false);
  assert.equal(third.error.code, 'busy');

  const fourth = service.startJob('baseline');
  assert.equal(fourth.ok, false);
  assert.equal(fourth.error.code, 'busy');

  const runWhileBusy = await service.runJob('run');
  assert.equal(runWhileBusy.ok, false);
  assert.equal(runWhileBusy.kind, 'run');
  assert.equal(runWhileBusy.error.code, 'busy');

  const scheduled = await service.runScheduled();
  assert.equal(scheduled.ok, false);
  assert.equal(scheduled.skipped, true);
  assert.equal(scheduled.error.code, 'busy');

  // The running baseline is not disturbed by the rejected calls.
  const running = service.getJobSnapshot();
  assert.equal(running.status, 'running');
  assert.equal(running.kind, 'baseline');
  const finished = await env.waitForJobDone(120000);
  assert.equal(finished.status, 'success');
  assert.equal(finished.kind, 'baseline');

  // Once idle, a scheduled run starts normally.
  const scheduledResult = await service.runScheduled();
  assert.equal(scheduledResult.ok, true);
  assert.equal(scheduledResult.kind, 'run');
  assert.equal(service.getJobSnapshot().status, 'success');
});

test('unknown job kinds are rejected without starting a job', async (t) => {
  const env = await createPluginEnv(t, { scheduler: false });
  const started = env.service.startJob('bogus');
  assert.equal(started.ok, false);
  assert.equal(started.error.code, 'bad-request');
  assert.equal(env.service.getJobSnapshot().status, 'idle');
});

// ---------------------------------------------------------------------------
// HTTP routes
// ---------------------------------------------------------------------------

test('GET /auto-review/status returns a JSON envelope with the status snapshot', async (t) => {
  const env = await createPluginEnv(t, {
    setup: (h) => { addMainProject(h); },
  });
  assert.equal(env.routes.length, 1, 'registerRoutes should register one prefix route');
  assert.equal(env.routes[0].kind, 'prefix');
  assert.equal(env.routes[0].path, '/auto-review');

  for (const target of ['/auto-review/status', 'auto-review/status']) {
    const res = await env.request('GET', target);
    assert.equal(res.headers['content-type'], 'application/json; charset=utf-8');
    const snapshot = assertOkEnvelope(res, 200);
    assert.equal(snapshot.plugin.name, '@local/dsh-auto-review');
    assert.ok(snapshot.config);
    assert.equal(snapshot.config.configPath, env.h.configPath);
    assert.equal(snapshot.configError, null);
    assert.ok(snapshot.state);
    assert.equal(snapshot.state.totalProjects, 0);
    assert.deepEqual(snapshot.projects, []);
    assert.deepEqual(snapshot.pendingMrs, []);
    assert.deepEqual(snapshot.recent, []);
    assert.equal(snapshot.recentLimit, 5);
    assert.equal(snapshot.scheduler.enabled, true);
    assert.equal(snapshot.scheduler.cron, '30 2 * * *');
    assert.equal(snapshot.job.status, 'idle');
    assert.equal(snapshot.job.kind, null);
    assert.deepEqual(snapshot.job.logs, []);
    assert.equal(snapshot.job.result, null);
  }
});

test('POST /auto-review/baseline and /auto-review/run start jobs end-to-end', async (t) => {
  const env = await createPluginEnv(t, {
    harness: { reviewerMode: 'fix' },
    setup: (h) => { addMainProject(h); },
  });
  const { h } = env;
  const fixture = h.fixtures[0];

  const baselineRes = await env.request('POST', '/auto-review/baseline', { body: {} });
  const baselineValue = assertOkEnvelope(baselineRes, 200);
  assert.equal(baselineValue.job.status, 'running');
  assert.equal(baselineValue.job.kind, 'baseline');
  const baselineJob = await env.waitForJobDone(120000);
  assert.equal(baselineJob.status, 'success', `route baseline failed: ${JSON.stringify(baselineJob)}`);
  assert.equal(baselineJob.result.kind, 'baseline');
  assert.equal(baselineJob.result.baseline.projects, 1);

  fixture.pushCommit(
    { 'src/app.js': 'export function add(a, b) { return a + b; } // route\n' },
    'feat: route run commit',
  );

  // Preview via POST /run { dryRun: true }.
  const previewRes = await env.request('POST', '/auto-review/run', { body: { dryRun: true } });
  const previewValue = assertOkEnvelope(previewRes, 200);
  assert.equal(previewValue.job.kind, 'preview');
  assert.equal(previewValue.job.status, 'running');
  const previewJob = await env.waitForJobDone(120000);
  assert.equal(previewJob.status, 'success', `route preview failed: ${JSON.stringify(previewJob)}`);
  assert.equal(previewJob.result.kind, 'preview');
  assert.equal(previewJob.result.dryRun, true);
  assert.equal(previewJob.result.planned.length, 1);
  assert.equal(previewJob.result.planned[0].branches.length, 1);
  assert.equal(h.mock.mrCreateAttempts().length, 0, 'preview route must not create MRs');

  // Real run via POST /run with a projects filter.
  const runRes = await env.request('POST', '/auto-review/run', { body: { projects: ['145'] } });
  const runValue = assertOkEnvelope(runRes, 200);
  assert.equal(runValue.job.kind, 'run');
  assert.equal(runValue.job.status, 'running');
  const runJobSnap = await env.waitForJobDone(180000);
  assert.equal(runJobSnap.status, 'success', `route run failed: ${JSON.stringify(runJobSnap)}`);
  assert.equal(runJobSnap.result.kind, 'run');
  assert.equal(runJobSnap.result.mrCount, 1);
  assert.equal(runJobSnap.result.mrs[0].project, 'rdc/pegasus');
  assert.equal(h.mock.mrCreateAttempts().length, 1);
});

test('routes reject busy jobs with HTTP 409 and a busy error envelope', async (t) => {
  const env = await baselineEnv(t);
  const fixture = env.h.fixtures[0];
  fixture.pushCommit(
    { 'src/app.js': 'export function add(a, b) { return a + b; } // busy\n' },
    'feat: busy route commit',
  );

  const first = await env.request('POST', '/auto-review/run', { body: {} });
  assertOkEnvelope(first, 200);
  assert.equal(first.json.value.job.status, 'running');

  const busyRun = await env.request('POST', '/auto-review/run', { body: {} });
  assertErrorEnvelope(busyRun, 409, 'busy');
  const busyBaseline = await env.request('POST', '/auto-review/baseline', { body: {} });
  assertErrorEnvelope(busyBaseline, 409, 'busy');
  const busyPreview = await env.request('POST', '/auto-review/run', { body: { dryRun: true } });
  assertErrorEnvelope(busyPreview, 409, 'busy');

  const finished = await env.waitForJobDone(180000);
  assert.equal(finished.status, 'success');
  assert.equal(finished.kind, 'run');
});

test('routes reject bad methods, content types, JSON, payloads and unknown paths', async (t) => {
  const env = await createPluginEnv(t, { scheduler: false, setup: (h) => { addMainProject(h); } });
  const { service } = env;

  // Method not allowed.
  assertErrorEnvelope(await env.request('PUT', '/auto-review/status', { body: {} }), 405, 'method-not-allowed');
  assertErrorEnvelope(await env.request('DELETE', '/auto-review/run'), 405, 'method-not-allowed');
  assertErrorEnvelope(await env.request('GET', '/auto-review/run'), 405, 'method-not-allowed');

  // Missing or non-JSON Content-Type.
  assertErrorEnvelope(await env.request('POST', '/auto-review/run', { rawBody: '{}' }), 400, 'bad-request');
  assertErrorEnvelope(
    await env.request('POST', '/auto-review/run', { rawBody: '{}', headers: { 'content-type': 'text/plain' } }),
    400,
    'bad-request',
  );
  assertErrorEnvelope(
    await env.request('POST', '/auto-review/baseline', { rawBody: '{}', headers: { 'content-type': 'application/x-www-form-urlencoded' } }),
    400,
    'bad-request',
  );

  // Invalid JSON and non-object JSON bodies.
  assertErrorEnvelope(
    await env.request('POST', '/auto-review/run', { rawBody: '{ not json', headers: { 'content-type': 'application/json' } }),
    400,
    'bad-request',
  );
  assertErrorEnvelope(
    await env.request('POST', '/auto-review/baseline', { rawBody: '[]', headers: { 'content-type': 'application/json' } }),
    400,
    'bad-request',
  );
  assertErrorEnvelope(
    await env.request('POST', '/auto-review/run', { rawBody: 'null', headers: { 'content-type': 'application/json' } }),
    400,
    'bad-request',
  );

  // Invalid projects payload.
  assertErrorEnvelope(
    await env.request('POST', '/auto-review/run', { body: { projects: '145' } }),
    400,
    'bad-request',
  );
  assertErrorEnvelope(
    await env.request('POST', '/auto-review/baseline', { body: { projects: [145] } }),
    400,
    'bad-request',
  );

  // Unknown sub-path.
  assertErrorEnvelope(await env.request('POST', '/auto-review/nope', { body: {} }), 404, 'not-found');

  // None of the rejected requests started a job.
  assert.equal(service.getJobSnapshot().status, 'idle');
  assert.equal(service.getJobSnapshot().kind, null);
});

test('routes enforce same-origin Origin and allow same-host tailscale Origins', async (t) => {
  const env = await createPluginEnv(t, { scheduler: false, setup: (h) => { addMainProject(h); } });
  const { service } = env;

  // Cross-origin POST rejected before starting a job.
  const crossOrigin = await env.request('POST', '/auto-review/baseline', {
    body: {},
    headers: { origin: 'http://evil.example', host: '127.0.0.1:3081' },
  });
  assertErrorEnvelope(crossOrigin, 403, 'cross-origin');
  const crossOriginRun = await env.request('POST', '/auto-review/run', {
    body: {},
    headers: { origin: 'http://127.0.0.1:9999', host: '127.0.0.1:3081' },
  });
  assertErrorEnvelope(crossOriginRun, 403, 'cross-origin');
  assert.equal(service.getJobSnapshot().status, 'idle');

  // Same-origin POST (host matches Origin) is accepted, even on a non-loopback host.
  const sameOrigin = await env.request('POST', '/auto-review/baseline', {
    body: {},
    headers: { origin: 'http://127.0.0.1:3081', host: '127.0.0.1:3081' },
  });
  assertOkEnvelope(sameOrigin, 200);
  assert.equal(sameOrigin.json.value.job.kind, 'baseline');
  await env.waitForJobDone(120000);

  const tailscale = await env.request('POST', '/auto-review/run', {
    baseUrl: 'http://100.64.0.1:3081',
    body: { dryRun: true },
    headers: { origin: 'http://100.64.0.1:3081', host: '100.64.0.1:3081' },
  });
  assertOkEnvelope(tailscale, 200);
  assert.equal(tailscale.json.value.job.kind, 'preview');
  await env.waitForJobDone(120000);
});

// ---------------------------------------------------------------------------
// Agent tool
// ---------------------------------------------------------------------------

test('buildAutoReviewTool exposes the auto_review contract', async () => {
  const fakeService = { status: async () => ({ plugin: { name: '@local/dsh-auto-review', version: '0.2.0' } }), runJob: async () => ({ ok: true }) };
  const tool = buildAutoReviewTool(fakeService);
  assert.equal(tool.name, 'auto_review');
  assert.equal(typeof tool.description, 'string');
  assert.match(tool.description, /merge request|MR/i);
  assert.match(tool.description, /baseline/i);
  assert.match(tool.description, /preview/i);
  assert.match(tool.description, /side effect/i);
  assert.equal(tool.parameters.type, 'object');
  assert.deepEqual(tool.parameters.properties.action.enum, ['status', 'preview', 'run', 'baseline']);
  assert.equal(tool.parameters.properties.action.type, 'string');
  assert.equal(tool.parameters.properties.projects.type, 'array');
  assert.equal(tool.parameters.properties.projects.items.type, 'string');
  assert.equal(tool.parameters.additionalProperties, false);
  assert.ok(!Array.isArray(tool.parameters.required) || !tool.parameters.required.includes('action'), 'action should default to status');
  assert.equal(tool.output.schema.type, 'object');
  assert.equal(tool.output.schema.additionalProperties, true);
  assert.equal(typeof tool.output.render, 'function');
  assert.equal(tool.isConcurrencySafe(), false);
  const rendered = tool.output.render({ action: 'status' }, { ok: true, action: 'status', plugin: { name: 'x' }, state: {}, scheduler: {}, job: {} });
  assert.ok(Array.isArray(rendered));
  assert.equal(rendered.length, 1);
  assert.equal(rendered[0].type, 'text');
  assert.equal(typeof rendered[0].text, 'string');
});

test('auto_review tool executes status/preview/run/baseline and renders concise text', async (t) => {
  const env = await baselineEnv(t);
  const { h, service } = env;
  const fixture = h.fixtures[0];
  const tool = buildAutoReviewTool(service);
  const render = (args, value) => tool.output.render(args, value)[0].text;

  // action defaults to status.
  const status = await tool.execute({});
  assert.equal(status.ok, true);
  assert.equal(status.action, 'status');
  assert.equal(status.plugin.name, '@local/dsh-auto-review');
  assert.ok(status.config);
  assert.equal(status.state.totalProjects, 1);
  assert.equal(status.state.inScopeProjects, 1);
  assert.equal(status.scheduler.cron, '30 2 * * *');
  assert.equal(status.job.status, 'success');
  const statusText = render({}, status);
  assert.match(statusText, /Auto code review status/);
  assert.match(statusText, /Projects: 1\/1 in scope/);
  assert.match(statusText, /Scheduler: enabled \(30 2 \* \* \* Asia\/Shanghai\)/);
  assert.match(statusText, /Job: success \(baseline\)/);
  assert.match(statusText, /- rdc\/pegasus \(145\): in scope/);

  const explicitStatus = await tool.execute({ action: 'status' });
  assert.equal(explicitStatus.action, 'status');
  assert.equal(explicitStatus.state.totalProjects, 1);

  // Invalid action / invalid projects are returned as errors, not thrown.
  const badAction = await tool.execute({ action: 'explode' });
  assert.equal(badAction.ok, false);
  assert.equal(badAction.action, 'explode');
  assert.equal(badAction.error.code, 'bad-request');
  assert.match(render({ action: 'explode' }, badAction), /failed: unknown action: explode/);
  const badProjects = await tool.execute({ action: 'status', projects: '145' });
  assert.equal(badProjects.ok, false);
  assert.equal(badProjects.error.code, 'bad-request');

  // preview
  const newSha = fixture.pushCommit(
    { 'src/app.js': 'export function add(a, b) { return a + b; } // tool\n' },
    'feat: tool preview commit',
  );
  const preview = await tool.execute({ action: 'preview', projects: ['145'] });
  assert.equal(preview.ok, true);
  assert.equal(preview.action, 'preview');
  assert.equal(preview.kind, 'preview');
  assert.equal(preview.dryRun, true);
  assert.equal(preview.planned.length, 1);
  assert.equal(preview.planned[0].branches[0].commits[0].sha, newSha);
  const previewText = render({ action: 'preview' }, preview);
  assert.match(previewText, /Preview \(dry run\) completed/);
  assert.match(previewText, /rdc\/pegasus main: 1 commits/);
  assert.match(previewText, new RegExp(newSha.slice(0, 8)));
  assert.match(previewText, /Log: /);
  assert.equal(h.reviewerInvocations().length, 0, 'preview tool must not call the reviewer');

  // run (fix mode opens an MR)
  const run = await tool.execute({ action: 'run', projects: ['145'] });
  assert.equal(run.ok, true);
  assert.equal(run.action, 'run');
  assert.equal(run.kind, 'run');
  assert.equal(run.dryRun, false);
  assert.equal(run.mrCount, 1);
  assert.equal(run.mrs.length, 1);
  const mrUrl = run.mrs[0].web_url;
  const runText = render({ action: 'run' }, run);
  assert.match(runText, /Auto review completed/);
  assert.match(runText, /1 projects \(1 ok, 0 partial, 0 failed\)/);
  assert.match(runText, /1 MRs/);
  assert.match(runText, /MRs:/);
  assert.ok(runText.includes(mrUrl), `run render should include MR url ${mrUrl}`);
  assert.match(runText, /Log: /);
  assert.equal(h.mock.mrCreateAttempts().length, 1);

  // baseline
  const baseline = await tool.execute({ action: 'baseline' });
  assert.equal(baseline.ok, true);
  assert.equal(baseline.action, 'baseline');
  assert.equal(baseline.kind, 'baseline');
  assert.equal(baseline.baseline.projects, 1);
  // main plus the auto-review/* fix branch pushed by the run above.
  assert.equal(baseline.baseline.branches, 2);
  const baselineText = render({ action: 'baseline' }, baseline);
  assert.match(baselineText, /Baseline recorded: 1 projects, 2 branches/);

  // Status after runs includes the recent run and MR link in render.
  const statusAfter = await tool.execute({ action: 'status' });
  const statusAfterText = render({ action: 'status' }, statusAfter);
  assert.match(statusAfterText, /Recent runs:/);
  assert.ok(statusAfterText.includes(mrUrl), `status render should include recent MR url ${mrUrl}`);
});

test('auto_review tool reports busy and failed jobs as ok:false without throwing', async (t) => {
  const env = await createPluginEnv(t, {
    setup: (h) => { addMainProject(h); },
    scheduler: false,
  });
  const tool = buildAutoReviewTool(env.service);

  const started = env.service.startJob('baseline');
  assert.equal(started.ok, true);
  const busy = await tool.execute({ action: 'run' });
  assert.equal(busy.ok, false);
  assert.equal(busy.action, 'run');
  assert.equal(busy.error.code, 'busy');
  assert.equal(typeof busy.error.message, 'string');
  const busyText = tool.output.render({ action: 'run' }, busy)[0].text;
  assert.match(busyText, /auto_review run failed/);
  assert.match(busyText, /busy/);
  await env.waitForJobDone(120000);

  // Failure path through a fake service returning a JobResult with ok:false.
  const failedService = {
    status: async () => ({}),
    runJob: async () => ({ ok: false, kind: 'run', error: { code: 'job-failed', message: 'boom: config invalid' } }),
  };
  const failedTool = buildAutoReviewTool(failedService);
  const failed = await failedTool.execute({ action: 'run' });
  assert.equal(failed.ok, false);
  assert.equal(failed.action, 'run');
  assert.equal(failed.error.code, 'job-failed');
  const failedText = failedTool.output.render({ action: 'run' }, failed)[0].text;
  assert.match(failedText, /failed: boom: config invalid/);

  // A failing status call is caught and returned as internal error.
  const throwingService = {
    status: async () => { throw new Error('status exploded'); },
    runJob: async () => ({ ok: true }),
  };
  const throwingTool = buildAutoReviewTool(throwingService);
  const thrown = await throwingTool.execute({ action: 'status' });
  assert.equal(thrown.ok, false);
  assert.equal(thrown.action, 'status');
  assert.equal(thrown.error.code, 'internal');
  assert.match(thrown.error.message, /status exploded/);
});

test('auto_review tool status reports config errors via render', async () => {
  const missing = path.join(PROJECT_ROOT, `test/__missing_tool_config_${process.pid}.json`);
  const service = new AutoReviewService({ rowConfig: { configFile: missing }, packageRoot: PROJECT_ROOT, logger: createFakeLogger() });
  const tool = buildAutoReviewTool(service);
  const value = await tool.execute({ action: 'status' });
  assert.equal(value.ok, true);
  assert.equal(value.action, 'status');
  assert.equal(value.config, null);
  assert.match(value.configError, /不存在/);
  const text = tool.output.render({ action: 'status' }, value)[0].text;
  assert.match(text, /Config error:/);
});

// ---------------------------------------------------------------------------
// CronScheduler
// ---------------------------------------------------------------------------

test('CronScheduler fires at the next cron occurrence, reschedules, and stop() cleans up', async () => {
  const clock = createFakeClock('2026-12-17T00:00:00.000Z');
  const triggers = [];
  const scheduler = new CronScheduler({
    expression: '30 2 * * *',
    timeZone: 'Asia/Shanghai',
    enabled: true,
    onRun: async (info) => { triggers.push(info); },
    now: clock.now,
    setTimeoutImpl: clock.setTimeoutImpl,
    clearTimeoutImpl: clock.clearTimeoutImpl,
  });
  scheduler.start();
  const info = scheduler.info();
  assert.equal(info.enabled, true);
  assert.equal(info.cron, '30 2 * * *');
  assert.equal(info.timeZone, 'Asia/Shanghai');
  assert.equal(info.nextRunAt, '2026-12-17T18:30:00.000Z');
  assert.equal(info.lastTriggeredAt, null);
  assert.equal(info.lastError, null);
  assert.equal(clock.pending().length, 1, 'one timer should be armed');

  // Starting twice must not stack timers.
  scheduler.start();
  assert.equal(clock.pending().length, 1, 'start() must be idempotent');

  await clock.advanceTo('2026-12-17T18:29:59.000Z');
  assert.equal(triggers.length, 0, 'must not fire before the scheduled minute');
  assert.equal(scheduler.info().nextRunAt, '2026-12-17T18:30:00.000Z');

  await clock.advanceTo('2026-12-17T18:30:00.000Z');
  assert.equal(triggers.length, 1, 'must fire at the scheduled minute');
  assert.equal(triggers[0].trigger, 'schedule');
  assert.equal(triggers[0].scheduledFor, '2026-12-17T18:30:00.000Z');
  assert.equal(scheduler.info().lastTriggeredAt, '2026-12-17T18:30:00.000Z');
  assert.equal(scheduler.info().nextRunAt, '2026-12-18T18:30:00.000Z');
  assert.equal(clock.pending().length, 1, 'next occurrence should be armed');

  await clock.advanceTo('2026-12-18T18:30:00.000Z');
  assert.equal(triggers.length, 2);
  assert.equal(triggers[1].scheduledFor, '2026-12-18T18:30:00.000Z');
  assert.equal(scheduler.info().nextRunAt, '2026-12-19T18:30:00.000Z');

  scheduler.stop();
  assert.equal(scheduler.info().nextRunAt, null);
  assert.equal(clock.pending().length, 0, 'stop() should clear the timer');
  await clock.advanceTo('2026-12-25T00:00:00.000Z');
  assert.equal(triggers.length, 2, 'stopped scheduler must not fire again');

  // Restarting after stop arms a fresh timer.
  scheduler.start();
  assert.equal(clock.pending().length, 1);
  assert.ok(scheduler.info().nextRunAt);
  scheduler.stop();
  assert.equal(clock.pending().length, 0);
});

test('CronScheduler chunks long waits and only fires once now reaches the target', async () => {
  const clock = createFakeClock('2026-01-02T00:00:00.000Z');
  const triggers = [];
  const scheduler = new CronScheduler({
    expression: '0 0 1 1 *',
    timeZone: 'Asia/Shanghai',
    onRun: (info) => { triggers.push(info); },
    now: clock.now,
    setTimeoutImpl: clock.setTimeoutImpl,
    clearTimeoutImpl: clock.clearTimeoutImpl,
  });
  scheduler.start();
  const targetIso = '2026-12-31T16:00:00.000Z';
  assert.equal(scheduler.info().nextRunAt, targetIso);
  const firstTimer = clock.pending()[0];
  assert.ok(firstTimer, 'a timer should be armed');
  assert.ok(firstTimer.delayMs <= 2147483647, 'delay must be capped at 2^31-1 ms');
  assert.ok(firstTimer.at < Date.parse(targetIso), 'long wait should be split into a shorter first timer');

  // Waking up before the target must not fire the job, only re-arm.
  await clock.advanceTo('2026-12-30T00:00:00.000Z');
  assert.equal(triggers.length, 0);
  assert.equal(scheduler.info().nextRunAt, targetIso);

  await clock.advanceTo(targetIso);
  assert.equal(triggers.length, 1, 'must fire exactly once when reaching the target');
  assert.equal(triggers[0].scheduledFor, targetIso);
  assert.equal(scheduler.info().nextRunAt, '2027-12-31T16:00:00.000Z');
  scheduler.stop();
});

test('CronScheduler handles invalid, disabled and runOnStart configurations', async () => {
  const clock = createFakeClock('2026-12-17T00:00:00.000Z');

  const invalidLogger = createFakeLogger();
  const invalid = new CronScheduler({
    expression: 'not a cron',
    timeZone: 'Asia/Shanghai',
    onRun: () => { throw new Error('must not run'); },
    logger: invalidLogger,
    now: clock.now,
    setTimeoutImpl: clock.setTimeoutImpl,
    clearTimeoutImpl: clock.clearTimeoutImpl,
  });
  invalid.start();
  assert.equal(invalid.info().enabled, true);
  assert.equal(invalid.info().nextRunAt, null);
  assert.match(invalid.info().lastError, /cron|字段/);
  assert.equal(clock.pending().length, 0, 'invalid cron must not arm a timer');
  assert.ok(invalidLogger.entries.some((e) => e.level === 'warn'), 'invalid cron should be logged');
  invalid.stop();

  const disabled = new CronScheduler({
    expression: '30 2 * * *',
    timeZone: 'Asia/Shanghai',
    enabled: false,
    onRun: () => { throw new Error('must not run'); },
    now: clock.now,
    setTimeoutImpl: clock.setTimeoutImpl,
    clearTimeoutImpl: clock.clearTimeoutImpl,
  });
  disabled.start();
  assert.equal(disabled.info().enabled, false);
  assert.equal(disabled.info().nextRunAt, null);
  assert.equal(clock.pending().length, 0);
  await clock.advanceTo('2026-12-17T18:30:00.000Z');
  disabled.stop();

  const startClock = createFakeClock('2026-12-17T00:00:00.000Z');
  const started = [];
  const runOnStart = new CronScheduler({
    expression: '30 2 * * *',
    timeZone: 'Asia/Shanghai',
    runOnStart: true,
    onRun: (info) => { started.push(info); },
    now: startClock.now,
    setTimeoutImpl: startClock.setTimeoutImpl,
    clearTimeoutImpl: startClock.clearTimeoutImpl,
  });
  runOnStart.start();
  await startClock.flush();
  assert.equal(started.length, 1, 'runOnStart should fire once immediately');
  assert.equal(started[0].scheduledFor, 'startup');
  assert.equal(runOnStart.info().nextRunAt, '2026-12-17T18:30:00.000Z', 'runOnStart should still arm the next timer');
  runOnStart.stop();
  assert.equal(startClock.pending().length, 0);
});

test('CronScheduler invokes service.runScheduled and records trigger errors', async () => {
  const clock = createFakeClock('2026-12-17T00:00:00.000Z');
  const calls = [];
  const stubService = {
    logger: createFakeLogger(),
    async runScheduled() {
      calls.push('runScheduled');
      return { ok: false, skipped: true, kind: 'run', error: { code: 'busy', message: 'busy' } };
    },
  };
  const scheduler = createScheduler(stubService, {
    expression: '30 2 * * *',
    timeZone: 'Asia/Shanghai',
    clock,
  });
  stubService.setScheduler?.(scheduler);
  await clock.advanceTo('2026-12-17T18:30:00.000Z');
  assert.equal(calls.length, 1, 'scheduler onRun should call service.runScheduled once');
  assert.equal(scheduler.info().lastTriggeredAt, '2026-12-17T18:30:00.000Z');
  scheduler.stop();
  assert.equal(clock.pending().length, 0);

  // A throwing onRun is caught and surfaced via lastError/logs without breaking rescheduling.
  const errClock = createFakeClock('2026-12-17T00:00:00.000Z');
  const errLogger = createFakeLogger();
  const failing = new CronScheduler({
    expression: '30 2 * * *',
    timeZone: 'Asia/Shanghai',
    onRun: async () => { throw new Error('scheduled run exploded'); },
    logger: errLogger,
    now: errClock.now,
    setTimeoutImpl: errClock.setTimeoutImpl,
    clearTimeoutImpl: errClock.clearTimeoutImpl,
  });
  failing.start();
  await errClock.advanceTo('2026-12-17T18:30:00.000Z');
  assert.match(failing.info().lastError, /scheduled run exploded/);
  assert.equal(failing.info().nextRunAt, '2026-12-18T18:30:00.000Z', 'scheduler should keep running after a failed trigger');
  assert.ok(errLogger.entries.some((e) => e.level === 'warn'));
  failing.stop();
});

test('CronScheduler scheduled run is skipped when a service job is running', async (t) => {
  const env = await createPluginEnv(t, {
    setup: (h) => { addMainProject(h); },
    scheduler: false,
  });
  const clock = createFakeClock('2026-12-17T00:00:00.000Z');
  const results = [];
  env.service.setScheduler(new CronScheduler({
    expression: '30 2 * * *',
    timeZone: 'Asia/Shanghai',
    onRun: async () => {
      results.push(await env.service.runScheduled());
    },
    logger: env.logger,
    now: clock.now,
    setTimeoutImpl: clock.setTimeoutImpl,
    clearTimeoutImpl: clock.clearTimeoutImpl,
  }));
  env.service.scheduler.start();
  // Busy job started synchronously right before the scheduled tick.
  const busy = env.service.startJob('baseline');
  assert.equal(busy.ok, true);
  await clock.advanceTo('2026-12-17T18:30:00.000Z');
  assert.equal(results.length, 1, 'scheduled trigger should run');
  assert.equal(results[0].ok, false);
  assert.equal(results[0].skipped, true);
  assert.equal(results[0].error.code, 'busy');
  const current = env.service.getJobSnapshot();
  assert.equal(current.kind, 'baseline', 'busy job should not be replaced by the skipped schedule');
  await env.waitForJobDone(120000);
  env.service.scheduler.stop();
});

// ---------------------------------------------------------------------------
// index.js apply()
// ---------------------------------------------------------------------------

test('index.js exports name/inject and apply() mounts routes, tool and scheduler', async (t) => {
  assert.equal(plugin.name, 'dsh-auto-review');
  assert.deepEqual(plugin.inject, ['webServer']);

  const env = await createPluginEnv(t, {
    routes: false,
    scheduler: false,
    setup: (h) => { addMainProject(h); },
  });
  const beforeRoutes = env.routes.length;
  const beforeDisposers = env.fakeCtx.disposers.length;

  plugin.apply(env.ctx, {
    configFile: env.h.configPath,
    agentTool: true,
    scheduler: { enabled: true, cron: '15 4 * * *', timeZone: 'UTC' },
  });

  assert.equal(env.routes.length, beforeRoutes + 1);
  const route = env.routes[env.routes.length - 1];
  assert.equal(route.kind, 'prefix');
  assert.equal(route.path, '/auto-review');
  assert.equal(env.tools.length, 1);
  assert.equal(env.tools[0].name, 'auto_review');

  const statusRes = await env.request('GET', '/auto-review/status');
  const snapshot = assertOkEnvelope(statusRes, 200);
  assert.equal(snapshot.scheduler.enabled, true);
  assert.equal(snapshot.scheduler.cron, '15 4 * * *');
  assert.equal(snapshot.scheduler.timeZone, 'UTC');
  assert.match(snapshot.scheduler.nextRunAt, /T04:15:00\.000Z$/);
  assert.equal(snapshot.config.configPath, env.h.configPath);

  const toolStatus = await env.tools[0].execute({ action: 'status' });
  assert.equal(toolStatus.ok, true);
  assert.equal(toolStatus.action, 'status');
  assert.equal(toolStatus.scheduler.cron, '15 4 * * *');

  // Dispose the effects registered by apply(): route, tool and scheduler are removed.
  for (const dispose of env.fakeCtx.disposers.slice(beforeDisposers).reverse()) dispose();
  assert.equal(env.routes.length, beforeRoutes, 'route should be unregistered on dispose');
  assert.equal(env.tools.length, 0, 'auto_review tool should be unregistered on dispose');
  const afterDispose = await env.request('GET', '/auto-review/status');
  assert.equal(afterDispose.unmatched, true, 'route should no longer be registered');
});

test('apply() falls back to config.json schedule settings and tolerates a missing tools service', async (t) => {
  const env = await createPluginEnv(t, {
    harness: { config: { schedule: { cron: '45 5 * * *', timeZone: 'Europe/Berlin' } } },
    routes: false,
    scheduler: false,
  });
  const beforeRoutes = env.routes.length;
  plugin.apply(env.ctx, {
    configFile: env.h.configPath,
    agentTool: true,
    scheduler: { enabled: false, cron: '', timeZone: '' },
  });
  const res = await env.request('GET', '/auto-review/status');
  const snapshot = assertOkEnvelope(res, 200);
  assert.equal(snapshot.scheduler.enabled, false);
  assert.equal(snapshot.scheduler.cron, '45 5 * * *');
  assert.equal(snapshot.scheduler.timeZone, 'Europe/Berlin');
  assert.equal(snapshot.scheduler.nextRunAt, null);
  assert.equal(env.routes.length, beforeRoutes + 1);

  // A composition without the optional tools service must still mount.
  const fake = createFakeCtx({ tools: false });
  assert.doesNotThrow(() => plugin.apply(fake.ctx, {
    configFile: env.h.configPath,
    agentTool: true,
    scheduler: { enabled: false },
  }));
  assert.equal(fake.routes.filter((r) => r.path === '/auto-review').length, 1);
  assert.equal(fake.tools.length, 0);
  fake.dispose();
  assert.equal(fake.routes.filter((r) => r.path === '/auto-review').length, 0);
});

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

function reviewSessions(env) {
  return env.reviewRuntime.created;
}

async function baseline(env) {
  const job = await runJob(env, 'baseline');
  assert.equal(job.status, 'success', JSON.stringify(job));
  assert.equal(job.result.ok, true, JSON.stringify(job.result));
  return job;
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
  assert.equal(reviewSessions(env).length, 0, 'baseline must not create review sessions');
  assert.ok(fs.existsSync(job.result.logFile));
});

test('preview lists new commits without sessions or state changes', async (t) => {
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
  assert.equal(reviewSessions(env).length, 0, 'preview must not create a review session');
  assert.deepEqual(env.readState().projects['ws-1'].seenRefs, before.projects['ws-1'].seenRefs);
  assert.deepEqual(env.readState().projects['ws-1'].reviewedCommits, before.projects['ws-1'].reviewedCommits);
});

test('run starts an in-process review session in a temporary worktree, pushes a fix and creates an MR', async (t) => {
  const env = await createPluginEnv(t, { reviewerMode: 'fix' });
  await baseline(env);
  const sha = env.git.pushCommit({ 'src/app.js': 'export const x = 1;\n' }, 'feat: add app');
  const job = await runJob(env, 'run');
  assert.equal(job.status, 'success', JSON.stringify(job));
  assert.equal(job.result.ok, true, JSON.stringify(job.result));
  assert.equal(job.result.reviewedBranches, 1);
  assert.equal(job.result.mrCount, 1);
  assert.equal(job.result.issueCount, 0);

  // In-process session was created under the workspace project, in a temporary worktree.
  assert.equal(reviewSessions(env).length, 1);
  const agent = reviewSessions(env)[0];
  assert.equal(agent.session.header.cwd, env.git.workDir);
  assert.equal(agent.session.header.agentPreset, 'standard');
  assert.equal(agent.disposed, true);
  assert.equal(env.reviewRuntime.prompts.length, 1);
  assert.match(env.reviewRuntime.prompts[0].text, /rdc\/pegasus/);
  assert.ok(env.workspace.attachCalls.length >= 1);
  assert.ok(env.workspace.records[0].sessionIds.includes(agent.id));
  assert.equal(agent.prompts.length, 1);
  assert.ok(env.worktreeService.calls.create.length === 1);
  assert.equal(env.worktreeService.calls.create[0].from, sha);
  assert.ok(env.worktreeService.calls.exit.length === 1);
  const worktreePath = env.worktreeService.calls.create[0].path;
  assert.equal(fs.existsSync(worktreePath), false, 'temporary worktree must be removed after review');

  // Fix was committed and pushed to a new branch, MR was created.
  const mr = env.mock.mergeRequests[0];
  assert.ok(mr);
  assert.match(mr.source_branch, /^auto-review\/main-\d{8}-\d{6}-[0-9a-f]{4}$/);
  assert.equal(mr.target_branch, 'main');
  assert.equal(mr.assignees?.[0]?.id ?? mr.assignee?.id, 42);
  assert.equal(env.git.remoteFile(mr.source_branch, 'src/fixed.txt'), 'fixed');
  assert.equal(env.git.hasRemoteBranch('auto-review/main-x'), false);
  assert.ok(!env.git.remoteFiles(mr.source_branch).some((f) => f.startsWith('.auto-review')));

  const state = env.readState();
  const ps = state.projects['ws-1'];
  assert.equal(ps.seenRefs.main, sha);
  assert.ok(ps.reviewedCommits.includes(sha));
  assert.equal(ps.lastError, null);
  assert.ok(ps.lastReviewedAt);
  const runDir = path.join(env.stateDir, 'runs', job.result.runId);
  assert.ok(fs.existsSync(path.join(runDir, 'report.json')));
  assert.ok(fs.existsSync(path.join(runDir, 'summary.md')));
  const report = JSON.parse(fs.readFileSync(path.join(runDir, 'report.json'), 'utf8'));
  assert.equal(report.reviews[0].reviewSessionId, agent.id);
});

test('run without source changes creates no MR', async (t) => {
  const env = await createPluginEnv(t, { reviewerMode: 'clean' });
  await baseline(env);
  const sha = env.git.pushCommit({ 'README.md': '# changed\n' }, 'docs: change readme');
  const job = await runJob(env, 'run');
  assert.equal(job.result.ok, true);
  assert.equal(job.result.mrCount, 0);
  assert.equal(job.result.issueCount, 0);
  assert.equal(env.mock.mergeRequests.length, 0);
  assert.equal(env.mock.issues.length, 0);
  assert.equal(env.readState().projects['ws-1'].seenRefs.main, sha);
  assert.equal(fs.existsSync(env.worktreeService.calls.create[0].path), false);
});

test('needs_changes without a fix creates an issue', async (t) => {
  const env = await createPluginEnv(t, { reviewerMode: 'needs_changes' });
  await baseline(env);
  env.git.pushCommit({ 'src/app.js': 'export const x = 1;\n' }, 'feat: risky');
  const job = await runJob(env, 'run');
  assert.equal(job.result.ok, true);
  assert.equal(job.result.issueCount, 1);
  assert.equal(job.result.mrCount, 0);
  assert.equal(env.mock.issues.length, 1);
  assert.equal(env.mock.mergeRequests.length, 0);
  assert.match(env.mock.issues[0].title, /auto-review/);
});

test('missing report fails the branch and keeps seenRefs for retry', async (t) => {
  const env = await createPluginEnv(t, { reviewerMode: 'missing_report' });
  await baseline(env);
  const before = env.readState().projects['ws-1'].seenRefs.main;
  env.git.pushCommit({ 'src/app.js': 'export const x = 1;\n' }, 'feat: add app');
  const job = await runJob(env, 'run');
  assert.equal(job.status, 'success');
  assert.equal(job.result.ok, false);
  assert.ok(job.result.errors.some((e) => /Review report not found/.test(e.error)));
  const ps = env.readState().projects['ws-1'];
  assert.equal(ps.seenRefs.main, before);
  assert.equal(env.worktreeService.calls.create.length, 1);
  assert.equal(fs.existsSync(env.worktreeService.calls.create[0].path), false);
});

test('review timeout cancels the session and cleans the worktree', async (t) => {
  const env = await createPluginEnv(t, {
    reviewerMode: 'timeout',
    config: { review: { timeoutMs: 150 } },
  });
  await baseline(env);
  env.git.pushCommit({ 'src/app.js': 'export const x = 1;\n' }, 'feat: slow');
  const job = await runJob(env, 'run');
  assert.equal(job.result.ok, false);
  assert.ok(job.result.errors.some((e) => /超时/.test(e.error)));
  assert.equal(reviewSessions(env)[0].cancelled, true);
  assert.equal(fs.existsSync(env.worktreeService.calls.create[0].path), false);
});

test('worktree fallback works without the worktree service', async (t) => {
  const env = await createPluginEnv(t, { reviewerMode: 'fix', useWorktreeService: false });
  await baseline(env);
  env.git.pushCommit({ 'src/app.js': 'export const x = 1;\n' }, 'feat: add app');
  const job = await runJob(env, 'run');
  assert.equal(job.result.mrCount, 1);
  assert.equal(env.worktreeService, null);
  const session = reviewSessions(env)[0];
  assert.equal(session.disposed, true);
  assert.match(session.workingDirectory, /auto-review-/);
});

test('run on a fresh state performs baseline only', async (t) => {
  const env = await createPluginEnv(t);
  const job = await runJob(env, 'run');
  assert.equal(job.status, 'success');
  assert.equal(job.result.ok, true);
  assert.ok(job.result.baseline);
  assert.equal(reviewSessions(env).length, 0);
});

test('auto_review tool status/preview/run/sync and render', async (t) => {
  const env = await createPluginEnv(t);
  const tool = buildAutoReviewTool(env.service);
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
});

test('routes expose status/config/sync with JSON envelopes and validation', async (t) => {
  const env = await createPluginEnv(t);
  const handler = (req, res) => handleAutoReviewRequest(env.service, req, res);
  const status = await callRoute(handler, { url: '/auto-review/status' });
  assert.equal(status.status, 200);
  assert.equal(status.json.ok, true);
  assert.equal(status.json.value.projects[0].title, 'rdc/pegasus');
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

test('auto_review run tool queues concurrent scheduled runs instead of failing busy', async (t) => {
  const env = await createPluginEnv(t, { reviewerMode: 'fix' });
  await baseline(env);
  env.git.pushCommit({ 'src/app.js': 'export const x = 1;\n' }, 'feat: add app');
  const tool = buildAutoReviewTool(env.service);
  const [first, second] = await Promise.all([
    tool.execute({ action: 'run', projects: ['ws-1'] }),
    tool.execute({ action: 'run', projects: ['ws-1'] }),
  ]);
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(first.reviewedBranches + second.reviewedBranches, 1);
  assert.equal(env.mock.mergeRequests.length, 1);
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

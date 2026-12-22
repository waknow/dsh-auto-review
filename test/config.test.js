import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_CONFIG, loadConfig, validateConfig, loadEditableConfig, saveEditableConfig, validateEditableConfig,
} from '../src/config.js';
import { ScheduleController, scheduleTaskMarker, buildScheduleTaskPrompt } from '../host/schedule-controller.js';
import { GitFixture } from './helpers/git-fixture.js';
import { createPluginEnv } from './helpers/plugin-env.js';

function tempDir(t, prefix = 'auto-review-cfg-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('loadConfig merges defaults and resolves paths', (t) => {
  const dir = tempDir(t);
  const cfgPath = path.join(dir, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    workspace: { excludeProjects: ['zhumq'] },
    review: { timeoutMs: 1234 },
    runtime: { stateDir: './state' },
  }));
  const config = loadConfig(cfgPath);
  assert.equal(config.workspace.requireGitLabRemote, true);
  assert.deepEqual(config.workspace.excludeProjects, ['zhumq']);
  assert.equal(config.review.timeoutMs, 1234);
  assert.equal(config.review.reportFile, 'report.json');
  assert.equal(config.schedule.cron, DEFAULT_CONFIG.schedule.cron);
  assert.equal(config.runtime.stateDir, path.join(dir, 'state'));
  assert.equal(config._meta.stateFile, path.join(dir, 'state', 'state.json'));
  assert.deepEqual(validateConfig(config), []);
});

test('validateConfig rejects invalid cron, time zone and URLs', () => {
  const config = {
    ...structuredClone(DEFAULT_CONFIG),
    gitlab: { ...DEFAULT_CONFIG.gitlab, baseUrl: 'not-a-url' },
    schedule: { enabled: true, cron: 'bad cron', timeZone: 'Not/AZone' },
  };
  const errors = validateConfig(config);
  assert.ok(errors.some((e) => e.includes('gitlab.baseUrl')));
  assert.ok(errors.some((e) => e.includes('schedule.cron')));
  assert.ok(errors.some((e) => e.includes('schedule.timeZone')));
});

test('editable config masks token, preserves unknown keys and keeps token unless cleared', (t) => {
  const dir = tempDir(t);
  const cfgPath = path.join(dir, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ gitlab: { token: 'secret' }, customSection: { keep: true } }));
  const editable = loadEditableConfig(cfgPath);
  assert.equal(editable.tokenConfigured, true);
  assert.equal(editable.config.gitlab.token, '');
  assert.equal(editable.config.workspace.remote, 'origin');
  const normalized = structuredClone(editable.config);
  normalized.workspace.excludeProjects = [' /home/zhumq '];
  const saved = saveEditableConfig(cfgPath, normalized);
  assert.equal(saved.tokenConfigured, true);
  const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  assert.equal(raw.gitlab.token, 'secret');
  assert.deepEqual(raw.workspace.excludeProjects, ['/home/zhumq']);
  assert.deepEqual(raw.customSection, { keep: true });
  const cleared = saveEditableConfig(cfgPath, normalized, { clearToken: true });
  assert.equal(cleared.tokenConfigured, false);
});

test('validateEditableConfig reports missing/invalid fields', () => {
  const errors = validateEditableConfig({});
  assert.ok(errors.length > 0);
  assert.ok(errors.some((e) => e.includes('workspace.remote')));
  const bad = structuredClone(loadEditableConfig('/nonexistent/config.json').config);
  bad.schedule.cron = 'nope';
  bad.review.timeoutMs = 0;
  const out = validateEditableConfig(bad);
  assert.ok(out.some((e) => e.includes('review.timeoutMs')));
  assert.ok(out.some((e) => e.includes('schedule.cron')));
});

test('ScheduleController syncs, updates, deletes and pauses managed tasks', async (t) => {
  const git1 = new GitFixture();
  const git2 = new GitFixture();
  t.after(() => gtCleanup(git1, git2));
  const env = await createPluginEnv(t, {
    workspaceProjects: [
      { id: 'ws-1', title: 'rdc/one', path: git1.workDir },
      { id: 'ws-2', title: 'rdc/two', path: git2.workDir },
    ],
    config: { workspace: { requireGitLabRemote: false } },
    startController: false,
  });
  await env.controller.applyConfig();
  const tasks = [...env.schedule.tasks.values()];
  assert.equal(tasks.length, 2);
  const task1 = tasks.find((task) => task.prompt.includes(scheduleTaskMarker('ws-1')));
  const task2 = tasks.find((task) => task.prompt.includes(scheduleTaskMarker('ws-2')));
  assert.ok(task1);
  assert.ok(task2);
  assert.equal(task1.title, '自动代码审查 · rdc/one');
  assert.equal(task1.target.kind, 'new');
  assert.equal(task1.target.create.cwd, git1.workDir);
  assert.equal(task1.expression, '30 2 * * *');
  assert.equal(task1.timeZone, 'Asia/Shanghai');
  assert.match(task1.prompt, /"action":"prepare"/);
  assert.match(task1.prompt, /"projects":\["ws-1"\]/);
  assert.equal(env.controller.info().available, true);
  assert.equal(env.controller.info().tasks.length, 2);
  assert.ok(env.controller.info().nextRunAt);

  // Update schedule globals.
  env.writeConfig({ schedule: { cron: '0 3 * * *', timeZone: 'UTC' } });
  await env.controller.applyConfig();
  for (const task of env.schedule.tasks.values()) {
    assert.equal(task.expression, '0 3 * * *');
    assert.equal(task.timeZone, 'UTC');
  }

  // Removing a workspace project deletes its managed task.
  env.workspace.records.splice(1, 1);
  await env.controller.applyConfig();
  assert.equal(env.schedule.tasks.size, 1);
  assert.ok([...env.schedule.tasks.values()][0].prompt.includes(scheduleTaskMarker('ws-1')));

  // Disabling pauses the remaining task.
  env.writeConfig({ schedule: { enabled: false } });
  await env.controller.applyConfig();
  assert.equal([...env.schedule.tasks.values()][0].status, 'paused');
  assert.equal(env.controller.info().enabled, false);
  assert.equal(env.controller.info().nextRunAt, null);

  // Re-enabling resumes it.
  env.writeConfig({ schedule: { enabled: true } });
  await env.controller.applyConfig();
  assert.equal([...env.schedule.tasks.values()][0].status, 'active');

  // Dispose pauses managed tasks.
  env.controller.dispose();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal([...env.schedule.tasks.values()][0].status, 'paused');
});

function gtCleanup(...fixtures) {
  for (const fixture of fixtures) {
    try { fixture.cleanup(); } catch { /* ignore */ }
  }
}

test('ScheduleController deletes legacy single-task marker and obsolete managed tasks', async (t) => {
  const git = new GitFixture();
  t.after(() => git.cleanup());
  const env = await createPluginEnv(t, {
    workspaceProjects: [{ id: 'ws-1', title: 'rdc/one', path: git.workDir }],
    startController: false,
  });
  env.schedule.seed({
    id: 'legacy-1',
    title: '自动代码审查',
    prompt: 'old prompt\n\n[managed-by:dsh-auto-review]',
    kind: 'cron', expression: '30 2 * * *', timeZone: 'Asia/Shanghai',
    scheduledAt: '2026-12-18T18:30:00.000Z', target: { kind: 'new', create: { cwd: env.root } },
    involvedSessionIds: [], status: 'active', createdAt: '2026-12-17T00:00:00.000Z', updatedAt: '2026-12-17T00:00:00.000Z',
  });
  env.schedule.seed({
    id: 'old-project',
    title: 'old',
    prompt: buildScheduleTaskPrompt('ws-gone'),
    kind: 'cron', expression: '30 2 * * *', timeZone: 'Asia/Shanghai',
    scheduledAt: '2026-12-18T18:30:00.000Z', target: { kind: 'new', create: { cwd: env.root } },
    involvedSessionIds: [], status: 'active', createdAt: '2026-12-17T00:00:00.000Z', updatedAt: '2026-12-17T00:00:00.000Z',
  });
  await env.controller.applyConfig();
  assert.equal(env.schedule.tasks.has('legacy-1'), false);
  assert.equal(env.schedule.tasks.has('old-project'), false);
  assert.equal(env.schedule.tasks.size, 1);
});

test('ScheduleController reports unavailable when Schedule service is absent', async (t) => {
  const env = await createPluginEnv(t, {
    workspaceProjects: [{ id: 'ws-1', title: 'rdc/one', path: path.join(os.tmpdir()) }],
    scheduleService: null,
    startController: false,
  });
  env.controller.start();
  await env.controller.applyConfig();
  const info = env.controller.info();
  assert.equal(info.available, false);
  assert.equal(info.enabled, false);
  assert.deepEqual(info.tasks, []);
  assert.match(info.lastError || '', /不可用/);
});

test('ScheduleController works with plugin service status snapshot', async (t) => {
  const git = new GitFixture();
  t.after(() => git.cleanup());
  const env = await createPluginEnv(t, {
    workspaceProjects: [{ id: 'ws-1', title: 'rdc/one', path: git.workDir }],
    startController: false,
  });
  await env.controller.applyConfig();
  const snapshot = await env.service.status();
  assert.equal(snapshot.scheduler.available, true);
  assert.equal(snapshot.scheduler.tasks.length, 1);
  assert.equal(snapshot.projects.length, 1);
  assert.equal(snapshot.projects[0].eligible, true);
  assert.ok(snapshot.projects[0].taskId);
  assert.equal(snapshot.projects[0].taskStatus, 'active');
});

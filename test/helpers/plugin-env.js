import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GitFixture } from './git-fixture.js';
import { createMockGitLab, DEFAULT_USER } from './mock-gitlab.js';
import { AutoReviewService } from '../../host/service.js';
import { ScheduleController } from '../../host/schedule-controller.js';
import { addWorktree } from '../../src/git.js';
import { deepMerge } from '../../src/util.js';

export const PROJECT_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
export const DEFAULT_TOKEN = 'test-token';

export function createFakeLogger() {
  const entries = [];
  const push = (level) => (...args) => {
    const text = args.map((a) => {
      if (a instanceof Error) return a.message;
      if (typeof a === 'string') return a;
      try { return JSON.stringify(a); } catch { return String(a); }
    }).join(' ');
    entries.push({ level, text });
  };
  const logger = {
    entries,
    info: push('info'),
    warn: push('warn'),
    error: push('error'),
    debug: push('debug'),
    lines(level) { return entries.filter((e) => !level || e.level === level).map((e) => e.text); },
  };
  logger.child = () => logger;
  return logger;
}

export function createFakeCtx(services = {}, options = {}) {
  const logger = options.logger || createFakeLogger();
  const routeEntries = [];
  const toolEntries = [];
  const disposers = [];
  const listeners = new Map();
  let nextId = 1;
  const track = (dispose) => {
    let done = false;
    const wrapped = () => { if (!done) { done = true; try { dispose?.(); } catch { /* ignore */ } } };
    wrapped.dispose = wrapped;
    disposers.push(wrapped);
    return wrapped;
  };
  const serviceMap = { ...services };
  const webServer = {
    register(route) {
      const entry = { ...route, id: nextId++ };
      routeEntries.push(entry);
      return track(() => { const idx = routeEntries.indexOf(entry); if (idx >= 0) routeEntries.splice(idx, 1); });
    },
  };
  const toolsService = {
    register(tool) {
      const entry = { tool };
      toolEntries.push(entry);
      return track(() => { const idx = toolEntries.indexOf(entry); if (idx >= 0) toolEntries.splice(idx, 1); });
    },
  };
  serviceMap.webServer = webServer;
  serviceMap.tools = toolsService;
  const ctx = {
    logger,
    webServer,
    tools: toolsService,
    effect(callback) {
      const result = callback();
      return track(typeof result === 'function' ? result : (result && typeof result.dispose === 'function' ? () => result.dispose() : null));
    },
    inject(deps, callback) {
      const list = Array.isArray(deps) ? deps : [];
      if (list.some((dep) => serviceMap[dep] === undefined)) return track(() => {});
      const child = { ...ctx, effect(inner) { const r = inner(); const d = typeof r === 'function' ? r : null; return track(d); } };
      const result = callback(child);
      return track(typeof result === 'function' ? result : null);
    },
    get(name) { return serviceMap[name]; },
    on(name, handler) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(handler);
      return () => listeners.get(name)?.delete(handler);
    },
    emit(name, ...args) {
      for (const handler of [...(listeners.get(name) || [])]) {
        try { handler(...args); } catch { /* ignore */ }
      }
    },
  };
  return {
    ctx,
    logger,
    routes: routeEntries,
    get tools() { return toolEntries.map((entry) => entry.tool); },
    disposers,
    services: serviceMap,
    registerService(name, value) { serviceMap[name] = value; },
    dispose() { for (const dispose of disposers.splice(0).reverse()) dispose(); },
  };
}

export function createFakeWorkspaceRegistry(projects) {
  const records = projects.map((p) => ({ id: p.id, title: p.title, path: p.path, sessionIds: [] }));
  const attachCalls = [];
  const registry = {
    records,
    attachCalls,
    list() { return records.map((r) => ({ id: r.id, title: r.title, path: r.path })); },
    get(id) {
      const rec = records.find((r) => r.id === id);
      if (!rec) return undefined;
      return {
        id: rec.id,
        title: rec.title,
        path: rec.path,
        get sessionIds() { return rec.sessionIds; },
        async attachSession(sessionId) {
          if (!rec.sessionIds.includes(sessionId)) rec.sessionIds.unshift(sessionId);
          attachCalls.push({ workspaceId: rec.id, sessionId });
        },
      };
    },
    async resolveByPath(p) {
      const rec = records.find((r) => r.path === p);
      return rec ? registry.get(rec.id) : undefined;
    },
  };
  return registry;
}

function defaultReviewHandler(mode = 'clean') {
  return async ({ prompt }) => {
    const worktree = /Working tree \(also the current directory of this review session\): (.+)/.exec(prompt)?.[1]?.trim();
    const reportPath = /Required report file: (.+)/.exec(prompt)?.[1]?.trim();
    if (!worktree || !reportPath) throw new Error('prompt missing worktree/report path');
    let report;
    if (mode === 'fix') {
      fs.mkdirSync(path.join(worktree, 'src'), { recursive: true });
      fs.writeFileSync(path.join(worktree, 'src', 'fixed.txt'), 'fixed\n');
      report = {
        verdict: 'fixed',
        summary: 'fixed the bug',
        findings: [{ severity: 'high', file: 'src/fixed.txt', line: 1, title: 'Bug', detail: 'Fixed bug', fixed: true }],
        changed_files: ['src/fixed.txt'],
        tests_run: [],
      };
    } else if (mode === 'needs_changes') {
      report = {
        verdict: 'needs_changes',
        summary: 'needs human review',
        findings: [{ severity: 'medium', file: 'src/app.js', line: 3, title: 'Risk', detail: 'Needs a product decision', fixed: false }],
        changed_files: [],
        tests_run: [],
      };
    } else if (mode === 'missing_report') {
      return;
    } else if (mode === 'timeout') {
      return new Promise(() => {});
    } else {
      report = { verdict: 'no_changes', summary: 'looks good', findings: [], changed_files: [], tests_run: [] };
    }
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    fs.writeFileSync(reportPath, JSON.stringify(report));
  };
}

export function createFakeReviewRuntime(options = {}) {
  let handler = options.handler || defaultReviewHandler(options.mode || 'clean');
  const agentsMap = new Map();
  const created = [];
  const handles = [];
  const prompts = [];
  const sessions = [];
  const agentPresetMounts = [];
  const agentsService = {
    async create(opts) {
      const agent = {
        id: opts.sessionId,
        session: {
          id: opts.sessionId,
          header: { id: opts.sessionId, cwd: opts.meta?.cwd, agentPreset: opts.meta?.agentPreset },
          seq: 0,
        },
        status: 'idle',
        workingDirectory: opts.meta?.cwd || null,
        options: opts.agentOptions || null,
        model: { current: () => opts.agentOptions, select() {} },
        prompts: [],
        _idle: [],
        cancelled: false,
        disposed: false,
        whenIdle() {
          if (this.status === 'idle') return Promise.resolve();
          return new Promise((resolve) => this._idle.push(resolve));
        },
        cancel() {
          this.cancelled = true;
          this.status = 'idle';
          for (const resolve of this._idle.splice(0)) resolve();
        },
      };
      if (opts.setup) await opts.setup({ effect() {}, inject() {} }, agent);
      agentsMap.set(agent.id, agent);
      created.push(agent);
      sessions.push(agent.session);
      const handle = {
        agent,
        async dispose() { agent.disposed = true; agentsMap.delete(agent.id); },
      };
      handles.push(handle);
      return handle;
    },
    get(id) { return agentsMap.get(id); },
    list() { return [...agentsMap.values()]; },
  };
  const sessionController = {
    async prompt(request) {
      const agent = agentsMap.get(request.sessionId);
      if (!agent) throw new Error(`session not found: ${request.sessionId}`);
      const text = request.content.map((part) => part.text || '').join('\n');
      agent.prompts.push(text);
      prompts.push({ agent, text, request });
      agent.status = 'running';
      agent.session.seq += 1;
      Promise.resolve().then(async () => {
        try {
          await handler({ agent, prompt: text, request });
        } catch (err) {
          agent.error = err;
        } finally {
          agent.status = 'idle';
          agent.session.seq += 1;
          for (const resolve of agent._idle.splice(0)) resolve();
        }
      });
      return { accepted: true };
    },
  };
  const agentPresets = {
    async resolve(id) { return { id: id || 'standard' }; },
    async mount(agentCtx, id) { agentPresetMounts.push(id || 'standard'); return { id: id || 'standard' }; },
  };
  const sessionTitle = {
    renames: [],
    rename(session, title) { this.renames.push({ sessionId: session.id, title }); return { title, eventSeq: 1 }; },
  };
  return {
    agentsService,
    sessionController,
    agentPresets,
    sessionTitle,
    setHandler(fn) { handler = fn; },
    created,
    handles,
    prompts,
    sessions,
    agentPresetMounts,
  };
}

export function createFakeWorktreeService() {
  const calls = { create: [], exit: [] };
  return {
    calls,
    async create(agent, request) {
      const repoDir = agent.session.header.cwd;
      const worktreePath = path.join(repoDir, '.agents', 'worktrees', request.name);
      await addWorktree({ repoDir, worktreePath, sha: request.from, branch: request.name });
      calls.create.push({ agentId: agent.id, ...request, path: worktreePath });
      agent.workingDirectory = worktreePath;
      return { path: worktreePath, branch: request.name, baseCommit: request.from, repositoryRoot: repoDir };
    },
    async exit(agent) {
      calls.exit.push({ agentId: agent.id });
      agent.workingDirectory = agent.session.header.cwd;
      return { path: null, repositoryRoot: agent.session.header.cwd };
    },
  };
}

export class FakeScheduleService {
  constructor() {
    this.tasks = new Map();
    this.calls = [];
    this.nextId = 1;
    this.editSeq = 0;
  }

  clone(value) { return JSON.parse(JSON.stringify(value)); }

  touch() {
    this.editSeq += 1;
    return `2026-12-17T00:00:${String(this.editSeq % 60).padStart(2, '0')}.000Z`;
  }

  seed(task) {
    this.tasks.set(task.id, this.clone(task));
    return task;
  }

  async catalog() {
    this.calls.push(['catalog']);
    return [...this.tasks.values()].map((task) => this.clone(task));
  }

  async view({ id }) {
    this.calls.push(['view', id]);
    const task = this.tasks.get(id);
    return task ? this.clone(task) : { id, code: 'schedule_not_found' };
  }

  async create(request) {
    this.calls.push(['create', this.clone(request)]);
    const id = `schedule-test-${this.nextId++}`;
    const timing = request.timing || {};
    const task = {
      id,
      title: request.title,
      prompt: request.prompt,
      kind: timing.kind || 'cron',
      expression: timing.cron?.expression,
      timeZone: timing.cron?.time_zone,
      scheduledAt: '2026-12-18T18:30:00.000Z',
      target: request.target ? this.clone(request.target) : { kind: 'new_once' },
      involvedSessionIds: [],
      status: 'active',
      createdAt: this.touch(),
      updatedAt: this.touch(),
    };
    this.tasks.set(id, task);
    return this.clone(task);
  }

  async edit(request) {
    this.calls.push(['edit', this.clone(request)]);
    const current = this.tasks.get(request.id);
    if (!current) return { id: request.id, code: 'schedule_not_found' };
    if (request.expectedUpdatedAt !== undefined && request.expectedUpdatedAt !== (current.updatedAt ?? null)) {
      return { id: request.id, code: 'schedule_conflict' };
    }
    if (request.action === 'delete') {
      this.tasks.delete(request.id);
      return { id: request.id, deleted: true };
    }
    const patch = request.patch || {};
    const next = this.clone(current);
    if (patch.title !== undefined) next.title = patch.title;
    if (patch.prompt !== undefined) next.prompt = patch.prompt;
    if (patch.timing !== undefined) {
      next.kind = patch.timing.kind;
      next.expression = patch.timing.cron?.expression;
      next.timeZone = patch.timing.cron?.time_zone;
    }
    if (patch.target !== undefined) next.target = this.clone(patch.target);
    if (patch.active !== undefined) next.status = patch.active ? 'active' : 'paused';
    next.updatedAt = this.touch();
    this.tasks.set(next.id, next);
    return this.clone(next);
  }
}

export function baseConfig(env) {
  return {
    workspace: {
      includeProjects: [],
      excludeProjects: [],
      requireGitLabRemote: false,
      includeArchived: false,
      remote: 'origin',
    },
    gitlab: {
      baseUrl: env.mock.baseUrl,
      username: DEFAULT_USER.username,
      token: DEFAULT_TOKEN,
      tokenEnv: 'GITLAB_TOKEN',
      useGlabConfig: false,
      authorScope: 'all',
      authorEmails: [],
      authorNames: [],
      apiTimeoutMs: 5000,
    },
    review: {
      initialLookbackDays: 0,
      timeWindowSlackHours: 12,
      maxCommitsPerReview: 20,
      maxDiffBytes: 120000,
      extraInstructions: 'TEST-EXTRA',
      timeoutMs: 5000,
      reportDir: '.auto-review',
      reportFile: 'report.json',
      agentPreset: '',
    },
    output: {
      branchPrefix: 'auto-review/',
      skipBranches: ['auto-review/*'],
      targetBranch: 'source',
      assignToSelf: true,
      requestSelfReview: true,
      labels: [],
      createIssueWhenNoFix: true,
      issueLabels: [],
    },
    bot: { name: 'auto-review', email: 'auto-review-bot@next-stage.com.cn' },
    runtime: {
      stateDir: env.stateDir,
      cacheDir: path.join(env.root, 'cache'),
      logDir: env.logDir,
      maxParallel: 1,
      gitTimeoutMs: 120000,
      runLogKeep: 60,
    },
    schedule: { enabled: true, cron: '30 2 * * *', timeZone: 'Asia/Shanghai' },
  };
}

export async function createPluginEnv(t, options = {}) {
  const git = await new GitFixture(options.git || {});
  const mock = await createMockGitLab({ token: DEFAULT_TOKEN, user: DEFAULT_USER });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-review-plugin-'));
  const configPath = path.join(root, 'config.json');
  const stateDir = path.join(root, 'state');
  const logDir = path.join(root, 'logs');
  const projectTitle = options.projectTitle || 'rdc/pegasus';
  const workspaceProjects = options.workspaceProjects || [
    { id: 'ws-1', title: projectTitle, path: git.workDir },
  ];
  mock.addProject({
    id: 145,
    path_with_namespace: projectTitle,
    default_branch: options.defaultBranch || 'main',
    ssh_url_to_repo: git.originDir,
    http_url_to_repo: git.originDir,
  });
  for (const extra of options.extraGitLabProjects || []) mock.addProject(extra);
  const workspace = createFakeWorkspaceRegistry(workspaceProjects);
  const reviewRuntime = createFakeReviewRuntime(options.reviewRuntime || { mode: options.reviewerMode || 'clean' });
  const worktreeService = options.useWorktreeService === false ? null : createFakeWorktreeService();
  const schedule = options.scheduleService === undefined ? new FakeScheduleService() : options.scheduleService;
  const logger = createFakeLogger();
  const services = {
    workspaceRegistry: workspace,
    agents: reviewRuntime.agentsService,
    agentDefaultModel: { currentSelection: () => ({ provider: 'test', model: 'test-model' }) },
    agentPresets: reviewRuntime.agentPresets,
    sessionController: reviewRuntime.sessionController,
    sessions: { flush: async () => true },
    sessionTitle: reviewRuntime.sessionTitle,
    logger,
  };
  if (worktreeService) services.worktrees = worktreeService;
  if (options.workingDirectory !== false) {
    services.workingDirectory = {
      async set(agent, dir) { agent.workingDirectory = dir; return dir; },
    };
  }
  if (schedule) services.schedule = schedule;
  const fakeCtx = createFakeCtx(services, { logger });
  const env = {
    git,
    mock,
    root,
    configPath,
    stateDir,
    logDir,
    workspace,
    schedule,
    reviewRuntime,
    worktreeService,
    logger,
    ctx: fakeCtx.ctx,
    fakeCtx,
    project: workspaceProjects[0],
  };
  let currentConfig = baseConfig(env);
  const writeConfig = (overrides = {}) => {
    currentConfig = deepMerge(currentConfig, overrides || {});
    fs.writeFileSync(configPath, JSON.stringify(currentConfig, null, 2));
    return currentConfig;
  };
  writeConfig(options.config || {});
  env.config = () => currentConfig;
  env.writeConfig = writeConfig;
  env.readState = () => {
    const file = path.join(stateDir, 'state.json');
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  };
  env.service = new AutoReviewService({
    ctx: fakeCtx.ctx,
    rowConfig: { configFile: configPath, scheduler: options.rowScheduler || {} },
    packageRoot: PROJECT_ROOT,
    logger,
  });
  env.controller = new ScheduleController({
    ctx: fakeCtx.ctx,
    service: env.service,
    rowConfig: { configFile: configPath, scheduler: options.rowScheduler || {} },
    packageRoot: PROJECT_ROOT,
    logger,
  });
  env.service.setScheduler(env.controller);
  if (options.startController !== false && schedule) env.controller.start();
  t.after(async () => {
    try { env.controller.dispose(); } catch { /* ignore */ }
    try { fakeCtx.dispose(); } catch { /* ignore */ }
    try { await mock.stop(); } catch { /* ignore */ }
    try { git.cleanup(); } catch { /* ignore */ }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return env;
}

export async function waitForJob(service, timeoutMs = 30000) {
  const started = Date.now();
  while (service.jobPromise) {
    if (Date.now() - started > timeoutMs) throw new Error('job timeout');
    await service.jobPromise;
  }
  return service.job;
}

export async function runJob(env, kind, options = {}) {
  const started = env.service.startJob(kind, options);
  if (!started.ok) throw new Error(`startJob(${kind}) failed: ${JSON.stringify(started)}`);
  return waitForJob(env.service);
}

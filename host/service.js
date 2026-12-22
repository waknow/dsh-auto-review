import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, validateConfig, loadEditableConfig, saveEditableConfig, PROJECT_ROOT } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import { createGitLabClient } from '../src/gitlab.js';
import {
  runBaseline, runPreview,
  prepareReview as runPrepareReview,
  reportReview as runReportReview,
  finishReview as runFinishReview,
} from '../src/runner.js';
import { launchManualReviewSessions } from '../src/manual-review.js';
import { discoverWorkspaceProjects, eligibleProjects } from '../src/workspace-projects.js';
import { loadState, saveState, summarizeState, getProjectStateForProject, isProjectReviewEnabled, setProjectReviewEnabled as applyProjectReviewEnabled } from '../src/state.js';
import { ensureDir, compactTimestamp, randomId } from '../src/util.js';

function normalizeProjectList(value) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => String(item ?? '').trim()).filter(Boolean);
}

function toRecentRun(report) {
  const mrs = Array.isArray(report.mrs) ? report.mrs : [];
  const issues = Array.isArray(report.issues) ? report.issues : [];
  const errors = Array.isArray(report.errors) ? report.errors : [];
  const projects = Array.isArray(report.projects) ? report.projects : [];
  const reviews = Array.isArray(report.reviews) ? report.reviews : [];
  return {
    runId: report.runId || null,
    startedAt: report.startedAt || null,
    finishedAt: report.finishedAt || null,
    dryRun: report.dryRun === true,
    projects: projects.length,
    reviewedBranches: reviews.length,
    mrs: mrs.length,
    issues: issues.length,
    errors: errors.length,
    mrsList: mrs.map((m) => ({
      project: m.project || null, branch: m.branch || null,
      sourceBranch: m.sourceBranch || null, targetBranch: m.targetBranch || null,
      title: m.title || null, web_url: m.web_url || null, iid: m.iid ?? null,
    })),
    issuesList: issues.map((i) => ({
      project: i.project || null, branch: i.branch || null,
      title: i.title || null, web_url: i.web_url || null, iid: i.iid ?? null,
    })),
    errorList: errors.slice(0, 10),
    reviews: reviews.slice(0, 20).map((r) => ({
      project: r.project || null, branch: r.branch || null, verdict: r.verdict || null,
      summary: r.summary || '', mrUrl: r.mr?.web_url || null, issueUrl: r.issue?.web_url || null,
      commitSha: r.commitSha || null, reviewSessionId: r.reviewSessionId || null,
    })),
  };
}

export class AutoReviewService {
  constructor({ ctx = null, rowConfig = {}, packageRoot = PROJECT_ROOT, logger = null, now = () => new Date() } = {}) {
    this.ctx = ctx;
    this.logger = logger || ctx?.logger || console;
    this.packageRoot = packageRoot || PROJECT_ROOT;
    this.rowConfig = rowConfig && typeof rowConfig === 'object' ? rowConfig : {};
    this.now = typeof now === 'function' ? now : () => new Date();
    const raw = typeof this.rowConfig.configFile === 'string' ? this.rowConfig.configFile.trim() : '';
    this.configFile = raw
      ? (path.isAbsolute(raw) ? raw : path.resolve(this.packageRoot, raw))
      : path.join(this.packageRoot, 'config.json');
    this.scheduler = null;
    this.job = this.createIdleJob();
    this.jobLogs = [];
    this.jobPromise = null;
    this.jobQueue = [];
    this.currentLogFile = null;
    this._stateLock = Promise.resolve();
    this.packageInfo = this.readPackageInfo();
  }

  /** Serialize state-mutating protocol calls; model review turns run outside this lock. */
  withStateLock(fn) {
    const run = this._stateLock.then(fn, fn);
    this._stateLock = run.then(() => undefined, () => undefined);
    return run;
  }

  readPackageInfo() {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(this.packageRoot, 'package.json'), 'utf8'));
      return { name: pkg.name || '@local/dsh-auto-review', version: pkg.version || '0.3.0' };
    } catch {
      return { name: '@local/dsh-auto-review', version: '0.3.0' };
    }
  }

  registry() {
    if (!this.ctx) return undefined;
    return typeof this.ctx.get === 'function' ? this.ctx.get('workspaceRegistry') : this.ctx.workspaceRegistry;
  }

  createIdleJob() {
    return { status: 'idle', kind: null, startedAt: null, finishedAt: null, error: null, result: null };
  }

  setScheduler(scheduler) {
    this.scheduler = scheduler || null;
  }

  resolveScheduleSettings(config = null) {
    let source = config;
    if (!source) {
      try { source = this.loadAppConfig(); } catch { source = null; }
    }
    const row = this.rowConfig.scheduler && typeof this.rowConfig.scheduler === 'object' ? this.rowConfig.scheduler : {};
    const cfgSch = source?.schedule && typeof source.schedule === 'object' ? source.schedule : {};
    const rowCron = typeof row.cron === 'string' ? row.cron.trim() : '';
    const cfgCron = typeof cfgSch.cron === 'string' ? cfgSch.cron.trim() : '';
    const rowTz = typeof row.timeZone === 'string' ? row.timeZone.trim() : '';
    const cfgTz = typeof cfgSch.timeZone === 'string' ? cfgSch.timeZone.trim() : '';
    return {
      enabled: row.enabled !== false && cfgSch.enabled !== false,
      cron: rowCron || cfgCron || '30 2 * * *',
      timeZone: rowTz || cfgTz || 'Asia/Shanghai',
      rowOverrides: {
        enabled: row.enabled === false,
        cron: rowCron !== '',
        timeZone: rowTz !== '',
      },
    };
  }

  async applySchedulerConfig(config = null) {
    if (!this.scheduler) return null;
    try {
      if (typeof this.scheduler.applyConfig === 'function') return await this.scheduler.applyConfig(config);
      if (typeof this.scheduler.info === 'function') return this.scheduler.info();
    } catch (err) {
      this.logger?.warn?.(`dsh-auto-review: 重配调度失败: ${err?.message || err}`);
      if (typeof this.scheduler.info === 'function') return this.scheduler.info();
    }
    return null;
  }

  async syncScheduler() {
    return this.applySchedulerConfig();
  }

  async getSchedulerInfo() {
    if (!this.scheduler) {
      return {
        mode: 'dsh', source: 'dsh-schedule', available: false, enabled: false,
        cron: null, timeZone: null, nextRunAt: null, lastTriggeredAt: null, lastError: '调度控制器未初始化',
        tasks: [],
      };
    }
    try {
      if (typeof this.scheduler.statusInfo === 'function') return await this.scheduler.statusInfo();
      if (typeof this.scheduler.info === 'function') return this.scheduler.info();
    } catch (err) {
      this.logger?.warn?.(`dsh-auto-review: 读取调度状态失败: ${err?.message || err}`);
    }
    return {
      mode: 'dsh', source: 'dsh-schedule', available: false, enabled: false,
      cron: null, timeZone: null, nextRunAt: null, lastTriggeredAt: null, lastError: '读取调度状态失败',
      tasks: [],
    };
  }

  async getConfigForUi() {
    const editable = loadEditableConfig(this.configFile);
    return { ...editable, scheduler: await this.getSchedulerInfo() };
  }

  async updateConfig({ config, clearToken = false } = {}) {
    const saved = saveEditableConfig(this.configFile, config, { clearToken: clearToken === true });
    let resolved = null;
    try { resolved = this.loadAppConfig(); } catch { resolved = null; }
    const scheduler = await this.applySchedulerConfig(resolved || saved.config);
    return { ...saved, scheduler: scheduler || await this.getSchedulerInfo() };
  }

  loadAppConfig() {
    const defaultPath = path.join(PROJECT_ROOT, 'config.json');
    const exists = fs.existsSync(this.configFile);
    let config;
    if (this.configFile === defaultPath && !exists) config = loadConfig(undefined);
    else config = loadConfig(this.configFile);
    const errors = validateConfig(config);
    if (errors.length) throw new Error(`配置校验失败: ${errors.join('; ')}`);
    return config;
  }

  async listProjects({ config = null, projectFilters = [] } = {}) {
    const cfg = config || this.loadAppConfig();
    return discoverWorkspaceProjects({
      registry: this.registry(),
      config: cfg,
      logger: this.logger,
      projectFilters,
    });
  }

  async listScheduleProjects() {
    const config = this.loadAppConfig();
    const projects = await this.listProjects({ config });
    const state = loadState(config._meta.stateFile);
    return eligibleProjects(projects).map((project) => ({
      ...project,
      reviewEnabled: isProjectReviewEnabled(state, project),
    }));
  }

  async setProjectReviewEnabled(workspaceId, enabled) {
    return this.withStateLock(() => this.setProjectReviewEnabledLocked(workspaceId, enabled));
  }

  async setProjectReviewEnabledLocked(workspaceId, enabled) {
    const id = String(workspaceId ?? '').trim();
    if (!id) return { ok: false, error: { code: 'bad-request', message: 'workspaceId is required' } };
    if (this.jobPromise) return { ok: false, error: { code: 'busy', message: 'An auto-review job is already running' } };
    const config = this.loadAppConfig();
    const projects = await this.listProjects({ config });
    const project = projects.find((p) => String(p.workspaceId) === id);
    if (!project) return { ok: false, error: { code: 'not-found', message: `unknown workspace project: ${id}` } };
    if (project.eligible === false) {
      return { ok: false, error: { code: 'not-eligible', message: `project is skipped: ${project.skipReason || 'ineligible'}` } };
    }
    const state = loadState(config._meta.stateFile);
    const entry = applyProjectReviewEnabled(state, project, enabled === true);
    saveState(config._meta.stateFile, state);
    const scheduler = await this.syncScheduler() || await this.getSchedulerInfo();
    return {
      ok: true,
      project: {
        workspaceId: id,
        title: project.title || null,
        reviewEnabled: entry?.reviewEnabled !== false,
      },
      scheduler,
    };
  }

  getJobSnapshot() {
    return {
      ...this.job,
      logs: this.jobLogs.slice(-100),
      result: this.job.result || null,
    };
  }

  formatLogLine(level, message, meta) {
    let line = `[${this.now().toISOString()}] ${String(level).toUpperCase()} ${message}`;
    if (meta !== undefined && meta !== null) {
      try {
        if (meta instanceof Error) line += ` | ${meta.message}`;
        else {
          const serialized = JSON.stringify(meta);
          if (serialized && serialized !== '{}') line += ` | ${serialized}`;
        }
      } catch { /* ignore */ }
    }
    return line;
  }

  pushLogLine(line) {
    this.jobLogs.push(line);
    const max = 200;
    if (this.jobLogs.length > max) this.jobLogs.splice(0, this.jobLogs.length - max);
  }

  createJobLogger(baseLogger, verbose) {
    const make = (level) => (message, meta) => {
      if (level === 'debug' && !verbose) return;
      try { baseLogger[level](message, meta); } catch { /* ignore */ }
      this.pushLogLine(this.formatLogLine(level, message, meta));
    };
    return { debug: make('debug'), info: make('info'), warn: make('warn'), error: make('error') };
  }

  normalizeKind(kind, options = {}) {
    if (kind === 'run' && options?.dryRun === true) return 'preview';
    if (['run', 'preview', 'baseline'].includes(kind)) return kind;
    return null;
  }

  startJob(kind, options = {}) {
    const normalized = this.normalizeKind(kind, options);
    if (!normalized) return { ok: false, error: { code: 'bad-request', message: `unknown job kind: ${kind}` } };
    if (this.jobPromise) return { ok: false, error: { code: 'busy', message: 'An auto-review job is already running' } };
    this.job = {
      status: 'running',
      kind: normalized,
      startedAt: this.now().toISOString(),
      finishedAt: null,
      error: null,
      result: null,
    };
    this.jobLogs = [];
    this.currentLogFile = null;
    const promise = this.executeJob(normalized, options || {}).finally(() => {
      if (this.jobPromise === promise) this.jobPromise = null;
    });
    this.jobPromise = promise;
    return { ok: true, job: this.getJobSnapshot() };
  }

  async runJob(kind, options = {}) {
    if (options?.queue === true) return this.enqueueJob(kind, options);
    const normalized = this.normalizeKind(kind, options) || kind;
    const started = this.startJob(kind, options);
    if (!started.ok) return { ok: false, kind: normalized, error: started.error };
    return this.jobPromise;
  }

  enqueueJob(kind, options = {}) {
    const normalized = this.normalizeKind(kind, options) || kind;
    if (!this.normalizeKind(kind, options)) {
      return Promise.resolve({ ok: false, kind: normalized, error: { code: 'bad-request', message: `unknown job kind: ${kind}` } });
    }
    return new Promise((resolve) => {
      this.jobQueue.push({ kind, options: { ...options, queue: false }, resolve });
      this.drainJobQueue();
    });
  }

  drainJobQueue() {
    if (this.jobPromise || this.jobQueue.length === 0) return;
    const next = this.jobQueue.shift();
    const started = this.startJob(next.kind, next.options);
    if (!started.ok) {
      next.resolve({ ok: false, kind: this.normalizeKind(next.kind, next.options) || next.kind, error: started.error });
      this.drainJobQueue();
      return;
    }
    const active = this.jobPromise;
    Promise.resolve(active).then(
      (result) => { next.resolve(result); this.drainJobQueue(); },
      (err) => { next.resolve({ ok: false, kind: next.kind, error: { code: 'job-failed', message: err?.message || String(err) } }); this.drainJobQueue(); },
    );
  }

  async runScheduled() {
    if (this.jobPromise) {
      this.logger?.warn?.('dsh-auto-review: scheduled run skipped because another job is running');
      return { ok: false, skipped: true, kind: 'run', error: { code: 'busy', message: 'An auto-review job is already running' } };
    }
    return this.runJob('run', { trigger: 'schedule' });
  }

  async createGitLabContextForJob(config, kind, jobLogger) {
    const required = kind === 'run';
    try {
      const client = createGitLabClient({ config, logger: jobLogger });
      try {
        const user = await client.getCurrentUser();
        return { client, user };
      } catch (err) {
        if (required) throw err;
        jobLogger.warn(`GitLab API 不可用，${kind} 仍将使用本地工作区仓库执行: ${err?.message || err}`);
        return { client: null, user: null };
      }
    } catch (err) {
      if (required) throw err;
      jobLogger.warn(`未配置 GitLab token，${kind} 仍将使用本地工作区仓库执行: ${err?.message || err}`);
      return { client: null, user: null };
    }
  }

  async executeJob(kind, options) {
    let baseLogger = null;
    const fail = (err) => {
      const message = err?.message || String(err);
      const job = this.job;
      job.status = 'failed';
      job.finishedAt = this.now().toISOString();
      job.error = { code: 'job-failed', message };
      job.result = {
        ok: false, kind, runId: null, dryRun: kind === 'preview',
        error: { code: 'job-failed', message },
        logFile: this.currentLogFile || null,
      };
      this.pushLogLine(this.formatLogLine('error', `任务失败: ${message}`));
      try { baseLogger?.error?.('任务失败', message); } catch { /* ignore */ }
      return job.result;
    };
    try {
      const config = this.loadAppConfig();
      ensureDir(config.runtime.logDir);
      const logFile = path.join(config.runtime.logDir, `run-${compactTimestamp(this.now())}-${randomId(2)}.log`);
      this.currentLogFile = logFile;
      const verbose = options.verbose === true;
      baseLogger = createLogger({ verbose, file: logFile, quiet: true });
      const jobLogger = this.createJobLogger(baseLogger, verbose);
      const projectFilters = normalizeProjectList(options.projects);
      jobLogger.info(`auto-review 插件任务开始: ${kind}${projectFilters.length ? `（项目: ${projectFilters.join(', ')}）` : ''}${options.trigger ? ` [${options.trigger}]` : ''}`);
      const { client, user } = await this.createGitLabContextForJob(config, kind, jobLogger);
      if (user && user.id) jobLogger.info(`GitLab 用户: ${user.username} (id=${user.id}, ${user.name || ''})`);
      let result;
      const startedAt = this.job?.startedAt || this.now().toISOString();
      if (kind === 'baseline') {
        const summary = await this.withStateLock(() => runBaseline({
          config, ctx: this.ctx, client, user,
          logger: jobLogger, projectFilters,
        }));
        result = this.buildBaselineResult(summary, logFile);
      } else if (kind === 'preview') {
        const summary = await runPreview({
          config, ctx: this.ctx, client, user,
          logger: jobLogger, projectFilters,
        });
        result = this.buildRunResult(summary, logFile, true);
      } else {
        const launched = await launchManualReviewSessions({
          config, ctx: this.ctx, logger: jobLogger, projectFilters,
        });
        const finishedAt = this.now().toISOString();
        result = {
          ok: launched.errors.length === 0,
          kind: 'run', runId: null, startedAt, finishedAt, dryRun: false,
          projects: launched.sessions.length,
          okProjects: launched.sessions.length,
          partialProjects: 0,
          failedProjects: launched.errors.length,
          reviewedBranches: 0,
          mrCount: 0,
          issueCount: 0,
          pendingMrs: 0,
          mrs: [], issues: [], errors: launched.errors, reviews: [],
          baseline: null, planned: null, sessions: launched.sessions,
          message: launched.sessions.length ? `已启动 ${launched.sessions.length} 个审查会话` : '没有可启动审查的项目',
          logFile,
        };
        jobLogger.info(result.message);
      }
      this.job.result = result;
      this.job.status = 'success';
      this.job.finishedAt = this.now().toISOString();
      jobLogger.info(kind === 'baseline' ? '基线任务完成' : `任务完成: ${result.kind}`);
      return result;
    } catch (err) {
      return fail(err);
    }
  }

  buildRunResult(summary, logFile, dryRun) {
    const projects = Array.isArray(summary?.projects) ? summary.projects : [];
    const okProjects = projects.filter((p) => ['ok', 'dry-run', 'skipped'].includes(p.status)).length;
    const partialProjects = projects.filter((p) => p.status === 'partial').length;
    const failedProjects = projects.filter((p) => p.status === 'failed').length;
    const mrs = (Array.isArray(summary?.mrs) ? summary.mrs : []).map((m) => ({
      project: m.project || null, branch: m.branch || null,
      sourceBranch: m.sourceBranch || m.source_branch || null,
      targetBranch: m.targetBranch || m.target_branch || null,
      title: m.title || null, web_url: m.web_url || null, iid: m.iid ?? null,
      retried: m.retried === true,
    }));
    const issues = (Array.isArray(summary?.issues) ? summary.issues : []).map((i) => ({
      project: i.project || null, branch: i.branch || null, title: i.title || null,
      web_url: i.web_url || null, iid: i.iid ?? null,
    }));
    const errors = (Array.isArray(summary?.errors) ? summary.errors : []).map((e) => ({
      project: e.project || null, workspaceId: e.workspaceId || null, branch: e.branch || null,
      stage: e.stage || 'unknown', error: e.error || String(e),
    }));
    const pendingMrs = projects.reduce((n, p) => n + (Number(p.pendingMrs) || 0), 0);
    const planned = dryRun ? projects.map((p) => ({
      project: p.id,
      workspaceId: p.workspaceId || p.id,
      title: p.title || null,
      path: p.path || null,
      pathWithNamespace: p.pathWithNamespace || null,
      branches: (Array.isArray(p.plannedBranches) ? p.plannedBranches : []).map((b) => ({
        branch: b.branch || null, headSha: b.headSha || null, baseSha: b.baseSha || null,
        commits: (Array.isArray(b.commits) ? b.commits : []).map((c) => ({ sha: c.sha || null, shortSha: c.shortSha || null, subject: c.subject || '' })),
      })),
    })) : null;
    const baselineOnly = summary?.baselineOnly === true;
    const result = {
      ok: !(projects.length > 0 && failedProjects === projects.length),
      kind: dryRun ? 'preview' : 'run',
      runId: summary?.runId || null,
      startedAt: summary?.startedAt || null,
      finishedAt: summary?.finishedAt || null,
      dryRun,
      projects: projects.length,
      okProjects, partialProjects, failedProjects,
      reviewedBranches: Array.isArray(summary?.reviews) ? summary.reviews.length : 0,
      mrCount: mrs.length,
      issueCount: issues.length,
      pendingMrs,
      mrs, issues, errors,
      reviews: Array.isArray(summary?.reviews) ? summary.reviews.map((r) => ({
        project: r.project || null, workspaceId: r.workspaceId || null,
        branch: r.branch || null, verdict: r.verdict || null, summary: r.summary || '',
        reviewSessionId: r.reviewSessionId || null,
        mrUrl: r.mr?.web_url || null, issueUrl: r.issue?.web_url || null,
        commitSha: r.commitSha || null,
      })) : [],
      baseline: baselineOnly ? { projects: projects.length, branches: projects.reduce((n, p) => n + (Number(p.branches) || 0), 0), errors: [] } : null,
      planned,
      logFile,
    };
    if (baselineOnly) result.ok = true;
    return result;
  }

  buildBaselineResult(summary, logFile) {
    const projects = Array.isArray(summary?.projects) ? summary.projects : [];
    const errors = (Array.isArray(summary?.errors) ? summary.errors : []).map((e) => ({
      project: e.project || null, workspaceId: e.workspaceId || null, branch: null, stage: 'baseline', error: e.error || String(e),
    }));
    const okProjects = projects.filter((p) => p.status === 'ok').length;
    const failedProjects = projects.filter((p) => p.status === 'failed').length;
    const branches = projects.reduce((n, p) => n + (Number(p.branches) || 0), 0);
    return {
      ok: !(projects.length > 0 && failedProjects === projects.length),
      kind: 'baseline', runId: null, startedAt: null, finishedAt: null, dryRun: false,
      projects: projects.length, okProjects, partialProjects: 0, failedProjects,
      reviewedBranches: 0, mrCount: 0, issueCount: 0, pendingMrs: 0,
      mrs: [], issues: [], errors,
      baseline: { projects: projects.length, branches, errors },
      planned: null,
      logFile,
    };
  }

  async prepareReview({ projects = [], workspaceId = null, runId = null } = {}) {
    const filters = normalizeProjectList(projects);
    if (typeof workspaceId === 'string' && workspaceId.trim()) filters.push(workspaceId.trim());
    return this.withStateLock(async () => {
      try {
        const config = this.loadAppConfig();
        return await runPrepareReview({
          config, ctx: this.ctx, logger: this.logger, projectFilters: filters, runId,
        });
      } catch (err) {
        return { ok: false, action: 'prepare', error: { code: err?.code || 'internal', message: err?.message || String(err) } };
      }
    });
  }

  async reportReview({ runId, phase, message } = {}) {
    return this.withStateLock(async () => {
      try {
        const config = this.loadAppConfig();
        return await runReportReview({ config, runId, phase, message, logger: this.logger });
      } catch (err) {
        return { ok: false, action: 'report', error: { code: err?.code || 'internal', message: err?.message || String(err) } };
      }
    });
  }

  async finishReview(args = {}) {
    return this.withStateLock(async () => {
      try {
        const config = this.loadAppConfig();
        const report = args.report && typeof args.report === 'object' && !Array.isArray(args.report)
          ? args.report
          : {
            verdict: args.verdict,
            summary: args.summary,
            findings: args.findings,
            changed_files: args.changed_files,
            tests_run: args.tests_run,
            notes: args.notes,
          };
        return await runFinishReview({ config, ctx: this.ctx, logger: this.logger, runId: args.runId, report });
      } catch (err) {
        return { ok: false, action: 'finish', error: { code: err?.code || 'internal', message: err?.message || String(err) } };
      }
    });
  }

  readRecentRuns(runsDir, limit = 5) {
    if (!fs.existsSync(runsDir)) return [];
    let entries;
    try { entries = fs.readdirSync(runsDir, { withFileTypes: true }); } catch { return []; }
    const dirs = entries.filter((e) => e.isDirectory()).map((e) => e.name).sort().reverse();
    const out = [];
    for (const name of dirs) {
      if (out.length >= limit) break;
      try {
        const report = JSON.parse(fs.readFileSync(path.join(runsDir, name, 'report.json'), 'utf8'));
        if (!report || report.dryRun === true || !report.finishedAt) continue;
        out.push(toRecentRun(report));
      } catch { /* skip unreadable run */ }
    }
    return out;
  }

  async status() {
    const schedulerInfo = await this.getSchedulerInfo();
    const snapshot = {
      plugin: { name: this.packageInfo.name, version: this.packageInfo.version },
      config: null,
      configError: null,
      state: null,
      stateError: null,
      projects: [],
      pendingMrs: [],
      scheduler: schedulerInfo,
      job: this.getJobSnapshot(),
      activeReviews: [],
      recent: [],
      recentLimit: 5,
    };
    let config;
    try {
      config = this.loadAppConfig();
    } catch (err) {
      snapshot.configError = err?.message || String(err);
      return snapshot;
    }
    const meta = config._meta;
    snapshot.config = {
      configPath: meta.configPath,
      configExists: meta.configExists,
      workspace: {
        includeProjects: config.workspace.includeProjects,
        excludeProjects: config.workspace.excludeProjects,
        requireGitLabRemote: config.workspace.requireGitLabRemote !== false,
        includeArchived: config.workspace.includeArchived === true,
        remote: config.workspace.remote,
      },
      gitlab: {
        baseUrl: config.gitlab.baseUrl, username: config.gitlab.username,
        authorScope: config.gitlab.authorScope,
      },
      review: {
        timeoutMs: config.review.timeoutMs,
        maxCommitsPerReview: config.review.maxCommitsPerReview,
        maxDiffBytes: config.review.maxDiffBytes,
        agentPreset: config.review.agentPreset || '',
      },
      output: {
        targetBranch: config.output.targetBranch,
        assignToSelf: config.output.assignToSelf !== false,
        requestSelfReview: config.output.requestSelfReview !== false,
        createIssueWhenNoFix: config.output.createIssueWhenNoFix !== false,
        branchPrefix: config.output.branchPrefix,
      },
      stateDir: config.runtime.stateDir,
      logDir: config.runtime.logDir,
    };
    snapshot.stateFile = meta.stateFile;
    snapshot.logDir = config.runtime.logDir;
    snapshot.runsDir = meta.runsDir;
    let state = null;
    try {
      state = loadState(meta.stateFile);
      snapshot.state = summarizeState(state);
      snapshot.pendingMrs = Object.values(state.pendingMrs || {}).map((p) => ({
        workspaceId: p.workspaceId || null,
        projectId: p.projectId ?? null,
        pathWithNamespace: p.pathWithNamespace || null,
        sourceBranch: p.sourceBranch || null,
        targetBranch: p.targetBranch || null,
        createdAt: p.createdAt || null,
      }));
      snapshot.recent = this.readRecentRuns(meta.runsDir, 5);
      const timeoutMs = Number(config.review.timeoutMs) || 0;
      const nowMs = this.now().getTime();
      snapshot.activeReviews = Object.values(state.activeReviews || {}).map((a) => {
        const updated = Date.parse(a.updatedAt || a.startedAt || '');
        const stale = timeoutMs > 0 && Number.isFinite(updated) && (nowMs - updated > timeoutMs);
        return {
          runId: a.runId || null,
          workspaceId: a.workspaceId || null,
          projectTitle: a.projectTitle || null,
          path: a.path || null,
          branch: a.branch || null,
          baseSha: a.baseSha || null,
          headSha: a.headSha || null,
          phase: a.phase || null,
          source: a.source || null,
          startedAt: a.startedAt || null,
          updatedAt: a.updatedAt || null,
          stale,
          worktreePath: a.worktreePath || null,
        };
      });
    } catch (err) {
      snapshot.stateError = err?.message || String(err);
    }
    let discovered = [];
    try {
      discovered = await this.listProjects({ config });
    } catch (err) {
      snapshot.configError = snapshot.configError || `读取工作区项目失败: ${err?.message || err}`;
    }
    const tasks = Array.isArray(schedulerInfo.tasks) ? schedulerInfo.tasks : [];
    snapshot.projects = discovered.map((p) => {
      const st = state ? getProjectStateForProject(state, p) : null;
      const task = tasks.find((t) => t.workspaceId === p.workspaceId) || null;
      const active = snapshot.activeReviews.find((a) => String(a.workspaceId) === String(p.workspaceId)) || null;
      return {
        workspaceId: p.workspaceId,
        id: p.workspaceId,
        title: p.title,
        path: p.path,
        pathWithNamespace: st?.pathWithNamespace || p.pathWithNamespace || null,
        remoteUrl: p.remoteUrl || null,
        eligible: p.eligible !== false,
        skipReason: p.skipReason || null,
        skipDetail: p.skipDetail || null,
        duplicateOf: p.duplicateOf || null,
        defaultBranch: st?.defaultBranch || p.defaultBranch || null,
        branchCount: Object.keys(st?.seenRefs || {}).length,
        reviewedCommits: (st?.reviewedCommits || []).length,
        inScope: st?.inScope === true && p.eligible !== false,
        lastScannedAt: st?.lastScannedAt || null,
        lastReviewedAt: st?.lastReviewedAt || null,
        lastError: st?.lastError || null,
        lastReviewStatus: st?.lastReviewStatus || null,
        lastReviewVerdict: st?.lastReviewVerdict || null,
        lastReviewRunId: st?.lastReviewRunId || null,
        lastReviewFinishedAt: st?.lastReviewFinishedAt || null,
        lastReviewError: st?.lastReviewError || null,
        activeReview: active ? {
          runId: active.runId, branch: active.branch, phase: active.phase,
          startedAt: active.startedAt, updatedAt: active.updatedAt, stale: active.stale,
        } : null,
        taskId: task?.taskId || null,
        taskStatus: task?.status || null,
        taskNextRunAt: task?.scheduledAt || null,
        reviewEnabled: st?.reviewEnabled !== false,
      };
    }).sort((a, b) => {
      const rank = (p) => (p.eligible === false ? 2 : (p.reviewEnabled === false ? 1 : 0));
      return (rank(a) - rank(b))
        || (Number(b.inScope) - Number(a.inScope))
        || String(a.title || '').localeCompare(String(b.title || ''));
    });
    if (state) {
      snapshot.state = {
        ...snapshot.state,
        totalProjects: snapshot.projects.length,
        inScopeProjects: snapshot.projects.filter((p) => p.inScope).length,
        disabledProjects: snapshot.projects.filter((p) => p.eligible !== false && p.reviewEnabled === false).length,
      };
    }
    return snapshot;
  }

  async dispose() {
    /* job execution is owned by the Host process; nothing else to release here */
  }
}

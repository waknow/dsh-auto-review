import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, validateConfig, PROJECT_ROOT } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import { createGitLabClient } from '../src/gitlab.js';
import { runMain, runBaseline } from '../src/runner.js';
import { loadState, summarizeState } from '../src/state.js';
import { ensureDir, compactTimestamp, randomId, expandHome } from '../src/util.js';

function normalizeProjectList(value) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => String(item ?? '').trim()).filter(Boolean);
}

export function buildReviewerEnvForConfig(config, baseEnv = process.env) {
  const env = { ...baseEnv };
  const proxy = config?.schedule?.proxy;
  if (proxy) {
    if (!env.http_proxy) env.http_proxy = proxy;
    if (!env.https_proxy) env.https_proxy = proxy;
    if (!env.HTTP_PROXY) env.HTTP_PROXY = env.http_proxy;
    if (!env.HTTPS_PROXY) env.HTTPS_PROXY = env.https_proxy;
  }
  let host = '';
  try { host = new URL(config.gitlab.baseUrl).hostname; } catch { /* ignore */ }
  const noProxy = [env.NO_PROXY || env.no_proxy || '', config?.schedule?.noProxy || '', host]
    .filter(Boolean).join(',');
  env.NO_PROXY = noProxy;
  env.no_proxy = noProxy;
  if (!env.NODE_EXTRA_CA_CERTS && config?.schedule?.nodeExtraCaCerts) {
    const caPath = expandHome(config.schedule.nodeExtraCaCerts);
    if (fs.existsSync(caPath)) env.NODE_EXTRA_CA_CERTS = caPath;
  }
  return env;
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
      commitSha: r.commitSha || null,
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
      ? (path.isAbsolute(raw) ? raw : path.resolve(this.packageRoot, expandHome(raw)))
      : path.join(this.packageRoot, 'config.json');
    this.scheduler = null;
    this.job = this.createIdleJob();
    this.jobLogs = [];
    this.jobPromise = null;
    this.currentLogFile = null;
    this.packageInfo = this.readPackageInfo();
  }

  readPackageInfo() {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(this.packageRoot, 'package.json'), 'utf8'));
      return { name: pkg.name || '@local/dsh-auto-review', version: pkg.version || '0.2.0' };
    } catch {
      return { name: '@local/dsh-auto-review', version: '0.2.0' };
    }
  }

  createIdleJob() {
    return { status: 'idle', kind: null, startedAt: null, finishedAt: null, error: null, result: null };
  }

  setScheduler(scheduler) {
    this.scheduler = scheduler || null;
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
    const normalized = this.normalizeKind(kind, options) || kind;
    const started = this.startJob(kind, options);
    if (!started.ok) return { ok: false, kind: normalized, error: started.error };
    return this.jobPromise;
  }

  async runScheduled() {
    if (this.jobPromise) {
      this.logger?.warn?.('dsh-auto-review: scheduled run skipped because another job is running');
      return { ok: false, skipped: true, kind: 'run', error: { code: 'busy', message: 'An auto-review job is already running' } };
    }
    return this.runJob('run', { trigger: 'schedule' });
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
      const env = buildReviewerEnvForConfig(config);
      const client = createGitLabClient({ config, logger: jobLogger });
      const user = await client.getCurrentUser();
      if (!user || !user.id) throw new Error('无法获取 GitLab 当前用户信息');
      jobLogger.info(`GitLab 用户: ${user.username} (id=${user.id}, ${user.name || ''})`);
      let result;
      if (kind === 'baseline') {
        const summary = await runBaseline({ config, client, user, logger: jobLogger, projectFilters });
        result = this.buildBaselineResult(summary, logFile);
      } else {
        const dryRun = kind === 'preview';
        const summary = await runMain({ config, options: { dryRun, projects: projectFilters, verbose, env }, logger: jobLogger });
        result = this.buildRunResult(summary, logFile, dryRun);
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
    const okProjects = projects.filter((p) => p.status === 'ok' || p.status === 'dry-run').length;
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
      project: e.project || null, branch: e.branch || null, stage: e.stage || 'unknown',
      error: e.error || String(e),
    }));
    const pendingMrs = projects.reduce((n, p) => n + (Number(p.pendingMrs) || 0), 0);
    const planned = dryRun ? projects.map((p) => ({
      project: p.id,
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
      project: e.project || null, branch: null, stage: 'baseline', error: e.error || String(e),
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
        if (!report || report.dryRun === true) continue;
        out.push(toRecentRun(report));
      } catch { /* skip unreadable run */ }
    }
    return out;
  }

  async status() {
    const snapshot = {
      plugin: { name: this.packageInfo.name, version: this.packageInfo.version },
      config: null,
      configError: null,
      state: null,
      stateError: null,
      projects: [],
      pendingMrs: [],
      scheduler: this.scheduler ? this.scheduler.info() : { enabled: false, cron: null, timeZone: null, nextRunAt: null, lastTriggeredAt: null, lastError: null },
      job: this.getJobSnapshot(),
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
      gitlab: {
        baseUrl: config.gitlab.baseUrl, username: config.gitlab.username,
        authorScope: config.gitlab.authorScope, projectLookbackDays: config.gitlab.projectLookbackDays,
      },
      review: {
        backend: config.review.reviewer.backend, timeoutMs: config.review.reviewer.timeoutMs,
        maxCommitsPerReview: config.review.maxCommitsPerReview, maxDiffBytes: config.review.maxDiffBytes,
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
    try {
      const state = loadState(meta.stateFile);
      snapshot.state = summarizeState(state);
      snapshot.projects = Object.values(state.projects || {}).map((p) => ({
        id: p.id,
        pathWithNamespace: p.pathWithNamespace || null,
        defaultBranch: p.defaultBranch || null,
        branchCount: Object.keys(p.seenRefs || {}).length,
        reviewedCommits: (p.reviewedCommits || []).length,
        inScope: !!p.inScope,
        lastScannedAt: p.lastScannedAt || null,
        lastReviewedAt: p.lastReviewedAt || null,
        lastError: p.lastError || null,
      })).sort((a, b) => (Number(b.inScope) - Number(a.inScope)) || String(a.pathWithNamespace || '').localeCompare(String(b.pathWithNamespace || '')));
      snapshot.pendingMrs = Object.values(state.pendingMrs || {}).map((p) => ({
        projectId: p.projectId, pathWithNamespace: p.pathWithNamespace || null,
        sourceBranch: p.sourceBranch || null, targetBranch: p.targetBranch || null,
        createdAt: p.createdAt || null,
      }));
      snapshot.recent = this.readRecentRuns(meta.runsDir, 5);
    } catch (err) {
      snapshot.stateError = err?.message || String(err);
    }
    return snapshot;
  }

  async dispose() {
    /* job execution is owned by the Host process; nothing else to release here */
  }
}

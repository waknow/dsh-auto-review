import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { ensureDir, nowIso, compactTimestamp, randomId, safeFileSlug, shortSha, writeJsonAtomic } from './util.js';
import { createGitLabClient } from './gitlab.js';
import { discoverWorkspaceProjects, eligibleProjects, resolveGitLabProject } from './workspace-projects.js';
import {
  loadState, saveState, getProjectState, adoptLegacyProjectState, upsertProjectState, markCommitsReviewed, setPendingMr,
  isProjectReviewEnabled,
} from './state.js';
import {
  fetchRemote, listRemoteBranches, getDefaultBranch, showCommit, listWorkingChanges, commitAll, pushCommit,
  addWorktree, removeWorktree, deleteLocalBranch,
} from './git.js';
import { planProject } from './scanner.js';
import { buildReviewPrompt, normalizeReviewReport } from './reviewer.js';
import { buildMrPayload, buildIssuePayload, buildCommitMessage, buildSourceBranch } from './mr.js';
import { validateConfig } from './config.js';

function ctxService(ctx, name) {
  if (!ctx) return undefined;
  return typeof ctx.get === 'function' ? ctx.get(name) : ctx[name];
}

async function resolveGitLabContext({ config, client, user, logger, required }) {
  if (client && user) return { client, user };
  try {
    const resolvedClient = client || createGitLabClient({ config, logger });
    const resolvedUser = user || await resolvedClient.getCurrentUser();
    if (!resolvedUser || !resolvedUser.id) throw new Error('无法获取 GitLab 当前用户信息');
    return { client: resolvedClient, user: resolvedUser };
  } catch (err) {
    if (required) throw err;
    logger?.warn?.(`未建立 GitLab 上下文（${err?.message || err}），继续使用本地工作区仓库`);
    return { client: client || null, user: user || null };
  }
}

export async function runBaseline({ config, ctx, client, user, logger, projectFilters = [] } = {}) {
  const meta = config._meta;
  const state = loadState(meta.stateFile);
  const gitlab = await resolveGitLabContext({ config, client, user, logger, required: false });
  const discovered = await discoverWorkspaceProjects({
    registry: ctxService(ctx, 'workspaceRegistry'),
    config, logger, projectFilters,
  });
  const projects = eligibleProjects(discovered).filter((project) => {
    const enabled = isProjectReviewEnabled(state, project);
    if (!enabled) logger.info(`跳过已停用审查的项目 ${project.title || project.path}`);
    return enabled;
  });
  logger.info(`基线：工作区中 ${projects.length} 个可维护项目（共 ${discovered.length} 个）`);
  for (const skipped of discovered.filter((p) => p.eligible === false)) {
    logger.debug?.(`跳过工作区项目 ${skipped.title || skipped.path}: ${skipped.skipReason}${skipped.skipDetail ? ` (${skipped.skipDetail})` : ''}`);
  }
  const now = nowIso();
  const results = [];
  const errors = [];
  const cache = new Map();
  for (const rawProject of projects) {
    let project = rawProject;
    try {
      project = await resolveGitLabProject({ client: gitlab.client, project, cache, logger });
      const repoDir = project.repositoryRoot || project.path;
      const remote = project.remote || config.workspace.remote || 'origin';
      await fetchRemote(repoDir, { remote, timeoutMs: config.runtime.gitTimeoutMs, logger });
      const branches = await listRemoteBranches(repoDir, { remote });
      const defaultBranch = await getDefaultBranch(repoDir, { remote, branches, fallback: project.defaultBranch || 'main' });
      const seenRefs = {};
      for (const b of branches) if (b?.name && b?.sha) seenRefs[b.name] = b.sha;
      const prev = adoptLegacyProjectState(state, project) || getProjectState(state, project.workspaceId);
      upsertProjectState(state, project.workspaceId, {
        workspaceId: project.workspaceId,
        title: project.title,
        path: project.path,
        pathWithNamespace: project.pathWithNamespace || null,
        gitlabProjectId: project.gitlabProjectId || null,
        defaultBranch,
        seenRefs,
        reviewedCommits: prev?.reviewedCommits || [],
        lastScannedAt: now,
        inScope: true,
        lastError: null,
      });
      results.push({
        id: project.workspaceId,
        workspaceId: project.workspaceId,
        title: project.title,
        path: project.path,
        pathWithNamespace: project.pathWithNamespace || null,
        branches: Object.keys(seenRefs).length,
        status: 'ok',
      });
    } catch (err) {
      logger.error(`基线记录失败 ${project.title || project.path}: ${err.message}`);
      errors.push({ project: project.pathWithNamespace || project.title || project.path, workspaceId: project.workspaceId, error: err.message });
      upsertProjectState(state, project.workspaceId, {
        workspaceId: project.workspaceId,
        title: project.title,
        path: project.path,
        pathWithNamespace: project.pathWithNamespace || null,
        gitlabProjectId: project.gitlabProjectId || null,
        lastError: `基线失败: ${err.message}`,
        inScope: true,
      });
      results.push({
        id: project.workspaceId,
        workspaceId: project.workspaceId,
        title: project.title,
        path: project.path,
        pathWithNamespace: project.pathWithNamespace || null,
        status: 'failed',
        error: err.message,
      });
    }
  }
  if (projectFilters.length === 0) {
    const discoveredIds = new Set(projects.map((p) => String(p.workspaceId)));
    for (const [id, p] of Object.entries(state.projects)) {
      if (!discoveredIds.has(id)) p.inScope = false;
    }
  }
  state.lastBaselineAt = now;
  state.lastRunAt = now;
  saveState(meta.stateFile, state);
  const okCount = results.filter((r) => r.status === 'ok').length;
  const branchCount = results.reduce((n, r) => n + (r.branches || 0), 0);
  logger.info(`基线完成：${okCount}/${results.length} 个项目，共 ${branchCount} 个分支`);
  for (const r of results) {
    logger.info(`  - ${r.title || r.path} (${r.pathWithNamespace || r.workspaceId}): ${r.status === 'ok' ? `${r.branches} 个分支` : `失败: ${r.error}`}`);
  }
  return {
    baselineAt: now,
    projects: results,
    errors,
  };
}

async function retryPendingMrs({ client, state, config, logger, summary, workspaceIdFilter = null }) {
  const meta = config._meta;
  summary.errors = summary.errors || [];
  summary.mrs = summary.mrs || [];
  summary.pendingMrsRetried = summary.pendingMrsRetried || [];
  for (const [key, pending] of Object.entries(state.pendingMrs || {})) {
    if (!pending || !pending.sourceBranch) {
      delete state.pendingMrs[key];
      continue;
    }
    if (workspaceIdFilter && String(pending.workspaceId ?? key) !== String(workspaceIdFilter)) continue;
    if (!client) {
      logger.warn(`待重试 MR ${pending.sourceBranch} 跳过：未建立 GitLab 客户端`);
      summary.errors.push({ projectId: pending.projectId, workspaceId: pending.workspaceId, stage: 'mr-retry', error: '未建立 GitLab 客户端' });
      continue;
    }
    const projectId = pending.gitlabProjectId ?? pending.projectId;
    try {
      let mr = null;
      try {
        mr = await client.findOpenMergeRequest(projectId, pending.sourceBranch);
      } catch (findErr) {
        logger.debug?.(`查询已有 MR 失败，尝试直接创建: ${findErr.message}`);
      }
      if (!mr) {
        const payload = pending.payload || {
          source_branch: pending.sourceBranch,
          target_branch: pending.targetBranch,
          title: pending.title || `fix(auto-review): ${pending.sourceBranch}`,
          description: pending.description || '',
        };
        mr = await client.createMergeRequest(projectId, payload);
      }
      logger.info(`待重试 MR 创建成功: ${mr.web_url || pending.sourceBranch}`);
      summary.pendingMrsRetried.push({ projectId, sourceBranch: pending.sourceBranch, iid: mr.iid, web_url: mr.web_url });
      summary.mrs.push({
        project: pending.projectTitle || pending.pathWithNamespace || pending.title || String(pending.workspaceId || projectId),
        branch: pending.branch || null,
        sourceBranch: pending.sourceBranch, targetBranch: pending.targetBranch,
        iid: mr.iid, web_url: mr.web_url, title: pending.title, retried: true,
      });
      delete state.pendingMrs[key];
      const p = getProjectState(state, pending.workspaceId ?? key);
      if (p && p.lastError && /MR|merge request/i.test(String(p.lastError))) p.lastError = null;
      saveState(meta.stateFile, state);
    } catch (err) {
      logger.warn(`待重试 MR 仍创建失败 ${pending.sourceBranch}: ${err.message}`);
      summary.errors.push({ projectId, workspaceId: pending.workspaceId || null, stage: 'mr-retry', error: err.message });
    }
  }
}

function publicProject(project = {}) {
  return {
    workspaceId: project.workspaceId ?? null,
    title: project.title || null,
    path: project.path || null,
    pathWithNamespace: project.pathWithNamespace || null,
    gitlabProjectId: project.gitlabProjectId ?? null,
    defaultBranch: project.defaultBranch || null,
    remoteUrl: project.remoteUrl || null,
    sshUrl: project.sshUrl || null,
  };
}

function publicCommit(c = {}) {
  return {
    sha: c.sha || null,
    shortSha: c.shortSha || shortSha(c.sha),
    subject: c.subject || '',
    body: c.body || '',
    authorName: c.authorName || '',
    authorEmail: c.authorEmail || '',
    date: c.date || '',
  };
}

function printDryRunPlan({ project, plan, logger }) {
  logger.info(`[dry-run] 项目 ${project.title || project.path} (${project.pathWithNamespace || project.workspaceId})`);
  if (!plan.branches.length) {
    logger.info('  - 没有待审查的新提交');
    return;
  }
  for (const p of plan.branches) {
    logger.info(`  - 分支 ${p.branch}: ${p.commits.length} 个新提交 (base ${shortSha(p.baseSha) || '∅'}..head ${shortSha(p.headSha)})`);
    for (const c of p.commits) {
      logger.info(`    - ${c.shortSha} ${c.subject} [${c.authorName} <${c.authorEmail}>]`);
    }
  }
}

function isValidRunId(runId) {
  return typeof runId === 'string' && /^[A-Za-z0-9._-]{1,80}$/.test(runId);
}

function isActiveReviewStale(entry, config, nowMs = Date.now()) {
  const timeoutMs = Number(config?.review?.timeoutMs);
  if (!(timeoutMs > 0)) return false;
  const updated = Date.parse(entry?.updatedAt || entry?.startedAt || '');
  if (!Number.isFinite(updated)) return false;
  return nowMs - updated > timeoutMs;
}

async function removeWorktreeAndBranch(entry, logger) {
  if (!entry?.worktreePath) return;
  const repoDir = entry.repoDir || entry.path;
  try {
    await removeWorktree({ repoDir, worktreePath: entry.worktreePath, logger });
  } catch (err) {
    logger?.warn?.(`清理审查 worktree 失败 ${entry.worktreePath}: ${err.message}`);
  }
  if (entry.worktreeBranch) {
    try { await deleteLocalBranch(repoDir, entry.worktreeBranch, logger); } catch (err) {
      logger?.debug?.(`删除临时分支失败 ${entry.worktreeBranch}: ${err.message}`);
    }
  }
}

async function cleanupActiveReview({ config, state, entry, logger }) {
  await removeWorktreeAndBranch(entry, logger);
  if (state?.activeReviews && entry?.runId) delete state.activeReviews[entry.runId];
}

async function buildBranchDiff({ repoDir, commits = [], config, logger }) {
  const maxDiffBytes = Number(config.review.maxDiffBytes) || 120000;
  let diff = '';
  for (let i = 0; i < commits.length; i++) {
    if (diff.length >= maxDiffBytes * 1.2) {
      diff += `\n... [剩余 ${commits.length - i} 个提交的 diff 已省略，请在 worktree 中用 git show <sha> 查看]\n`;
      break;
    }
    try {
      diff += (await showCommit(repoDir, commits[i].sha)) + '\n';
    } catch (err) {
      logger?.warn?.(`读取提交 diff 失败 ${commits[i].shortSha || commits[i].sha}: ${err.message}`);
      diff += `[无法读取提交 ${commits[i].sha} 的 diff: ${err.message}]\n`;
    }
  }
  if (diff.length > maxDiffBytes) {
    diff = `${diff.slice(0, maxDiffBytes)}\n... [diff 已截断，总长 ${diff.length} 字符；请在 worktree 中用 git show <sha> 查看完整 diff]`;
  }
  return diff;
}

function runReportFile(config, runId) {
  return path.join(config._meta.runsDir, runId, 'report.json');
}

function readRunReport(config, runId) {
  try {
    const raw = JSON.parse(fs.readFileSync(runReportFile(config, runId), 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    raw.projects = Array.isArray(raw.projects) ? raw.projects : [];
    raw.reviews = Array.isArray(raw.reviews) ? raw.reviews : [];
    raw.mrs = Array.isArray(raw.mrs) ? raw.mrs : [];
    raw.issues = Array.isArray(raw.issues) ? raw.issues : [];
    raw.errors = Array.isArray(raw.errors) ? raw.errors : [];
    raw.pendingMrsRetried = Array.isArray(raw.pendingMrsRetried) ? raw.pendingMrsRetried : [];
    return raw;
  } catch {
    return null;
  }
}

function buildRunSummaryMarkdown(summary) {
  const lines = [];
  lines.push(`# auto-review 运行 ${summary.runId}`);
  lines.push('');
  lines.push(`- 开始：${summary.startedAt}`);
  lines.push(`- 结束：${summary.finishedAt}`);
  lines.push(`- 用户：${summary.user?.username || '(未连接 GitLab)'} (id=${summary.user?.id ?? '?'})`);
  lines.push(`- 项目：${summary.projects.length}（成功 ${summary.projects.filter((p) => p.status === 'ok').length}，部分 ${summary.projects.filter((p) => p.status === 'partial').length}，失败 ${summary.projects.filter((p) => p.status === 'failed').length}）`);
  lines.push(`- 审查分支：${summary.reviews.length}，MR：${summary.mrs.length}，Issue：${summary.issues.length}，待重试 MR：${summary.projects.reduce((n, p) => n + (p.pendingMrs || 0), 0)}`);
  lines.push('');
  if (summary.projects.length) {
    lines.push('## 项目');
    for (const p of summary.projects) {
      lines.push(`- ${p.title || p.pathWithNamespace || p.path} (${p.path || p.workspaceId})：${p.status}${p.reviewedBranches?.length ? `，已审查分支 ${p.reviewedBranches.join(', ')}` : ''}${p.failedBranches?.length ? `，失败分支 ${p.failedBranches.join(', ')}` : ''}${p.error ? `，错误：${p.error}` : ''}`);
    }
    lines.push('');
  }
  if (summary.mrs.length) {
    lines.push('## 创建的 MR');
    for (const m of summary.mrs) lines.push(`- [${m.project}] ${m.sourceBranch} -> ${m.targetBranch}: ${m.web_url || ''} ${m.retried ? '(重试成功)' : ''}`);
    lines.push('');
  }
  if (summary.issues.length) {
    lines.push('## 创建的 Issue');
    for (const i of summary.issues) lines.push(`- [${i.project}] ${i.title}: ${i.web_url || ''}`);
    lines.push('');
  }
  if (summary.errors.length) {
    lines.push('## 错误/待处理');
    for (const e of summary.errors) lines.push(`- [${e.project || e.projectId || ''}] ${e.stage}${e.branch ? ` (${e.branch})` : ''}: ${e.error}`);
    lines.push('');
  }
  return lines.join('\n') + '\n';
}

function writeRunReport({ config, summary, logger }) {
  try {
    const dir = path.join(config._meta.runsDir, summary.runId);
    ensureDir(dir);
    writeJsonAtomic(path.join(dir, 'report.json'), summary);
    fs.writeFileSync(path.join(dir, 'summary.md'), buildRunSummaryMarkdown(summary));
    const keep = Math.max(1, Number(config.runtime.runLogKeep) || 60);
    const dirs = fs.readdirSync(config._meta.runsDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
    for (const name of dirs.slice(0, Math.max(0, dirs.length - keep))) fs.rmSync(path.join(config._meta.runsDir, name), { recursive: true, force: true });
    if (fs.existsSync(config.runtime.logDir)) {
      const logs = fs.readdirSync(config.runtime.logDir).filter((f) => /^run-.*\.log$/.test(f)).sort();
      for (const f of logs.slice(0, Math.max(0, logs.length - keep))) fs.rmSync(path.join(config.runtime.logDir, f), { force: true });
    }
  } catch (err) {
    logger?.warn?.(`写入运行报告失败: ${err.message}`);
  }
}

function ensureRunReport({ config, runId, project, user, startedAt, logger }) {
  let summary = readRunReport(config, runId);
  if (!summary) {
    summary = {
      runId,
      startedAt: startedAt || nowIso(),
      finishedAt: null,
      dryRun: false,
      user: user ? { id: user.id, username: user.username, name: user.name || '' } : null,
      projects: [],
      reviews: [],
      mrs: [],
      issues: [],
      errors: [],
      pendingMrsRetried: [],
      baselineOnly: false,
    };
  } else {
    if (user && user.id) summary.user = { id: user.id, username: user.username, name: user.name || '' };
    if (!summary.startedAt) summary.startedAt = startedAt || nowIso();
  }
  let projectEntry = summary.projects.find((p) => String(p.workspaceId) === String(project.workspaceId));
  if (!projectEntry) {
    projectEntry = {
      id: project.workspaceId,
      workspaceId: project.workspaceId,
      title: project.title || null,
      path: project.path || null,
      pathWithNamespace: project.pathWithNamespace || null,
      status: 'ok',
      reviewedBranches: [],
      failedBranches: [],
      pendingMrs: 0,
    };
    summary.projects.push(projectEntry);
  }
  return { summary, projectEntry };
}

function recomputeProjectStatus(entry) {
  const failed = entry.failedBranches?.length || 0;
  const reviewed = entry.reviewedBranches?.length || 0;
  if (failed && !reviewed) return 'failed';
  if (failed || (entry.pendingMrs || 0) > 0) return 'partial';
  return 'ok';
}

function finalizeRunSummary({ config, state, summary, logger }) {
  for (const p of summary.projects || []) p.status = recomputeProjectStatus(p);
  summary.finishedAt = nowIso();
  state.lastRunAt = summary.finishedAt;
  state.lastRunSummary = {
    runId: summary.runId,
    startedAt: summary.startedAt,
    finishedAt: summary.finishedAt,
    dryRun: false,
    projects: summary.projects.length,
    reviewedBranches: summary.reviews.length,
    mrs: summary.mrs.length,
    issues: summary.issues.length,
    pendingMrs: Object.keys(state.pendingMrs || {}).length,
    errors: summary.errors.length,
  };
  writeRunReport({ config, summary, logger });
}

export async function runPreview({ config, ctx, client, user, logger, projectFilters = [] } = {}) {
  const meta = config._meta;
  const validationErrors = validateConfig(config);
  if (validationErrors.length) throw new Error(`配置校验失败: ${validationErrors.join('; ')}`);
  const state = loadState(meta.stateFile);
  const gitlab = await resolveGitLabContext({ config, client, user, logger, required: false });
  const discovered = await discoverWorkspaceProjects({
    registry: ctxService(ctx, 'workspaceRegistry'),
    config, logger, projectFilters,
  });
  const eligible = eligibleProjects(discovered).filter((project) => isProjectReviewEnabled(state, project));
  const runId = `${compactTimestamp()}-${randomId(2)}`;
  const startedAt = nowIso();
  const summary = {
    runId, startedAt, finishedAt: null, dryRun: true,
    user: gitlab.user ? { id: gitlab.user.id, username: gitlab.user.username, name: gitlab.user.name || '' } : null,
    projects: [], reviews: [], mrs: [], issues: [], errors: [], pendingMrsRetried: [], baselineOnly: false,
  };
  if (!state.lastRunAt && !(Number(config.review.initialLookbackDays) > 0)) {
    logger.warn('尚无基线（state 无 lastRunAt），且 initialLookbackDays=0：dry-run 不修改状态，请先运行 baseline');
    summary.projects = eligible.map((p) => ({
      id: p.workspaceId, workspaceId: p.workspaceId, title: p.title, path: p.path,
      pathWithNamespace: p.pathWithNamespace || null, status: 'dry-run', reviewedBranches: [], failedBranches: [], pendingMrs: 0,
      plannedBranches: [],
    }));
    for (const p of eligible) printDryRunPlan({ project: p, plan: { branches: [] }, logger });
    summary.finishedAt = nowIso();
    return summary;
  }
  const cache = new Map();
  for (const rawProject of eligible) {
    let project = rawProject;
    const projSummary = {
      id: project.workspaceId, workspaceId: project.workspaceId, title: project.title, path: project.path,
      pathWithNamespace: project.pathWithNamespace || null, status: 'dry-run', reviewedBranches: [], failedBranches: [], pendingMrs: 0,
      plannedBranches: [],
    };
    summary.projects.push(projSummary);
    try {
      project = await resolveGitLabProject({ client: gitlab.client, project, cache, logger });
      const repoDir = project.repositoryRoot || project.path;
      const remote = project.remote || config.workspace.remote || 'origin';
      await fetchRemote(repoDir, { remote, timeoutMs: config.runtime.gitTimeoutMs, logger });
      const branches = await listRemoteBranches(repoDir, { remote });
      let defaultBranch = project.defaultBranch || null;
      try { defaultBranch = await getDefaultBranch(repoDir, { remote, branches, fallback: defaultBranch || 'main' }); } catch { /* keep fallback */ }
      const effectiveProject = { ...project, defaultBranch };
      const pstate = getProjectState(state, project.workspaceId);
      const plan = await planProject({
        repoDir, remote, project: effectiveProject, projectState: pstate, wasActive: pstate?.inScope === true,
        globalLastRunAt: state.lastRunAt, config, user: gitlab.user, bot: config.bot, logger,
      });
      printDryRunPlan({ project: effectiveProject, plan, logger });
      projSummary.plannedBranches = plan.branches.map((b) => ({
        branch: b.branch,
        headSha: b.headSha,
        baseSha: b.baseSha,
        commits: b.commits.map((c) => ({ sha: c.sha, shortSha: c.shortSha, subject: c.subject })),
      }));
      projSummary.reviewedBranches = plan.branches.map((b) => b.branch);
    } catch (err) {
      projSummary.status = 'failed';
      projSummary.error = err.message;
      summary.errors.push({ project: project.pathWithNamespace || project.title, workspaceId: project.workspaceId, stage: 'preview', error: err.message });
      logger.error(`预览失败 ${project.title || project.path}: ${err.message}`);
    }
  }
  summary.finishedAt = nowIso();
  return summary;
}

function buildPreparedResult({ config, state, meta, activeReview, logger, resumed = false }) {
  const project = {
    workspaceId: activeReview.workspaceId,
    id: activeReview.workspaceId,
    title: activeReview.projectTitle,
    path: activeReview.path,
    pathWithNamespace: activeReview.pathWithNamespace,
    gitlabProjectId: activeReview.gitlabProjectId ?? null,
    projectId: activeReview.projectId ?? null,
    defaultBranch: activeReview.defaultBranch || null,
    remoteUrl: activeReview.remoteUrl || null,
    sshUrl: activeReview.sshUrl || null,
  };
  const repoDir = activeReview.repoDir || activeReview.path;
  const commits = Array.isArray(activeReview.commits) ? activeReview.commits : [];
  return (async () => {
    const diff = await buildBranchDiff({ repoDir, commits, config, logger });
    const prompt = buildReviewPrompt({
      project,
      branch: activeReview.branch,
      baseSha: activeReview.baseSha,
      headSha: activeReview.headSha,
      commits,
      diff,
      worktree: activeReview.worktreePath,
      runId: activeReview.runId,
      extraInstructions: config.review.extraInstructions,
      maxDiffBytes: config.review.maxDiffBytes,
      bot: config.bot,
    });
    if (resumed) {
      activeReview.updatedAt = nowIso();
      state.activeReviews[activeReview.runId] = activeReview;
      saveState(meta.stateFile, state);
    }
    return {
      ok: true,
      action: 'prepare',
      done: false,
      runId: activeReview.runId,
      project: publicProject(project),
      branch: activeReview.branch,
      baseSha: activeReview.baseSha,
      headSha: activeReview.headSha,
      commits: commits.map(publicCommit),
      worktree: {
        path: activeReview.worktreePath,
        branch: activeReview.worktreeBranch,
        repositoryRoot: repoDir,
      },
      reportTool: { action: 'finish', runId: activeReview.runId },
      diff,
      prompt,
      resumed,
    };
  })();
}

export async function prepareReview({ config, ctx, logger, projectFilters = [], runId = null, source = 'schedule' } = {}) {
  const action = 'prepare';
  const validation = validateConfig(config);
  if (validation.length) {
    return { ok: false, action, error: { code: 'invalid-config', message: `配置校验失败: ${validation.join('; ')}` } };
  }
  const meta = config._meta;
  const state = loadState(meta.stateFile);
  const requestedRunId = typeof runId === 'string' ? runId.trim() : '';
  if (requestedRunId && !isValidRunId(requestedRunId)) {
    return { ok: false, action, error: { code: 'bad-request', message: 'invalid runId: use 1-80 chars of [A-Za-z0-9._-]' } };
  }
  const filters = Array.isArray(projectFilters) ? projectFilters.filter(Boolean) : [];
  const discovered = await discoverWorkspaceProjects({
    registry: ctxService(ctx, 'workspaceRegistry'),
    config, logger, projectFilters: filters,
  });
  if (filters.length > 0 && discovered.length === 0) {
    return { ok: false, action, error: { code: 'not-found', message: `unknown workspace project: ${filters.join(', ')}` } };
  }
  const eligible = eligibleProjects(discovered);
  if (eligible.length === 0) {
    const skipped = discovered[0];
    return { ok: false, action, error: { code: 'not-eligible', message: `project is skipped: ${skipped?.skipReason || 'ineligible'}${skipped?.skipDetail ? ` (${skipped.skipDetail})` : ''}` } };
  }
  const enabled = eligible.filter((p) => isProjectReviewEnabled(state, p));
  if (enabled.length === 0) {
    return { ok: false, action, error: { code: 'review-disabled', message: `project review is disabled: ${filters.join(', ') || eligible[0].workspaceId}` } };
  }
  const project = enabled[0];
  adoptLegacyProjectState(state, project);
  const key = String(project.workspaceId);
  const pstate = getProjectState(state, key);

  const activeSame = requestedRunId ? state.activeReviews?.[requestedRunId] : null;
  if (activeSame) {
    if (String(activeSame.workspaceId) !== key) {
      return { ok: false, action, error: { code: 'conflict', message: `runId ${requestedRunId} belongs to another project` } };
    }
    return buildPreparedResult({ config, state, meta, activeReview: activeSame, logger, resumed: true });
  }

  const blocking = [];
  for (const entry of Object.values(state.activeReviews || {})) {
    if (String(entry.workspaceId) !== key) {
      if (isActiveReviewStale(entry, config)) {
        await cleanupActiveReview({ config, state, entry, logger });
        const owner = getProjectState(state, String(entry.workspaceId));
        if (owner) owner.lastError = `已清理超时审查 ${entry.runId} (${entry.branch})`;
        saveState(meta.stateFile, state);
      }
      continue;
    }
    if (isActiveReviewStale(entry, config)) {
      await cleanupActiveReview({ config, state, entry, logger });
      upsertProjectState(state, key, { lastError: `已清理超时审查 ${entry.runId} (${entry.branch})` });
      saveState(meta.stateFile, state);
    } else {
      blocking.push(entry);
    }
  }
  if (blocking.length > 0) {
    const active = blocking[0];
    return {
      ok: false, action,
      error: { code: 'busy', message: `项目已有进行中的审查: ${active.branch} (runId ${active.runId})` },
    };
  }

  const maxParallel = Number(config.runtime?.maxParallel) || 0;
  if (maxParallel > 0) {
    const activeCount = Object.keys(state.activeReviews || {}).length;
    if (activeCount >= maxParallel) {
      return {
        ok: false, action,
        error: { code: 'busy', message: `已达到并发审查上限 runtime.maxParallel=${maxParallel}，请稍后重试` },
      };
    }
  }

  if (!state.lastRunAt && !(Number(config.review.initialLookbackDays) > 0)) {
    const baselineResult = await runBaseline({ config, ctx, client: null, user: null, logger, projectFilters: [key] });
    const runIdFinal = requestedRunId || `${compactTimestamp()}-${randomId(2)}`;
    return {
      ok: true, action, done: true, baselineOnly: true, runId: runIdFinal,
      project: publicProject(project), branches: [],
      baseline: {
        projects: baselineResult.projects.length,
        branches: baselineResult.projects.reduce((n, p) => n + (p.branches || 0), 0),
        errors: baselineResult.errors,
      },
      errors: baselineResult.errors,
      message: '尚无基线记录且 initialLookbackDays=0：已建立基线，不审查历史提交',
    };
  }

  let gitlab;
  try {
    gitlab = await resolveGitLabContext({ config, logger, required: true });
  } catch (err) {
    return { ok: false, action, error: { code: 'gitlab', message: err.message || String(err) } };
  }

  const runIdFinal = requestedRunId || `${compactTimestamp()}-${randomId(2)}`;
  const { summary: runSummary, projectEntry } = ensureRunReport({
    config, runId: runIdFinal, project, user: gitlab.user, startedAt: nowIso(), logger,
  });

  const retrySummary = { errors: [], mrs: [], pendingMrsRetried: [] };
  await retryPendingMrs({ client: gitlab.client, state, config, logger, summary: retrySummary, workspaceIdFilter: key });
  if (retrySummary.mrs.length) runSummary.mrs.push(...retrySummary.mrs);
  if (retrySummary.errors.length) runSummary.errors.push(...retrySummary.errors);
  if (retrySummary.pendingMrsRetried.length) runSummary.pendingMrsRetried.push(...retrySummary.pendingMrsRetried);

  let effectiveProject = project;
  try {
    effectiveProject = await resolveGitLabProject({ client: gitlab.client, project, cache: new Map(), logger });
  } catch (err) {
    logger?.warn?.(`项目 ${project.title} GitLab 信息解析失败: ${err.message}`);
  }
  const repoDir = effectiveProject.repositoryRoot || effectiveProject.path;
  const remote = effectiveProject.remote || config.workspace.remote || 'origin';
  const now = nowIso();
  const failPrepare = async (stage, err) => {
    const message = err?.message || String(err);
    logger?.error?.(`准备审查失败 ${effectiveProject.title || effectiveProject.path}: ${message}`);
    runSummary.errors.push({ project: effectiveProject.pathWithNamespace || effectiveProject.title, workspaceId: key, stage, error: message });
    projectEntry.status = 'failed';
    upsertProjectState(state, key, {
      title: effectiveProject.title,
      path: effectiveProject.path,
      pathWithNamespace: effectiveProject.pathWithNamespace || null,
      gitlabProjectId: effectiveProject.gitlabProjectId || null,
      lastError: `准备审查失败(${stage}): ${message}`,
      inScope: true,
      lastScannedAt: now,
      lastReviewStatus: 'failed',
      lastReviewRunId: runIdFinal,
      lastReviewError: message,
      lastReviewFinishedAt: now,
    });
    finalizeRunSummary({ config, state, summary: runSummary, logger });
    saveState(meta.stateFile, state);
    return { ok: false, action, runId: runIdFinal, error: { code: 'prepare-failed', stage, message } };
  };
  try {
    await fetchRemote(repoDir, { remote, timeoutMs: config.runtime.gitTimeoutMs, logger });
  } catch (err) {
    return failPrepare('fetch', err);
  }
  let branches;
  try {
    branches = await listRemoteBranches(repoDir, { remote });
  } catch (err) {
    return failPrepare('branches', err);
  }
  let defaultBranch = effectiveProject.defaultBranch || null;
  try {
    defaultBranch = await getDefaultBranch(repoDir, { remote, branches, fallback: defaultBranch || 'main' });
  } catch { /* keep fallback */ }
  effectiveProject = { ...effectiveProject, defaultBranch };
  let plan;
  try {
    plan = await planProject({
      repoDir, remote, project: effectiveProject, projectState: pstate, wasActive: pstate?.inScope === true,
      globalLastRunAt: state.lastRunAt, config, user: gitlab.user, bot: config.bot, logger,
    });
  } catch (err) {
    return failPrepare('plan', err);
  }

  const failedSet = new Set(projectEntry.failedBranches || []);
  const pendingBranches = plan.branches.filter((b) => !failedSet.has(b.branch));
  if (pendingBranches.length === 0) {
    const prevSeen = pstate?.seenRefs || {};
    const newSeenRefs = {};
    for (const b of branches) {
      if (failedSet.has(b.name)) {
        if (prevSeen[b.name]) newSeenRefs[b.name] = prevSeen[b.name];
      } else {
        newSeenRefs[b.name] = b.sha;
      }
    }
    const projectError = failedSet.size > 0 ? `部分分支失败: ${[...failedSet].join(', ')}` : null;
    upsertProjectState(state, key, {
      title: effectiveProject.title,
      path: effectiveProject.path,
      pathWithNamespace: effectiveProject.pathWithNamespace || null,
      gitlabProjectId: effectiveProject.gitlabProjectId || null,
      defaultBranch,
      seenRefs: newSeenRefs,
      lastScannedAt: now,
      inScope: true,
      lastError: projectError,
      lastReviewRunId: runIdFinal,
      lastReviewFinishedAt: now,
    });
    finalizeRunSummary({ config, state, summary: runSummary, logger });
    saveState(meta.stateFile, state);
    logger?.info?.(`项目 ${effectiveProject.title || effectiveProject.path}: 无待审查的新提交`);
    return {
      ok: true, action, done: true, runId: runIdFinal,
      project: publicProject(effectiveProject),
      branches: [],
      reviews: runSummary.reviews.length,
      mrs: runSummary.mrs.length,
      issues: runSummary.issues.length,
      errors: runSummary.errors,
      reportPath: runReportFile(config, runIdFinal),
      message: '没有待审查的新提交',
    };
  }

  const branchPlan = pendingBranches[0];
  const { branch, headSha, baseSha, commits } = branchPlan;
  logger?.info?.(`分支 ${branch}: 审查 ${commits.length} 个提交 (${commits.map((c) => c.shortSha).join(', ')})`);
  const diff = await buildBranchDiff({ repoDir, commits, config, logger });
  const worktreeBranch = `auto-review-${safeFileSlug(branch, 32)}-${compactTimestamp(new Date())}-${randomId(2)}`;
  const worktreePath = path.join(repoDir, '.agents', 'worktrees', worktreeBranch);
  try {
    await addWorktree({ repoDir, worktreePath, sha: headSha, branch: worktreeBranch, logger });
  } catch (err) {
    return failPrepare('worktree', err);
  }
  const activeReview = {
    runId: runIdFinal,
    workspaceId: key,
    projectTitle: effectiveProject.title || project.title,
    path: effectiveProject.path,
    pathWithNamespace: effectiveProject.pathWithNamespace || null,
    gitlabProjectId: effectiveProject.gitlabProjectId || null,
    projectId: effectiveProject.gitlabProjectId ?? effectiveProject.id ?? project.id ?? null,
    defaultBranch,
    remote,
    remoteUrl: effectiveProject.remoteUrl || null,
    sshUrl: effectiveProject.sshUrl || null,
    repoDir,
    branch,
    baseSha,
    headSha,
    commits: commits.map(publicCommit),
    worktreePath,
    worktreeBranch,
    startedAt: now,
    updatedAt: now,
    phase: 'prepared',
    source,
  };
  state.activeReviews = state.activeReviews && typeof state.activeReviews === 'object' ? state.activeReviews : {};
  state.activeReviews[runIdFinal] = activeReview;
  upsertProjectState(state, key, {
    title: effectiveProject.title,
    path: effectiveProject.path,
    pathWithNamespace: effectiveProject.pathWithNamespace || null,
    gitlabProjectId: effectiveProject.gitlabProjectId || null,
    defaultBranch,
    lastScannedAt: now,
    inScope: true,
    lastError: null,
  });
  runSummary.finishedAt = null;
  writeRunReport({ config, summary: runSummary, logger });
  saveState(meta.stateFile, state);
  return buildPreparedResult({ config, state, meta, activeReview, logger, resumed: false });
}

export async function reportReview({ config, runId, phase, message, logger } = {}) {
  const action = 'report';
  const meta = config._meta;
  const state = loadState(meta.stateFile);
  const id = typeof runId === 'string' ? runId.trim() : '';
  if (!isValidRunId(id)) return { ok: false, action, error: { code: 'bad-request', message: 'valid runId is required' } };
  const active = state.activeReviews?.[id];
  if (!active) return { ok: false, action, error: { code: 'not-found', message: `no active review for runId ${id}` } };
  const nextPhase = typeof phase === 'string' && phase.trim() ? phase.trim().slice(0, 80) : 'running';
  active.phase = nextPhase;
  active.updatedAt = nowIso();
  if (typeof message === 'string' && message.trim()) active.message = message.trim().slice(0, 1000);
  state.activeReviews[id] = active;
  saveState(meta.stateFile, state);
  logger?.debug?.(`审查 ${id} 阶段上报: ${nextPhase}`);
  return {
    ok: true, action, runId: id, workspaceId: active.workspaceId,
    branch: active.branch, phase: nextPhase, updatedAt: active.updatedAt,
  };
}

export async function finishReview({ config, ctx, logger, runId, report } = {}) {
  const action = 'finish';
  const validation = validateConfig(config);
  if (validation.length) {
    return { ok: false, action, error: { code: 'invalid-config', message: `配置校验失败: ${validation.join('; ')}` } };
  }
  const meta = config._meta;
  const state = loadState(meta.stateFile);
  const id = typeof runId === 'string' ? runId.trim() : '';
  if (!isValidRunId(id)) return { ok: false, action, error: { code: 'bad-request', message: 'valid runId is required' } };
  const active = state.activeReviews?.[id];
  if (!active) return { ok: false, action, error: { code: 'not-found', message: `no active review for runId ${id}` } };
  let normalized;
  try {
    normalized = normalizeReviewReport(report);
  } catch (err) {
    return { ok: false, action, runId: id, branch: active.branch, error: { code: 'invalid-report', message: err.message || String(err) } };
  }
  let gitlab;
  try {
    gitlab = await resolveGitLabContext({ config, logger, required: true });
  } catch (err) {
    return { ok: false, action, runId: id, branch: active.branch, error: { code: 'gitlab', message: err.message || String(err) } };
  }
  const key = String(active.workspaceId);
  const { summary: runSummary, projectEntry } = ensureRunReport({
    config, runId: id, project: {
      workspaceId: key, title: active.projectTitle, path: active.path, pathWithNamespace: active.pathWithNamespace,
    }, user: gitlab.user, startedAt: active.startedAt, logger,
  });
  const reportDir = String(config.review.reportDir || '.auto-review').replace(/^\.\//, '').replace(/\/+$/, '');
  const ignorePaths = [...new Set([reportDir, '.auto-review'].filter(Boolean))];
  const repoDir = active.repoDir || active.path;
  const project = {
    workspaceId: key, id: key,
    title: active.projectTitle,
    path: active.path,
    pathWithNamespace: active.pathWithNamespace,
    gitlabProjectId: active.gitlabProjectId ?? null,
    defaultBranch: active.defaultBranch || null,
    remoteUrl: active.remoteUrl || null,
    sshUrl: active.sshUrl || null,
  };
  const now = nowIso();
  let outcome = null;
  let cleanup = true;
  try {
    const changedFiles = await listWorkingChanges(active.worktreePath, ignorePaths);
    const durationMs = Math.max(0, Date.now() - (Date.parse(active.startedAt) || Date.now()));
    const findingCount = Array.isArray(normalized.findings) ? normalized.findings.length : 0;
    let lastError = null;
    let mrPending = false;
    let pendingMrsAdded = 0;

    if (changedFiles.length > 0) {
      const commitMessage = buildCommitMessage({
        project, branch: active.branch, headSha: active.headSha, commits: active.commits || [],
        report: normalized, runId: id, bot: config.bot,
      });
      const commitSha = await commitAll({
        worktree: active.worktreePath, message: commitMessage,
        authorName: config.bot.name, authorEmail: config.bot.email, excludePaths: ignorePaths,
      });
      if (!commitSha) throw new Error('审查会话修改了工作区，但没有可提交的改动');
      const sourceBranch = buildSourceBranch({
        prefix: config.output.branchPrefix, branch: active.branch, date: new Date(), random: randomId(2),
      });
      const pushUrl = active.sshUrl || active.remoteUrl || project.sshUrl || project.remoteUrl;
      if (!pushUrl) throw new Error('项目没有可用于推送的 Git remote');
      logger?.info?.(`提交修复 ${shortSha(commitSha)}，推送分支 ${sourceBranch}`);
      await pushCommit({ worktree: active.worktreePath, remoteUrl: pushUrl, sourceBranch, timeoutMs: config.runtime.gitTimeoutMs });
      const payload = buildMrPayload({
        project, branch: active.branch, sourceBranch, baseSha: active.baseSha, headSha: active.headSha,
        commits: active.commits || [], review: normalized, changedFiles, config, user: gitlab.user,
      });
      const reviewEntry = {
        project: active.pathWithNamespace || active.projectTitle,
        workspaceId: key,
        title: active.projectTitle,
        path: active.path,
        branch: active.branch,
        headSha: active.headSha,
        baseSha: active.baseSha,
        reviewSessionId: active.sessionId || null,
        verdict: normalized.verdict,
        summary: normalized.summary || '',
        findings: normalized.findings || [],
        findingCount,
        changedFiles,
        commitSha,
        sourceBranch,
        targetBranch: payload.target_branch,
        durationMs,
      };
      const mrProjectId = active.gitlabProjectId ?? active.projectId;
      try {
        if (!gitlab.client) throw new Error('未建立 GitLab 客户端');
        const mr = await gitlab.client.createMergeRequest(mrProjectId, payload);
        logger?.info?.(`已创建 MR !${mr.iid}: ${mr.web_url || ''} -> ${payload.target_branch}（指派给 ${gitlab.user?.username || ''}）`);
        reviewEntry.mr = { iid: mr.iid, web_url: mr.web_url, title: payload.title };
        runSummary.mrs.push({
          project: active.pathWithNamespace || active.projectTitle, branch: active.branch, sourceBranch,
          targetBranch: payload.target_branch, iid: mr.iid, web_url: mr.web_url, title: payload.title,
        });
      } catch (mrErr) {
        logger?.error?.(`MR 创建失败，已保存待下次重试: ${mrErr.message}`);
        setPendingMr(state, key, {
          workspaceId: key,
          projectId: mrProjectId,
          gitlabProjectId: active.gitlabProjectId || null,
          projectTitle: active.projectTitle,
          path: active.path,
          pathWithNamespace: active.pathWithNamespace || null,
          branch: active.branch,
          sourceBranch,
          targetBranch: payload.target_branch,
          title: payload.title,
          description: payload.description,
          createdAt: nowIso(),
          payload,
        });
        reviewEntry.mrPending = true;
        lastError = `MR 创建失败: ${mrErr.message}`;
        mrPending = true;
        pendingMrsAdded += 1;
        runSummary.errors.push({ project: active.pathWithNamespace || active.projectTitle, workspaceId: key, branch: active.branch, stage: 'mr', error: mrErr.message });
      }
      runSummary.reviews.push(reviewEntry);
      projectEntry.reviewedBranches = [...new Set([...(projectEntry.reviewedBranches || []), active.branch])];
      if (pendingMrsAdded) projectEntry.pendingMrs = (projectEntry.pendingMrs || 0) + pendingMrsAdded;
      if (lastError) projectEntry.error = lastError;
    } else if (findingCount > 0 && normalized.verdict !== 'no_changes' && config.output.createIssueWhenNoFix) {
      const issuePayload = buildIssuePayload({
        project, branch: active.branch, headSha: active.headSha, commits: active.commits || [],
        review: normalized, config, user: gitlab.user,
      });
      if (!gitlab.client) throw new Error('未建立 GitLab 客户端');
      const issueProjectId = active.gitlabProjectId ?? active.projectId;
      const issue = await gitlab.client.createIssue(issueProjectId, issuePayload);
      logger?.info?.(`审查发现 ${findingCount} 项问题未自动修复，已创建 issue #${issue.iid}: ${issue.web_url || ''}`);
      runSummary.issues.push({ project: active.pathWithNamespace || active.projectTitle, branch: active.branch, iid: issue.iid, web_url: issue.web_url, title: issuePayload.title });
      runSummary.reviews.push({
        project: active.pathWithNamespace || active.projectTitle,
        workspaceId: key, title: active.projectTitle, path: active.path,
        branch: active.branch, headSha: active.headSha, baseSha: active.baseSha,
        reviewSessionId: active.sessionId || null,
        verdict: normalized.verdict, summary: normalized.summary || '',
        findings: normalized.findings || [], findingCount, durationMs,
        issue: { iid: issue.iid, web_url: issue.web_url },
      });
      projectEntry.reviewedBranches = [...new Set([...(projectEntry.reviewedBranches || []), active.branch])];
    } else {
      logger?.info?.(`无需修改 ${active.branch}（verdict=${normalized.verdict}, findings=${findingCount}）`);
      runSummary.reviews.push({
        project: active.pathWithNamespace || active.projectTitle,
        workspaceId: key, title: active.projectTitle, path: active.path,
        branch: active.branch, headSha: active.headSha, baseSha: active.baseSha,
        reviewSessionId: active.sessionId || null,
        verdict: normalized.verdict, summary: normalized.summary || '',
        findings: normalized.findings || [], findingCount, durationMs,
      });
      projectEntry.reviewedBranches = [...new Set([...(projectEntry.reviewedBranches || []), active.branch])];
    }

    const ps = getProjectState(state, key) || {};
    const seenRefs = { ...(ps.seenRefs || {}), [active.branch]: active.headSha };
    upsertProjectState(state, key, {
      title: active.projectTitle,
      path: active.path,
      pathWithNamespace: active.pathWithNamespace || null,
      gitlabProjectId: active.gitlabProjectId || null,
      defaultBranch: active.defaultBranch || ps.defaultBranch || null,
      seenRefs,
      lastScannedAt: now,
      inScope: true,
      lastReviewedAt: now,
      lastError,
      lastReviewStatus: mrPending ? 'partial' : 'ok',
      lastReviewRunId: id,
      lastReviewVerdict: normalized.verdict,
      lastReviewError: lastError,
      lastReviewFinishedAt: now,
    });
    markCommitsReviewed(state, key, (active.commits || []).map((c) => c.sha));
    outcome = {
      ok: true, action, runId: id, branch: active.branch,
      verdict: normalized.verdict, summary: normalized.summary,
      findings: normalized.findings, changedFiles,
      commitSha: runSummary.reviews[runSummary.reviews.length - 1]?.commitSha || null,
      sourceBranch: runSummary.reviews[runSummary.reviews.length - 1]?.sourceBranch || null,
      mr: runSummary.reviews[runSummary.reviews.length - 1]?.mr || null,
      issue: runSummary.reviews[runSummary.reviews.length - 1]?.issue || null,
      mrPending,
      reportPath: runReportFile(config, id),
    };
    logger?.info?.(`审查完成 ${active.branch}: verdict=${normalized.verdict}, findings=${findingCount}, 耗时=${Math.round(durationMs / 1000)}s`);
  } catch (err) {
    const message = err?.message || String(err);
    logger?.error?.(`分支 ${active.branch} 审查收尾失败: ${message}`);
    projectEntry.failedBranches = [...new Set([...(projectEntry.failedBranches || []), active.branch])];
    projectEntry.status = 'failed';
    runSummary.errors.push({ project: active.pathWithNamespace || active.projectTitle, workspaceId: key, branch: active.branch, stage: 'finish', error: message });
    upsertProjectState(state, key, {
      title: active.projectTitle,
      path: active.path,
      pathWithNamespace: active.pathWithNamespace || null,
      gitlabProjectId: active.gitlabProjectId || null,
      defaultBranch: active.defaultBranch || null,
      inScope: true,
      lastScannedAt: now,
      lastError: `分支 ${active.branch} 审查失败: ${message}`,
      lastReviewStatus: 'failed',
      lastReviewRunId: id,
      lastReviewError: message,
      lastReviewFinishedAt: now,
    });
    outcome = { ok: false, action, runId: id, branch: active.branch, error: { code: 'finish-failed', message } };
  } finally {
    if (cleanup) {
      await removeWorktreeAndBranch(active, logger);
      if (state.activeReviews) delete state.activeReviews[id];
      runSummary.finishedAt = null;
      finalizeRunSummary({ config, state, summary: runSummary, logger });
      saveState(meta.stateFile, state);
    }
  }
  return outcome;
}

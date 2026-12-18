import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { ensureDir, nowIso, compactTimestamp, randomId, safeFileSlug, shortSha, writeJsonAtomic } from './util.js';
import { createGitLabClient } from './gitlab.js';
import { discoverWorkspaceProjects, eligibleProjects, resolveGitLabProject } from './workspace-projects.js';
import {
  loadState, saveState, getProjectState, upsertProjectState, markCommitsReviewed, setPendingMr,
} from './state.js';
import {
  fetchRemote, listRemoteBranches, getDefaultBranch, showCommit, listWorkingChanges, commitAll, pushCommit,
} from './git.js';
import { planProject } from './scanner.js';
import { buildReviewPrompt, parseReviewReport } from './reviewer.js';
import {
  openReviewSession, prepareReviewWorktree, cleanupReviewWorktree, runReviewTurn,
} from './review-session.js';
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
  const projects = eligibleProjects(discovered);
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
      const prev = getProjectState(state, project.workspaceId);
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

async function retryPendingMrs({ client, state, config, logger, summary }) {
  const meta = config._meta;
  for (const [key, pending] of Object.entries(state.pendingMrs || {})) {
    if (!pending || !pending.sourceBranch) {
      delete state.pendingMrs[key];
      continue;
    }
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

async function processProject({ project, state, wasActive, options, config, client, user, logger, summary, runId, ctx }) {
  const meta = config._meta;
  const key = project.workspaceId;
  const pstate = getProjectState(state, key);
  const projSummary = {
    id: key,
    workspaceId: key,
    title: project.title,
    path: project.path,
    pathWithNamespace: project.pathWithNamespace || null,
    status: 'ok',
    reviewedBranches: [],
    failedBranches: [],
    pendingMrs: 0,
  };
  summary.projects.push(projSummary);

  if (project.archived && config.workspace.includeArchived === false) {
    projSummary.status = 'skipped';
    projSummary.error = 'GitLab 项目已归档';
    logger.info(`跳过归档项目 ${project.title || project.path}`);
    if (!options.dryRun) {
      upsertProjectState(state, key, {
        title: project.title, path: project.path, pathWithNamespace: project.pathWithNamespace || null,
        gitlabProjectId: project.gitlabProjectId || null, lastError: 'GitLab 项目已归档', inScope: false,
      });
      saveState(meta.stateFile, state);
    }
    return;
  }

  const repoDir = project.repositoryRoot || project.path;
  const remote = project.remote || config.workspace.remote || 'origin';
  try {
    await fetchRemote(repoDir, { remote, timeoutMs: config.runtime.gitTimeoutMs, logger });
  } catch (err) {
    projSummary.status = 'failed';
    projSummary.error = err.message;
    summary.errors.push({ project: project.pathWithNamespace || project.title, workspaceId: key, stage: 'fetch', error: err.message });
    logger.error(`仓库 fetch 失败 ${project.title || project.path}: ${err.message}`);
    if (!options.dryRun) {
      upsertProjectState(state, key, {
        title: project.title, path: project.path, pathWithNamespace: project.pathWithNamespace || null,
        gitlabProjectId: project.gitlabProjectId || null,
        lastError: `fetch 失败: ${err.message}`, inScope: true,
      });
      saveState(meta.stateFile, state);
    }
    return;
  }

  let branches;
  try {
    branches = await listRemoteBranches(repoDir, { remote });
  } catch (err) {
    projSummary.status = 'failed';
    projSummary.error = err.message;
    summary.errors.push({ project: project.pathWithNamespace || project.title, workspaceId: key, stage: 'branches', error: err.message });
    logger.error(`读取分支失败 ${project.title || project.path}: ${err.message}`);
    if (!options.dryRun) {
      upsertProjectState(state, key, {
        title: project.title, path: project.path, pathWithNamespace: project.pathWithNamespace || null,
        gitlabProjectId: project.gitlabProjectId || null,
        lastError: `读取分支失败: ${err.message}`, inScope: true,
      });
      saveState(meta.stateFile, state);
    }
    return;
  }

  let defaultBranch = project.defaultBranch || null;
  try {
    defaultBranch = await getDefaultBranch(repoDir, { remote, branches, fallback: defaultBranch || 'main' });
  } catch { /* keep fallback */ }
  const effectiveProject = { ...project, defaultBranch };

  let plan;
  try {
    plan = await planProject({
      repoDir, remote, project: effectiveProject, projectState: pstate, wasActive,
      globalLastRunAt: state.lastRunAt, config, user, bot: config.bot, logger,
    });
  } catch (err) {
    projSummary.status = 'failed';
    projSummary.error = err.message;
    summary.errors.push({ project: project.pathWithNamespace || project.title, workspaceId: key, stage: 'plan', error: err.message });
    logger.error(`生成审查计划失败 ${project.title || project.path}: ${err.message}`);
    if (!options.dryRun) {
      upsertProjectState(state, key, {
        title: project.title, path: project.path, pathWithNamespace: project.pathWithNamespace || null,
        gitlabProjectId: project.gitlabProjectId || null, defaultBranch,
        lastError: `生成审查计划失败: ${err.message}`, inScope: true,
      });
      saveState(meta.stateFile, state);
    }
    return;
  }

  if (options.dryRun) {
    printDryRunPlan({ project: effectiveProject, plan, logger });
    projSummary.status = 'dry-run';
    projSummary.plannedBranches = plan.branches.map((b) => ({
      branch: b.branch,
      headSha: b.headSha,
      baseSha: b.baseSha,
      commits: b.commits.map((c) => ({ sha: c.sha, shortSha: c.shortSha, subject: c.subject })),
    }));
    projSummary.reviewedBranches = plan.branches.map((b) => b.branch);
    return;
  }

  if (plan.branches.length === 0) {
    logger.info(`项目 ${project.title || project.path}: 无待审查的新提交`);
  } else {
    logger.info(`项目 ${project.title || project.path}: ${plan.branches.length} 个分支待审查（${plan.branches.map((b) => b.branch).join(', ')}）`);
  }

  const reportDir = String(config.review.reportDir || '.auto-review').replace(/^\.\//, '').replace(/\/+$/, '');
  const ignorePaths = [...new Set([reportDir, '.auto-review'].filter(Boolean))];
  const maxDiffBytes = Number(config.review.maxDiffBytes) || 120000;
  const reviewedShas = [];
  let lastError = null;
  let hadDone = false;
  let hadFailed = false;
  let reviewedAt = null;

  for (const branchPlan of plan.branches) {
    const { branch, headSha, baseSha, commits } = branchPlan;
    logger.info(`分支 ${branch}: 审查 ${commits.length} 个提交 (${commits.map((c) => c.shortSha).join(', ')})`);
    const started = Date.now();
    let worktree = null;
    let reviewSession = null;
    try {
      let diff = '';
      for (let i = 0; i < commits.length; i++) {
        if (diff.length >= maxDiffBytes * 1.2) {
          diff += `\n... [剩余 ${commits.length - i} 个提交的 diff 已省略，请在 worktree 中用 git show <sha> 查看]\n`;
          break;
        }
        try {
          diff += (await showCommit(repoDir, commits[i].sha)) + '\n';
        } catch (err) {
          logger.warn(`读取提交 diff 失败 ${commits[i].shortSha}: ${err.message}`);
          diff += `[无法读取提交 ${commits[i].sha} 的 diff: ${err.message}]\n`;
        }
      }
      if (diff.length > maxDiffBytes) {
        diff = `${diff.slice(0, maxDiffBytes)}\n... [diff 已截断，总长 ${diff.length} 字符；请在 worktree 中用 git show <sha> 查看完整 diff]`;
      }

      const sourceBranch = buildSourceBranch({ prefix: config.output.branchPrefix, branch, date: new Date(), random: randomId(2) });
      const worktreeName = `auto-review-${safeFileSlug(branch, 32)}-${compactTimestamp(new Date())}-${randomId(2)}`;
      reviewSession = await openReviewSession({
        ctx,
        project: effectiveProject,
        config,
        logger,
        title: `自动审查 · ${project.title || project.path} · ${branch}`,
      });
      worktree = await prepareReviewWorktree({
        ctx,
        agent: reviewSession.agent,
        project: effectiveProject,
        headSha,
        name: worktreeName,
        logger,
      });
      const reportDirPath = path.resolve(worktree.path, config.review.reportDir || '.auto-review');
      const reportPath = path.resolve(reportDirPath, config.review.reportFile || 'report.json');
      await fsp.mkdir(path.dirname(reportPath), { recursive: true });
      await fsp.rm(reportPath, { force: true });

      const prompt = buildReviewPrompt({
        project: effectiveProject,
        branch,
        baseSha,
        headSha,
        commits,
        diff,
        worktree: worktree.path,
        reportPath,
        extraInstructions: config.review.extraInstructions,
        maxDiffBytes: config.review.maxDiffBytes,
        bot: config.bot,
      });
      const turn = await runReviewTurn({
        ctx,
        agent: reviewSession.agent,
        prompt,
        timeoutMs: config.review.timeoutMs,
        logger,
      });
      if (!turn.ok) throw new Error(turn.error || '审查会话执行失败');
      const durationMs = turn.durationMs ?? (Date.now() - started);

      let reportText = null;
      try { reportText = await fsp.readFile(reportPath, 'utf8'); } catch { reportText = null; }
      if (reportText === null) throw new Error(`Review report not found at ${reportPath}`);
      let report;
      try { report = parseReviewReport(reportText); } catch (err) { throw new Error(err.message); }

      const findingCount = Array.isArray(report.findings) ? report.findings.length : 0;
      logger.info(`审查完成 ${branch}: verdict=${report.verdict}, findings=${findingCount}, session=${reviewSession.sessionId}, 耗时=${Math.round(durationMs / 1000)}s`);
      const changedFiles = await listWorkingChanges(worktree.path, ignorePaths);
      if (changedFiles.length > 0) {
        const commitMessage = buildCommitMessage({ project: effectiveProject, branch, headSha, commits, report, runId, bot: config.bot });
        const commitSha = await commitAll({
          worktree: worktree.path, message: commitMessage, authorName: config.bot.name, authorEmail: config.bot.email, excludePaths: ignorePaths,
        });
        if (!commitSha) throw new Error('审查会话修改了工作区，但没有可提交的改动');
        const pushUrl = project.sshUrl || project.remoteUrl;
        if (!pushUrl) throw new Error('项目没有可用于推送的 Git remote');
        logger.info(`提交修复 ${shortSha(commitSha)}，推送分支 ${sourceBranch}`);
        await pushCommit({ worktree: worktree.path, remoteUrl: pushUrl, sourceBranch, timeoutMs: config.runtime.gitTimeoutMs });
        const payload = buildMrPayload({
          project: effectiveProject, branch, sourceBranch, baseSha, headSha, commits,
          review: report, changedFiles, config, user,
        });
        const reviewEntry = {
          project: project.pathWithNamespace || project.title,
          workspaceId: key,
          title: project.title,
          path: project.path,
          branch, headSha, baseSha,
          reviewSessionId: reviewSession.sessionId,
          verdict: report.verdict, summary: report.summary || '',
          findings: report.findings || [], findingCount,
          changedFiles, commitSha, sourceBranch, targetBranch: payload.target_branch,
          durationMs,
        };
        const mrProjectId = project.gitlabProjectId ?? project.id;
        try {
          if (!client) throw new Error('未建立 GitLab 客户端');
          const mr = await client.createMergeRequest(mrProjectId, payload);
          logger.info(`已创建 MR !${mr.iid}: ${mr.web_url || ''} -> ${payload.target_branch}（指派给 ${user?.username || ''}）`);
          reviewEntry.mr = { iid: mr.iid, web_url: mr.web_url, title: payload.title };
          summary.mrs.push({
            project: project.pathWithNamespace || project.title, branch, sourceBranch,
            targetBranch: payload.target_branch, iid: mr.iid, web_url: mr.web_url, title: payload.title,
          });
        } catch (mrErr) {
          logger.error(`MR 创建失败，已保存待下次重试: ${mrErr.message}`);
          setPendingMr(state, key, {
            workspaceId: key,
            projectId: mrProjectId,
            gitlabProjectId: project.gitlabProjectId || null,
            projectTitle: project.title,
            path: project.path,
            pathWithNamespace: project.pathWithNamespace || null,
            branch,
            sourceBranch,
            targetBranch: payload.target_branch,
            title: payload.title,
            description: payload.description,
            createdAt: nowIso(),
            payload,
          });
          reviewEntry.mrPending = true;
          lastError = `MR 创建失败: ${mrErr.message}`;
          projSummary.pendingMrs += 1;
          summary.errors.push({ project: project.pathWithNamespace || project.title, workspaceId: key, branch, stage: 'mr', error: mrErr.message });
        }
        summary.reviews.push(reviewEntry);
        reviewedShas.push(...commits.map((c) => c.sha));
        projSummary.reviewedBranches.push(branch);
        hadDone = true;
        reviewedAt = nowIso();
      } else if (findingCount > 0 && report.verdict !== 'no_changes' && config.output.createIssueWhenNoFix) {
        const issuePayload = buildIssuePayload({
          project: effectiveProject, branch, headSha, commits, review: report, config, user,
        });
        if (!client) throw new Error('未建立 GitLab 客户端');
        const issue = await client.createIssue(project.gitlabProjectId ?? project.id, issuePayload);
        logger.info(`审查发现 ${findingCount} 项问题未自动修复，已创建 issue #${issue.iid}: ${issue.web_url || ''}`);
        summary.issues.push({ project: project.pathWithNamespace || project.title, branch, iid: issue.iid, web_url: issue.web_url, title: issuePayload.title });
        summary.reviews.push({
          project: project.pathWithNamespace || project.title,
          workspaceId: key, title: project.title, path: project.path,
          branch, headSha, baseSha, reviewSessionId: reviewSession.sessionId,
          verdict: report.verdict, summary: report.summary || '', findings: report.findings || [], findingCount,
          durationMs, issue: { iid: issue.iid, web_url: issue.web_url },
        });
        reviewedShas.push(...commits.map((c) => c.sha));
        projSummary.reviewedBranches.push(branch);
        hadDone = true;
        reviewedAt = nowIso();
      } else {
        logger.info(`无需修改 ${branch}（verdict=${report.verdict}, findings=${findingCount}）`);
        summary.reviews.push({
          project: project.pathWithNamespace || project.title,
          workspaceId: key, title: project.title, path: project.path,
          branch, headSha, baseSha, reviewSessionId: reviewSession.sessionId,
          verdict: report.verdict, summary: report.summary || '', findings: report.findings || [], findingCount, durationMs,
        });
        reviewedShas.push(...commits.map((c) => c.sha));
        projSummary.reviewedBranches.push(branch);
        hadDone = true;
        reviewedAt = nowIso();
      }
    } catch (err) {
      hadFailed = true;
      logger.error(`分支 ${branch} 审查失败: ${err.message}`);
      projSummary.failedBranches.push(branch);
      summary.errors.push({ project: project.pathWithNamespace || project.title, workspaceId: key, branch, stage: 'review', error: err.message });
      lastError = `分支 ${branch} 审查失败: ${err.message}`;
    } finally {
      try {
        await cleanupReviewWorktree({
          ctx,
          agent: reviewSession?.agent,
          project: effectiveProject,
          worktree,
          logger,
        });
      } catch (err) {
        logger.warn(`清理审查 worktree 失败: ${err.message}`);
      }
      if (reviewSession) {
        try { await reviewSession.close(); } catch { /* ignore */ }
      }
    }
  }

  if (reviewedShas.length) markCommitsReviewed(state, key, reviewedShas);
  const failedBranches = new Set(projSummary.failedBranches);
  const prevSeen = pstate?.seenRefs || {};
  const newSeenRefs = {};
  for (const b of branches) {
    if (failedBranches.has(b.name)) {
      if (prevSeen[b.name]) newSeenRefs[b.name] = prevSeen[b.name];
    } else {
      newSeenRefs[b.name] = b.sha;
    }
  }
  if (projSummary.pendingMrs > 0) {
    // branches with a pending MR still advance seenRefs; the pending payload retries MR creation next time
  }
  if (hadFailed && !hadDone) projSummary.status = 'failed';
  else if (hadFailed || projSummary.pendingMrs > 0) projSummary.status = 'partial';
  else projSummary.status = 'ok';
  const patch = {
    title: project.title,
    path: project.path,
    pathWithNamespace: project.pathWithNamespace || null,
    gitlabProjectId: project.gitlabProjectId || null,
    defaultBranch,
    seenRefs: newSeenRefs,
    lastScannedAt: nowIso(),
    inScope: true,
    lastError: lastError || null,
  };
  if (reviewedAt) patch.lastReviewedAt = reviewedAt;
  upsertProjectState(state, key, patch);
  saveState(meta.stateFile, state);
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

async function writeRunArtifacts({ config, summary, logger }) {
  const meta = config._meta;
  try {
    const dir = path.join(meta.runsDir, summary.runId);
    await ensureDir(dir);
    writeJsonAtomic(path.join(dir, 'report.json'), summary);
    fs.writeFileSync(path.join(dir, 'summary.md'), buildRunSummaryMarkdown(summary));
    const keep = Math.max(1, Number(config.runtime.runLogKeep) || 60);
    const dirs = fs.readdirSync(meta.runsDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
    for (const name of dirs.slice(0, Math.max(0, dirs.length - keep))) fs.rmSync(path.join(meta.runsDir, name), { recursive: true, force: true });
    if (fs.existsSync(config.runtime.logDir)) {
      const logs = fs.readdirSync(config.runtime.logDir).filter((f) => /^run-.*\.log$/.test(f)).sort();
      for (const f of logs.slice(0, Math.max(0, logs.length - keep))) fs.rmSync(path.join(config.runtime.logDir, f), { force: true });
    }
  } catch (err) {
    logger.warn(`写入运行报告失败: ${err.message}`);
  }
}

export async function runMain({ config, ctx, client, user, logger, options = {} } = {}) {
  const meta = config._meta;
  const validationErrors = validateConfig(config);
  if (validationErrors.length) throw new Error(`配置校验失败: ${validationErrors.join('; ')}`);
  const state = loadState(meta.stateFile);
  const gitlab = await resolveGitLabContext({ config, client, user, logger, required: options.dryRun !== true });
  const runStartedAt = nowIso();
  const runId = `${compactTimestamp()}-${randomId(2)}`;
  const summary = {
    runId,
    startedAt: runStartedAt,
    finishedAt: null,
    dryRun: !!options.dryRun,
    user: gitlab.user ? { id: gitlab.user.id, username: gitlab.user.username, name: gitlab.user.name || '' } : null,
    projects: [],
    reviews: [],
    mrs: [],
    issues: [],
    errors: [],
    pendingMrsRetried: [],
    baselineOnly: false,
  };
  const projectFilters = options.projects || [];
  const discoveryOptions = {
    registry: ctxService(ctx, 'workspaceRegistry'),
    ...(options.workspaces === undefined ? {} : { workspaces: options.workspaces }),
    config, logger, projectFilters,
  };

  if (!state.lastRunAt && !(Number(config.review.initialLookbackDays) > 0)) {
    if (options.dryRun) {
      logger.warn('尚无基线（state 无 lastRunAt），且 initialLookbackDays=0：dry-run 不修改状态，请先运行 baseline');
      const projects = eligibleProjects(await discoverWorkspaceProjects(discoveryOptions));
      summary.projects = projects.map((p) => ({
        id: p.workspaceId, workspaceId: p.workspaceId, title: p.title, path: p.path,
        pathWithNamespace: p.pathWithNamespace || null, status: 'dry-run', reviewedBranches: [], failedBranches: [], pendingMrs: 0,
      }));
      for (const p of projects) printDryRunPlan({ project: p, plan: { branches: [] }, logger });
      summary.finishedAt = nowIso();
      return summary;
    }
    logger.warn('尚无基线记录且 initialLookbackDays=0：本次仅建立基线，不审查历史提交');
    const res = await runBaseline({ config, ctx, client: gitlab.client, user: gitlab.user, logger, projectFilters });
    summary.baselineOnly = true;
    summary.projects = res.projects.map((p) => ({
      id: p.id, workspaceId: p.workspaceId, title: p.title, path: p.path,
      pathWithNamespace: p.pathWithNamespace || null, status: p.status,
      branches: p.branches || 0, reviewedBranches: [], failedBranches: [], pendingMrs: 0,
    }));
    summary.errors = (res.errors || []).map((e) => ({ project: e.project || null, workspaceId: e.workspaceId || null, branch: null, stage: 'baseline', error: e.error || String(e) }));
    summary.finishedAt = nowIso();
    return summary;
  }

  if (!options.dryRun) {
    await retryPendingMrs({ client: gitlab.client, state, config, logger, summary });
  }

  const discovered = await discoverWorkspaceProjects(discoveryOptions);
  const projects = eligibleProjects(discovered);
  logger.info(`工作区可维护项目: ${projects.length} 个（共 ${discovered.length} 个）${projectFilters.length ? '（按项目过滤）' : ''}`);
  for (const skipped of discovered.filter((p) => p.eligible === false)) {
    logger.debug?.(`跳过工作区项目 ${skipped.title || skipped.path}: ${skipped.skipReason}${skipped.skipDetail ? ` (${skipped.skipDetail})` : ''}`);
  }

  const prevInScope = {};
  const fullRun = projectFilters.length === 0;
  if (fullRun) {
    for (const [id, p] of Object.entries(state.projects)) {
      prevInScope[id] = p.inScope === true;
      if (!options.dryRun) p.inScope = false;
    }
  } else {
    for (const p of projects) prevInScope[String(p.workspaceId)] = state.projects[String(p.workspaceId)]?.inScope === true;
  }

  const gitlabCache = new Map();
  for (const rawProject of projects) {
    let project = rawProject;
    try {
      project = await resolveGitLabProject({ client: gitlab.client, project, cache: gitlabCache, logger });
    } catch (err) {
      logger.warn(`项目 ${project.title} GitLab 信息解析失败: ${err.message}`);
    }
    const wasActive = prevInScope[String(project.workspaceId)] === true;
    logger.info(`=== 项目 ${project.title || project.path} (${project.pathWithNamespace || project.workspaceId})${wasActive ? '' : ' [首次/重新纳入]'} ===`);
    try {
      await processProject({
        project, state, wasActive, options, config,
        client: gitlab.client, user: gitlab.user, logger, summary, runId, ctx,
      });
    } catch (err) {
      logger.error(`项目 ${project.title || project.path} 处理异常: ${err.message}`);
      summary.errors.push({ project: project.pathWithNamespace || project.title, workspaceId: project.workspaceId, stage: 'project', error: err.message });
      summary.projects.push({
        id: project.workspaceId, workspaceId: project.workspaceId, title: project.title, path: project.path,
        pathWithNamespace: project.pathWithNamespace || null, status: 'failed',
        reviewedBranches: [], failedBranches: [], pendingMrs: 0, error: err.message,
      });
      if (!options.dryRun) {
        upsertProjectState(state, project.workspaceId, {
          title: project.title, path: project.path, pathWithNamespace: project.pathWithNamespace || null,
          gitlabProjectId: project.gitlabProjectId || null, inScope: true, lastError: err.message,
        });
        saveState(meta.stateFile, state);
      }
    }
  }

  summary.finishedAt = nowIso();
  if (!options.dryRun) {
    state.lastRunAt = summary.finishedAt;
    state.lastRunSummary = {
      runId,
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
    saveState(meta.stateFile, state);
    await writeRunArtifacts({ config, summary, logger });
  }
  return summary;
}

export function summarizeRunForLog(summary) {
  const ok = summary.projects.filter((p) => p.status === 'ok').length;
  const partial = summary.projects.filter((p) => p.status === 'partial').length;
  const failed = summary.projects.filter((p) => p.status === 'failed').length;
  const pending = summary.projects.reduce((n, p) => n + (p.pendingMrs || 0), 0);
  return {
    runId: summary.runId,
    projects: summary.projects.length, ok, partial, failed,
    reviewedBranches: summary.reviews.length,
    mrs: summary.mrs.length, issues: summary.issues.length, pendingMrs: pending,
    errors: summary.errors.length,
  };
}

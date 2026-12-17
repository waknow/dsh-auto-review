import fs from 'node:fs';
import path from 'node:path';
import { ensureDir, nowIso, compactTimestamp, randomId, safeFileSlug, shortSha, writeJsonAtomic } from './util.js';
import { createGitLabClient } from './gitlab.js';
import { discoverProjects } from './discovery.js';
import {
  loadState, saveState, getProjectState, upsertProjectState, markCommitsReviewed, setPendingMr, clearPendingMr,
} from './state.js';
import {
  ensureMirror, listRemoteBranches, addWorktree, removeWorktree, showCommit, listWorkingChanges, commitAll, pushCommit,
} from './git.js';
import { planProject } from './scanner.js';
import { runReviewer } from './reviewer.js';
import { buildMrPayload, buildIssuePayload, buildCommitMessage, buildSourceBranch } from './mr.js';
import { validateConfig } from './config.js';

export async function runBaseline({ config, client, user, logger, projectFilters = [] }) {
  const meta = config._meta;
  const state = loadState(meta.stateFile);
  const projects = await discoverProjects({ client, config, user, logger, projectFilters });
  logger.info(`基线：发现 ${projects.length} 个项目`);
  const now = nowIso();
  const results = [];
  const errors = [];
  for (const project of projects) {
    try {
      const branches = await client.listBranches(project.id);
      const seenRefs = {};
      for (const b of branches) {
        const sha = b?.commit?.id || b?.sha;
        if (b?.name && sha) seenRefs[b.name] = sha;
      }
      const prev = getProjectState(state, project.id);
      upsertProjectState(state, project.id, {
        pathWithNamespace: project.pathWithNamespace,
        defaultBranch: project.defaultBranch,
        seenRefs,
        reviewedCommits: prev?.reviewedCommits || [],
        lastScannedAt: now,
        inScope: true,
        lastError: null,
      });
      results.push({ id: project.id, pathWithNamespace: project.pathWithNamespace, branches: Object.keys(seenRefs).length, status: 'ok' });
    } catch (err) {
      logger.error(`基线记录失败 ${project.pathWithNamespace}: ${err.message}`);
      errors.push({ project: project.pathWithNamespace, error: err.message });
      upsertProjectState(state, project.id, {
        pathWithNamespace: project.pathWithNamespace,
        defaultBranch: project.defaultBranch,
        lastError: `基线失败: ${err.message}`,
        inScope: true,
      });
      results.push({ id: project.id, pathWithNamespace: project.pathWithNamespace, status: 'failed', error: err.message });
    }
  }
  if (projectFilters.length === 0) {
    const discoveredIds = new Set(projects.map((p) => String(p.id)));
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
    logger.info(`  - ${r.pathWithNamespace} (${r.id}): ${r.status === 'ok' ? `${r.branches} 个分支` : `失败: ${r.error}`}`);
  }
  return {
    baselineAt: now,
    projects: results.map((r) => ({ id: r.id, pathWithNamespace: r.pathWithNamespace, status: r.status, branches: r.branches || 0, error: r.error })),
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
    try {
      let mr = null;
      try {
        mr = await client.findOpenMergeRequest(pending.projectId, pending.sourceBranch);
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
        mr = await client.createMergeRequest(pending.projectId, payload);
      }
      logger.info(`待重试 MR 创建成功: ${mr.web_url || pending.sourceBranch}`);
      summary.pendingMrsRetried.push({ projectId: pending.projectId, sourceBranch: pending.sourceBranch, iid: mr.iid, web_url: mr.web_url });
      summary.mrs.push({ project: pending.pathWithNamespace || String(pending.projectId), sourceBranch: pending.sourceBranch, targetBranch: pending.targetBranch, iid: mr.iid, web_url: mr.web_url, title: pending.title, retried: true });
      delete state.pendingMrs[key];
      const p = getProjectState(state, pending.projectId);
      if (p && p.lastError && /MR|merge request/i.test(String(p.lastError))) p.lastError = null;
      saveState(meta.stateFile, state);
    } catch (err) {
      logger.warn(`待重试 MR 仍创建失败 ${pending.sourceBranch}: ${err.message}`);
      summary.errors.push({ projectId: pending.projectId, stage: 'mr-retry', error: err.message });
    }
  }
}

function printDryRunPlan({ project, plan, logger }) {
  logger.info(`[dry-run] 项目 ${project.pathWithNamespace} (${project.id})`);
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

async function processProject({ project, state, wasActive, options, config, client, user, logger, summary, runId, env }) {
  const meta = config._meta;
  const pid = project.id;
  const pstate = getProjectState(state, pid);
  const projSummary = {
    id: pid,
    pathWithNamespace: project.pathWithNamespace,
    status: 'ok',
    reviewedBranches: [],
    failedBranches: [],
    pendingMrs: 0,
  };
  summary.projects.push(projSummary);

  let mirror;
  try {
    ({ mirror } = await ensureMirror({ project, config, logger }));
  } catch (err) {
    projSummary.status = 'failed';
    projSummary.error = err.message;
    summary.errors.push({ project: project.pathWithNamespace, stage: 'mirror', error: err.message });
    logger.error(`镜像更新失败 ${project.pathWithNamespace}: ${err.message}`);
    if (!options.dryRun) {
      upsertProjectState(state, pid, {
        pathWithNamespace: project.pathWithNamespace,
        defaultBranch: project.defaultBranch,
        lastError: `clone/fetch 失败: ${err.message}`,
        inScope: true,
      });
      saveState(meta.stateFile, state);
    }
    return;
  }

  let branches;
  try {
    branches = await listRemoteBranches(mirror);
  } catch (err) {
    projSummary.status = 'failed';
    projSummary.error = err.message;
    summary.errors.push({ project: project.pathWithNamespace, stage: 'branches', error: err.message });
    logger.error(`读取分支失败 ${project.pathWithNamespace}: ${err.message}`);
    if (!options.dryRun) {
      upsertProjectState(state, pid, { pathWithNamespace: project.pathWithNamespace, defaultBranch: project.defaultBranch, lastError: `读取分支失败: ${err.message}`, inScope: true });
      saveState(meta.stateFile, state);
    }
    return;
  }

  let plan;
  try {
    plan = await planProject({
      mirror, project, projectState: pstate, wasActive,
      globalLastRunAt: state.lastRunAt, config, user, bot: config.bot, logger,
    });
  } catch (err) {
    projSummary.status = 'failed';
    projSummary.error = err.message;
    summary.errors.push({ project: project.pathWithNamespace, stage: 'plan', error: err.message });
    logger.error(`生成审查计划失败 ${project.pathWithNamespace}: ${err.message}`);
    if (!options.dryRun) {
      upsertProjectState(state, pid, { pathWithNamespace: project.pathWithNamespace, defaultBranch: project.defaultBranch, lastError: `生成审查计划失败: ${err.message}`, inScope: true });
      saveState(meta.stateFile, state);
    }
    return;
  }

  if (options.dryRun) {
    printDryRunPlan({ project, plan, logger });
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
    logger.info(`项目 ${project.pathWithNamespace}: 无待审查的新提交`);
  } else {
    logger.info(`项目 ${project.pathWithNamespace}: ${plan.branches.length} 个分支待审查（${plan.branches.map((b) => b.branch).join(', ')}）`);
  }

  const reportDir = String(config.review.reviewer.reportDir || '.auto-review').replace(/^\.\//, '').replace(/\/+$/, '');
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
    try {
      const wtPath = path.join(meta.worktreesDir, `${pid}-${safeFileSlug(branch, 20)}-${Date.now()}-${randomId(2)}`);
      worktree = await addWorktree({ mirror, worktreePath: wtPath, sha: headSha, logger });
      let diff = '';
      for (let i = 0; i < commits.length; i++) {
        if (diff.length >= maxDiffBytes * 1.2) {
          diff += `\n... [剩余 ${commits.length - i} 个提交的 diff 已省略，请在 worktree 中用 git show <sha> 查看]\n`;
          break;
        }
        try {
          diff += (await showCommit(mirror, commits[i].sha)) + '\n';
        } catch (err) {
          logger.warn(`读取提交 diff 失败 ${commits[i].shortSha}: ${err.message}`);
          diff += `[无法读取提交 ${commits[i].sha} 的 diff: ${err.message}]\n`;
        }
      }
      if (diff.length > maxDiffBytes) {
        diff = `${diff.slice(0, maxDiffBytes)}\n... [diff 已截断，总长 ${diff.length} 字符；请在 worktree 中用 git show <sha> 查看完整 diff]`;
      }
      const result = await runReviewer({
        worktree, mirrorDir: mirror, project, branch, baseSha, headSha, commits, diff,
        config: {
          ...config.review.reviewer,
          extraInstructions: config.review.extraInstructions,
          maxDiffBytes: config.review.maxDiffBytes,
          bot: config.bot,
        },
        logger, env: env || process.env,
      });
      if (!result || !result.ok) {
        throw new Error(result?.error || '审查器执行失败');
      }
      const report = result.report;
      const durationMs = result.durationMs ?? (Date.now() - started);
      const findingCount = Array.isArray(report.findings) ? report.findings.length : 0;
      logger.info(`审查完成 ${branch}: verdict=${report.verdict}, findings=${findingCount}, 耗时=${Math.round(durationMs / 1000)}s`);
      const changedFiles = await listWorkingChanges(worktree, ignorePaths);
      if (changedFiles.length > 0) {
        const commitMessage = buildCommitMessage({ project, branch, headSha, commits, report, runId, bot: config.bot });
        const commitSha = await commitAll({
          worktree, message: commitMessage, authorName: config.bot.name, authorEmail: config.bot.email, excludePaths: ignorePaths,
        });
        if (!commitSha) throw new Error('审查器修改了工作区，但没有可提交的改动');
        const sourceBranch = buildSourceBranch({ prefix: config.output.branchPrefix, branch, date: new Date(), random: randomId(2) });
        logger.info(`提交修复 ${shortSha(commitSha)}，推送分支 ${sourceBranch}`);
        await pushCommit({ worktree, remoteUrl: project.sshUrl, sourceBranch, timeoutMs: config.runtime.gitTimeoutMs });
        const payload = buildMrPayload({ project, branch, sourceBranch, baseSha, headSha, commits, review: report, changedFiles, config, user });
        const reviewEntry = {
          project: project.pathWithNamespace, branch, headSha, baseSha,
          verdict: report.verdict, summary: report.summary || '',
          findings: report.findings || [], findingCount,
          changedFiles, commitSha, sourceBranch, targetBranch: payload.target_branch,
          durationMs,
        };
        try {
          const mr = await client.createMergeRequest(project.id, payload);
          logger.info(`已创建 MR !${mr.iid}: ${mr.web_url || ''} -> ${payload.target_branch}（指派给 ${user.username}）`);
          reviewEntry.mr = { iid: mr.iid, web_url: mr.web_url, title: payload.title };
          summary.mrs.push({ project: project.pathWithNamespace, branch, sourceBranch, targetBranch: payload.target_branch, iid: mr.iid, web_url: mr.web_url, title: payload.title });
        } catch (mrErr) {
          logger.error(`MR 创建失败，已保存待下次重试: ${mrErr.message}`);
          setPendingMr(state, pid, {
            projectId: pid,
            pathWithNamespace: project.pathWithNamespace,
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
          summary.errors.push({ project: project.pathWithNamespace, branch, stage: 'mr', error: mrErr.message });
        }
        summary.reviews.push(reviewEntry);
        reviewedShas.push(...commits.map((c) => c.sha));
        projSummary.reviewedBranches.push(branch);
        hadDone = true;
        reviewedAt = nowIso();
      } else if (findingCount > 0 && report.verdict !== 'no_changes' && config.output.createIssueWhenNoFix) {
        const issuePayload = buildIssuePayload({ project, branch, headSha, commits, review: report, config, user });
        const issue = await client.createIssue(project.id, issuePayload);
        logger.info(`审查发现 ${findingCount} 项问题未自动修复，已创建 issue #${issue.iid}: ${issue.web_url || ''}`);
        summary.issues.push({ project: project.pathWithNamespace, branch, iid: issue.iid, web_url: issue.web_url, title: issuePayload.title });
        summary.reviews.push({
          project: project.pathWithNamespace, branch, headSha, baseSha,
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
          project: project.pathWithNamespace, branch, headSha, baseSha,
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
      summary.errors.push({ project: project.pathWithNamespace, branch, stage: 'review', error: err.message });
      lastError = `分支 ${branch} 审查失败: ${err.message}`;
    } finally {
      if (worktree && !config.runtime.keepWorktrees) {
        await removeWorktree({ mirror, worktreePath: worktree, logger });
      }
    }
  }

  if (reviewedShas.length) markCommitsReviewed(state, pid, reviewedShas);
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
  if (hadFailed && !hadDone) projSummary.status = 'failed';
  else if (hadFailed || projSummary.pendingMrs > 0) projSummary.status = 'partial';
  else projSummary.status = 'ok';
  const patch = {
    pathWithNamespace: project.pathWithNamespace,
    defaultBranch: project.defaultBranch,
    seenRefs: newSeenRefs,
    lastScannedAt: nowIso(),
    inScope: true,
    lastError: lastError || null,
  };
  if (reviewedAt) patch.lastReviewedAt = reviewedAt;
  upsertProjectState(state, pid, patch);
  saveState(meta.stateFile, state);
}

function buildRunSummaryMarkdown(summary) {
  const lines = [];
  lines.push(`# auto-review 运行 ${summary.runId}`);
  lines.push('');
  lines.push(`- 开始：${summary.startedAt}`);
  lines.push(`- 结束：${summary.finishedAt}`);
  lines.push(`- 用户：${summary.user?.username} (id=${summary.user?.id})`);
  lines.push(`- 项目：${summary.projects.length}（成功 ${summary.projects.filter((p) => p.status === 'ok').length}，部分 ${summary.projects.filter((p) => p.status === 'partial').length}，失败 ${summary.projects.filter((p) => p.status === 'failed').length}）`);
  lines.push(`- 审查分支：${summary.reviews.length}，MR：${summary.mrs.length}，Issue：${summary.issues.length}，待重试 MR：${summary.projects.reduce((n, p) => n + (p.pendingMrs || 0), 0)}`);
  lines.push('');
  if (summary.projects.length) {
    lines.push('## 项目');
    for (const p of summary.projects) {
      lines.push(`- \`${p.pathWithNamespace}\` (${p.id})：${p.status}${p.reviewedBranches?.length ? `，已审查分支 ${p.reviewedBranches.join(', ')}` : ''}${p.failedBranches?.length ? `，失败分支 ${p.failedBranches.join(', ')}` : ''}${p.error ? `，错误：${p.error}` : ''}`);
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

export async function runMain({ config, options = {}, logger }) {
  const meta = config._meta;
  const validationErrors = validateConfig(config);
  if (validationErrors.length) throw new Error(`配置校验失败: ${validationErrors.join('; ')}`);
  const state = loadState(meta.stateFile);
  const client = createGitLabClient({ config, logger });
  const user = await client.getCurrentUser();
  if (!user || !user.id) throw new Error('无法获取 GitLab 当前用户信息');
  logger.info(`GitLab 用户: ${user.username} (id=${user.id}, ${user.name || ''})`);

  const runStartedAt = nowIso();
  const runId = `${compactTimestamp()}-${randomId(2)}`;
  const summary = {
    runId,
    startedAt: runStartedAt,
    finishedAt: null,
    dryRun: !!options.dryRun,
    user: { id: user.id, username: user.username, name: user.name || '' },
    projects: [],
    reviews: [],
    mrs: [],
    issues: [],
    errors: [],
    pendingMrsRetried: [],
    baselineOnly: false,
  };
  const projectFilters = options.projects || [];

  if (!state.lastRunAt && !(Number(config.review.initialLookbackDays) > 0)) {
    if (options.dryRun) {
      logger.warn('尚无基线（state 无 lastRunAt），且 initialLookbackDays=0：dry-run 不修改状态，请先运行 baseline');
      const projects = await discoverProjects({ client, config, user, logger, projectFilters });
      summary.projects = projects.map((p) => ({ id: p.id, pathWithNamespace: p.pathWithNamespace, status: 'dry-run', reviewedBranches: [], failedBranches: [], pendingMrs: 0 }));
      for (const p of projects) printDryRunPlan({ project: p, plan: { branches: [] }, logger });
      summary.finishedAt = nowIso();
      return summary;
    }
    logger.warn('尚无基线记录且 initialLookbackDays=0：本次仅建立基线，不审查历史提交');
    const res = await runBaseline({ config, client, user, logger, projectFilters });
    summary.baselineOnly = true;
    summary.projects = res.projects.map((p) => ({ id: p.id, pathWithNamespace: p.pathWithNamespace, status: p.status, branches: p.branches || 0, reviewedBranches: [], failedBranches: [], pendingMrs: 0 }));
    summary.errors = (res.errors || []).map((e) => ({ project: e.project || null, branch: null, stage: 'baseline', error: e.error || String(e) }));
    summary.finishedAt = nowIso();
    return summary;
  }

  if (!options.dryRun) {
    await retryPendingMrs({ client, state, config, logger, summary });
  }

  const projects = await discoverProjects({ client, config, user, logger, projectFilters });
  logger.info(`纳入监控的项目: ${projects.length} 个${projectFilters.length ? '（--project 指定）' : ''}`);

  const prevInScope = {};
  const fullRun = projectFilters.length === 0;
  if (fullRun) {
    for (const [id, p] of Object.entries(state.projects)) {
      prevInScope[id] = p.inScope === true;
      if (!options.dryRun) p.inScope = false;
    }
  } else {
    for (const p of projects) prevInScope[String(p.id)] = state.projects[String(p.id)]?.inScope === true;
  }

  for (const project of projects) {
    const wasActive = prevInScope[String(project.id)] === true;
    logger.info(`=== 项目 ${project.pathWithNamespace} (${project.id})${wasActive ? '' : ' [首次/重新纳入]'} ===`);
    try {
      await processProject({ project, state, wasActive, options, config, client, user, logger, summary, runId, env: options.env });
    } catch (err) {
      logger.error(`项目 ${project.pathWithNamespace} 处理异常: ${err.message}`);
      summary.errors.push({ project: project.pathWithNamespace, stage: 'project', error: err.message });
      summary.projects.push({ id: project.id, pathWithNamespace: project.pathWithNamespace, status: 'failed', reviewedBranches: [], failedBranches: [], pendingMrs: 0, error: err.message });
      if (!options.dryRun) {
        upsertProjectState(state, project.id, { pathWithNamespace: project.pathWithNamespace, defaultBranch: project.defaultBranch, inScope: true, lastError: err.message });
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

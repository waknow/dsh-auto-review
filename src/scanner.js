import { globToRegExp, shortSha } from './util.js';
import { isAncestor, listRemoteBranches, logCommits, parentOf } from './git.js';

export function matchesSkipBranch(name, globs) {
  return (globs || []).some((g) => globToRegExp(g).test(name));
}

export function isBotCommit(commit, bot = {}) {
  const name = String(commit.authorName || '').toLowerCase();
  const email = String(commit.authorEmail || '').toLowerCase();
  const bn = String(bot.name || '').toLowerCase();
  const be = String(bot.email || '').toLowerCase();
  if (bn && name === bn) return true;
  if (be && email === be) return true;
  if (/^Auto-Review-Commit:/im.test(commit.body || '')) return true;
  if (/^Auto-Review-Commit:/im.test(commit.subject || '')) return true;
  return false;
}

export function isSelfCommit(commit, { user, config }) {
  const emails = new Set();
  for (const e of [user?.email, user?.commit_email, ...(config.gitlab.authorEmails || [])]) {
    if (e) emails.add(String(e).toLowerCase());
  }
  const names = new Set();
  for (const n of [user?.name, ...(config.gitlab.authorNames || [])]) {
    if (n) names.add(String(n));
  }
  const email = String(commit.authorEmail || '').toLowerCase();
  const name = String(commit.authorName || '');
  if (email && emails.has(email)) return true;
  if (name && names.has(name)) return true;
  return false;
}

export function filterCommits(commits, { reviewedSet, inRunSet, config, user, bot }) {
  const selected = [];
  const skipped = { reviewed: 0, bot: 0, otherAuthor: 0 };
  const scope = config.gitlab.authorScope || 'all';
  for (const commit of commits) {
    if (reviewedSet.has(commit.sha) || inRunSet.has(commit.sha)) {
      skipped.reviewed += 1;
      continue;
    }
    if (isBotCommit(commit, bot)) {
      skipped.bot += 1;
      continue;
    }
    if (scope === 'self' && !isSelfCommit(commit, { user, config })) {
      skipped.otherAuthor += 1;
      continue;
    }
    selected.push(commit);
  }
  return { selected, skipped };
}

function sortBranches(branches, defaultBranch) {
  return [...branches].sort((a, b) => {
    const ad = a.name === defaultBranch ? 0 : 1;
    const bd = b.name === defaultBranch ? 0 : 1;
    if (ad !== bd) return ad - bd;
    if (b.committedAt !== a.committedAt) return b.committedAt - a.committedAt;
    return a.name.localeCompare(b.name);
  });
}

/**
 * Build review plan for a project.
 * Returns { baselineOnly, branches: [{ branch, headSha, baseSha, mode, commits, total, truncatedCount }] }.
 */
export async function planProject(options) {
  const { repoDir, remote = 'origin', project, projectState, wasActive, globalLastRunAt, config, user, bot, logger } = options;
  const skipGlobs = config.output.skipBranches || [];
  const allBranches = await listRemoteBranches(repoDir, { remote });
  const branches = sortBranches(allBranches.filter((b) => !matchesSkipBranch(b.name, skipGlobs)), project.defaultBranch);
  const reviewedSet = new Set(projectState?.reviewedCommits || []);
  const inRunSet = new Set();
  const seenRefs = projectState?.seenRefs || {};
  const seenShas = [...new Set(Object.values(seenRefs).filter(Boolean))];
  const maxCommits = Math.max(1, Number(config.review.maxCommitsPerReview) || 20);
  const slackMs = (Number(config.review.timeWindowSlackHours ?? 12)) * 3600000;
  const now = Date.now();
  const plans = [];

  async function addPlan({ branch, headSha, baseSha, mode, rawCommits }) {
    const { selected, skipped } = filterCommits(rawCommits, { reviewedSet, inRunSet, config, user, bot });
    if (selected.length === 0) {
      logger?.debug?.(`分支 ${branch} 无待审查提交（跳过 reviewed=${skipped.reviewed}, bot=${skipped.bot}, otherAuthor=${skipped.otherAuthor}）`);
      return;
    }
    const picked = selected.slice(0, maxCommits);
    const truncatedCount = selected.length - picked.length;
    let base = baseSha;
    if (!base) {
      const oldest = picked[picked.length - 1];
      base = await parentOf(repoDir, oldest.sha);
    }
    if (truncatedCount > 0) {
      logger?.warn?.(`分支 ${branch} 待审查提交 ${selected.length} 个，超过 maxCommitsPerReview=${maxCommits}，仅审查最新 ${picked.length} 个`);
    }
    plans.push({
      branch,
      headSha,
      baseSha: base || null,
      mode,
      commits: picked,
      totalSelected: selected.length,
      truncatedCount,
      totalScanned: rawCommits.length,
      skipped,
    });
    for (const c of picked) inRunSet.add(c.sha);
  }

  if (!wasActive) {
    const initDays = Number(config.review.initialLookbackDays) || 0;
    if (!globalLastRunAt && initDays <= 0) {
      return { baselineOnly: true, branches: [] };
    }
    const since = globalLastRunAt
      ? new Date(Date.parse(globalLastRunAt) - slackMs).toISOString()
      : new Date(now - initDays * 86400000).toISOString();
    for (const branch of branches) {
      let rawCommits;
      try {
        rawCommits = await logCommits(repoDir, { headSha: branch.sha, since });
      } catch (err) {
        logger?.warn?.(`分支 ${branch.name} 日志读取失败: ${err.message}`);
        continue;
      }
      await addPlan({ branch: branch.name, headSha: branch.sha, baseSha: null, mode: 'time-window', rawCommits });
    }
    return { baselineOnly: false, branches: plans };
  }

  for (const branch of branches) {
    const oldSha = seenRefs[branch.name] || null;
    if (oldSha && oldSha === branch.sha) continue;
    let rawCommits = [];
    let mode = 'new-branch';
    let baseSha = null;
    try {
      if (oldSha) {
        const ancestor = await isAncestor(repoDir, oldSha, branch.sha);
        if (ancestor) {
          mode = 'range';
          baseSha = oldSha;
          rawCommits = await logCommits(repoDir, { headSha: branch.sha, excludeShas: [oldSha] });
        } else {
          mode = 'rewritten';
          const since = projectState?.lastScannedAt
            ? new Date(Date.parse(projectState.lastScannedAt) - slackMs).toISOString()
            : undefined;
          rawCommits = await logCommits(repoDir, { headSha: branch.sha, excludeShas: [oldSha], since });
        }
      } else {
        mode = 'new-branch';
        if (seenShas.length) {
          rawCommits = await logCommits(repoDir, { headSha: branch.sha, excludeShas: seenShas });
        } else {
          const since = projectState?.lastScannedAt
            ? new Date(Date.parse(projectState.lastScannedAt) - slackMs).toISOString()
            : undefined;
          rawCommits = await logCommits(repoDir, { headSha: branch.sha, since });
        }
      }
    } catch (err) {
      logger?.warn?.(`分支 ${branch.name} 日志读取失败: ${err.message}`);
      continue;
    }
    await addPlan({ branch: branch.name, headSha: branch.sha, baseSha, mode, rawCommits });
  }
  return { baselineOnly: false, branches: plans };
}

export function summarizePlan(plan) {
  return {
    branches: plan.branches.map((b) => ({
      branch: b.branch,
      headSha: b.headSha,
      baseSha: b.baseSha,
      commits: b.commits.map((c) => ({ sha: c.sha, shortSha: c.shortSha, subject: c.subject, author: `${c.authorName} <${c.authorEmail}>` })),
    })),
  };
}

export function commitRangeLabel(baseSha, headSha) {
  return `${baseSha ? shortSha(baseSha) : '∅'}..${shortSha(headSha)}`;
}

import fs from 'node:fs';
import path from 'node:path';
import { ensureDir, runCommand, randomId, shortSha } from './util.js';

const COMMIT_FORMAT = '%H%x1f%an%x1f%ae%x1f%aI%x1f%cI%x1f%s%x1f%b%x1e';

export async function runGit(args, options = {}) {
  const { cwd, repoDir, timeoutMs = 300000, allowNonZero = true, env = process.env } = options;
  const fullArgs = [];
  if (repoDir) fullArgs.push('-C', repoDir);
  fullArgs.push(...args);
  const mergedEnv = { ...env, GIT_TERMINAL_PROMPT: '0' };
  const res = await runCommand('git', fullArgs, { cwd, timeoutMs, env: mergedEnv, allowNonZero });
  if (!allowNonZero && (res.code !== 0 || res.timedOut)) {
    const err = new Error(`git ${args.slice(0, 4).join(' ')} 失败: ${(res.stderr || res.stdout || '').trim().slice(0, 800)}`);
    err.result = res;
    throw err;
  }
  return res;
}

function looksLikeGitDir(dir) {
  return fs.existsSync(path.join(dir, 'HEAD')) || fs.existsSync(path.join(dir, '.git'));
}

/**
 * Inspect a local checkout: whether it is a git work tree and its configured remote.
 */
export async function inspectRepository(repoDir, remote = 'origin') {
  if (typeof repoDir !== 'string' || repoDir.trim() === '') {
    return { ok: false, reason: 'missing-path', error: '项目路径为空' };
  }
  if (!fs.existsSync(repoDir)) {
    return { ok: false, reason: 'missing-path', error: `目录不存在: ${repoDir}` };
  }
  if (!looksLikeGitDir(repoDir)) {
    return { ok: false, reason: 'not-git', error: `不是 git 仓库: ${repoDir}` };
  }
  const top = await runGit(['rev-parse', '--show-toplevel'], { cwd: repoDir, allowNonZero: true });
  if (top.code !== 0 || !top.stdout.trim()) {
    return { ok: false, reason: 'not-git', error: `不是 git 仓库: ${repoDir}` };
  }
  const remoteRes = await runGit(['remote', 'get-url', remote], { cwd: repoDir, allowNonZero: true });
  const remoteUrl = remoteRes.code === 0 ? remoteRes.stdout.trim() : null;
  let commonDir = null;
  const commonRes = await runGit(['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: repoDir, allowNonZero: true });
  if (commonRes.code === 0 && commonRes.stdout.trim()) commonDir = commonRes.stdout.trim();
  return {
    ok: true,
    repositoryRoot: top.stdout.trim(),
    remoteUrl,
    commonDir,
  };
}

export async function fetchRemote(repoDir, { remote = 'origin', timeoutMs = 300000, logger } = {}) {
  const res = await runGit(['fetch', '--prune', '--no-tags', '--no-recurse-submodules', remote], { cwd: repoDir, timeoutMs, allowNonZero: true });
  if (res.code !== 0 || res.timedOut) {
    const detail = (res.stderr || res.stdout || '').trim().slice(0, 500);
    const err = new Error(`git fetch ${remote} 失败: ${res.timedOut ? '超时' : detail || `exit ${res.code}`}`);
    logger?.debug?.(`fetch ${repoDir} 失败: ${err.message}`);
    throw err;
  }
  return res;
}

export async function listRemoteBranches(repoDir, { remote = 'origin', timeoutMs = 120000 } = {}) {
  const prefix = `refs/remotes/${remote}/`;
  const res = await runGit([
    'for-each-ref',
    prefix,
    '--format=%(refname)%00%(objectname)%00%(committerdate:unix)%00%(authordate:unix)',
  ], { cwd: repoDir, timeoutMs, allowNonZero: false });
  const branches = [];
  for (const line of res.stdout.split('\n')) {
    if (!line.trim()) continue;
    const parts = line.split('\0');
    if (parts.length < 4) continue;
    const fullRef = parts[0];
    if (!fullRef.startsWith(prefix)) continue;
    const name = fullRef.slice(prefix.length);
    if (!name || name === 'HEAD') continue;
    branches.push({
      name,
      sha: parts[1],
      committedAt: Number(parts[2]) || 0,
      authoredAt: Number(parts[3]) || 0,
    });
  }
  branches.sort((a, b) => (b.committedAt - a.committedAt) || a.name.localeCompare(b.name));
  return branches;
}

export async function getDefaultBranch(repoDir, { remote = 'origin', branches = null, fallback = 'main' } = {}) {
  const symbolic = await runGit(['symbolic-ref', '--quiet', '--short', `refs/remotes/${remote}/HEAD`], { cwd: repoDir, allowNonZero: true });
  if (symbolic.code === 0 && symbolic.stdout.trim()) {
    const name = symbolic.stdout.trim();
    return name.startsWith(`${remote}/`) ? name.slice(remote.length + 1) : name;
  }
  const list = branches || await listRemoteBranches(repoDir, { remote });
  if (fallback && list.some((b) => b.name === fallback)) return fallback;
  if (list.some((b) => b.name === 'main')) return 'main';
  if (list.some((b) => b.name === 'master')) return 'master';
  return list[0]?.name || fallback || 'main';
}

export async function isAncestor(repoDir, oldSha, headSha, options = {}) {
  const res = await runGit(['merge-base', '--is-ancestor', oldSha, headSha], {
    cwd: repoDir, timeoutMs: options.timeoutMs || 60000, allowNonZero: true,
  });
  if (res.code === 0) return true;
  if (res.code === 1) return false;
  throw new Error(`无法判断祖先关系 ${shortSha(oldSha)}..${shortSha(headSha)}: ${(res.stderr || '').trim().slice(0, 300)}`);
}

export function parseLogOutput(stdout) {
  const commits = [];
  const records = stdout.split('\x1e');
  for (const rec of records) {
    const text = rec.replace(/^\r?\n/, '');
    if (!text.trim()) continue;
    const parts = text.split('\x1f');
    if (parts.length < 7) continue;
    const [sha, authorName, authorEmail, authorDate, committedDate, subject, body] = parts;
    const cleanSha = sha.trim();
    if (!/^[0-9a-f]{7,64}$/.test(cleanSha)) continue;
    commits.push({
      sha: cleanSha,
      shortSha: shortSha(cleanSha, 8),
      authorName: authorName || '',
      authorEmail: authorEmail || '',
      date: authorDate || committedDate || '',
      committedDate: committedDate || authorDate || '',
      subject: subject || '',
      body: (body || '').trim(),
    });
  }
  return commits;
}

export async function logCommits(repoDir, options = {}) {
  const { headSha, excludeShas = [], since, noMerges = true, maxCount = 500, timeoutMs = 120000 } = options;
  const args = ['log', `--format=${COMMIT_FORMAT}`, '--no-color', `--max-count=${maxCount}`];
  if (noMerges) args.push('--no-merges');
  if (since) args.push(`--since-as-filter=${since}`);
  args.push(headSha);
  const excludes = [...new Set(excludeShas.filter(Boolean))];
  if (excludes.length) args.push('--not', ...excludes);
  const res = await runGit(args, { cwd: repoDir, timeoutMs, allowNonZero: false });
  return parseLogOutput(res.stdout);
}

export async function parentOf(repoDir, sha) {
  const res = await runGit(['rev-parse', '--verify', '--quiet', `${sha}^`], { cwd: repoDir, allowNonZero: true });
  if (res.code === 0 && res.stdout.trim()) return res.stdout.trim().split('\n')[0];
  return null;
}

export async function showCommit(repoDir, sha, { timeoutMs = 120000 } = {}) {
  const res = await runGit(['show', '--format=fuller', '--stat', '--patch', '--no-color', '--no-ext-diff', sha, '--'], {
    cwd: repoDir, timeoutMs, allowNonZero: false,
  });
  return res.stdout;
}

/** Create a detached (or named-branch) checkout for review work. */
export async function addWorktree({ repoDir, worktreePath, sha, branch = null, logger }) {
  if (fs.existsSync(worktreePath)) {
    try { fs.rmSync(worktreePath, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  await ensureDir(path.dirname(worktreePath));
  const argsFor = (withBranch) => {
    if (withBranch && branch) return ['worktree', 'add', '-b', branch, worktreePath, sha];
    return ['worktree', 'add', '--detach', worktreePath, sha];
  };
  let res = await runGit(argsFor(true), { cwd: repoDir, timeoutMs: 600000 });
  if (res.code !== 0) {
    logger?.warn?.(`worktree add 失败，清理后重试: ${(res.stderr || '').trim().slice(0, 200)}`);
    await runGit(['worktree', 'prune'], { cwd: repoDir, allowNonZero: true });
    try { fs.rmSync(worktreePath, { recursive: true, force: true }); } catch { /* ignore */ }
    res = await runGit(argsFor(false), { cwd: repoDir, timeoutMs: 600000 });
  }
  if (res.code !== 0) throw new Error(`git worktree add 失败: ${(res.stderr || res.stdout || '').trim().slice(0, 400)}`);
  return worktreePath;
}

export async function removeWorktree({ repoDir, worktreePath, logger }) {
  try {
    const res = await runGit(['worktree', 'remove', '--force', worktreePath], { cwd: repoDir, timeoutMs: 60000, allowNonZero: true });
    if (res.code !== 0 && fs.existsSync(worktreePath)) fs.rmSync(worktreePath, { recursive: true, force: true });
    await runGit(['worktree', 'prune'], { cwd: repoDir, timeoutMs: 60000, allowNonZero: true });
  } catch (err) {
    logger?.warn?.(`清理 worktree 失败 ${worktreePath}: ${err.message}`);
    try { fs.rmSync(worktreePath, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

export async function deleteLocalBranch(repoDir, branch, logger) {
  if (!branch) return;
  const res = await runGit(['branch', '-D', branch], { cwd: repoDir, timeoutMs: 60000, allowNonZero: true });
  if (res.code !== 0) logger?.debug?.(`删除本地分支 ${branch} 跳过: ${(res.stderr || '').trim().slice(0, 200)}`);
}

function isIgnoredPath(filePath, ignorePaths) {
  for (const ig of ignorePaths) {
    const clean = String(ig || '').replace(/^\/+|\/+$/g, '');
    if (!clean) continue;
    if (filePath === clean || filePath.startsWith(`${clean}/`)) return true;
  }
  return false;
}

export async function listWorkingChanges(worktree, ignorePaths = []) {
  const res = await runGit(['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-z', '--untracked-files=all'], {
    cwd: worktree, allowNonZero: false,
  });
  const out = res.stdout;
  const files = [];
  let i = 0;
  while (i < out.length) {
    const start = i;
    while (i < out.length && out[i] !== '\0') i++;
    if (i >= out.length) break;
    const entry = out.slice(start, i);
    i++;
    if (entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const filePath = entry.slice(3);
    if (xy[0] === 'R' || xy[0] === 'C') {
      while (i < out.length && out[i] !== '\0') i++;
      i++;
    }
    if (!isIgnoredPath(filePath, ignorePaths)) files.push(filePath);
  }
  return [...new Set(files)];
}

export async function commitAll({ worktree, message, authorName, authorEmail, excludePaths = [], timeoutMs = 120000 }) {
  const excludeSpecs = excludePaths.filter(Boolean).map((p) => `:(exclude)${String(p).replace(/\/+$/, '')}`);
  await runGit(['add', '-A', '--', '.', ...excludeSpecs], { cwd: worktree, timeoutMs, allowNonZero: false });
  const staged = await runGit(['diff', '--cached', '--name-only'], { cwd: worktree, timeoutMs, allowNonZero: false });
  if (!staged.stdout.trim()) return null;
  await runGit([
    '-c', `user.name=${authorName}`,
    '-c', `user.email=${authorEmail}`,
    '-c', 'commit.gpgsign=false',
    'commit', '--no-verify', '-m', message,
  ], { cwd: worktree, timeoutMs, allowNonZero: false });
  const shaRes = await runGit(['rev-parse', 'HEAD'], { cwd: worktree, timeoutMs, allowNonZero: false });
  return shaRes.stdout.trim();
}

export async function pushCommit({ worktree, remoteUrl, sourceBranch, timeoutMs = 300000 }) {
  const res = await runGit(['push', remoteUrl, `HEAD:refs/heads/${sourceBranch}`], {
    cwd: worktree, timeoutMs, allowNonZero: false,
  });
  return res;
}

export async function listRemoteRefs(remoteUrl, { timeoutMs = 60000 } = {}) {
  const res = await runGit(['ls-remote', '--heads', remoteUrl], { timeoutMs, allowNonZero: true });
  const refs = new Map();
  if (res.code === 0) {
    for (const line of res.stdout.split('\n')) {
      const [sha, ref] = line.trim().split(/\s+/);
      if (sha && ref) refs.set(ref.replace(/^refs\/heads\//, ''), sha);
    }
  }
  return refs;
}

export async function getHeadSha(worktree) {
  const res = await runGit(['rev-parse', 'HEAD'], { cwd: worktree, allowNonZero: false });
  return res.stdout.trim();
}

export function generateRunSuffix() {
  return randomId(2);
}

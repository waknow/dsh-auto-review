import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function runGit(args, { cwd, env } = {}) {
  try {
    return execFileSync('git', args, {
      cwd,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 32 * 1024 * 1024,
    }).trim();
  } catch (err) {
    const detail = [
      `git ${args.join(' ')} failed (status=${err.status})`,
      err.stdout ? `stdout:\n${err.stdout}` : '',
      err.stderr ? `stderr:\n${err.stderr}` : '',
      err.message,
    ].filter(Boolean).join('\n');
    const wrapped = new Error(detail);
    wrapped.status = err.status;
    wrapped.stdout = err.stdout;
    wrapped.stderr = err.stderr;
    throw wrapped;
  }
}

function writeGitconfig(home) {
  fs.mkdirSync(home, { recursive: true });
  const cfg = path.join(home, '.gitconfig');
  if (!fs.existsSync(cfg)) {
    fs.writeFileSync(cfg, [
      '[user]',
      '\tname = Fixture User',
      '\temail = fixture@example.com',
      '[init]',
      '\tdefaultBranch = main',
      '[commit]',
      '\tgpgsign = false',
      '[advice]',
      '\tdetachedHead = false',
      '',
    ].join('\n'));
  }
  return cfg;
}

export class GitFixture {
  constructor(options = {}) {
    this.root = options.root || fs.mkdtempSync(path.join(os.tmpdir(), 'auto-review-git-'));
    fs.mkdirSync(this.root, { recursive: true });
    this.home = options.home || path.join(this.root, 'home');
    const gitconfig = writeGitconfig(this.home);
    this.originDir = path.join(this.root, 'origin.git');
    this.workDir = path.join(this.root, 'work');
    this.defaultAuthor = options.defaultAuthor || { name: 'Test User', email: 'tester@example.com' };
    this.clock = Math.floor(Date.now() / 1000) - 300;
    this.env = {
      PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
      HOME: this.home,
      GIT_CONFIG_GLOBAL: gitconfig,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      LANG: 'C.UTF-8',
      LC_ALL: 'C.UTF-8',
    };
    this.#init(options);
  }

  #init(options) {
    runGit(['init', '--bare', '-b', 'main', this.originDir], { env: this.env });
    runGit(['init', '-b', 'main', this.workDir], { env: this.env });
    runGit(['remote', 'add', 'origin', this.originDir], { cwd: this.workDir, env: this.env });
    this.configureWork();
    if (options.initial !== false) {
      const files = options.initialFiles || { 'README.md': '# Fixture project\n' };
      this.pushCommit(files, options.initialMessage || 'chore: initial commit');
    }
  }

  configureWork() {
    this.git(['config', 'user.name', this.defaultAuthor.name]);
    this.git(['config', 'user.email', this.defaultAuthor.email]);
    this.git(['config', 'commit.gpgsign', 'false']);
    this.git(['config', 'core.autocrlf', 'false']);
    this.git(['config', 'advice.detachedHead', 'false']);
  }

  nextDate() {
    this.clock += 2;
    return new Date(this.clock * 1000).toISOString();
  }

  git(args, options = {}) {
    return runGit(args, { cwd: options.cwd || this.workDir, env: options.env || this.env });
  }

  originGit(args, options = {}) {
    return runGit(['--git-dir', this.originDir, ...args], { cwd: options.cwd || this.root, env: options.env || this.env });
  }

  #identityEnv(author, date) {
    const a = author || this.defaultAuthor;
    const committer = a.committer || a;
    const when = date || this.nextDate();
    return {
      ...this.env,
      GIT_AUTHOR_NAME: a.name,
      GIT_AUTHOR_EMAIL: a.email,
      GIT_COMMITTER_NAME: committer.name || a.name,
      GIT_COMMITTER_EMAIL: committer.email || a.email,
      GIT_AUTHOR_DATE: when,
      GIT_COMMITTER_DATE: when,
    };
  }

  writeFiles(files) {
    if (!files) return;
    for (const [rel, content] of Object.entries(files)) {
      const target = path.join(this.workDir, rel);
      if (content === null || content === undefined) {
        if (fs.existsSync(target)) fs.rmSync(target, { force: true });
        continue;
      }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    }
  }

  currentBranch() {
    return this.git(['rev-parse', '--abbrev-ref', 'HEAD']);
  }

  headSha(branch) {
    if (branch) return this.git(['rev-parse', `refs/heads/${branch}`]);
    return this.git(['rev-parse', 'HEAD']);
  }

  commit(files, message, options = {}) {
    this.writeFiles(files);
    this.git(['add', '-A']);
    const args = ['commit', '-m', message];
    if (options.allowEmpty) args.push('--allow-empty');
    if (options.author) args.push(`--author=${options.author.name} <${options.author.email}>`);
    const date = options.date || this.nextDate();
    this.git(args, { env: this.#identityEnv(options.author, date) });
    return this.headSha();
  }

  pushCommit(files, message, options = {}) {
    let branch = options.branch;
    if (!branch) {
      try {
        branch = this.currentBranch();
      } catch {
        branch = options.initialBranch || 'main';
      }
    }
    if (!branch || branch === 'HEAD') branch = options.initialBranch || 'main';
    const sha = this.commit(files, message, options);
    if (options.push !== false) {
      const remoteBranch = options.pushBranch || branch;
      this.git(['push', '-q', 'origin', `HEAD:refs/heads/${remoteBranch}`]);
    }
    return sha;
  }

  checkout(branch, options = {}) {
    if (options.create) {
      const from = options.from || 'main';
      this.git(['checkout', '-q', '-b', branch, from]);
    } else {
      this.git(['checkout', '-q', branch]);
    }
    if (options.push) this.git(['push', '-q', 'origin', `refs/heads/${branch}:refs/heads/${branch}`]);
    return this.headSha();
  }

  createBranch(name, options = {}) {
    const from = options.from || this.currentBranch();
    if (options.checkout) {
      this.git(['checkout', '-q', '-b', name, from]);
    } else {
      this.git(['branch', name, from]);
    }
    const sha = this.git(['rev-parse', `refs/heads/${name}`]);
    if (options.push) this.git(['push', '-q', 'origin', `refs/heads/${name}:refs/heads/${name}`]);
    return sha;
  }

  deleteBranch(name, options = {}) {
    const remote = options.remote ?? true;
    const local = options.local ?? true;
    if (local) {
      if (this.currentBranch() === name) this.git(['checkout', '-q', options.fallbackBranch || 'main']);
      this.git(['branch', '-D', name]);
    }
    if (remote) this.git(['push', '-q', 'origin', '--delete', name]);
  }

  mergeBranch(branch, message, options = {}) {
    const cur = options.intoBranch || this.currentBranch();
    if (this.currentBranch() !== cur) this.git(['checkout', '-q', cur]);
    const date = options.date || this.nextDate();
    this.git(['merge', '--no-ff', '--no-edit', '-m', message, branch], {
      env: this.#identityEnv(options.author, date),
    });
    if (options.push !== false) this.git(['push', '-q', 'origin', `HEAD:refs/heads/${cur}`]);
    return this.headSha();
  }

  /**
   * Create a merge commit directly with git commit-tree (parents + current tree).
   * Useful for constructing a pure merge commit whose second parent is already
   * an ancestor of the first parent, so `rev-list base..tip` contains only the merge.
   */
  createMergeCommit(options = {}) {
    const branch = options.branch || this.currentBranch();
    const currentSha = this.git(['rev-parse', `refs/heads/${branch}`]);
    const parents = options.parents || [currentSha, this.git(['rev-parse', `${currentSha}~1`])];
    const tree = options.tree || this.git(['rev-parse', `${currentSha}^{tree}`]);
    const date = options.date || this.nextDate();
    const args = ['commit-tree', tree];
    for (const parent of parents) args.push('-p', parent);
    args.push('-m', options.message || `Merge branch into ${branch}`);
    const sha = this.git(args, { env: this.#identityEnv(options.author, date) });
    this.git(['update-ref', `refs/heads/${branch}`, sha]);
    this.git(['reset', '--hard', '-q', sha]);
    if (options.push !== false) this.git(['push', '-q', 'origin', `refs/heads/${branch}:refs/heads/${branch}`]);
    return sha;
  }

  amendCommit(files, message, options = {}) {
    if (files) this.writeFiles(files);
    this.git(['add', '-A']);
    const args = ['commit', '--amend', '-m', message];
    if (options.author) args.push(`--author=${options.author.name} <${options.author.email}>`);
    const date = options.date || this.nextDate();
    this.git(args, { env: this.#identityEnv(options.author, date) });
    return this.headSha();
  }

  forcePush(branch, options = {}) {
    const b = branch || this.currentBranch();
    this.git(['push', '-q', '--force', 'origin', `refs/heads/${b}:refs/heads/${b}`]);
    return this.headSha(b);
  }

  resetHard(rev) {
    this.git(['reset', '--hard', '-q', rev]);
    return this.headSha();
  }

  remoteRefs() {
    const out = this.originGit(['for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads']);
    const refs = {};
    if (!out) return refs;
    for (const line of out.split('\n')) {
      const idx = line.indexOf(' ');
      if (idx > 0) refs[line.slice(0, idx)] = line.slice(idx + 1);
    }
    return refs;
  }

  remoteBranches() {
    return Object.keys(this.remoteRefs()).sort();
  }

  remoteHead(branch) {
    return this.originGit(['rev-parse', '--verify', `refs/heads/${branch}`]);
  }

  hasRemoteBranch(branch) {
    return Object.prototype.hasOwnProperty.call(this.remoteRefs(), branch);
  }

  remoteCommit(branch) {
    const out = this.originGit(['log', '-1', '--format=%H%x00%an%x00%ae%x00%cn%x00%ce%x00%s%x00%B', `refs/heads/${branch}`]);
    const [sha, authorName, authorEmail, committerName, committerEmail, subject, body] = out.split('\0');
    return { sha, authorName, authorEmail, committerName, committerEmail, subject, body: body || '', message: body || '' };
  }

  remoteFile(branch, filePath) {
    return this.originGit(['show', `refs/heads/${branch}:${filePath}`]);
  }

  remoteFiles(branch) {
    const out = this.originGit(['diff-tree', '--no-commit-id', '--name-only', '-r', `refs/heads/${branch}`]);
    return out ? out.split('\n').filter(Boolean) : [];
  }

  remoteChangedFiles(branch, base) {
    const out = this.originGit(['diff', '--name-only', `${base}`, `refs/heads/${branch}`]);
    return out ? out.split('\n').filter(Boolean) : [];
  }

  remoteDiff(branch, base) {
    return this.originGit(['diff', `${base}`, `refs/heads/${branch}`]);
  }

  remoteRevList(rangeArgs) {
    const out = this.originGit(['rev-list', ...rangeArgs]);
    return out ? out.split('\n').filter(Boolean) : [];
  }

  cleanup() {
    fs.rmSync(this.root, { recursive: true, force: true });
  }
}

export async function createGitFixture(options = {}) {
  return new GitFixture(options);
}

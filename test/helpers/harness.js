import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createMockGitLab, DEFAULT_USER } from './mock-gitlab.js';
import { GitFixture } from './git-fixture.js';

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const CLI_PATH = path.join(PROJECT_ROOT, 'bin/auto-review.js');
export const FAKE_REVIEWER_PATH = path.join(PROJECT_ROOT, 'test/fixtures/fake-reviewer.js');
export const DEFAULT_TOKEN = 'e2e-test-token';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}

export function deepMerge(base, override) {
  if (!isPlainObject(override)) return override === undefined ? base : override;
  const out = isPlainObject(base) ? { ...base } : {};
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) {
      delete out[key];
      continue;
    }
    if (isPlainObject(value) && isPlainObject(out[key])) {
      out[key] = deepMerge(out[key], value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

export function listEntriesRecursive(root) {
  try {
    if (!fs.existsSync(root)) return [];
    return fs.readdirSync(root, { recursive: true });
  } catch {
    return [];
  }
}

export function readJsonLines(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return raw.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

export function findOriginRefsByPrefix(fixture, prefix) {
  const refs = fixture.remoteRefs();
  return Object.keys(refs).filter((name) => name.startsWith(prefix));
}

function writeHomeGitconfig(home) {
  fs.mkdirSync(home, { recursive: true });
  const cfg = path.join(home, '.gitconfig');
  if (!fs.existsSync(cfg)) {
    fs.writeFileSync(cfg, [
      '[user]',
      '\tname = Test User',
      '\temail = tester@example.com',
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

export class Harness {
  constructor(testContext, options = {}) {
    this.testContext = testContext;
    this.tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-review-e2e-'));
    this.home = path.join(this.tmpRoot, 'home');
    writeHomeGitconfig(this.home);
    this.stateDir = path.join(this.tmpRoot, 'state');
    this.cacheDir = path.join(this.tmpRoot, 'cache');
    this.logDir = path.join(this.tmpRoot, 'logs');
    this.reviewerLogPath = path.join(this.tmpRoot, 'reviewer-log.jsonl');
    this.reviewerMode = options.reviewerMode || 'clean';
    this.token = options.token || DEFAULT_TOKEN;
    this.user = { ...DEFAULT_USER, ...(options.user || {}) };
    this.mock = null;
    this.fixtures = [];
    this.configPath = path.join(this.tmpRoot, 'config.json');
    this.configOverrides = options.config || {};
    this.extraReviewerEnv = {};
    this.cleanedUp = false;
  }

  async init() {
    this.mock = await createMockGitLab({ token: this.token, user: this.user });
    this.writeConfig();
    if (this.testContext?.after) {
      this.testContext.after(async () => {
        await this.cleanup();
      });
    }
    return this;
  }

  baseConfig() {
    return {
      gitlab: {
        baseUrl: this.mock.baseUrl,
        token: this.token,
        tokenEnv: 'GITLAB_TOKEN',
        useGlabConfig: false,
        projectLookbackDays: 30,
        authorScope: 'all',
        authorEmails: [],
        authorNames: [],
        includeProjects: [],
        excludeProjects: [],
        includeArchived: false,
        maxProjects: 50,
      },
      review: {
        initialLookbackDays: 0,
        maxCommitsPerReview: 20,
        maxDiffBytes: 120000,
        extraInstructions: 'E2E-EXTRA-INSTRUCTIONS',
        reviewer: {
          backend: 'custom',
          command: process.execPath,
          args: [FAKE_REVIEWER_PATH],
          timeoutMs: 15000,
          reportDir: '.auto-review',
          reportFile: 'report.json',
        },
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
        stateDir: this.stateDir,
        cacheDir: this.cacheDir,
        logDir: this.logDir,
        maxParallel: 1,
        cloneFilter: '',
        gitTimeoutMs: 120000,
      },
    };
  }

  writeConfig(overrides = this.configOverrides) {
    const config = deepMerge(this.baseConfig(), overrides || {});
    fs.writeFileSync(this.configPath, `${JSON.stringify(config, null, 2)}\n`);
    return config;
  }

  baseEnv() {
    return {
      PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
      HOME: this.home,
      GIT_CONFIG_GLOBAL: path.join(this.home, '.gitconfig'),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      TMPDIR: this.tmpRoot,
      LANG: 'C.UTF-8',
      LC_ALL: 'C.UTF-8',
      NO_COLOR: '1',
      FORCE_COLOR: '0',
      FAKE_REVIEWER_MODE: this.reviewerMode,
      FAKE_REVIEWER_LOG: this.reviewerLogPath,
      ...this.extraReviewerEnv,
    };
  }

  async cli(command, options = {}) {
    const argv = Array.isArray(command) ? command : [command];
    const args = [CLI_PATH, ...argv, '--config', this.configPath, ...(options.args || [])];
    const timeoutMs = options.timeoutMs ?? 120000;
    const env = { ...this.baseEnv(), ...(options.env || {}) };
    return await new Promise((resolve) => {
      const startedAt = Date.now();
      execFile(
        process.execPath,
        args,
        { cwd: options.cwd || PROJECT_ROOT, env, timeout: timeoutMs, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
        (error, stdout, stderr) => {
          const code = error ? (typeof error.code === 'number' ? error.code : null) : 0;
          resolve({
            code,
            signal: error?.signal || null,
            killed: Boolean(error?.killed),
            timedOut: error?.killed && error?.signal === 'SIGTERM',
            stdout: stdout || '',
            stderr: stderr || '',
            durationMs: Date.now() - startedAt,
            command: args,
          });
        },
      );
    });
  }

  addProject(options = {}) {
    const id = Number(options.id ?? 145);
    const pathWithNamespace = options.pathWithNamespace || `rdc/project-${id}`;
    const defaultBranch = options.defaultBranch || 'main';
    const root = options.repoRoot || path.join(this.tmpRoot, 'repos', String(id));
    const fixture = new GitFixture({
      root,
      home: this.home,
      initialFiles: options.initialFiles || {
        'README.md': `# ${pathWithNamespace}\n`,
        'src/app.js': "export function add(a, b) { return a + b; }\n",
      },
      initialMessage: options.initialMessage || 'chore: initial commit',
      defaultAuthor: options.defaultAuthor || { name: 'Test User', email: 'tester@example.com' },
    });
    this.fixtures.push(fixture);
    for (const branch of options.extraBranches || []) {
      if (typeof branch === 'string') fixture.createBranch(branch, { from: defaultBranch, push: true });
      else fixture.createBranch(branch.name, { from: branch.from || defaultBranch, push: true });
    }
    const project = this.mock.addProject({
      id,
      path_with_namespace: pathWithNamespace,
      default_branch: defaultBranch,
      ssh_url_to_repo: fixture.originDir,
      repoPath: fixture.originDir,
      archived: options.archived ?? false,
      permissions: options.permissions,
    });
    if (options.events !== false) {
      const pushEvent = this.mock.addPushEvent(id, {
        ref: defaultBranch,
        commitTo: fixture.remoteHead(defaultBranch),
        createdAt: options.eventCreatedAt || new Date().toISOString(),
      });
      options.onEvent?.(pushEvent);
    }
    return { project, fixture, git: fixture, id };
  }

  setReviewerMode(mode) {
    this.reviewerMode = mode;
  }

  setReviewerEnv(env) {
    this.extraReviewerEnv = { ...this.extraReviewerEnv, ...env };
  }

  get statePath() {
    return path.join(this.stateDir, 'state.json');
  }

  stateRaw() {
    try {
      return fs.readFileSync(this.statePath, 'utf8');
    } catch {
      return null;
    }
  }

  readState() {
    const raw = this.stateRaw();
    if (raw == null) throw new Error(`state.json not found at ${this.statePath}`);
    return JSON.parse(raw);
  }

  reviewerInvocations() {
    return readJsonLines(this.reviewerLogPath);
  }

  clearReviewerLog() {
    fs.rmSync(this.reviewerLogPath, { force: true });
  }

  async cleanup() {
    if (this.cleanedUp) return;
    this.cleanedUp = true;
    try {
      if (this.mock) await this.mock.stop();
    } catch {
      // ignore
    }
    for (const fixture of this.fixtures) {
      try {
        fixture.cleanup();
      } catch {
        // ignore
      }
    }
    fs.rmSync(this.tmpRoot, { recursive: true, force: true });
  }
}

export async function createHarness(testContext, options = {}) {
  const harness = new Harness(testContext, options);
  await harness.init();
  return harness;
}

export function assertAuthenticated(mock, expectedToken) {
  for (const request of mock.requests) {
    if (!request.path.startsWith('/api/v4')) continue;
    const auth = String(request.headers.authorization || '');
    const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : null;
    const supplied = request.headers['private-token'] || bearer || null;
    if (supplied !== expectedToken) {
      throw new Error(`Unauthenticated request: ${request.method} ${request.path} (supplied=${supplied})`);
    }
  }
}

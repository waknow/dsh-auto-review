import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deepMerge, expandHome, resolveFrom } from './util.js';

export const PROJECT_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

export const DEFAULT_REVIEWER_CONFIG = {
  backend: 'dsh',
  command: 'dsh',
  args: [],
  profile: 'headless',
  permissionMode: 'workspace-write',
  approvalPolicy: 'never',
  apiKeyEnv: 'OPENCODE_GO_API_KEY',
  credentialsFile: '~/.dsh/.credentials.yaml',
  timeoutMs: 900000,
  reportDir: '.auto-review',
  reportFile: 'report.json',
  extraArgs: [],
};

export const DEFAULT_CONFIG = {
  gitlab: {
    baseUrl: 'https://gitlab.next-stage.com.cn',
    username: 'zhumq',
    tokenEnv: 'GITLAB_TOKEN',
    token: '',
    useGlabConfig: true,
    projectLookbackDays: 30,
    authorScope: 'all',
    authorEmails: [],
    authorNames: [],
    includeProjects: [],
    excludeProjects: [],
    includeArchived: false,
    maxProjects: 50,
    eventsMaxPages: 30,
    minAccessLevel: 30,
  },
  review: {
    initialLookbackDays: 0,
    timeWindowSlackHours: 12,
    maxCommitsPerReview: 20,
    maxDiffBytes: 120000,
    extraInstructions: '',
    reviewer: structuredClone(DEFAULT_REVIEWER_CONFIG),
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
  bot: {
    name: 'auto-review',
    email: 'auto-review-bot@next-stage.com.cn',
  },
  runtime: {
    stateDir: '~/.local/state/auto-review',
    cacheDir: '~/.cache/auto-review',
    logDir: '',
    maxParallel: 1,
    cloneFilter: 'blob:none',
    gitTimeoutMs: 300000,
    keepWorktrees: false,
    runLogKeep: 60,
  },
  schedule: {
    cron: '30 2 * * *',
    timeZone: 'Asia/Shanghai',
    proxy: 'http://127.0.0.1:7890',
    noProxy: 'gitlab.next-stage.com.cn,192.168.1.200,next-stage.com.cn,localhost,127.0.0.1,::1',
    nodeExtraCaCerts: '',
  },
};

export function resolveConfigPath(explicitPath, env = process.env) {
  if (explicitPath) return path.resolve(explicitPath);
  if (env.AUTO_REVIEW_CONFIG) return path.resolve(env.AUTO_REVIEW_CONFIG);
  return path.join(PROJECT_ROOT, 'config.json');
}

/**
 * Load config.json (if present), merge over defaults, resolve paths.
 */
export function loadConfig(explicitPath, options = {}) {
  const env = options.env || process.env;
  const configPath = resolveConfigPath(explicitPath, env);
  let fileConfig = {};
  let exists = false;
  if (fs.existsSync(configPath)) {
    exists = true;
    try {
      fileConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch (err) {
      throw new Error(`配置文件解析失败 ${configPath}: ${err.message}`);
    }
  } else if (explicitPath) {
    throw new Error(`配置文件不存在: ${configPath}`);
  }
  const config = deepMerge(DEFAULT_CONFIG, fileConfig || {});
  const baseDir = path.dirname(configPath);

  config.runtime.stateDir = resolveFrom(baseDir, config.runtime.stateDir);
  config.runtime.cacheDir = resolveFrom(baseDir, config.runtime.cacheDir);
  if (!config.runtime.logDir) config.runtime.logDir = path.join(config.runtime.stateDir, 'logs');
  else config.runtime.logDir = resolveFrom(baseDir, config.runtime.logDir);
  if (config.review.reviewer.credentialsFile) {
    config.review.reviewer.credentialsFile = resolveFrom(baseDir, expandHome(config.review.reviewer.credentialsFile));
  }
  if (!Array.isArray(config.review.reviewer.args)) config.review.reviewer.args = [];
  if (!Array.isArray(config.review.reviewer.extraArgs)) config.review.reviewer.extraArgs = [];
  config.gitlab.baseUrl = String(config.gitlab.baseUrl || '').replace(/\/+$/, '');

  Object.defineProperty(config, '_meta', {
    value: {
      configPath,
      configExists: exists,
      baseDir,
      projectRoot: PROJECT_ROOT,
      stateFile: path.join(config.runtime.stateDir, 'state.json'),
      reposDir: path.join(config.runtime.cacheDir, 'repos'),
      worktreesDir: path.join(config.runtime.cacheDir, 'worktrees'),
      runsDir: path.join(config.runtime.stateDir, 'runs'),
      cronWrapper: path.join(config.runtime.stateDir, 'run-nightly.sh'),
      cronLog: path.join(config.runtime.logDir, 'cron.log'),
      cronLogKeep: config.runtime.runLogKeep,
    },
    enumerable: false,
    writable: false,
  });
  return config;
}

export function configMeta(config) {
  return config._meta;
}

export function validateConfig(config) {
  const errors = [];
  if (!/^https?:\/\//.test(config.gitlab.baseUrl || '')) errors.push('gitlab.baseUrl 必须以 http(s):// 开头');
  if (!['all', 'self'].includes(config.gitlab.authorScope)) errors.push('gitlab.authorScope 只能是 all 或 self');
  if (!['source', 'default'].includes(config.output.targetBranch)) errors.push('output.targetBranch 只能是 source 或 default');
  if (!['dsh', 'custom'].includes(config.review.reviewer.backend)) errors.push('review.reviewer.backend 只能是 dsh 或 custom');
  if (!(config.review.reviewer.timeoutMs > 0)) errors.push('review.reviewer.timeoutMs 必须大于 0');
  if (!(config.gitlab.projectLookbackDays > 0)) errors.push('gitlab.projectLookbackDays 必须大于 0');
  return errors;
}

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deepMerge, resolveFrom, isPlainObject, jsonPretty, randomId } from './util.js';
import { normalizeCronExpression, parseCronExpression } from './schedule.js';

export const PROJECT_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

export const DEFAULT_CONFIG = {
  workspace: {
    /** Explicit workspace project filters (id / title / path / basename, * glob). Empty = all workspace projects. */
    includeProjects: [],
    excludeProjects: [],
    /** Skip workspace projects whose git origin is not the configured GitLab host. */
    requireGitLabRemote: true,
    includeArchived: false,
    remote: 'origin',
  },
  gitlab: {
    baseUrl: 'https://gitlab.next-stage.com.cn',
    username: 'zhumq',
    tokenEnv: 'GITLAB_TOKEN',
    token: '',
    useGlabConfig: true,
    authorScope: 'all',
    authorEmails: [],
    authorNames: [],
    apiTimeoutMs: 30000,
  },
  review: {
    initialLookbackDays: 0,
    timeWindowSlackHours: 12,
    maxCommitsPerReview: 20,
    maxDiffBytes: 120000,
    extraInstructions: '',
    /** Stale/lease timeout for an active review and the maximum review-session turn budget. */
    timeoutMs: 900000,
    reportDir: '.auto-review',
    reportFile: 'report.json',
    /** Agent preset for the review session; empty = the profile default preset. */
    agentPreset: '',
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
    /** Maximum concurrent active reviews; 0 = unlimited. */
    maxParallel: 0,
    gitTimeoutMs: 300000,
    runLogKeep: 60,
  },
  schedule: {
    enabled: true,
    cron: '30 2 * * *',
    timeZone: 'Asia/Shanghai',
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
  if (config.runtime.cacheDir) config.runtime.cacheDir = resolveFrom(baseDir, config.runtime.cacheDir);
  if (!config.runtime.logDir) config.runtime.logDir = path.join(config.runtime.stateDir, 'logs');
  else config.runtime.logDir = resolveFrom(baseDir, config.runtime.logDir);
  config.gitlab.baseUrl = String(config.gitlab.baseUrl || '').replace(/\/+$/, '');
  for (const key of ['includeProjects', 'excludeProjects']) {
    if (!Array.isArray(config.workspace[key])) config.workspace[key] = [];
  }
  if (typeof config.workspace.remote !== 'string' || config.workspace.remote.trim() === '') config.workspace.remote = 'origin';
  if (!Array.isArray(config.gitlab.authorEmails)) config.gitlab.authorEmails = [];
  if (!Array.isArray(config.gitlab.authorNames)) config.gitlab.authorNames = [];
  if (!Array.isArray(config.output.labels)) config.output.labels = [];
  if (!Array.isArray(config.output.issueLabels)) config.output.issueLabels = [];
  if (!Array.isArray(config.output.skipBranches)) config.output.skipBranches = [];

  Object.defineProperty(config, '_meta', {
    value: {
      configPath,
      configExists: exists,
      baseDir,
      projectRoot: PROJECT_ROOT,
      stateFile: path.join(config.runtime.stateDir, 'state.json'),
      runsDir: path.join(config.runtime.stateDir, 'runs'),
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
  if (!(Number(config.review.timeoutMs) > 0)) errors.push('review.timeoutMs 必须大于 0');
  const cronValue = config.schedule?.cron;
  if (typeof cronValue === 'string' && cronValue.trim() !== '') {
    try {
      parseCronExpression(normalizeCronExpression(cronValue));
    } catch (err) {
      errors.push(`schedule.cron 无效: ${err.message}`);
    }
  } else {
    errors.push('schedule.cron 不能为空');
  }
  const tzValue = config.schedule?.timeZone;
  if (typeof tzValue === 'string' && tzValue.trim() !== '') {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tzValue.trim() }).format(new Date());
    } catch {
      errors.push('schedule.timeZone 不是有效的 IANA 时区');
    }
  } else {
    errors.push('schedule.timeZone 不能为空');
  }
  return errors.filter(Boolean);
}

/**
 * Editable configuration fields exposed by the Web configuration page.
 * The same schema drives type validation and list normalization on the Host;
 * fields not listed here are preserved in config.json when the UI saves.
 */
export const EDITABLE_CONFIG_SCHEMA = {
  'workspace.includeProjects': { type: 'string[]' },
  'workspace.excludeProjects': { type: 'string[]' },
  'workspace.requireGitLabRemote': { type: 'boolean' },
  'workspace.includeArchived': { type: 'boolean' },
  'workspace.remote': { type: 'string', nonEmpty: true },
  'gitlab.baseUrl': { type: 'string', nonEmpty: true, check: (v) => /^https?:\/\//.test(v), message: 'gitlab.baseUrl 必须以 http(s):// 开头' },
  'gitlab.username': { type: 'string' },
  'gitlab.token': { type: 'string', secret: true },
  'gitlab.tokenEnv': { type: 'string' },
  'gitlab.useGlabConfig': { type: 'boolean' },
  'gitlab.authorScope': { type: 'enum', values: ['all', 'self'] },
  'gitlab.authorEmails': { type: 'string[]' },
  'gitlab.authorNames': { type: 'string[]' },
  'gitlab.apiTimeoutMs': { type: 'number', integer: true, min: 1 },
  'review.initialLookbackDays': { type: 'number', integer: true, min: 0 },
  'review.timeWindowSlackHours': { type: 'number', min: 0 },
  'review.maxCommitsPerReview': { type: 'number', integer: true, min: 1 },
  'review.maxDiffBytes': { type: 'number', integer: true, min: 1 },
  'review.extraInstructions': { type: 'string' },
  'review.timeoutMs': { type: 'number', integer: true, min: 1 },
  'review.reportDir': { type: 'string', nonEmpty: true },
  'review.reportFile': { type: 'string', nonEmpty: true },
  'review.agentPreset': { type: 'string' },
  'output.branchPrefix': { type: 'string' },
  'output.skipBranches': { type: 'string[]' },
  'output.targetBranch': { type: 'enum', values: ['source', 'default'] },
  'output.assignToSelf': { type: 'boolean' },
  'output.requestSelfReview': { type: 'boolean' },
  'output.labels': { type: 'string[]' },
  'output.createIssueWhenNoFix': { type: 'boolean' },
  'output.issueLabels': { type: 'string[]' },
  'bot.name': { type: 'string', nonEmpty: true },
  'bot.email': { type: 'string' },
  'runtime.stateDir': { type: 'string', nonEmpty: true },
  'runtime.cacheDir': { type: 'string' },
  'runtime.logDir': { type: 'string' },
  'runtime.maxParallel': { type: 'number', integer: true, min: 0 },
  'runtime.gitTimeoutMs': { type: 'number', integer: true, min: 1 },
  'runtime.runLogKeep': { type: 'number', integer: true, min: 1 },
  'schedule.enabled': { type: 'boolean' },
  'schedule.cron': { type: 'string', nonEmpty: true },
  'schedule.timeZone': { type: 'string', nonEmpty: true },
};

function configError(message, code = 'invalid-config') {
  const err = new Error(message);
  err.code = code;
  return err;
}

function getConfigPathValue(obj, dotted) {
  let current = obj;
  for (const part of String(dotted).split('.')) {
    if (!isPlainObject(current)) return undefined;
    current = current[part];
  }
  return current;
}

function setConfigPathValue(obj, dotted, value) {
  const parts = String(dotted).split('.');
  let current = obj;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const part = parts[i];
    if (!isPlainObject(current[part])) current[part] = {};
    current = current[part];
  }
  current[parts[parts.length - 1]] = value;
}

function ensureConfigSections(merged) {
  for (const key of Object.keys(DEFAULT_CONFIG)) {
    if (isPlainObject(DEFAULT_CONFIG[key]) && !isPlainObject(merged[key])) {
      merged[key] = structuredClone(DEFAULT_CONFIG[key]);
    }
  }
  return merged;
}

function normalizeEditableConfig(config) {
  const out = structuredClone(config);
  for (const [key, spec] of Object.entries(EDITABLE_CONFIG_SCHEMA)) {
    const value = getConfigPathValue(out, key);
    if (spec.type === 'string[]' && Array.isArray(value)) {
      setConfigPathValue(out, key, value.map((item) => String(item).trim()).filter(Boolean));
    } else if (spec.type === 'string' && typeof value === 'string' && !spec.secret && key !== 'review.extraInstructions') {
      setConfigPathValue(out, key, value.trim());
    }
  }
  return out;
}

/** Validate an editable config object without touching the file system. */
export function validateEditableConfig(config) {
  const errors = [];
  if (!isPlainObject(config)) return ['配置必须是一个对象'];
  for (const [key, spec] of Object.entries(EDITABLE_CONFIG_SCHEMA)) {
    const value = getConfigPathValue(config, key);
    if (value === undefined) {
      errors.push(`${key} 缺失`);
      continue;
    }
    if (spec.type === 'string') {
      if (typeof value !== 'string') { errors.push(`${key} 必须是字符串`); continue; }
      if (spec.nonEmpty && value.trim() === '') { errors.push(`${key} 不能为空`); continue; }
      if (spec.check && !spec.check(value)) { errors.push(spec.message || `${key} 格式不正确`); }
    } else if (spec.type === 'string[]') {
      if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) errors.push(`${key} 必须是字符串数组`);
    } else if (spec.type === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value)) errors.push(`${key} 必须是数字`);
      else {
        if (spec.integer && !Number.isInteger(value)) errors.push(`${key} 必须是整数`);
        if (spec.min !== undefined && value < spec.min) errors.push(`${key} 必须 >= ${spec.min}`);
        if (spec.max !== undefined && value > spec.max) errors.push(`${key} 必须 <= ${spec.max}`);
      }
    } else if (spec.type === 'boolean') {
      if (typeof value !== 'boolean') errors.push(`${key} 必须是布尔值`);
    } else if (spec.type === 'enum') {
      if (!spec.values.includes(value)) errors.push(`${key} 只能是 ${spec.values.join(' / ')}`);
    }
  }
  const cronValue = getConfigPathValue(config, 'schedule.cron');
  if (typeof cronValue === 'string' && cronValue.trim() !== '') {
    try {
      parseCronExpression(normalizeCronExpression(cronValue));
    } catch (err) {
      errors.push(`schedule.cron 无效: ${err.message}`);
    }
  }
  const tzValue = getConfigPathValue(config, 'schedule.timeZone');
  if (typeof tzValue === 'string' && tzValue.trim() !== '') {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tzValue.trim() }).format(new Date());
    } catch {
      errors.push('schedule.timeZone 不是有效的 IANA 时区');
    }
  }
  return errors;
}

/**
 * Read the editable config merged over defaults, keeping raw (unexpanded) paths
 * and masking the GitLab token for the Web UI.
 */
export function loadEditableConfig(configPath) {
  const filePath = path.resolve(configPath);
  const exists = fs.existsSync(filePath);
  let raw = {};
  if (exists) {
    try {
      raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (err) {
      throw configError(`配置文件解析失败 ${filePath}: ${err.message}`);
    }
    if (!isPlainObject(raw)) throw configError(`配置文件必须是 JSON 对象: ${filePath}`);
  }
  const merged = ensureConfigSections(deepMerge(DEFAULT_CONFIG, raw));
  const tokenConfigured = isPlainObject(merged.gitlab) && typeof merged.gitlab.token === 'string' && merged.gitlab.token.trim() !== '';
  const safe = structuredClone(merged);
  if (isPlainObject(safe.gitlab)) safe.gitlab.token = '';
  return { path: filePath, exists, config: safe, tokenConfigured };
}

/**
 * Validate and atomically save editable configuration fields. Unknown keys in the
 * existing config file are preserved, and an empty token keeps the stored token
 * unless clearToken is true.
 */
export function saveEditableConfig(configPath, inputConfig, options = {}) {
  const filePath = path.resolve(configPath);
  if (!isPlainObject(inputConfig)) throw configError('配置必须是一个对象');
  let raw = {};
  if (fs.existsSync(filePath)) {
    try {
      raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (err) {
      throw configError(`配置文件解析失败 ${filePath}: ${err.message}`);
    }
    if (!isPlainObject(raw)) throw configError(`配置文件必须是 JSON 对象: ${filePath}`);
  }
  const current = ensureConfigSections(deepMerge(DEFAULT_CONFIG, raw));
  const candidate = structuredClone(current);
  for (const key of Object.keys(EDITABLE_CONFIG_SCHEMA)) {
    if (key === 'gitlab.token') continue;
    const value = getConfigPathValue(inputConfig, key);
    if (value !== undefined) setConfigPathValue(candidate, key, structuredClone(value));
  }
  const inputToken = getConfigPathValue(inputConfig, 'gitlab.token');
  if (typeof inputToken === 'string' && inputToken !== '') {
    setConfigPathValue(candidate, 'gitlab.token', inputToken);
  } else if (options.clearToken === true) {
    setConfigPathValue(candidate, 'gitlab.token', '');
  } else {
    setConfigPathValue(candidate, 'gitlab.token', getConfigPathValue(current, 'gitlab.token') || '');
  }
  const normalized = normalizeEditableConfig(candidate);
  const errors = validateEditableConfig(normalized);
  if (errors.length) throw configError(`配置校验失败: ${errors.join('; ')}`);

  const out = isPlainObject(raw) ? structuredClone(raw) : {};
  for (const key of Object.keys(EDITABLE_CONFIG_SCHEMA)) {
    setConfigPathValue(out, key, structuredClone(getConfigPathValue(normalized, key)));
  }
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${randomId(2)}`;
  try {
    fs.writeFileSync(tmp, jsonPretty(out), { mode: 0o600 });
    const loaded = loadConfig(tmp);
    const domainErrors = validateConfig(loaded);
    if (domainErrors.length) throw configError(`配置校验失败: ${domainErrors.join('; ')}`);
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
  return loadEditableConfig(filePath);
}

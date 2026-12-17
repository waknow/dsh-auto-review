import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { URL } from 'node:url';
import { expandHome } from './util.js';

function loadTrustedCa() {
  const parts = [];
  try {
    if (typeof tls.getCACertificates === 'function') {
      const system = tls.getCACertificates('system');
      if (Array.isArray(system) && system.length) parts.push(...system);
    }
  } catch { /* ignore */ }
  if (parts.length === 0) {
    for (const file of ['/etc/ssl/certs/ca-certificates.crt', '/etc/pki/tls/certs/ca-bundle.crt']) {
      try {
        if (fs.existsSync(file)) { parts.push(fs.readFileSync(file, 'utf8')); break; }
      } catch { /* ignore */ }
    }
  }
  const extra = process.env.NODE_EXTRA_CA_CERTS;
  if (extra && fs.existsSync(extra)) {
    try { parts.push(fs.readFileSync(extra, 'utf8')); } catch { /* ignore */ }
  }
  return parts.length ? parts : undefined;
}

export class GitLabError extends Error {
  constructor(message, info = {}) {
    super(message);
    this.name = 'GitLabError';
    this.status = info.status;
    this.body = info.body;
    this.method = info.method;
    this.apiPath = info.apiPath;
  }
}

export function parseGlabConfigToken(text, host) {
  const lines = String(text || '').split(/\r?\n/);
  let inHosts = false;
  let hostsIndent = -1;
  let hostIndent = -1;
  let currentHost = null;
  for (const raw of lines) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    const indent = raw.match(/^ */)[0].length;
    const line = raw.trim();
    if (!inHosts) {
      if (/^hosts:\s*$/.test(line)) {
        inHosts = true;
        hostsIndent = indent;
        hostIndent = -1;
        currentHost = null;
      }
      continue;
    }
    if (indent <= hostsIndent) {
      inHosts = false;
      currentHost = null;
      continue;
    }
    if (hostIndent === -1) hostIndent = indent;
    if (indent === hostIndent && line.endsWith(':')) {
      currentHost = line.slice(0, -1).trim().replace(/^['"]|['"]$/g, '');
      continue;
    }
    if (currentHost === host && indent > hostIndent) {
      const m = /^token:\s*(.*)$/.exec(line);
      if (m) return m[1].trim().replace(/^['"]|['"]$/g, '');
    }
  }
  return null;
}

export function resolveGitLabToken(config, options = {}) {
  const env = options.env || process.env;
  const cfg = config.gitlab || config;
  if (cfg.token) return { token: cfg.token, source: 'config' };
  const envName = cfg.tokenEnv || 'GITLAB_TOKEN';
  if (env[envName]) return { token: env[envName], source: `env:${envName}` };
  if (cfg.useGlabConfig !== false) {
    const glabPath = options.glabConfigPath || expandHome('~/.config/glab-cli/config.yml');
    try {
      const text = fs.readFileSync(glabPath, 'utf8');
      const host = new URL(cfg.baseUrl).hostname;
      const token = parseGlabConfigToken(text, host) || parseGlabConfigToken(text, cfg.baseUrl);
      if (token) return { token, source: `glab:${host}` };
    } catch { /* ignore */ }
  }
  throw new Error(`未找到 GitLab token：请设置环境变量 ${envName}、配置 gitlab.token，或确认 glab 已登录 ${cfg.baseUrl}`);
}

export class GitLabClient {
  constructor(options = {}) {
    const { baseUrl, token, logger, timeoutMs = 30000 } = options;
    if (!baseUrl) throw new Error('GitLabClient 需要 baseUrl');
    if (!token) throw new Error('GitLabClient 需要 token');
    this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    this.apiBase = /\/api\/v4$/.test(this.baseUrl) ? this.baseUrl : `${this.baseUrl}/api/v4`;
    this.token = token;
    this.logger = logger || null;
    this.timeoutMs = timeoutMs;
    // 内网 GitLab 必须直连：使用显式 Agent 绕过 Node 的 NODE_USE_ENV_PROXY 环境代理；
    // 同时加载系统 CA 与 NODE_EXTRA_CA_CERTS，保证 cron 等最小环境下也能校验内网证书。
    const httpsOptions = { keepAlive: false };
    const ca = loadTrustedCa();
    if (ca) httpsOptions.ca = ca;
    this.httpsAgent = new https.Agent(httpsOptions);
    this.httpAgent = new http.Agent({ keepAlive: false });
  }

  async request(method, apiPath, options = {}) {
    const { query, body, timeoutMs = this.timeoutMs } = options;
    const upper = method.toUpperCase();
    let url = `${this.apiBase}${apiPath}`;
    if (query && Object.keys(query).length > 0) {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(query)) {
        if (v === undefined || v === null) continue;
        qs.append(k, String(v));
      }
      const s = qs.toString();
      if (s) url += `?${s}`;
    }
    const target = new URL(url);
    const isHttps = target.protocol === 'https:';
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const headers = {
      'PRIVATE-TOKEN': this.token,
      Accept: 'application/json',
      'User-Agent': 'auto-review/0.1',
    };
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(payload.length);
    }
    const transport = isHttps ? https : http;

    const response = await new Promise((resolve, reject) => {
      const req = transport.request({
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (isHttps ? 443 : 80),
        path: `${target.pathname}${target.search}`,
        method: upper,
        headers,
        timeout: timeoutMs,
        agent: isHttps ? this.httpsAgent : this.httpAgent,
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
      });
      req.on('timeout', () => {
        req.destroy(new Error(`GitLab API 超时 (${timeoutMs}ms): ${upper} ${apiPath}`));
      });
      req.on('error', (err) => reject(err));
      if (payload) req.write(payload);
      req.end();
    });

    let parsed = null;
    if (response.text) {
      const ct = String(response.headers['content-type'] || '');
      if (ct.includes('json') || response.text.trim().startsWith('{') || response.text.trim().startsWith('[')) {
        try { parsed = JSON.parse(response.text); } catch { parsed = null; }
      }
    }
    if (response.status >= 200 && response.status < 300) return parsed;
    const detail = parsed && typeof parsed === 'object'
      ? (parsed.message || parsed.error || parsed.error_description || JSON.stringify(parsed))
      : (response.text || '').slice(0, 300);
    throw new GitLabError(`GitLab API ${upper} ${apiPath} 失败: HTTP ${response.status} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`, {
      status: response.status, body: parsed, method: upper, apiPath,
    });
  }

  async getCurrentUser() {
    return this.request('GET', '/user');
  }

  async getUserEvents({ userId, after, maxPages = 30, perPage = 100 }) {
    const all = [];
    for (let page = 1; page <= maxPages; page++) {
      const data = await this.request('GET', `/users/${userId}/events`, {
        query: { after, per_page: perPage, page, sort: 'desc' },
      });
      if (!Array.isArray(data) || data.length === 0) break;
      let reachedOlder = false;
      for (const ev of data) {
        if (after && ev.created_at && ev.created_at < after) {
          reachedOlder = true;
          continue;
        }
        all.push(ev);
      }
      if (data.length < perPage || reachedOlder) break;
    }
    return all;
  }

  async getProject(idOrPath) {
    const key = typeof idOrPath === 'number' || /^\d+$/.test(String(idOrPath))
      ? String(idOrPath)
      : encodeURIComponent(String(idOrPath));
    return this.request('GET', `/projects/${key}`);
  }

  async listBranches(projectId, { maxPages = 50, perPage = 100 } = {}) {
    const all = [];
    for (let page = 1; page <= maxPages; page++) {
      const data = await this.request('GET', `/projects/${projectId}/repository/branches`, {
        query: { per_page: perPage, page },
      });
      if (!Array.isArray(data) || data.length === 0) break;
      all.push(...data);
      if (data.length < perPage) break;
    }
    return all;
  }

  async createMergeRequest(projectId, payload) {
    return this.request('POST', `/projects/${projectId}/merge_requests`, { body: payload });
  }

  async findOpenMergeRequest(projectId, sourceBranch) {
    const data = await this.request('GET', `/projects/${projectId}/merge_requests`, {
      query: { state: 'opened', source_branch: sourceBranch, per_page: 100 },
    });
    if (!Array.isArray(data)) return null;
    return data.find((mr) => mr.source_branch === sourceBranch) || null;
  }

  async createIssue(projectId, payload) {
    return this.request('POST', `/projects/${projectId}/issues`, { body: payload });
  }

  async getProjectBranch(projectId, branch) {
    return this.request('GET', `/projects/${projectId}/repository/branches/${encodeURIComponent(branch)}`);
  }
}

export function createGitLabClient({ config, logger, env = process.env } = {}) {
  const { token, source } = resolveGitLabToken(config, { env });
  if (logger) logger.debug(`GitLab token 来源: ${source}`);
  return new GitLabClient({
    baseUrl: config.gitlab.baseUrl,
    token,
    logger,
    timeoutMs: config.gitlab.apiTimeoutMs || 30000,
  });
}

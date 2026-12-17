import http from 'node:http';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

export const DEFAULT_USER = {
  id: 42,
  username: 'tester',
  name: 'Test User',
  email: 'tester@example.com',
  commit_email: 'tester@example.com',
  state: 'active',
};

function summarizeUser(user) {
  return {
    id: user.id,
    username: user.username,
    name: user.name,
    email: user.email,
    commit_email: user.commit_email || user.email,
    state: user.state || 'active',
  };
}

function normalizeLabels(labels) {
  if (labels == null) return [];
  if (Array.isArray(labels)) return labels.map(String);
  return String(labels).split(',').map((s) => s.trim()).filter(Boolean);
}

function toInt(value, fallback) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Minimal in-process Mock GitLab API (node:http) for e2e tests.
 * Only the endpoints needed by auto-review's GitLab client are implemented,
 * with permissive GitLab-compatible response shapes.
 */
export class MockGitLab {
  constructor(options = {}) {
    this.token = options.token ?? 'test-token';
    this.requireAuth = options.requireAuth ?? true;
    this.user = { ...DEFAULT_USER, ...(options.user || {}) };
    this.projects = new Map();
    this.events = [];
    this.mergeRequests = [];
    this.issues = [];
    this.requests = [];
    this.failures = [];
    this.branchOverrides = new Map();
    this.nextMrIid = toInt(options.nextMrIid, 1);
    this.nextIssueIid = toInt(options.nextIssueIid, 1);
    this.server = null;
    this.port = null;
    this.baseUrl = null;
    if (options.projects) {
      for (const project of options.projects) this.addProject(project);
    }
    if (options.events) {
      for (const event of options.events) this.addEvent(event);
    }
  }

  addProject(project) {
    const id = Number(project.id);
    const pathWithNamespace = project.path_with_namespace || project.pathWithNamespace || `group/project-${id}`;
    const repoPath = project.repoPath || project.repo_path || project.ssh_url_to_repo || null;
    const p = {
      id,
      name: project.name || pathWithNamespace.split('/').pop(),
      path: project.path || pathWithNamespace.split('/').pop(),
      path_with_namespace: pathWithNamespace,
      default_branch: project.default_branch || project.defaultBranch || 'main',
      archived: project.archived ?? false,
      visibility: project.visibility || 'private',
      web_url: project.web_url || project.webUrl || `http://mock-gitlab.local/${pathWithNamespace}`,
      ssh_url_to_repo: repoPath,
      http_url_to_repo: project.http_url_to_repo || repoPath,
      repoPath,
      permissions: project.permissions || {
        project_access: { access_level: 40 },
        group_access: { access_level: 40 },
      },
      namespace: project.namespace || {
        id: 1,
        name: pathWithNamespace.split('/')[0] || 'group',
        path: pathWithNamespace.split('/')[0] || 'group',
        kind: 'group',
        full_path: pathWithNamespace.split('/')[0] || 'group',
      },
      ...project,
    };
    // Keep repoPath / ssh_url_to_repo coherent unless explicitly overridden.
    if (!p.repoPath) p.repoPath = repoPath;
    if (!p.ssh_url_to_repo) p.ssh_url_to_repo = p.repoPath;
    this.projects.set(String(id), p);
    return p;
  }

  addEvent(event) {
    const author = event.author ? { ...this.user, ...event.author } : summarizeUser(this.user);
    const e = {
      ...event,
      id: event.id ?? this.events.length + 1,
      project_id: Number(event.project_id ?? event.projectId),
      action_name: event.action_name || event.actionName || 'pushed to',
      target_type: event.target_type ?? event.targetType ?? null,
      target_title: event.target_title ?? event.targetTitle ?? null,
      target_id: event.target_id ?? null,
      author_id: author.id,
      author,
      created_at: event.created_at || event.createdAt || new Date().toISOString(),
      push_data: event.push_data || (event.ref || event.commit_to || event.commitTo ? {
        commit_count: event.commit_count ?? 1,
        action: event.action || 'pushed',
        ref_type: 'branch',
        commit_from: event.commit_from ?? null,
        commit_to: event.commit_to ?? event.commitTo ?? null,
        ref: event.ref || 'main',
        commit_title: event.commit_title || 'commit',
      } : null),
    };
    e.project_id = Number(e.project_id);
    this.events.push(e);
    return e;
  }

  addPushEvent(projectId, options = {}) {
    const project = this.projects.get(String(projectId));
    return this.addEvent({
      project_id: Number(projectId),
      action_name: options.actionName || 'pushed to',
      target_type: null,
      target_title: null,
      created_at: options.createdAt || new Date().toISOString(),
      author: options.author,
      push_data: {
        commit_count: options.commitCount ?? 1,
        action: options.action || 'pushed',
        ref_type: 'branch',
        commit_from: options.commitFrom ?? null,
        commit_to: options.commitTo ?? null,
        ref: options.ref || project?.default_branch || 'main',
        commit_title: options.commitTitle || 'test commit',
      },
    });
  }

  addMergeRequestEvent(projectId, options = {}) {
    return this.addEvent({
      project_id: Number(projectId),
      action_name: options.actionName || 'opened',
      target_type: 'MergeRequest',
      target_title: options.targetTitle || 'Test MR',
      target_id: options.targetIid || 1,
      created_at: options.createdAt || new Date().toISOString(),
      author: options.author,
    });
  }

  setEvents(events) {
    this.events = [];
    for (const event of events) this.addEvent(event);
  }

  setBranchOverride(projectId, branches) {
    this.branchOverrides.set(String(projectId), branches);
  }

  failNext(spec) {
    const { method, path, status = 500, body = { message: 'Injected failure' }, count = 1 } = spec;
    let matcher;
    if (path instanceof RegExp) matcher = path;
    else if (typeof path === 'function') matcher = { test: (p) => path(p) };
    else matcher = new RegExp(String(path));
    this.failures.push({
      method: method ? String(method).toUpperCase() : null,
      path: matcher,
      status,
      body,
      remaining: count,
    });
    return this;
  }

  resetRequests() {
    this.requests = [];
  }

  requestsMatching(method, pattern) {
    const re = pattern instanceof RegExp ? pattern : new RegExp(String(pattern));
    return this.requests.filter((r) => (!method || r.method === String(method).toUpperCase()) && re.test(r.path));
  }

  mrCreateAttempts() {
    return this.requests.filter((r) => r.method === 'POST' && /\/merge_requests$/.test(r.path));
  }

  issueCreateAttempts() {
    return this.requests.filter((r) => r.method === 'POST' && /\/issues$/.test(r.path));
  }

  branchTipsFromRepo(projectId) {
    const project = this.projects.get(String(projectId));
    const repo = project?.repoPath || project?.ssh_url_to_repo;
    if (!repo || !fs.existsSync(repo)) return {};
    try {
      const out = execFileSync('git', ['--git-dir', repo, 'for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads'], {
        encoding: 'utf8',
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      }).trim();
      const tips = {};
      if (!out) return tips;
      for (const line of out.split('\n')) {
        const idx = line.indexOf(' ');
        if (idx > 0) tips[line.slice(0, idx)] = line.slice(idx + 1);
      }
      return tips;
    } catch {
      return {};
    }
  }

  async start() {
    if (this.server) return this.baseUrl;
    this.server = http.createServer((req, res) => {
      this.#handle(req, res).catch((err) => {
        try {
          if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ message: String(err?.stack || err) }));
        } catch {
          // ignore
        }
      });
    });
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', resolve);
    });
    this.port = this.server.address().port;
    this.baseUrl = `http://127.0.0.1:${this.port}`;
    return this.baseUrl;
  }

  async stop() {
    if (!this.server) return;
    const server = this.server;
    this.server = null;
    await new Promise((resolve) => {
      server.close(() => resolve());
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    });
  }

  async #handle(req, res) {
    const host = req.headers.host || `127.0.0.1:${this.port}`;
    const url = new URL(req.url, `http://${host}`);
    const pathname = url.pathname;
    const query = Object.fromEntries(url.searchParams.entries());
    const rawBody = await this.#readBody(req);
    let body = null;
    if (rawBody) {
      try {
        body = JSON.parse(rawBody);
      } catch {
        body = rawBody;
      }
    }
    const record = {
      method: req.method,
      path: pathname,
      rawUrl: req.url,
      query,
      headers: { ...req.headers },
      body,
      at: new Date().toISOString(),
    };
    this.requests.push(record);

    if (this.requireAuth && pathname.startsWith('/api/v4')) {
      const auth = String(req.headers.authorization || '');
      const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : null;
      const supplied = req.headers['private-token'] || req.headers['job-token'] || bearer || null;
      if (supplied !== this.token) {
        return this.#send(res, 401, { message: '401 Unauthorized' }, record);
      }
    }

    const failure = this.#matchFailure(req.method, pathname);
    if (failure) {
      record.injected = true;
      return this.#send(res, failure.status, failure.body, record);
    }

    try {
      const result = this.#route(req.method, pathname, query, body, record);
      if (!result) {
        return this.#send(res, 404, { message: `404 Not Found: ${req.method} ${pathname}` }, record);
      }
      return this.#send(res, result.status, result.body, record, result.headers);
    } catch (err) {
      const status = err?.status || 500;
      return this.#send(res, status, err?.body || { message: String(err?.message || err) }, record);
    }
  }

  #readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });
  }

  #send(res, status, body, record, headers = {}) {
    record.status = status;
    record.responseBody = body;
    const payload = body === undefined ? '' : JSON.stringify(body);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(payload),
      ...headers,
    });
    res.end(payload);
  }

  #matchFailure(method, pathname) {
    for (const failure of this.failures) {
      if (failure.remaining <= 0) continue;
      if (failure.method && failure.method !== method) continue;
      if (!failure.path.test(pathname)) continue;
      failure.remaining -= 1;
      return { status: failure.status, body: typeof failure.body === 'function' ? failure.body() : failure.body };
    }
    return null;
  }

  #findProject(rawId) {
    const id = decodeURIComponent(String(rawId));
    if (this.projects.has(id)) return this.projects.get(id);
    for (const project of this.projects.values()) {
      if (project.path_with_namespace === id) return project;
      if (project.path_with_namespace.toLowerCase() === id.toLowerCase()) return project;
    }
    return null;
  }

  #parseProjectPath(segments) {
    // segments starts right after 'projects'
    if (segments.length === 0) return { project: null, tail: [] };
    let project = this.#findProject(segments[0]);
    let tail = segments.slice(1);
    if (!project && segments.length >= 2) {
      const combined = this.#findProject(`${segments[0]}/${segments[1]}`);
      if (combined) {
        project = combined;
        tail = segments.slice(2);
      }
    }
    return { project, tail };
  }

  #paginate(list, query, pathname) {
    const perPage = Math.min(Math.max(toInt(query.per_page, 20), 1), 100);
    const page = Math.max(toInt(query.page, 1), 1);
    const total = list.length;
    const totalPages = Math.max(Math.ceil(total / perPage), 1);
    const start = (page - 1) * perPage;
    const items = list.slice(start, start + perPage);
    const headers = {
      'x-total': String(total),
      'x-total-pages': String(totalPages),
      'x-page': String(page),
      'x-per-page': String(perPage),
      'x-next-page': page < totalPages ? String(page + 1) : '',
      'x-prev-page': page > 1 ? String(page - 1) : '',
    };
    const links = [];
    const linkUrl = (p) => `${this.baseUrl}/api/v4${pathname}?page=${p}&per_page=${perPage}`;
    if (page > 1) links.push(`<${linkUrl(page - 1)}>; rel="prev"`);
    if (page < totalPages) links.push(`<${linkUrl(page + 1)}>; rel="next"`);
    if (links.length) headers.link = links.join(', ');
    return { items, headers };
  }

  #branchesFor(project) {
    if (this.branchOverrides.has(String(project.id))) {
      return this.branchOverrides.get(String(project.id));
    }
    if (project.branches) return project.branches;
    const repo = project.repoPath || project.ssh_url_to_repo;
    if (!repo || !fs.existsSync(repo)) return [];
    let out = '';
    try {
      out = execFileSync(
        'git',
        ['--git-dir', repo, 'for-each-ref', '--format=%(refname:short)%09%(objectname)%09%(contents:subject)%09%(committerdate:iso-strict)', 'refs/heads'],
        { encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
      ).trim();
    } catch {
      return [];
    }
    if (!out) return [];
    return out.split('\n').map((line) => {
      const [name, sha, subject, date] = line.split('\t');
      return {
        name,
        merged: false,
        protected: false,
        default: name === project.default_branch,
        can_push: true,
        commit: {
          id: sha,
          short_id: sha.slice(0, 8),
          title: subject || '',
          message: subject || '',
          author_name: '',
          author_email: '',
          authored_date: date || '',
          committer_name: '',
          committer_email: '',
          committed_date: date || '',
        },
        web_url: `${this.baseUrl}/${project.path_with_namespace}/-/tree/${encodeURIComponent(name)}`,
      };
    }).sort((a, b) => a.name.localeCompare(b.name));
  }

  #route(method, pathname, query, body, record) {
    if (!pathname.startsWith('/api/v4/') && pathname !== '/api/v4') return null;
    const sub = pathname.slice('/api/v4'.length);
    const segments = sub.split('/').filter(Boolean).map((s) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    });
    if (segments.length === 0) return { status: 200, body: { message: 'Mock GitLab API' } };

    if (method === 'GET' && segments[0] === 'version') {
      return { status: 200, body: { version: '17.0.0-mock', revision: 'mock' } };
    }
    if (method === 'GET' && segments[0] === 'user' && segments.length === 1) {
      return { status: 200, body: summarizeUser(this.user) };
    }
    if (method === 'GET' && segments[0] === 'users' && segments.length === 2 && segments[1] === String(this.user.id)) {
      return { status: 200, body: summarizeUser(this.user) };
    }
    if (method === 'GET' && segments[0] === 'users' && segments[2] === 'events') {
      const userId = segments[1];
      if (userId !== String(this.user.id)) return { status: 404, body: { message: '404 User Not Found' } };
      let list = [...this.events];
      if (query.after) {
        const after = new Date(query.after);
        if (!Number.isNaN(after.getTime())) list = list.filter((e) => new Date(e.created_at) >= after);
      }
      if (query.before) {
        const before = new Date(query.before);
        if (!Number.isNaN(before.getTime())) list = list.filter((e) => new Date(e.created_at) <= before);
      }
      if (query.action) list = list.filter((e) => e.action_name === query.action);
      list.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
      const { items, headers } = this.#paginate(list, query, pathname);
      return { status: 200, body: items, headers };
    }
    if (method === 'GET' && segments[0] === 'projects' && segments.length === 1) {
      let list = [...this.projects.values()];
      if (query.search) {
        const q = String(query.search).toLowerCase();
        list = list.filter((p) => p.path_with_namespace.toLowerCase().includes(q) || p.name.toLowerCase().includes(q));
      }
      if (query.archived === 'true') list = list.filter((p) => p.archived);
      if (query.archived === 'false') list = list.filter((p) => !p.archived);
      list.sort((a, b) => a.id - b.id);
      const { items, headers } = this.#paginate(list, query, pathname);
      return { status: 200, body: items, headers };
    }
    if (segments[0] === 'projects' && segments.length >= 2) {
      const { project, tail } = this.#parseProjectPath(segments.slice(1));
      if (!project) return { status: 404, body: { message: '404 Project Not Found' } };
      return this.#routeProject(method, project, tail, query, body, pathname, record);
    }
    return null;
  }

  #routeProject(method, project, tail, query, body, pathname, record) {
    if (tail.length === 0 && method === 'GET') {
      return { status: 200, body: project };
    }
    if (tail[0] === 'repository' && tail[1] === 'branches') {
      if (method === 'GET' && tail.length === 2) {
        let list = this.#branchesFor(project);
        if (query.search) {
          const q = String(query.search);
          list = list.filter((b) => b.name.includes(q));
        }
        const { items, headers } = this.#paginate(list, query, pathname);
        return { status: 200, body: items, headers };
      }
      if (method === 'GET' && tail.length >= 3) {
        const branchName = tail.slice(2).join('/');
        const branch = this.#branchesFor(project).find((b) => b.name === branchName);
        if (!branch) return { status: 404, body: { message: '404 Branch Not Found' } };
        return { status: 200, body: branch };
      }
    }
    if (tail[0] === 'repository' && tail[1] === 'commits' && method === 'GET' && tail.length === 2) {
      const repo = project.repoPath || project.ssh_url_to_repo;
      const ref = query.ref_name || project.default_branch;
      let list = [];
      try {
        const out = execFileSync('git', ['--git-dir', repo, 'log', '--format=%H%x09%h%x09%an%x09%ae%x09%aI%x09%s', ref], { encoding: 'utf8' }).trim();
        if (out) {
          list = out.split('\n').map((line) => {
            const [id, shortId, authorName, authorEmail, authoredDate, title] = line.split('\t');
            return { id, short_id: shortId, title, message: title, author_name: authorName, author_email: authorEmail, authored_date: authoredDate, committed_date: authoredDate };
          });
        }
      } catch {
        list = [];
      }
      const { items, headers } = this.#paginate(list, query, pathname);
      return { status: 200, body: items, headers };
    }
    if (tail[0] === 'merge_requests') {
      if (method === 'POST' && tail.length === 1) {
        return this.#createMergeRequest(project, body || {});
      }
      if (method === 'GET' && tail.length === 1) {
        let list = this.mergeRequests.filter((mr) => mr.project_id === project.id);
        if (query.source_branch) list = list.filter((mr) => mr.source_branch === query.source_branch);
        if (query.target_branch) list = list.filter((mr) => mr.target_branch === query.target_branch);
        if (query.state && query.state !== 'all') list = list.filter((mr) => mr.state === query.state);
        list = [...list].sort((a, b) => b.iid - a.iid);
        const { items, headers } = this.#paginate(list, query, pathname);
        return { status: 200, body: items, headers };
      }
      if (tail.length === 2) {
        const iid = toInt(tail[1], -1);
        const mr = this.mergeRequests.find((m) => m.project_id === project.id && m.iid === iid);
        if (!mr) return { status: 404, body: { message: '404 Merge Request Not Found' } };
        if (method === 'GET') return { status: 200, body: mr };
        if (method === 'PUT') {
          this.#applyMrUpdate(mr, body || {});
          return { status: 200, body: mr };
        }
      }
    }
    if (tail[0] === 'issues') {
      if (method === 'POST' && tail.length === 1) {
        return this.#createIssue(project, body || {});
      }
      if (method === 'GET' && tail.length === 1) {
        let list = this.issues.filter((issue) => issue.project_id === project.id);
        if (query.state && query.state !== 'all') list = list.filter((issue) => issue.state === query.state);
        list = [...list].sort((a, b) => b.iid - a.iid);
        const { items, headers } = this.#paginate(list, query, pathname);
        return { status: 200, body: items, headers };
      }
      if (tail.length === 2) {
        const iid = toInt(tail[1], -1);
        const issue = this.issues.find((i) => i.project_id === project.id && i.iid === iid);
        if (!issue) return { status: 404, body: { message: '404 Issue Not Found' } };
        if (method === 'GET') return { status: 200, body: issue };
      }
    }
    return null;
  }

  #assigneesFor(ids) {
    if (!Array.isArray(ids) || ids.length === 0) return [];
    const user = summarizeUser(this.user);
    return ids.map((id) => (Number(id) === user.id ? user : { id: Number(id), username: `user-${id}`, name: `User ${id}` }));
  }

  #createMergeRequest(project, body) {
    const missing = [];
    if (!body.source_branch) missing.push('source_branch');
    if (!body.target_branch) missing.push('target_branch');
    if (!body.title) missing.push('title');
    if (missing.length) {
      return { status: 400, body: { message: `400 Bad Request: missing ${missing.join(', ')}` } };
    }
    const assigneeIds = Array.isArray(body.assignee_ids)
      ? body.assignee_ids
      : body.assignee_id != null ? [body.assignee_id] : [];
    const reviewerIds = Array.isArray(body.reviewer_ids)
      ? body.reviewer_ids
      : body.reviewer_id != null ? [body.reviewer_id] : [];
    const iid = this.nextMrIid++;
    const assignees = this.#assigneesFor(assigneeIds);
    const reviewers = this.#assigneesFor(reviewerIds);
    const tips = this.branchTipsFromRepo(project.id);
    const mr = {
      id: 100000 + iid,
      iid,
      project_id: project.id,
      title: body.title,
      description: body.description || '',
      state: 'opened',
      source_branch: body.source_branch,
      target_branch: body.target_branch,
      source_project_id: project.id,
      target_project_id: project.id,
      author: summarizeUser(this.user),
      assignee: assignees[0] || null,
      assignees,
      reviewers,
      labels: normalizeLabels(body.labels),
      web_url: `${this.baseUrl}/${project.path_with_namespace}/-/merge_requests/${iid}`,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      merge_status: 'can_be_merged',
      detailed_merge_status: 'mergeable',
      sha: tips[body.source_branch] || null,
      has_conflicts: false,
      draft: false,
      remove_source_branch: body.remove_source_branch ?? false,
    };
    this.mergeRequests.push(mr);
    return { status: 201, body: mr };
  }

  #applyMrUpdate(mr, body) {
    if (body.title != null) mr.title = body.title;
    if (body.description != null) mr.description = body.description;
    if (body.target_branch != null) mr.target_branch = body.target_branch;
    if (body.state != null) mr.state = body.state;
    if (body.assignee_ids != null) {
      const assignees = this.#assigneesFor(body.assignee_ids);
      mr.assignees = assignees;
      mr.assignee = assignees[0] || null;
    }
    if (body.reviewer_ids != null) mr.reviewers = this.#assigneesFor(body.reviewer_ids);
    if (body.labels != null) mr.labels = normalizeLabels(body.labels);
    mr.updated_at = new Date().toISOString();
  }

  #createIssue(project, body) {
    if (!body.title) {
      return { status: 400, body: { message: '400 Bad Request: missing title' } };
    }
    const assigneeIds = Array.isArray(body.assignee_ids)
      ? body.assignee_ids
      : body.assignee_id != null ? [body.assignee_id] : [];
    const assignees = this.#assigneesFor(assigneeIds);
    const iid = this.nextIssueIid++;
    const issue = {
      id: 200000 + iid,
      iid,
      project_id: project.id,
      title: body.title,
      description: body.description || '',
      state: 'opened',
      author: summarizeUser(this.user),
      assignee: assignees[0] || null,
      assignees,
      labels: normalizeLabels(body.labels),
      web_url: `${this.baseUrl}/${project.path_with_namespace}/-/issues/${iid}`,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    this.issues.push(issue);
    return { status: 201, body: issue };
  }
}

export async function createMockGitLab(options = {}) {
  const mock = new MockGitLab(options);
  await mock.start();
  return mock;
}

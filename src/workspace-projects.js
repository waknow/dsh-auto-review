import path from 'node:path';
import { globToRegExp } from './util.js';
import { inspectRepository } from './git.js';

/**
 * Parse a git remote URL into a GitLab host and project path.
 * Supports scp-like (git@host:group/repo.git), ssh://, http(s)://.
 * Local filesystem remotes return null.
 */
export function parseGitRemoteUrl(rawUrl) {
  const url = String(rawUrl || '').trim();
  if (!url) return null;
  let host = '';
  let repoPath = '';
  let protocol = '';
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(url)) {
    let parsed;
    try { parsed = new URL(url); } catch { return null; }
    if (!parsed.hostname) return null;
    protocol = parsed.protocol.replace(/:$/, '');
    host = parsed.hostname.toLowerCase();
    repoPath = decodeURIComponent(parsed.pathname || '');
  } else {
    const match = /^(?:[^@\s]+@)?([^:\s]+):(.+)$/.exec(url);
    if (!match) return null;
    protocol = 'ssh';
    host = match[1].toLowerCase();
    repoPath = match[2];
  }
  repoPath = repoPath.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/i, '');
  if (!repoPath) return null;
  return { host, pathWithNamespace: repoPath, protocol, rawUrl: url };
}

function candidateValues(project) {
  return [
    project.workspaceId,
    project.id,
    project.title,
    project.path,
    project.pathWithNamespace,
    project.gitlabPath,
    project.remoteUrl,
    project.name,
    project.path ? path.basename(project.path) : '',
  ].map((v) => String(v ?? '')).filter(Boolean);
}

export function matchesProjectFilter(project, filters) {
  const list = Array.isArray(filters) ? filters.map((v) => String(v ?? '').trim()).filter(Boolean) : [];
  if (!list.length) return true;
  const values = candidateValues(project);
  return list.some((filter) => {
    const regex = globToRegExp(filter);
    return values.some((value) => value === filter || regex.test(value));
  });
}

function gitlabHostOf(config) {
  try {
    const url = new URL(config.gitlab.baseUrl);
    return url.hostname.toLowerCase();
  } catch {
    return '';
  }
}

function normalizeWorkspace(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const dir = typeof source.path === 'string' ? source.path : '';
  const workspaceId = String(source.workspaceId ?? source.id ?? dir);
  return {
    workspaceId,
    title: typeof source.title === 'string' && source.title.trim() ? source.title.trim() : (dir ? path.basename(dir) : workspaceId),
    path: dir,
  };
}

/**
 * Discover maintainable projects from the DSH Workspace registry (or a supplied list).
 * Every returned row carries `eligible` and, when skipped, `skipReason`.
 */
export async function discoverWorkspaceProjects({ registry, workspaces, config, logger, projectFilters = [] } = {}) {
  let list;
  if (Array.isArray(workspaces)) list = workspaces;
  else if (registry && typeof registry.list === 'function') list = registry.list();
  else list = [];
  const explicitFilters = Array.isArray(projectFilters) ? projectFilters.map((v) => String(v ?? '').trim()).filter(Boolean) : [];
  const includeFilters = explicitFilters.length ? explicitFilters : (Array.isArray(config.workspace?.includeProjects) ? config.workspace.includeProjects : []);
  const excludeFilters = explicitFilters.length ? [] : (Array.isArray(config.workspace?.excludeProjects) ? config.workspace.excludeProjects : []);
  const remote = typeof config.workspace?.remote === 'string' && config.workspace.remote.trim() ? config.workspace.remote.trim() : 'origin';
  const requireGitLabRemote = config.workspace?.requireGitLabRemote !== false;
  const gitlabHost = gitlabHostOf(config);
  const seenRepos = new Map();
  const projects = [];

  for (const raw of Array.isArray(list) ? list : []) {
    const ws = normalizeWorkspace(raw);
    const base = {
      workspaceId: ws.workspaceId,
      id: ws.workspaceId,
      title: ws.title,
      path: ws.path,
      remote,
      eligible: true,
      skipReason: null,
      skipDetail: null,
      repositoryRoot: null,
      remoteUrl: null,
      remoteHost: null,
      pathWithNamespace: null,
      defaultBranch: raw?.defaultBranch || raw?.default_branch || null,
      gitlabProjectId: null,
      webUrl: null,
      sshUrl: null,
    };

    if (!matchesProjectFilter(base, includeFilters)) {
      projects.push({ ...base, eligible: false, skipReason: 'filtered', skipDetail: '不在 includeProjects 范围内' });
      continue;
    }
    if (excludeFilters.length && matchesProjectFilter(base, excludeFilters)) {
      projects.push({ ...base, eligible: false, skipReason: 'excluded', skipDetail: '命中 excludeProjects' });
      continue;
    }

    let info;
    try {
      info = await inspectRepository(ws.path, remote);
    } catch (err) {
      projects.push({ ...base, eligible: false, skipReason: 'git-error', skipDetail: err?.message || String(err) });
      continue;
    }
    if (!info.ok) {
      projects.push({ ...base, eligible: false, skipReason: info.reason || 'git-error', skipDetail: info.error || null });
      continue;
    }
    base.repositoryRoot = info.repositoryRoot;
    base.remoteUrl = info.remoteUrl;
    if (!info.remoteUrl) {
      projects.push({ ...base, eligible: false, skipReason: 'no-remote', skipDetail: `未配置 git remote ${remote}` });
      continue;
    }

    const parsed = parseGitRemoteUrl(info.remoteUrl);
    if (requireGitLabRemote && (!parsed || parsed.host !== gitlabHost)) {
      projects.push({
        ...base,
        eligible: false,
        skipReason: 'remote-not-gitlab',
        skipDetail: parsed ? `remote host ${parsed.host} 不是 GitLab ${gitlabHost}` : 'remote 不是 GitLab URL',
      });
      continue;
    }
    base.remoteHost = parsed?.host || null;
    base.pathWithNamespace = (parsed && (!requireGitLabRemote || parsed.host === gitlabHost))
      ? parsed.pathWithNamespace
      : (ws.title && ws.title.includes('/') ? ws.title : ws.title);
    if (!base.pathWithNamespace) {
      projects.push({ ...base, eligible: false, skipReason: 'unknown-gitlab-path', skipDetail: '无法从 remote 或项目标题解析 GitLab 项目路径' });
      continue;
    }

    const dedupeKey = parsed && parsed.pathWithNamespace
      ? (parsed.host === gitlabHost ? `gitlab:${parsed.host}/${parsed.pathWithNamespace}` : `remote:${info.remoteUrl}`)
      : `remote:${info.remoteUrl}`;
    if (seenRepos.has(dedupeKey)) {
      const other = seenRepos.get(dedupeKey);
      logger?.info?.(`跳过重复仓库工作区项目 ${ws.title}（${ws.path}）：与 ${other.title} 指向同一仓库`);
      projects.push({
        ...base,
        eligible: false,
        skipReason: 'duplicate',
        skipDetail: `与工作区项目 ${other.title} (${other.workspaceId}) 指向同一仓库`,
        duplicateOf: other.workspaceId,
      });
      continue;
    }
    seenRepos.set(dedupeKey, base);
    projects.push(base);
  }
  return projects;
}

export function eligibleProjects(projects) {
  return (Array.isArray(projects) ? projects : []).filter((p) => p && p.eligible !== false);
}

/** Merge GitLab API project details into a workspace project row. */
export function mergeGitLabProject(project, raw) {
  if (!raw || typeof raw !== 'object') return project;
  return {
    ...project,
    gitlabProjectId: raw.id ?? project.gitlabProjectId ?? null,
    pathWithNamespace: raw.path_with_namespace || project.pathWithNamespace,
    name: raw.name || project.name || project.title,
    defaultBranch: raw.default_branch || project.defaultBranch || null,
    webUrl: raw.web_url || project.webUrl || null,
    sshUrl: raw.ssh_url_to_repo || raw.sshUrl || project.sshUrl || null,
    httpUrl: raw.http_url_to_repo || project.httpUrl || null,
    archived: raw.archived === true,
  };
}

/** Resolve and cache GitLab project metadata for a workspace project. */
export async function resolveGitLabProject({ client, project, cache, logger }) {
  if (!client) return project;
  if (project.gitlabProjectId) return project;
  const lookup = project.pathWithNamespace || project.title;
  if (!lookup) return project;
  const key = String(lookup);
  if (cache && cache.has(key)) return mergeGitLabProject(project, cache.get(key));
  try {
    const raw = await client.getProject(key);
    if (cache) cache.set(key, raw);
    return mergeGitLabProject(project, raw);
  } catch (err) {
    logger?.warn?.(`获取 GitLab 项目信息失败 ${key}: ${err?.message || err}`);
    return project;
  }
}

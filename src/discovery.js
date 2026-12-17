import { globToRegExp } from './util.js';

export function normalizeProject(raw) {
  const permissions = raw.permissions || null;
  let accessLevel = null;
  if (permissions) {
    const levels = [permissions.project_access?.access_level, permissions.group_access?.access_level]
      .filter((n) => typeof n === 'number');
    if (levels.length) accessLevel = Math.max(...levels);
  }
  return {
    id: raw.id,
    pathWithNamespace: raw.path_with_namespace || raw.pathWithNamespace,
    name: raw.name || raw.path_with_namespace,
    defaultBranch: raw.default_branch || raw.defaultBranch || 'main',
    sshUrl: raw.ssh_url_to_repo || raw.sshUrl || null,
    httpUrl: raw.http_url_to_repo || raw.httpUrl || null,
    webUrl: raw.web_url || raw.webUrl || null,
    archived: !!raw.archived,
    accessLevel,
    lastActivityAt: raw.last_activity_at || raw.lastActivityAt || null,
    mergeRequestsEnabled: raw.merge_requests_enabled !== false,
  };
}

export function isRecentContributionEvent(ev) {
  const action = String(ev?.action_name || '');
  if (action.startsWith('pushed')) return true;
  if (ev?.target_type === 'MergeRequest' && ['opened', 'accepted', 'reopened', 'created'].includes(action)) return true;
  return false;
}

export function matchesAnyGlob(value, globs) {
  if (!Array.isArray(globs) || globs.length === 0) return false;
  return globs.some((g) => globToRegExp(g).test(value));
}

function isExcluded(project, config) {
  const excludes = config.gitlab.excludeProjects || [];
  if (!excludes.length) return false;
  const p = project.pathWithNamespace || '';
  const id = String(project.id);
  return excludes.some((item) => String(item) === id || String(item) === p || globToRegExp(String(item)).test(p));
}

function accessDenied(project, config) {
  const min = Number(config.gitlab.minAccessLevel ?? 30);
  if (!(min > 0)) return false;
  if (project.accessLevel === null || project.accessLevel === undefined) return false;
  return project.accessLevel < min;
}

/**
 * Discover projects: either explicit --project filters / includeProjects, or
 * projects with recent user contribution events within projectLookbackDays.
 */
export async function discoverProjects({ client, config, user, logger, projectFilters = [] }) {
  const explicit = (projectFilters && projectFilters.length ? projectFilters : null)
    || (config.gitlab.includeProjects && config.gitlab.includeProjects.length ? config.gitlab.includeProjects : null);
  const projects = [];
  const seen = new Set();

  if (explicit) {
    for (const item of explicit) {
      try {
        const raw = await client.getProject(typeof item === 'number' || /^\d+$/.test(String(item)) ? Number(item) : String(item));
        const project = normalizeProject(raw);
        if (!seen.has(project.id)) {
          seen.add(project.id);
          projects.push(project);
        }
      } catch (err) {
        logger.warn(`无法获取指定项目 ${item}: ${err.message}`);
      }
    }
    return projects.filter((p) => p.sshUrl);
  }

  const lookbackDays = Number(config.gitlab.projectLookbackDays) || 30;
  const after = new Date(Date.now() - lookbackDays * 86400000).toISOString();
  const events = await client.getUserEvents({
    userId: user.id,
    after,
    maxPages: config.gitlab.eventsMaxPages || 30,
  });
  logger.debug(`最近 ${lookbackDays} 天事件数: ${events.length}`);
  const latestByProject = new Map();
  for (const ev of events) {
    if (!isRecentContributionEvent(ev)) continue;
    const pid = Number(ev.project_id);
    if (!pid) continue;
    const ts = ev.created_at || '';
    if (!latestByProject.has(pid) || ts > latestByProject.get(pid)) latestByProject.set(pid, ts);
  }
  const ids = [...latestByProject.entries()].sort((a, b) => String(b[1]).localeCompare(String(a[1]))).map(([id]) => id);
  for (const pid of ids) {
    if (seen.has(pid)) continue;
    try {
      const raw = await client.getProject(pid);
      const project = normalizeProject(raw);
      project.lastActivityAt = project.lastActivityAt || latestByProject.get(pid);
      seen.add(pid);
      projects.push(project);
    } catch (err) {
      logger.warn(`项目 ${pid} 详情获取失败（可能无权限或已删除）: ${err.message}`);
    }
  }

  const filtered = [];
  for (const project of projects) {
    if (project.archived && !config.gitlab.includeArchived) {
      logger.info(`跳过归档项目 ${project.pathWithNamespace}`);
      continue;
    }
    if (isExcluded(project, config)) {
      logger.info(`跳过排除列表中的项目 ${project.pathWithNamespace}`);
      continue;
    }
    if (accessDenied(project, config)) {
      logger.warn(`跳过权限不足（access_level=${project.accessLevel}）的项目 ${project.pathWithNamespace}`);
      continue;
    }
    if (!project.sshUrl) {
      logger.warn(`跳过缺少 clone URL 的项目 ${project.pathWithNamespace}`);
      continue;
    }
    filtered.push(project);
  }
  filtered.sort((a, b) => String(b.lastActivityAt || '').localeCompare(String(a.lastActivityAt || '')));
  const maxProjects = Number(config.gitlab.maxProjects) || 50;
  if (filtered.length > maxProjects) {
    logger.warn(`发现项目数 ${filtered.length} 超过 maxProjects=${maxProjects}，将截断`);
  }
  return filtered.slice(0, maxProjects);
}

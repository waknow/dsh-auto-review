import fs from 'node:fs';
import path from 'node:path';
import { ensureDir, readJson, writeJsonAtomic, nowIso } from './util.js';

export function createEmptyState() {
  return {
    version: 2,
    lastRunAt: null,
    lastBaselineAt: null,
    projects: {},
    pendingMrs: {},
    activeReviews: {},
    lastRunSummary: null,
  };
}

export function normalizeState(state) {
  const base = createEmptyState();
  const s = state && typeof state === 'object' ? state : {};
  return {
    ...base,
    ...s,
    version: 2,
    projects: s.projects && typeof s.projects === 'object' ? s.projects : {},
    pendingMrs: s.pendingMrs && typeof s.pendingMrs === 'object' ? s.pendingMrs : {},
    activeReviews: s.activeReviews && typeof s.activeReviews === 'object' ? s.activeReviews : {},
  };
}

export function loadState(stateFile) {
  if (!fs.existsSync(stateFile)) return createEmptyState();
  let parsed;
  try {
    parsed = readJson(stateFile);
  } catch (err) {
    throw new Error(`state.json 解析失败 (${stateFile}): ${err.message}`);
  }
  return normalizeState(parsed);
}

export function saveState(stateFile, state) {
  ensureDir(path.dirname(stateFile));
  writeJsonAtomic(stateFile, state);
}

export function getProjectState(state, projectKey) {
  return state.projects[String(projectKey)] || null;
}

// State v1 keyed project entries by the numeric GitLab project id. State v2
// keys them by the stable DSH workspace project id. Existing v1 entries remain
// useful (seenRefs/reviewedCommits) until the next run migrates them, so read
// paths fall back to them without mutating the state.
export function findLegacyProjectState(state, project) {
  if (!state || typeof state !== 'object' || !state.projects || !project) return null;
  const workspaceId = project.workspaceId != null ? String(project.workspaceId) : '';
  if (workspaceId && state.projects[workspaceId]) return null;
  const projects = state.projects;
  const gitlabId = project.gitlabProjectId ?? project.projectId ?? null;
  if (gitlabId != null && gitlabId !== '') {
    const key = String(gitlabId);
    const entry = projects[key];
    if (entry && entry.workspaceId === undefined) return { key, entry };
  }
  const pathWithNamespace = project.pathWithNamespace || null;
  if (pathWithNamespace) {
    for (const [key, entry] of Object.entries(projects)) {
      if (!entry || entry.workspaceId !== undefined) continue;
      if (entry.pathWithNamespace === pathWithNamespace) return { key, entry };
    }
  }
  return null;
}

export function getProjectStateForProject(state, project) {
  if (!state || typeof state !== 'object' || !state.projects || !project) return null;
  const workspaceId = project.workspaceId != null ? String(project.workspaceId) : '';
  if (workspaceId && state.projects[workspaceId]) return state.projects[workspaceId];
  const legacy = findLegacyProjectState(state, project);
  return legacy ? legacy.entry : null;
}

// Move a legacy v1 entry under the current workspace project key so later runs
// keep its seenRefs/reviewedCommits history. Returns the migrated entry.
export function adoptLegacyProjectState(state, project) {
  if (!state || typeof state !== 'object' || !state.projects || !project) return null;
  const workspaceId = project.workspaceId != null ? String(project.workspaceId) : '';
  if (!workspaceId) return null;
  if (state.projects[workspaceId]) return state.projects[workspaceId];
  const legacy = findLegacyProjectState(state, project);
  if (!legacy) return null;
  const migrated = {
    ...legacy.entry,
    workspaceId,
    id: workspaceId,
    title: project.title || legacy.entry.title || null,
    path: project.path || legacy.entry.path || null,
    pathWithNamespace: project.pathWithNamespace || legacy.entry.pathWithNamespace || null,
    gitlabProjectId: project.gitlabProjectId ?? legacy.entry.gitlabProjectId ?? null,
    reviewEnabled: legacy.entry.reviewEnabled !== false,
  };
  state.projects[workspaceId] = migrated;
  const pending = state.pendingMrs && typeof state.pendingMrs === 'object' ? state.pendingMrs : {};
  if (!Object.prototype.hasOwnProperty.call(pending, legacy.key)) delete state.projects[legacy.key];
  return migrated;
}

export function upsertProjectState(state, projectKey, patch) {
  const key = String(projectKey);
  const prev = state.projects[key] || {
    workspaceId: key,
    id: key,
    title: null,
    path: null,
    pathWithNamespace: null,
    defaultBranch: null,
    seenRefs: {},
    reviewedCommits: [],
    lastScannedAt: null,
    lastReviewedAt: null,
    inScope: false,
    reviewEnabled: true,
    lastError: null,
  };
  const next = { ...prev, ...patch, workspaceId: key, id: key };
  state.projects[key] = next;
  return next;
}

// A project participates in scheduled/manual reviews unless it was explicitly
// disabled from the UI/API. Missing entries (including legacy v1 entries) are
// treated as enabled so existing installations keep working unchanged.
export function isProjectReviewEnabled(state, project) {
  const entry = getProjectStateForProject(state, project);
  return entry?.reviewEnabled !== false;
}

export function setProjectReviewEnabled(state, project, enabled) {
  if (!state || typeof state !== 'object' || !state.projects || !project) return null;
  const workspaceId = project.workspaceId != null ? String(project.workspaceId) : '';
  if (!workspaceId) return null;
  const prev = adoptLegacyProjectState(state, project) || getProjectStateForProject(state, project) || {};
  return upsertProjectState(state, workspaceId, {
    workspaceId,
    title: project.title || prev.title || null,
    path: project.path || prev.path || null,
    pathWithNamespace: project.pathWithNamespace || prev.pathWithNamespace || null,
    gitlabProjectId: project.gitlabProjectId ?? prev.gitlabProjectId ?? null,
    reviewEnabled: enabled === true,
  });
}

export function trimReviewedCommits(list, max = 3000) {
  const arr = Array.isArray(list) ? list : [];
  if (arr.length <= max) return arr;
  return arr.slice(arr.length - max);
}

export function markCommitsReviewed(state, projectKey, shas) {
  const key = String(projectKey);
  const prev = state.projects[key] || upsertProjectState(state, projectKey, {});
  const set = new Set(prev.reviewedCommits || []);
  for (const sha of shas || []) if (sha) set.add(sha);
  prev.reviewedCommits = trimReviewedCommits([...set]);
  return prev.reviewedCommits;
}

export function setPendingMr(state, projectKey, pending) {
  state.pendingMrs[String(projectKey)] = { ...pending, createdAt: pending.createdAt || nowIso() };
}

export function clearPendingMr(state, projectKey) {
  delete state.pendingMrs[String(projectKey)];
}

export function summarizeState(state) {
  const projects = Object.values(state.projects || {});
  return {
    lastRunAt: state.lastRunAt,
    lastBaselineAt: state.lastBaselineAt,
    totalProjects: projects.length,
    inScopeProjects: projects.filter((p) => p.inScope).length,
    pendingMrs: Object.keys(state.pendingMrs || {}).length,
    activeReviews: Object.keys(state.activeReviews || {}).length,
    lastRunSummary: state.lastRunSummary || null,
  };
}

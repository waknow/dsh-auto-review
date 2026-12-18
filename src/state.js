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
    lastError: null,
  };
  const next = { ...prev, ...patch, workspaceId: key, id: key };
  state.projects[key] = next;
  return next;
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
    lastRunSummary: state.lastRunSummary || null,
  };
}

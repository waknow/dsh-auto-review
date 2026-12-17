import fs from 'node:fs';
import path from 'node:path';
import { ensureDir, readJson, writeJsonAtomic, nowIso } from './util.js';

export function createEmptyState() {
  return {
    version: 1,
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
    version: 1,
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

export function getProjectState(state, projectId) {
  return state.projects[String(projectId)] || null;
}

export function upsertProjectState(state, projectId, patch) {
  const key = String(projectId);
  const prev = state.projects[key] || {
    id: Number(projectId),
    pathWithNamespace: null,
    defaultBranch: null,
    seenRefs: {},
    reviewedCommits: [],
    lastScannedAt: null,
    lastReviewedAt: null,
    inScope: false,
    lastError: null,
  };
  const next = { ...prev, ...patch, id: Number(projectId) };
  state.projects[key] = next;
  return next;
}

export function trimReviewedCommits(list, max = 3000) {
  const arr = Array.isArray(list) ? list : [];
  if (arr.length <= max) return arr;
  return arr.slice(arr.length - max);
}

export function markCommitsReviewed(state, projectId, shas) {
  const key = String(projectId);
  const prev = state.projects[key] || upsertProjectState(state, projectId, {});
  const set = new Set(prev.reviewedCommits || []);
  for (const sha of shas || []) if (sha) set.add(sha);
  prev.reviewedCommits = trimReviewedCommits([...set]);
  return prev.reviewedCommits;
}

export function setPendingMr(state, projectId, pending) {
  state.pendingMrs[String(projectId)] = { ...pending, createdAt: pending.createdAt || nowIso() };
}

export function clearPendingMr(state, projectId) {
  delete state.pendingMrs[String(projectId)];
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

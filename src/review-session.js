import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { sleep } from './util.js';
import { addWorktree, removeWorktree, deleteLocalBranch } from './git.js';

function service(ctx, name) {
  if (!ctx) return undefined;
  return typeof ctx.get === 'function' ? ctx.get(name) : ctx[name];
}

function sessionIdOf(agent, fallback) {
  return agent?.id || agent?.session?.id || agent?.session?.header?.id || fallback;
}

/**
 * Create an ordinary DSH review session bound to the workspace project.
 * The session is created in-process (no dsh executable subprocess) and attached
 * to the project's Workspace so it appears under that project in the sidebar.
 */
export async function openReviewSession({ ctx, project, config, logger, title } = {}) {
  const agents = service(ctx, 'agents');
  if (!agents || typeof agents.create !== 'function') {
    throw new Error('当前 DSH 实例没有提供 agents 服务，无法创建审查会话');
  }
  const defaultModel = service(ctx, 'agentDefaultModel');
  let selection = null;
  try {
    if (defaultModel && typeof defaultModel.currentSelection === 'function') selection = defaultModel.currentSelection();
  } catch { /* ignore */ }
  const presets = service(ctx, 'agentPresets');
  const requestedPreset = typeof config?.review?.agentPreset === 'string' && config.review.agentPreset.trim()
    ? config.review.agentPreset.trim()
    : undefined;
  let resolvedPreset = null;
  if (presets && typeof presets.resolve === 'function') {
    try { resolvedPreset = await presets.resolve(requestedPreset); } catch (err) {
      throw new Error(`解析审查 Agent preset 失败: ${err?.message || err}`);
    }
  }
  const presetId = resolvedPreset?.id || requestedPreset;
  const fsService = service(ctx, 'fs');
  let cwd = project.path || project.repositoryRoot;
  if (fsService && typeof fsService.resolve === 'function') {
    try {
      const resolved = await fsService.resolve(cwd);
      cwd = typeof fsService.processPath === 'function' ? fsService.processPath(resolved) : resolved;
    } catch { /* keep raw path */ }
  }
  const generatedId = `session-${randomUUID()}`;
  const setup = async (agentCtx) => {
    if (presets && typeof presets.mount === 'function') {
      await presets.mount(agentCtx, presetId);
    }
  };
  const handle = await agents.create({
    sessionId: generatedId,
    ...(selection ? { agentOptions: { ...selection } } : {}),
    meta: { cwd, ...(presetId ? { agentPreset: presetId } : {}) },
    setup,
  });
  const agent = handle?.agent || handle;
  const sessionId = sessionIdOf(agent, generatedId);
  const dispose = typeof handle?.dispose === 'function' ? () => handle.dispose() : async () => {};

  const workspace = service(ctx, 'workspaceRegistry') || project.workspace;
  let attachedWorkspace = null;
  if (workspace) {
    try {
      let ws = null;
      if (typeof workspace.get === 'function' && project.workspaceId) ws = workspace.get(project.workspaceId);
      if (!ws && typeof workspace.resolveByPath === 'function') ws = await workspace.resolveByPath(project.path);
      if (ws && typeof ws.attachSession === 'function') {
        await ws.attachSession(sessionId);
        attachedWorkspace = ws.id || project.workspaceId || null;
      }
    } catch (err) {
      logger?.warn?.(`审查会话 ${sessionId} 未能加入工作区项目 ${project.title || project.path}: ${err?.message || err}`);
    }
  }

  if (title && agent?.session) {
    const titles = service(ctx, 'sessionTitle');
    if (titles && typeof titles.rename === 'function') {
      try { titles.rename(agent.session, title); } catch (err) { logger?.debug?.(`审查会话重命名失败: ${err?.message || err}`); }
    }
  }

  return {
    handle,
    agent,
    sessionId,
    workspaceId: attachedWorkspace || project.workspaceId || null,
    async close() {
      try {
        if (agent?.session) await service(ctx, 'sessions')?.flush?.(agent.session);
      } catch (err) {
        logger?.debug?.(`刷新审查会话失败: ${err?.message || err}`);
      }
      try { await dispose(); } catch (err) {
        logger?.warn?.(`销毁审查会话 ${sessionId} 失败: ${err?.message || err}`);
      }
    },
  };
}

/**
 * Create a temporary worktree for one review, preferring the mounted DSH
 * worktree plugin (ctx.worktrees.create) and falling back to plain git
 * worktree add. Either way it enters the worktree for the review session.
 */
export async function prepareReviewWorktree({ ctx, agent, project, headSha, name, logger } = {}) {
  const repoDir = project.repositoryRoot || project.path;
  const worktrees = service(ctx, 'worktrees');
  const workingDirectory = service(ctx, 'workingDirectory');
  if (worktrees && typeof worktrees.create === 'function') {
    try {
      const created = await worktrees.create(agent, { name, from: headSha });
      if (created && created.path) {
        return {
          path: created.path,
          branch: created.branch || name,
          repositoryRoot: created.repositoryRoot || repoDir,
          managedByService: true,
        };
      }
    } catch (err) {
      logger?.warn?.(`worktree 插件创建失败，回退到 git worktree: ${err?.message || err}`);
    }
  }
  const fallbackPath = path.join(repoDir, '.agents', 'worktrees', name);
  await addWorktree({ repoDir, worktreePath: fallbackPath, sha: headSha, branch: name, logger });
  if (workingDirectory && typeof workingDirectory.set === 'function') {
    try { await workingDirectory.set(agent, fallbackPath); } catch (err) {
      logger?.debug?.(`设置审查会话工作目录失败: ${err?.message || err}`);
    }
  }
  return { path: fallbackPath, branch: name, repositoryRoot: repoDir, managedByService: false };
}

/** Leave (when entered through the worktree plugin) and remove the temporary review worktree. */
export async function cleanupReviewWorktree({ ctx, agent, project, worktree, logger } = {}) {
  if (!worktree || !worktree.path) return;
  const worktrees = service(ctx, 'worktrees');
  const workingDirectory = service(ctx, 'workingDirectory');
  if (worktree.managedByService && worktrees && typeof worktrees.exit === 'function') {
    try { await worktrees.exit(agent); } catch (err) {
      logger?.warn?.(`退出 worktree 失败 ${worktree.path}: ${err?.message || err}`);
    }
  } else if (workingDirectory && typeof workingDirectory.set === 'function') {
    try { await workingDirectory.set(agent, project.path); } catch (err) {
      logger?.debug?.(`恢复审查会话工作目录失败: ${err?.message || err}`);
    }
  }
  const repoDir = worktree.repositoryRoot || project.repositoryRoot || project.path;
  await removeWorktree({ repoDir, worktreePath: worktree.path, logger });
  if (worktree.branch) await deleteLocalBranch(repoDir, worktree.branch, logger);
}

/**
 * Drive one review turn in the in-process session and wait for quiescence.
 * Returns { ok, error, timedOut, durationMs }.
 */
export async function runReviewTurn({ ctx, agent, prompt, timeoutMs = 900000, logger } = {}) {
  const startedAt = Date.now();
  const controller = service(ctx, 'sessionController');
  const sessionId = sessionIdOf(agent);
  if (!controller || typeof controller.prompt !== 'function') {
    return { ok: false, error: '当前 DSH 实例没有提供 sessionController 服务，无法提交审查指令', timedOut: false, durationMs: 0 };
  }
  let failure = null;
  let failureAt = null;
  let stopErrors = () => {};
  let stopTerminals = () => {};
  if (ctx && typeof ctx.on === 'function') {
    try {
      stopErrors = ctx.on('agent/error', (payload) => {
        const subject = payload?.agent;
        if (subject && agent && subject !== agent && sessionIdOf(subject) !== sessionId) return;
        failure = payload?.error || new Error('审查 Agent 运行失败');
        failureAt = agent?.session?.seq ?? null;
      });
      stopTerminals = ctx.on('session/event', (session, event) => {
        if (session !== agent?.session && session?.id !== agent?.session?.id) return;
        if (event?.type === 'turn/end' && failureAt !== null && (event.seq ?? 0) >= failureAt) failure = null;
      });
    } catch { /* ignore event listener setup failures */ }
  }
  let timedOut = false;
  let timer = null;
  const timeoutMsSafe = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : 900000;
  try {
    await controller.prompt({
      requestId: randomUUID(),
      sessionId,
      mode: 'queue',
      content: [{ type: 'text', text: prompt }],
    }, new AbortController().signal);
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new Error(`审查会话超时（${Math.round(timeoutMsSafe / 1000)}s）`));
      }, timeoutMsSafe);
      if (timer && typeof timer.unref === 'function') timer.unref();
    });
    const subagents = service(ctx, 'subagents');
    while (true) {
      await Promise.race([agent.whenIdle(), timeoutPromise]);
      const seq = agent?.session?.seq;
      let treeWork = false;
      if (subagents && typeof subagents.waitForTreeWork === 'function') {
        treeWork = await Promise.race([subagents.waitForTreeWork(agent), timeoutPromise]);
      }
      if (!treeWork && agent.status === 'idle' && agent?.session?.seq === seq) break;
    }
    const durationMs = Date.now() - startedAt;
    if (failure) {
      return { ok: false, error: failure?.message || String(failure), timedOut: false, durationMs };
    }
    return { ok: true, error: null, timedOut: false, durationMs };
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    if (timedOut) {
      try { agent.cancel?.({ kind: 'user' }); } catch { /* ignore */ }
      try { await Promise.race([agent.whenIdle?.(), sleep(2000)]); } catch { /* ignore */ }
      const message = `审查会话超时（${Math.round(timeoutMsSafe / 1000)}s）`;
      logger?.warn?.(message);
      return { ok: false, error: message, timedOut: true, durationMs };
    }
    logger?.warn?.(`审查会话执行失败: ${err?.message || err}`);
    return { ok: false, error: err?.message || String(err), timedOut: false, durationMs };
  } finally {
    if (timer) clearTimeout(timer);
    try { stopErrors(); } catch { /* ignore */ }
    try { stopTerminals(); } catch { /* ignore */ }
  }
}

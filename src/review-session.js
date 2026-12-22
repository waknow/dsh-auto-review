import { randomUUID } from 'node:crypto';

function service(ctx, name) {
  if (!ctx) return undefined;
  return typeof ctx.get === 'function' ? ctx.get(name) : ctx[name];
}

function sessionIdOf(agent, fallback) {
  return agent?.id || agent?.session?.id || agent?.session?.header?.id || fallback;
}

/**
 * Create an ordinary DSH session bound to the workspace project for a manual
 * "run now" trigger. The session itself is the review session: it receives a
 * workflow prompt and drives auto_review prepare/report/finish. Scheduled runs
 * are created by the DSH Schedule plugin and do not go through this helper.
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

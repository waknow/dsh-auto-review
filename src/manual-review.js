import { randomUUID } from 'node:crypto';
import { discoverWorkspaceProjects, eligibleProjects } from './workspace-projects.js';
import { loadState, isProjectReviewEnabled } from './state.js';
import { buildReviewSessionPrompt } from './reviewer.js';
import { openReviewSession } from './review-session.js';

function service(ctx, name) {
  if (!ctx) return undefined;
  return typeof ctx.get === 'function' ? ctx.get(name) : ctx[name];
}

/**
 * Manual/UI "run now": open one DSH review session per eligible project and let
 * the session itself drive the prepare -> review -> finish loop. The plugin does
 * not create a nested review agent or block on the review turn.
 */
export async function launchManualReviewSessions({ config, ctx, logger, projectFilters = [] } = {}) {
  const state = loadState(config._meta.stateFile);
  const discovered = await discoverWorkspaceProjects({
    registry: service(ctx, 'workspaceRegistry'),
    config, logger, projectFilters,
  });
  const projects = eligibleProjects(discovered).filter((project) => isProjectReviewEnabled(state, project));
  const sessions = [];
  const errors = [];
  for (const project of projects) {
    try {
      const session = await openReviewSession({
        ctx, project, config, logger,
        title: `自动审查 · ${project.title || project.path}`,
      });
      const controller = service(ctx, 'sessionController');
      if (!controller || typeof controller.prompt !== 'function') {
        throw new Error('当前 DSH 实例没有提供 sessionController 服务，无法提交审查指令');
      }
      const prompt = buildReviewSessionPrompt({
        project,
        workspaceId: project.workspaceId,
        extraInstructions: config.review.extraInstructions,
      });
      await controller.prompt({
        requestId: randomUUID(),
        sessionId: session.sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: prompt }],
      }, new AbortController().signal);
      sessions.push({
        workspaceId: String(project.workspaceId),
        title: project.title || null,
        path: project.path,
        sessionId: session.sessionId,
      });
      logger?.info?.(`已启动手动审查会话 ${session.sessionId}: ${project.title || project.path}`);
    } catch (err) {
      const message = err?.message || String(err);
      logger?.error?.(`启动审查会话失败 ${project.title || project.path}: ${message}`);
      errors.push({
        project: project.pathWithNamespace || project.title || project.path,
        workspaceId: project.workspaceId,
        stage: 'session',
        error: message,
      });
    }
  }
  return { sessions, errors };
}

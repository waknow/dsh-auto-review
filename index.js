/**
 * Host half of `@local/dsh-auto-review`: mounts the auto-review service,
 * the `/auto-review/*` routes used by the dashboard, the `auto_review` agent
 * tool, and the DSH Automation (Schedule) task upper-layer controller.
 *
 * The browser half (`exports ./client`) mounts the per-project review control
 * entry inside the DSH Automation tasks page, with a status/config dialog.
 * @module @local/dsh-auto-review
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AutoReviewService } from './host/service.js';
import { buildAutoReviewTool } from './host/tool.js';
import { registerRoutes } from './host/routes.js';
import { ScheduleController } from './host/schedule-controller.js';

export const name = 'dsh-auto-review';
export const inject = ['webServer'];

const PACKAGE_ROOT = path.dirname(fileURLToPath(import.meta.url));

function normalizeRowConfig(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const scheduler = source.scheduler && typeof source.scheduler === 'object' ? source.scheduler : {};
  return {
    configFile: typeof source.configFile === 'string' ? source.configFile : '',
    agentTool: source.agentTool !== false,
    dashboard: source.dashboard !== false,
    scheduler: {
      enabled: scheduler.enabled !== false,
      cron: typeof scheduler.cron === 'string' ? scheduler.cron.trim() : '',
      timeZone: typeof scheduler.timeZone === 'string' ? scheduler.timeZone.trim() : '',
    },
  };
}

export function apply(ctx, rawConfig = {}) {
  const logger = ctx.logger ?? console;
  const row = normalizeRowConfig(rawConfig);
  const service = new AutoReviewService({ ctx, rowConfig: row, packageRoot: PACKAGE_ROOT, logger });
  const controller = new ScheduleController({ ctx, service, rowConfig: row, packageRoot: PACKAGE_ROOT, logger });
  service.setScheduler(controller);

  ctx.effect(() => {
    const disposers = registerRoutes(ctx, service);
    controller.start();
    return () => {
      try { controller.dispose(); } catch { /* ignore */ }
      for (const dispose of disposers) {
        try { dispose(); } catch { /* ignore */ }
      }
    };
  }, 'dsh-auto-review: routes and scheduler');

  let toolFiber = null;
  if (row.agentTool) {
    toolFiber = ctx.inject(['tools'], (toolCtx) => {
      toolCtx.effect(() => toolCtx.tools.register(buildAutoReviewTool(service)), 'dsh-auto-review: auto_review tool');
    });
  }
  ctx.effect(() => () => {
    if (toolFiber && typeof toolFiber.dispose === 'function') {
      try { toolFiber.dispose(); } catch { /* ignore */ }
    }
  }, 'dsh-auto-review: tool teardown');

  const info = controller.info();
  logger.info?.(`dsh-auto-review: mounted (config: ${service.configFile}; scheduler: ${info.mode === 'dsh' ? `dsh-schedule ${info.cron} ${info.timeZone}` : info.enabled ? `${info.cron} ${info.timeZone} next=${info.nextRunAt}` : 'disabled'}${info.lastError ? `; error: ${info.lastError}` : ''})`);
}

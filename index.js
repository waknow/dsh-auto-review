/**
 * Host half of `@local/dsh-auto-review`: mounts the auto-review service,
 * the `/auto-review/*` routes used by the dashboard, the `auto_review` agent
 * tool, and the built-in nightly cron scheduler.
 *
 * The browser half (`exports ./client`) renders the sidebar entry and the
 * Auto code review dashboard. The CLI (`bin/auto-review.js`) remains usable
 * standalone and shares the same config.json / state directory.
 * @module @local/dsh-auto-review
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AutoReviewService } from './host/service.js';
import { buildAutoReviewTool } from './host/tool.js';
import { registerRoutes } from './host/routes.js';
import { CronScheduler } from './host/scheduler.js';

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
      runOnStart: scheduler.runOnStart === true,
    },
  };
}

export function apply(ctx, rawConfig = {}) {
  const logger = ctx.logger ?? console;
  const row = normalizeRowConfig(rawConfig);
  const service = new AutoReviewService({ ctx, rowConfig: row, packageRoot: PACKAGE_ROOT, logger });

  let cron = row.scheduler.cron;
  let timeZone = row.scheduler.timeZone;
  if (!cron || !timeZone) {
    try {
      const appConfig = service.loadAppConfig();
      if (!cron) cron = appConfig.schedule?.cron || '30 2 * * *';
      if (!timeZone) timeZone = appConfig.schedule?.timeZone || 'Asia/Shanghai';
    } catch (err) {
      logger.warn?.(`dsh-auto-review: 读取调度配置失败: ${err?.message || err}`);
    }
  }
  if (!cron) cron = '30 2 * * *';
  if (!timeZone) timeZone = 'Asia/Shanghai';

  const scheduler = new CronScheduler({
    expression: cron,
    timeZone,
    enabled: row.scheduler.enabled,
    runOnStart: row.scheduler.runOnStart,
    logger,
    onRun: async (info) => {
      logger.info?.(`dsh-auto-review: 调度触发 ${info?.scheduledFor || ''}`);
      const result = await service.runScheduled();
      if (result && result.skipped) logger.warn?.('dsh-auto-review: 有任务正在运行，跳过本次调度');
    },
  });
  service.setScheduler(scheduler);

  ctx.effect(() => {
    const disposers = registerRoutes(ctx, service);
    scheduler.start();
    return () => {
      try { scheduler.stop(); } catch { /* ignore */ }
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

  const info = scheduler.info();
  logger.info?.(`dsh-auto-review: mounted (config: ${service.configFile}; scheduler: ${info.enabled ? `${info.cron} ${info.timeZone} next=${info.nextRunAt}` : 'disabled'}${info.lastError ? `; error: ${info.lastError}` : ''})`);
}

import fs from 'node:fs';
import path from 'node:path';
import { normalizeCronExpression, parseCronExpression } from '../src/schedule.js';
import { ensureDir, expandHome, isPlainObject, writeJsonAtomic } from '../src/util.js';

export const SCHEDULE_TASK_MARKER_PREFIX = '[managed-by:dsh-auto-review:';
export const SCHEDULE_TASK_LEGACY_MARKER = '[managed-by:dsh-auto-review]';
const MARKER_RE = /\[managed-by:dsh-auto-review:([^\]\s]+)\]/;

export function scheduleTaskMarker(workspaceId) {
  return `${SCHEDULE_TASK_MARKER_PREFIX}${workspaceId}]`;
}

export function buildScheduleTaskTitle(project) {
  const raw = `自动代码审查 · ${project?.title || project?.path || project?.workspaceId || 'workspace'}`;
  return raw.length > 120 ? `${raw.slice(0, 119)}…` : raw;
}

export function buildScheduleTaskPrompt(workspaceId) {
  const id = String(workspaceId);
  return [
    `请执行一次自动代码审查（工作区项目：${id}）。`,
    '',
    '执行流程（必须通过 auto_review 工具，不要自行 git commit/push）：',
    `1. 调用 auto_review：${JSON.stringify({ action: 'prepare', projects: [id] })}。`,
    '2. 若返回 done=true：用一两句话汇报结果并结束。',
    '3. 若返回 error.code="busy"（项目已有进行中审查或达到并发上限）：说明原因并结束，不要重试或自行执行审查。',
    '4. 若 ok=true 且 done=false：保存返回的 runId，严格按返回的 prompt 在返回的 worktree.path 中完成审查和必要修复（不要修改项目主工作区）；过程中可用 {"action":"report","runId":"<runId>","phase":"reviewing|fixing|testing"} 上报阶段。',
    '5. 完成后调用 {"action":"finish","runId":"<runId>","verdict":"no_changes|fixed|needs_changes","summary":"...","findings":[...],"changed_files":[...],"tests_run":[...]} 上报结果；不要自行执行 git commit/push，提交、推送、MR/Issue 和清理由插件负责。',
    `6. 再次调用 ${JSON.stringify({ action: 'prepare', projects: [id], runId: '<runId>' })}，循环直到返回 done=true。`,
    '7. 最后用一两句话汇报结果（reviewedBranches / mrCount / issueCount / errors）。',
    '',
    '要求：不要先自行检查代码或执行其它操作，先调用 prepare；如果 auto_review 工具不存在或返回 ok:false，请说明原因，不要重试或自行执行审查。',
    '提示：在 ptc preset 下每次 run_code 默认有 120 秒上限；如果单次 prepare/finish 或测试命令可能更久，请拆分步骤或在 run_code 上显式设置 timeoutMs（最大 600000）。',
    '',
    scheduleTaskMarker(workspaceId),
  ].join('\n');
}

const ACTIVE_CONTROLLER_KEY = Symbol.for('dsh-auto-review.active-schedule-controller');

function cronShape(expression) {
  const parsed = parseCronExpression(normalizeCronExpression(expression));
  return JSON.stringify({
    minute: parsed.minute, hour: parsed.hour, dom: parsed.dom, month: parsed.month, dow: parsed.dow,
    domStar: parsed.domStar, dowStar: parsed.dowStar,
  });
}

function cronEquivalent(left, right) {
  try { return cronShape(left) === cronShape(right); } catch { return false; }
}

function parseManagedTask(task) {
  if (!task || typeof task !== 'object' || typeof task.prompt !== 'string') return null;
  const match = MARKER_RE.exec(task.prompt);
  if (match) {
    return { workspaceId: match[1], legacy: false, task };
  }
  if (task.prompt.includes(SCHEDULE_TASK_LEGACY_MARKER)) {
    return { workspaceId: null, legacy: true, task };
  }
  return null;
}

/**
 * Keeps DSH Automation (Schedule) tasks in sync with the Workspace projects.
 *
 * This plugin is only the upper layer: it creates/updates/pauses one managed
 * Schedule task per eligible workspace project. Scheduling, session creation,
 * delivery and execution admission are all owned by the DSH Schedule plugin.
 */
export class ScheduleController {
  constructor({ ctx = null, service, rowConfig = {}, packageRoot = '', logger = null, now = () => new Date() } = {}) {
    this.ctx = ctx;
    this.service = service;
    this.rowConfig = rowConfig && typeof rowConfig === 'object' ? rowConfig : {};
    this.packageRoot = packageRoot;
    this.logger = logger || service?.logger || console;
    this.now = typeof now === 'function' ? now : () => new Date();
    this.dsh = null;
    this.started = false;
    this.disposed = false;
    this.syncChain = Promise.resolve();
    this.state = {
      mode: 'dsh',
      source: 'dsh-schedule',
      available: false,
      enabled: false,
      cron: '',
      timeZone: '',
      nextRunAt: null,
      lastTriggeredAt: null,
      lastError: null,
      syncing: false,
      tasks: [],
      rowOverrides: { enabled: false, cron: false, timeZone: false },
    };
  }

  start() {
    if (this.started || this.disposed) return;
    this.started = true;
    try { globalThis[ACTIVE_CONTROLLER_KEY] = this; } catch { /* ignore */ }
    const existing = typeof this.ctx?.get === 'function' ? this.ctx.get('schedule') : undefined;
    const hasController = typeof this.ctx?.get === 'function' ? this.ctx.get('sessionController') !== undefined : false;
    if (existing && hasController && typeof existing.create === 'function' && typeof existing.catalog === 'function') {
      this.attach(existing);
    } else if (typeof this.ctx?.inject === 'function') {
      try {
        this.ctx.inject(['schedule', 'sessionController'], (injectedCtx) => {
          if (this.disposed) return undefined;
          const svc = injectedCtx && injectedCtx.schedule;
          if (!svc || typeof svc.create !== 'function' || typeof svc.catalog !== 'function') return undefined;
          this.attach(svc);
          return () => { if (this.dsh === svc) this.dsh = null; };
        });
      } catch (err) {
        this.logger.warn?.(`dsh-auto-review: 订阅 DSH 自动化任务服务失败: ${err?.message || err}`);
      }
    }
    this.scheduleSync();
  }

  attach(scheduleService) {
    if (this.disposed || !scheduleService) return;
    if (this.dsh === scheduleService) return;
    this.dsh = scheduleService;
    this.logger.info?.('dsh-auto-review: 已接入 DSH 自动化任务（Schedule）服务');
    this.scheduleSync();
  }

  readConfigSafe() {
    try { return this.service?.loadAppConfig?.() || null; } catch { return null; }
  }

  resolveSettings(config) {
    const row = this.rowConfig.scheduler && typeof this.rowConfig.scheduler === 'object' ? this.rowConfig.scheduler : {};
    const cfgSch = config?.schedule && typeof config.schedule === 'object' ? config.schedule : {};
    const rowEnabled = row.enabled !== false;
    const cfgEnabled = cfgSch.enabled !== false;
    const rowCron = typeof row.cron === 'string' ? row.cron.trim() : '';
    const cfgCron = typeof cfgSch.cron === 'string' ? cfgSch.cron.trim() : '';
    const rowTz = typeof row.timeZone === 'string' ? row.timeZone.trim() : '';
    const cfgTz = typeof cfgSch.timeZone === 'string' ? cfgSch.timeZone.trim() : '';
    let cron = rowCron || cfgCron || '30 2 * * *';
    try { cron = normalizeCronExpression(cron); } catch { /* keep raw; validation reports it later */ }
    return {
      enabled: rowEnabled && cfgEnabled,
      cron,
      timeZone: rowTz || cfgTz || 'Asia/Shanghai',
      rowOverrides: {
        enabled: row.enabled === false,
        cron: rowCron !== '',
        timeZone: rowTz !== '',
      },
    };
  }

  stateFilePath(config) {
    const cfgStateDir = config?.runtime?.stateDir;
    let dir;
    if (typeof cfgStateDir === 'string' && cfgStateDir.trim() !== '') {
      const expanded = expandHome(cfgStateDir.trim());
      if (path.isAbsolute(expanded)) dir = expanded;
      else {
        const base = config?._meta?.baseDir || (this.service?.configFile ? path.dirname(this.service.configFile) : this.packageRoot);
        dir = path.resolve(base, expanded);
      }
    } else {
      dir = expandHome('~/.local/state/auto-review');
    }
    return path.join(dir, 'dsh-schedule-tasks.json');
  }

  readMappings(config) {
    try {
      const raw = JSON.parse(fs.readFileSync(this.stateFilePath(config), 'utf8'));
      return isPlainObject(raw?.tasks) ? { ...raw.tasks } : {};
    } catch {
      return {};
    }
  }

  saveMappings(config, tasks) {
    try {
      const file = this.stateFilePath(config);
      ensureDir(path.dirname(file));
      writeJsonAtomic(file, { tasks, updatedAt: this.now().toISOString() });
    } catch (err) {
      this.logger.warn?.(`dsh-auto-review: 保存自动化任务映射失败: ${err?.message || err}`);
    }
  }

  buildTiming(settings) {
    return {
      kind: 'cron',
      cron: { expression: normalizeCronExpression(settings.cron), time_zone: settings.timeZone },
    };
  }

  buildTarget(project, config) {
    const preset = typeof config?.review?.agentPreset === 'string' ? config.review.agentPreset.trim() : '';
    return {
      kind: 'new',
      create: {
        cwd: project.path,
        ...(preset ? { agentPreset: preset } : {}),
      },
    };
  }

  buildTaskPatch(task, { title, prompt, timing, target, enabled }) {
    const patch = {};
    if (task.title !== title) patch.title = title;
    if (task.prompt !== prompt) patch.prompt = prompt;
    const timingSame = task.kind === 'cron'
      && task.timeZone === timing.cron.time_zone
      && cronEquivalent(task.expression, timing.cron.expression);
    if (!timingSame) patch.timing = timing;
    const storedTarget = task.target;
    const targetSame = storedTarget && storedTarget.kind === 'new'
      && storedTarget.create
      && storedTarget.create.cwd === target.create.cwd
      && (storedTarget.create.agentPreset || undefined) === (target.create.agentPreset || undefined);
    if (!targetSame) patch.target = target;
    const wantActive = enabled === true;
    const isActive = task.status === 'active';
    if (wantActive !== isActive) patch.active = wantActive;
    return patch;
  }

  async deleteTask(schedule, task) {
    try {
      const result = await schedule.edit({ id: task.id, action: 'delete' });
      if (result && result.code && result.code !== 'schedule_not_found') {
        throw new Error(`删除 DSH 自动化任务失败: ${result.code}`);
      }
    } catch (err) {
      this.logger.warn?.(`dsh-auto-review: 清理受管自动化任务 ${task.id} 失败: ${err?.message || err}`);
    }
  }

  describeTask(task, projectsByWorkspace, workspaceId) {
    const project = workspaceId ? projectsByWorkspace.get(workspaceId) : null;
    return {
      taskId: task.id,
      workspaceId: workspaceId || null,
      title: task.title || null,
      projectTitle: project?.title || null,
      projectPath: project?.path || task.target?.create?.cwd || null,
      status: task.status || null,
      active: task.status === 'active',
      cron: task.kind === 'cron' ? task.expression : null,
      timeZone: task.timeZone || null,
      scheduledAt: task.scheduledAt || null,
      updatedAt: task.updatedAt || null,
      lastDeliveryAt: task.lastDelivery?.deliveredAt || null,
    };
  }

  async syncDshTasks(schedule, settings, config) {
    const projects = await this.service.listScheduleProjects();
    const projectsByWorkspace = new Map(projects.map((p) => [String(p.workspaceId), p]));
    const catalog = await schedule.catalog();
    const tasks = Array.isArray(catalog) ? catalog : [];
    const mapping = this.readMappings(config);
    const managed = [];
    const legacy = [];
    for (const task of tasks) {
      const info = parseManagedTask(task);
      if (!info) continue;
      if (info.legacy) legacy.push(task);
      else managed.push(info);
    }
    for (const task of legacy) {
      this.logger.info?.(`dsh-auto-review: 删除旧版单任务自动化任务 ${task.id}`);
      await this.deleteTask(schedule, task);
    }
    const managedByWorkspace = new Map();
    for (const info of managed) {
      if (!projectsByWorkspace.has(info.workspaceId)) {
        this.logger.info?.(`dsh-auto-review: 删除已不在工作区/不可维护的自动化任务 ${info.task.title || info.task.id}`);
        await this.deleteTask(schedule, info.task);
        delete mapping[info.workspaceId];
      } else {
        managedByWorkspace.set(info.workspaceId, info.task);
      }
    }
    const nextMapping = { ...mapping };
    for (const project of projects) {
      const workspaceId = String(project.workspaceId);
      const existing = managedByWorkspace.get(workspaceId) || null;
      const taskEnabled = settings.enabled && project.reviewEnabled !== false;
      const title = buildScheduleTaskTitle(project);
      const prompt = buildScheduleTaskPrompt(workspaceId);
      const timing = this.buildTiming(settings);
      const target = this.buildTarget(project, config);
      let task = existing;
      if (existing) {
        const patch = this.buildTaskPatch(existing, { title, prompt, timing, target, enabled: taskEnabled });
        if (Object.keys(patch).length > 0) {
          const request = { id: existing.id, action: 'update', patch };
          if (typeof existing.updatedAt === 'string' || existing.updatedAt === null) request.expectedUpdatedAt = existing.updatedAt ?? null;
          const updated = await schedule.edit(request);
          if (!updated || typeof updated !== 'object') throw new Error('DSH 自动化任务更新失败');
          if (updated.code) throw new Error(`DSH 自动化任务更新失败: ${updated.code}`);
          task = updated;
        }
      } else if (taskEnabled) {
        const created = await schedule.create({ title, prompt, timing, target });
        if (!created || !created.id) throw new Error('DSH 自动化任务创建失败');
        task = created;
      } else {
        delete nextMapping[workspaceId];
        continue;
      }
      if (task && task.id) nextMapping[workspaceId] = task.id;
    }
    this.saveMappings(config, nextMapping);
    // Re-read catalog for fresh scheduledAt/lastDelivery after edits.
    let freshCatalog;
    try { freshCatalog = await schedule.catalog(); } catch { freshCatalog = tasks; }
    const freshTasks = Array.isArray(freshCatalog) ? freshCatalog : [];
    const resultTasks = [];
    for (const task of freshTasks) {
      const info = parseManagedTask(task);
      if (!info || info.legacy || !projectsByWorkspace.has(info.workspaceId)) continue;
      resultTasks.push(this.describeTask(task, projectsByWorkspace, info.workspaceId));
    }
    return resultTasks;
  }

  applyTasksState(settings, tasks, extra = {}) {
    const activeTasks = tasks.filter((t) => t.active === true);
    const nextRuns = activeTasks.map((t) => t.scheduledAt).filter((v) => typeof v === 'string' && v).sort();
    const lastDeliveries = tasks.map((t) => t.lastDeliveryAt).filter((v) => typeof v === 'string' && v).sort();
    this.state = {
      ...this.state,
      mode: 'dsh',
      source: 'dsh-schedule',
      available: true,
      syncing: false,
      enabled: settings.enabled === true,
      cron: settings.cron,
      timeZone: settings.timeZone,
      nextRunAt: nextRuns[0] || null,
      lastTriggeredAt: lastDeliveries[lastDeliveries.length - 1] || this.state.lastTriggeredAt || null,
      tasks,
      rowOverrides: settings.rowOverrides || this.state.rowOverrides,
      lastError: null,
      ...extra,
    };
  }

  async doSync() {
    if (this.disposed) return this.info();
    const config = this.readConfigSafe();
    const settings = this.resolveSettings(config);
    this.state = {
      ...this.state,
      cron: settings.cron,
      timeZone: settings.timeZone,
      rowOverrides: settings.rowOverrides,
      syncing: true,
    };
    if (!config) {
      this.state = { ...this.state, syncing: false, available: false, enabled: false, tasks: [], lastError: '读取配置失败，无法同步自动化任务' };
      return this.info();
    }
    try {
      if (!this.dsh) {
        this.state = {
          ...this.state,
          syncing: false,
          available: false,
          enabled: false,
          tasks: [],
          nextRunAt: null,
          lastError: 'DSH 自动化任务服务不可用',
        };
        return this.info();
      }
      const tasks = await this.syncDshTasks(this.dsh, settings, config);
      this.applyTasksState(settings, tasks);
    } catch (err) {
      const message = err?.message || String(err);
      this.logger.warn?.(`dsh-auto-review: 同步自动化任务失败: ${message}`);
      this.state = { ...this.state, syncing: false, lastError: message };
    }
    return this.info();
  }

  scheduleSync() {
    if (this.disposed) return Promise.resolve(this.info());
    this.syncChain = this.syncChain.then(() => this.doSync()).catch((err) => {
      this.logger.warn?.(`dsh-auto-review: 同步自动化任务异常: ${err?.message || err}`);
      return this.info();
    });
    return this.syncChain;
  }

  async applyConfig() {
    if (!this.started && !this.disposed) {
      this.start();
      await this.syncChain;
      return this.info();
    }
    await this.scheduleSync();
    return this.info();
  }

  async statusInfo() {
    if (this.dsh && !this.disposed && this.state.available) {
      try {
        const config = this.readConfigSafe();
        if (config) {
          const settings = this.resolveSettings(config);
          const registry = typeof this.ctx?.get === 'function' ? this.ctx.get('workspaceRegistry') : this.ctx?.workspaceRegistry;
          const rawProjects = registry && typeof registry.list === 'function' ? registry.list() : [];
          const projectsByWorkspace = new Map((Array.isArray(rawProjects) ? rawProjects : []).map((p) => [
            String(p.id ?? p.workspaceId ?? p.path),
            { title: p.title || (p.path ? path.basename(p.path) : null), path: p.path || null },
          ]));
          const catalog = await this.dsh.catalog();
          const tasks = (Array.isArray(catalog) ? catalog : [])
            .map((task) => ({ task, info: parseManagedTask(task) }))
            .filter((entry) => entry.info && !entry.info.legacy && projectsByWorkspace.has(entry.info.workspaceId))
            .map((entry) => this.describeTask(entry.task, projectsByWorkspace, entry.info.workspaceId));
          this.applyTasksState(settings, tasks);
        }
      } catch (err) {
        this.state = { ...this.state, lastError: err?.message || String(err) };
      }
    }
    return this.info();
  }

  info() {
    return {
      ...this.state,
      mode: this.state.mode || 'dsh',
      source: this.state.source || 'dsh-schedule',
      available: this.state.available === true,
      lastError: this.state.lastError || null,
      tasks: Array.isArray(this.state.tasks) ? this.state.tasks : [],
      rowOverrides: this.state.rowOverrides || { enabled: false, cron: false, timeZone: false },
    };
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    let wasActiveController = true;
    try {
      if (globalThis[ACTIVE_CONTROLLER_KEY] === this) globalThis[ACTIVE_CONTROLLER_KEY] = null;
      else wasActiveController = false;
    } catch { /* ignore */ }
    if (wasActiveController && this.dsh) {
      const schedule = this.dsh;
      const taskIds = (this.state.tasks || []).map((t) => t.taskId).filter(Boolean);
      for (const id of taskIds) {
        try {
          const pending = schedule.edit({ id, action: 'update', patch: { active: false } });
          if (pending && typeof pending.catch === 'function') {
            pending.catch((err) => this.logger.warn?.(`dsh-auto-review: 暂停受管自动化任务失败: ${err?.message || err}`));
          }
        } catch (err) {
          this.logger.warn?.(`dsh-auto-review: 暂停受管自动化任务失败: ${err?.message || err}`);
        }
      }
    }
  }
}

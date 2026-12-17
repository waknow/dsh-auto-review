import fs from 'node:fs';
import { Readable, Writable } from 'node:stream';
import { createHarness, PROJECT_ROOT } from './harness.js';
import { loadConfig } from '../../src/config.js';
import { CronScheduler } from '../../host/scheduler.js';

export { PROJECT_ROOT };

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createFakeLogger() {
  const entries = [];
  const push = (level) => (...args) => {
    const text = args.map((a) => {
      if (a instanceof Error) return a.message;
      if (typeof a === 'string') return a;
      try { return JSON.stringify(a); } catch { return String(a); }
    }).join(' ');
    entries.push({ level, text });
  };
  const logger = {
    entries,
    info: push('info'),
    warn: push('warn'),
    error: push('error'),
    debug: push('debug'),
    lines(level) {
      return entries.filter((e) => !level || e.level === level).map((e) => e.text);
    },
  };
  logger.child = () => logger;
  return logger;
}

/**
 * Minimal fake Cordis context: webServer.register, effect, inject, tools.register,
 * logger, get and on. Everything is tracked so tests can dispose the plugin cleanly.
 */
export function createFakeCtx(options = {}) {
  const logger = options.logger || createFakeLogger();
  const routeEntries = [];
  const toolEntries = [];
  const disposers = [];
  let nextId = 1;

  const toDispose = (value) => {
    if (typeof value === 'function') return value;
    if (value && typeof value.dispose === 'function') return () => value.dispose();
    return null;
  };
  const track = (dispose) => {
    let done = false;
    const wrapped = () => {
      if (done) return;
      done = true;
      try { dispose?.(); } catch { /* ignore */ }
    };
    wrapped.dispose = wrapped;
    disposers.push(wrapped);
    return wrapped;
  };

  const webServer = {
    register(route) {
      const entry = { ...route, id: nextId++ };
      routeEntries.push(entry);
      return track(() => {
        const idx = routeEntries.indexOf(entry);
        if (idx >= 0) routeEntries.splice(idx, 1);
      });
    },
  };

  const toolsService = {
    register(tool) {
      const entry = { tool };
      toolEntries.push(entry);
      return track(() => {
        const idx = toolEntries.indexOf(entry);
        if (idx >= 0) toolEntries.splice(idx, 1);
      });
    },
  };

  const services = { ...(options.services || {}) };
  services.webServer = webServer;
  if (options.tools !== false) services.tools = toolsService;

  const ctx = {
    logger,
    webServer,
    effect(callback) {
      const result = callback();
      return track(toDispose(result));
    },
    inject(deps, callback) {
      const list = Array.isArray(deps) ? deps : [];
      if (list.includes('tools') && options.tools === false) return track(() => {});
      const local = [];
      const childCtx = {
        ...ctx,
        effect(innerCallback) {
          const result = innerCallback();
          const dispose = toDispose(result);
          let done = false;
          const wrapped = () => {
            if (done) return;
            done = true;
            try { dispose?.(); } catch { /* ignore */ }
          };
          wrapped.dispose = wrapped;
          local.push(wrapped);
          disposers.push(wrapped);
          return wrapped;
        },
      };
      const result = callback(childCtx);
      const external = toDispose(result);
      return track(() => {
        for (const dispose of local.splice(0).reverse()) dispose();
        try { external?.(); } catch { /* ignore */ }
      });
    },
    get(name) {
      return services[name];
    },
    on() {
      return () => {};
    },
  };
  if (options.tools !== false) ctx.tools = toolsService;

  return {
    ctx,
    logger,
    routes: routeEntries,
    get tools() { return toolEntries.map((entry) => entry.tool); },
    disposers,
    services,
    registerService(name, value) { services[name] = value; },
    dispose() {
      for (const dispose of disposers.splice(0).reverse()) dispose();
    },
  };
}

class FakeResponse extends Writable {
  constructor() {
    super();
    this.statusCode = 200;
    this.headers = {};
    this.chunks = [];
    this.headersSent = false;
    this.finishedPromise = new Promise((resolve, reject) => {
      this.on('finish', resolve);
      this.on('error', reject);
    });
  }

  writeHead(status, headers) {
    this.statusCode = status;
    if (headers) {
      for (const [key, value] of Object.entries(headers)) this.setHeader(key, value);
    }
    this.headersSent = true;
    return this;
  }

  setHeader(name, value) {
    this.headers[String(name).toLowerCase()] = value;
  }

  getHeader(name) {
    return this.headers[String(name).toLowerCase()];
  }

  hasHeader(name) {
    return String(name).toLowerCase() in this.headers;
  }

  removeHeader(name) {
    delete this.headers[String(name).toLowerCase()];
  }

  _write(chunk, encoding, callback) {
    this.chunks.push(Buffer.from(chunk));
    callback();
  }
}

/**
 * Dispatch one request through the routes registered on a fake ctx.
 * Returns { status, headers, body, json, route, unmatched }.
 */
export async function sendRequest(routes, method, target, options = {}) {
  const base = options.baseUrl || 'http://127.0.0.1:3081';
  const parsed = new URL(target, base);
  const pathname = parsed.pathname;

  const list = Array.isArray(routes) ? routes : (routes.routes || []);
  const match = (route) => {
    if (route.kind === 'exact') return route.path === pathname;
    const prefix = String(route.path || '');
    if (!prefix) return false;
    if (pathname === prefix) return true;
    return pathname.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`);
  };
  const candidates = list.filter(match);
  const route = candidates.find((r) => r.kind === 'exact') || candidates.sort((a, b) => String(b.path).length - String(a.path).length)[0];
  if (!route) {
    return { status: 404, headers: {}, body: '', json: null, route: null, unmatched: true };
  }

  let bodyBuffer = null;
  const headers = { host: '127.0.0.1:3081', ...(options.headers || {}) };
  if (options.rawBody !== undefined) {
    bodyBuffer = Buffer.from(String(options.rawBody));
  } else if (options.body !== undefined) {
    bodyBuffer = Buffer.from(JSON.stringify(options.body));
    if (!Object.keys(headers).some((key) => key.toLowerCase() === 'content-type')) {
      headers['content-type'] = 'application/json';
    }
  }
  if (bodyBuffer) headers['content-length'] = String(bodyBuffer.length);

  const req = Readable.from(bodyBuffer ? [bodyBuffer] : []);
  req.method = String(method || 'GET').toUpperCase();
  req.url = `${parsed.pathname}${parsed.search}`;
  req.headers = headers;
  req.socket = { remoteAddress: '127.0.0.1', encrypted: false };
  req.connection = req.socket;

  const res = new FakeResponse();
  const handlerError = { error: null };
  try {
    await route.handler(req, res);
  } catch (error) {
    handlerError.error = error;
  }
  if (!res.headersSent && !handlerError.error) {
    // Handler returned without writing a response: treat as a broken route.
    res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: { code: 'no-response', message: 'route handler produced no response' } }));
  }
  if (!res.writableEnded) {
    res.end();
  }
  await res.finishedPromise;
  const body = Buffer.concat(res.chunks).toString('utf8');
  let json = null;
  if (body) {
    try { json = JSON.parse(body); } catch { json = null; }
  }
  return {
    status: res.statusCode,
    headers: res.headers,
    body,
    json,
    route,
    unmatched: false,
    handlerError: handlerError.error,
  };
}

/**
 * Deterministic fake clock/timer pair for CronScheduler tests.
 * advanceTo() runs due timers in chronological order and lets microtasks settle.
 */
export function createFakeClock(start = '2026-12-17T00:00:00.000Z') {
  let current = new Date(start);
  const timers = [];
  let nextId = 1;
  const now = () => new Date(current.getTime());
  const setTimeoutImpl = (fn, ms) => {
    const timer = {
      id: nextId++,
      fn,
      delayMs: ms,
      at: current.getTime() + Math.max(0, Number(ms) || 0),
      cleared: false,
      unref() { return timer; },
    };
    timers.push(timer);
    return timer;
  };
  const clearTimeoutImpl = (timer) => {
    if (timer && typeof timer === 'object') timer.cleared = true;
  };
  const flush = async () => {
    for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  async function advanceTo(target) {
    const targetMs = target instanceof Date ? target.getTime() : new Date(target).getTime();
    if (!Number.isFinite(targetMs)) throw new Error(`invalid target time: ${target}`);
    for (let guard = 0; guard < 10000; guard += 1) {
      const due = timers
        .filter((timer) => !timer.cleared && timer.at <= targetMs)
        .sort((a, b) => (a.at - b.at) || (a.id - b.id))[0];
      if (!due) break;
      const idx = timers.indexOf(due);
      if (idx >= 0) timers.splice(idx, 1);
      current = new Date(due.at);
      due.fn();
      await flush();
    }
    current = new Date(targetMs);
    await flush();
  }
  async function advanceBy(ms) {
    return advanceTo(new Date(current.getTime() + ms));
  }
  return {
    now,
    setTimeoutImpl,
    clearTimeoutImpl,
    advanceTo,
    advanceBy,
    flush,
    timers,
    pending() { return timers.filter((timer) => !timer.cleared); },
    get current() { return new Date(current.getTime()); },
    setCurrent(date) { current = date instanceof Date ? new Date(date.getTime()) : new Date(date); },
  };
}

export async function waitFor(predicate, { timeoutMs = 120000, intervalMs = 25, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await sleep(intervalMs);
  }
  throw new Error(`timed out waiting for ${label} after ${timeoutMs}ms${lastError ? ` (last error: ${lastError.message})` : ''}`);
}

/**
 * Wait until the service job leaves the running state (expects the caller to have
 * just started a job). Returns the final JobSnapshot.
 */
export async function waitForJobDone(service, timeoutMs = 120000) {
  return waitFor(() => {
    const job = service.getJobSnapshot();
    if (job.status === 'success' || job.status === 'failed') return job;
    return null;
  }, { timeoutMs, label: 'auto-review job to finish' });
}

function applyHarnessEnv(h) {
  const snapshot = { ...process.env };
  const env = h.baseEnv();
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) process.env[key] = String(value);
  }
  // Keep secrets/proxies out of the test process; GitLab is the local mock.
  delete process.env.GITLAB_TOKEN;
  delete process.env.http_proxy;
  delete process.env.https_proxy;
  delete process.env.HTTP_PROXY;
  delete process.env.HTTPS_PROXY;
  delete process.env.all_proxy;
  delete process.env.ALL_PROXY;
  return () => {
    for (const key of Object.keys(process.env)) {
      if (!(key in snapshot)) delete process.env[key];
    }
    for (const [key, value] of Object.entries(snapshot)) process.env[key] = value;
  };
}

export function resolveRowSchedulerConfig(config, rowConfig = {}) {
  const scheduler = rowConfig && typeof rowConfig.scheduler === 'object' && rowConfig.scheduler !== null ? rowConfig.scheduler : {};
  const rowCron = typeof scheduler.cron === 'string' ? scheduler.cron.trim() : '';
  const configCron = typeof config?.schedule?.cron === 'string' ? config.schedule.cron.trim() : '';
  const rowTz = typeof scheduler.timeZone === 'string' ? scheduler.timeZone.trim() : '';
  const configTz = typeof config?.schedule?.timeZone === 'string' ? config.schedule.timeZone.trim() : '';
  return {
    enabled: scheduler.enabled !== false,
    cron: rowCron || configCron || '30 2 * * *',
    timeZone: rowTz || configTz || 'Asia/Shanghai',
    runOnStart: scheduler.runOnStart === true,
  };
}

export function createScheduler(service, options = {}) {
  const clock = options.clock || null;
  const scheduler = new CronScheduler({
    expression: options.expression ?? '30 2 * * *',
    timeZone: options.timeZone ?? 'Asia/Shanghai',
    enabled: options.enabled !== false,
    runOnStart: options.runOnStart === true,
    onRun: options.onRun || (({ scheduledFor }) => service.runScheduled({ scheduledFor })),
    logger: options.logger || service.logger,
    now: options.now || (clock ? clock.now : () => new Date()),
    setTimeoutImpl: options.setTimeoutImpl || (clock ? clock.setTimeoutImpl : setTimeout),
    clearTimeoutImpl: options.clearTimeoutImpl || (clock ? clock.clearTimeoutImpl : clearTimeout),
  });
  if (options.start !== false) scheduler.start();
  return scheduler;
}

/**
 * Spin up an isolated auto-review plugin environment: Mock GitLab + local bare repo,
 * temp config/state, fake Cordis ctx, AutoReviewService, registered routes and an
 * optional built-in CronScheduler. Registers cleanup on the node:test context.
 */
export async function createPluginEnv(t, options = {}) {
  const h = await createHarness(t, options.harness || {});
  const restoreEnv = applyHarnessEnv(h);
  const fake = createFakeCtx({ logger: options.logger });
  if (options.agentTool === false) delete fake.ctx.tools;

  if (typeof options.setup === 'function') {
    await options.setup(h);
  }

  let config = null;
  let configError = null;
  try {
    config = loadConfig(h.configPath);
  } catch (err) {
    configError = err;
  }

  const serviceModule = await import('../../host/service.js');
  const routesModule = await import('../../host/routes.js');
  const { AutoReviewService } = serviceModule;
  const rowConfig = {
    configFile: h.configPath,
    agentTool: options.agentTool !== false,
    scheduler: { enabled: true },
    ...(options.rowConfig || {}),
  };

  const service = new AutoReviewService({
    ctx: fake.ctx,
    rowConfig,
    packageRoot: PROJECT_ROOT,
    logger: fake.logger,
    ...(options.now ? { now: options.now } : {}),
  });

  const routeDisposers = [];
  if (options.routes !== false) {
    const result = routesModule.registerRoutes(fake.ctx, service);
    if (Array.isArray(result)) routeDisposers.push(...result);
    else if (result) routeDisposers.push(result);
  }

  let scheduler = null;
  if (options.scheduler !== false) {
    let schedulerOptions;
    if (options.scheduler && typeof options.scheduler === 'object' && (options.scheduler.clock || options.scheduler.onRun || options.scheduler.expression)) {
      schedulerOptions = { ...options.scheduler };
    } else {
      const resolved = resolveRowSchedulerConfig(config, rowConfig);
      schedulerOptions = {
        ...resolved,
        ...(options.scheduler && typeof options.scheduler === 'object' ? options.scheduler : {}),
        logger: fake.logger,
      };
    }
    if (options.scheduler && options.scheduler.clock) {
      schedulerOptions.now = options.scheduler.clock.now;
      schedulerOptions.setTimeoutImpl = options.scheduler.clock.setTimeoutImpl;
      schedulerOptions.clearTimeoutImpl = options.scheduler.clock.clearTimeoutImpl;
    }
    scheduler = createScheduler(service, schedulerOptions);
    service.setScheduler(scheduler);
  }

  let cleanedUp = false;
  async function cleanup() {
    if (cleanedUp) return;
    cleanedUp = true;
    try { scheduler?.stop?.(); } catch { /* ignore */ }
    for (const dispose of routeDisposers.splice(0).reverse()) {
      try {
        if (typeof dispose === 'function') dispose();
        else if (dispose && typeof dispose.dispose === 'function') dispose.dispose();
      } catch { /* ignore */ }
    }
    try { await service.dispose?.(); } catch { /* ignore */ }
    try { fake.dispose(); } catch { /* ignore */ }
    try { restoreEnv(); } catch { /* ignore */ }
    try { await h.cleanup(); } catch { /* ignore */ }
  }
  if (t?.after) t.after(cleanup);

  const env = {
    h,
    harness: h,
    config,
    configError,
    ctx: fake.ctx,
    fakeCtx: fake,
    logger: fake.logger,
    routes: fake.routes,
    get tools() { return fake.tools; },
    service,
    get scheduler() { return scheduler; },
    request(method, target, requestOptions = {}) {
      return sendRequest(fake.routes, method, target, requestOptions);
    },
    status() {
      return service.status();
    },
    waitForJobDone(timeoutMs = 120000) {
      return waitForJobDone(service, timeoutMs);
    },
    cleanup,
  };
  return env;
}

export { createHarness };

/** HTTP surface of the auto-review plugin: /auto-review/status, config, project, run, baseline. */
import { readJsonBody, writeOk, writeError, isSameOrigin } from './http.js';

export const ROUTE_PREFIX = '/auto-review';

function normalizeProjects(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return null;
  if (value.some((item) => typeof item !== 'string')) return null;
  return value.map((item) => item.trim()).filter(Boolean);
}

export async function handleAutoReviewRequest(service, req, res) {
  const url = new URL(req.url || '/', 'http://localhost');
  let sub = url.pathname;
  if (sub.startsWith(ROUTE_PREFIX)) sub = sub.slice(ROUTE_PREFIX.length);
  sub = sub.replace(/^\/+|\/+$/g, '');
  const method = String(req.method || 'GET').toUpperCase();
  try {
    if (method === 'GET' && (sub === '' || sub === 'status')) {
      writeOk(res, await service.status());
      return;
    }
    if (method === 'GET' && sub === 'config') {
      writeOk(res, await service.getConfigForUi());
      return;
    }
    if (method !== 'POST') {
      writeError(res, 'method-not-allowed', `method ${method} is not allowed`, 405);
      return;
    }
    if (!isSameOrigin(req)) {
      writeError(res, 'cross-origin', 'cross-origin request rejected', 403);
      return;
    }
    const contentType = String(req.headers?.['content-type'] || '').toLowerCase();
    if (!contentType.startsWith('application/json')) {
      writeError(res, 'bad-request', 'Content-Type must be application/json', 400);
      return;
    }
    let rawBody;
    try {
      rawBody = await readJsonBody(req, 64 * 1024);
    } catch (err) {
      writeError(res, 'bad-request', `invalid JSON body: ${err.message}`, 400);
      return;
    }
    const body = rawBody === undefined ? {} : rawBody;
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      writeError(res, 'bad-request', 'body must be a JSON object', 400);
      return;
    }
    if (sub === 'config') {
      if (typeof body.config !== 'object' || body.config === null || Array.isArray(body.config)) {
        writeError(res, 'bad-request', 'config must be a JSON object', 400);
        return;
      }
      try {
        const value = await service.updateConfig({ config: body.config, clearToken: body.clearToken === true });
        writeOk(res, value);
      } catch (err) {
        if (err?.code === 'invalid-config') {
          writeError(res, 'invalid-config', err.message || 'invalid config', 400);
          return;
        }
        throw err;
      }
      return;
    }
    if (sub === 'project') {
      if (typeof body.workspaceId !== 'string' || body.workspaceId.trim() === '' || typeof body.enabled !== 'boolean') {
        writeError(res, 'bad-request', 'workspaceId (string) and enabled (boolean) are required', 400);
        return;
      }
      const result = await service.setProjectReviewEnabled(body.workspaceId.trim(), body.enabled);
      if (!result.ok) {
        const code = result.error?.code || 'error';
        const status = code === 'busy' ? 409 : (code === 'not-found' ? 404 : 400);
        writeError(res, code, result.error?.message || 'failed to update project review setting', status);
        return;
      }
      writeOk(res, result);
      return;
    }
    const projects = normalizeProjects(body.projects);
    if (projects === null) {
      writeError(res, 'bad-request', 'projects must be an array of strings', 400);
      return;
    }
    if (sub === 'run') {
      const dryRun = body.dryRun === true;
      const started = service.startJob(dryRun ? 'preview' : 'run', { dryRun, projects });
      if (!started.ok) {
        const status = started.error?.code === 'busy' ? 409 : 400;
        writeError(res, started.error?.code || 'error', started.error?.message || 'failed to start job', status);
        return;
      }
      writeOk(res, { job: started.job });
      return;
    }
    if (sub === 'sync') {
      const scheduler = await service.syncScheduler();
      writeOk(res, { scheduler });
      return;
    }
    if (sub === 'baseline') {
      const started = service.startJob('baseline', { projects });
      if (!started.ok) {
        const status = started.error?.code === 'busy' ? 409 : 400;
        writeError(res, started.error?.code || 'error', started.error?.message || 'failed to start job', status);
        return;
      }
      writeOk(res, { job: started.job });
      return;
    }
    writeError(res, 'not-found', `unknown auto-review route: ${sub || '/'}`, 404);
  } catch (err) {
    writeError(res, 'internal', err?.message || String(err), 500);
  }
}

export function registerRoutes(ctx, service) {
  const registration = ctx.webServer.register({
    kind: 'prefix',
    path: ROUTE_PREFIX,
    handler: (req, res) => handleAutoReviewRequest(service, req, res),
  });
  const dispose = typeof registration === 'function'
    ? registration
    : (registration && typeof registration.dispose === 'function' ? () => registration.dispose() : null);
  return dispose ? [dispose] : [];
}

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

export function expandHome(p, home = os.homedir()) {
  if (typeof p !== 'string') return p;
  if (p === '~') return home;
  if (p.startsWith('~/')) return path.join(home, p.slice(2));
  return p;
}

export function resolveFrom(baseDir, p) {
  const expanded = expandHome(p);
  return path.isAbsolute(expanded) ? expanded : path.resolve(baseDir, expanded);
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function nowIso(date = new Date()) {
  return date.toISOString();
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function randomId(bytes = 3) {
  return crypto.randomBytes(bytes).toString('hex');
}

export function compactTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

export function shortSha(sha, len = 8) {
  return String(sha || '').slice(0, len);
}

export function truncate(str, max) {
  const s = String(str ?? '');
  if (max == null || s.length <= max) return s;
  return s.slice(0, max) + `\n... [truncated ${s.length - max} chars]`;
}

export function jsonPretty(value) {
  return JSON.stringify(value, null, 2) + '\n';
}

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err && err.code === 'ENOENT') return fallback;
    throw err;
  }
}

export function writeJsonAtomic(file, value) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid}-${randomId(2)}`;
  fs.writeFileSync(tmp, jsonPretty(value));
  fs.renameSync(tmp, file);
}

export function globToRegExp(glob) {
  const escaped = String(glob).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`);
}

export function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
}

/**
 * Deep merge: arrays and non-plain values are replaced; plain objects merge recursively.
 */
export function deepMerge(base, override) {
  if (!isPlainObject(base) || !isPlainObject(override)) {
    return override === undefined ? base : structuredClone(override);
  }
  const out = structuredClone(base);
  for (const [key, val] of Object.entries(override)) {
    if (val === undefined) continue;
    if (isPlainObject(val) && isPlainObject(out[key])) {
      out[key] = deepMerge(out[key], val);
    } else {
      out[key] = structuredClone(val);
    }
  }
  return out;
}

export function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/**
 * Run a command without a shell; returns { code, stdout, stderr, timedOut, durationMs }.
 * Never throws on non-zero exit; throws only on spawn errors (unless tolerant).
 */
export function runCommand(command, args = [], options = {}) {
  const {
    cwd, env = process.env, input, timeoutMs = 0, allowNonZero = true, maxBuffer = 32 * 1024 * 1024,
  } = options;
  return new Promise((resolve, reject) => {
    const started = Date.now();
    let child;
    try {
      child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
    } catch (err) {
      reject(err);
      return;
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const append = (which, chunk) => {
      if (which === 'out') {
        if (stdout.length < maxBuffer) stdout += chunk.toString();
      } else if (stderr.length < maxBuffer) {
        stderr += chunk.toString();
      }
    };
    const killTree = () => {
      try {
        if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGTERM');
        else child.kill('SIGTERM');
      } catch { /* ignore */ }
      setTimeout(() => {
        try {
          if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL');
          else child.kill('SIGKILL');
        } catch { /* ignore */ }
      }, 5000).unref();
    };
    let timer = null;
    if (timeoutMs > 0) {
      timer = setTimeout(() => { timedOut = true; killTree(); }, timeoutMs);
    }
    child.stdout.on('data', (c) => append('out', c));
    child.stderr.on('data', (c) => append('err', c));
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      const result = { code: code ?? (signal ? 1 : 0), signal: signal || null, stdout, stderr, timedOut, durationMs: Date.now() - started };
      if (!allowNonZero && (result.code !== 0 || timedOut)) {
        const err = new Error(`command failed (${result.code}${timedOut ? ', timed out' : ''}): ${command} ${args.slice(0, 6).join(' ')}`);
        err.result = result;
        reject(err);
      } else {
        resolve(result);
      }
    });
    if (input != null) child.stdin.end(input);
    else child.stdin.end();
  });
}

export function parseDurationMs(text) {
  if (typeof text === 'number') return text;
  const m = /^(\d+)(ms|s|m|h)?$/.exec(String(text || '').trim());
  if (!m) return 0;
  const n = Number(m[1]);
  const unit = m[2] || 'ms';
  return n * ({ ms: 1, s: 1000, m: 60000, h: 3600000 }[unit]);
}

export function safeFileSlug(value, maxLen = 60) {
  const s = String(value || '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return (s || 'x').slice(0, maxLen);
}

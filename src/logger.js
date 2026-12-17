import fs from 'node:fs';
import path from 'node:path';
import { ensureDir } from './util.js';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

export function createLogger(options = {}) {
  const { verbose = false, file = null, scope = '', quiet = false } = options;
  if (file) ensureDir(path.dirname(file));
  const minLevel = verbose ? LEVELS.debug : LEVELS.info;

  function format(level, s, message, meta) {
    const ts = new Date().toISOString();
    const prefix = `[${ts}] ${level.toUpperCase()}${s ? ` [${s}]` : ''}`;
    let text = `${prefix} ${message}`;
    if (meta !== undefined && meta !== null) {
      if (meta instanceof Error) text += ` | ${meta.message}`;
      else {
        let m;
        try { m = JSON.stringify(meta); } catch { m = String(meta); }
        if (m && m !== '{}') text += ` | ${m}`;
      }
    }
    return text;
  }

  function write(level, s, message, meta) {
    if (LEVELS[level] < minLevel) return;
    const line = format(level, s, message, meta);
    if (file) {
      try { fs.appendFileSync(file, line + '\n'); } catch { /* ignore log write errors */ }
    }
    if (quiet) return;
    if (level === 'error') process.stderr.write(line + '\n');
    else process.stdout.write(line + '\n');
  }

  return {
    file,
    debug: (message, meta) => write('debug', scope, message, meta),
    info: (message, meta) => write('info', scope, message, meta),
    warn: (message, meta) => write('warn', scope, message, meta),
    error: (message, meta) => write('error', scope, message, meta),
    child(childScope) {
      return createLogger({ verbose, file, scope: scope ? `${scope}:${childScope}` : childScope, quiet });
    },
  };
}

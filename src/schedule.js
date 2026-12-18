/**
 * Minimal 5-field cron parser and next-occurrence calculator with IANA time-zone support.
 * Supports '*', lists, ranges, steps, day-of-week 0/7 (Sunday), and @daily/@hourly/... aliases.
 */

const CRON_ALIASES = {
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@hourly': '0 * * * *',
};

function parseField(field, min, max, name) {
  const out = new Set();
  const parts = String(field).split(',');
  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (!part) throw new Error(`cron ${name} 字段为空`);
    const slash = part.split('/');
    if (slash.length > 2) throw new Error(`cron ${name} 字段非法: ${part}`);
    const [rangePart, stepPart] = slash;
    let step = 1;
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart)) throw new Error(`cron ${name} 步长非法: ${part}`);
      step = Number(stepPart);
      if (step <= 0) throw new Error(`cron ${name} 步长必须大于 0: ${part}`);
    }
    let start;
    let end;
    if (rangePart === '*') {
      start = min;
      end = max;
    } else if (rangePart.includes('-')) {
      const bounds = rangePart.split('-');
      if (bounds.length !== 2 || !/^\d+$/.test(bounds[0]) || !/^\d+$/.test(bounds[1])) {
        throw new Error(`cron ${name} 范围非法: ${part}`);
      }
      start = Number(bounds[0]);
      end = Number(bounds[1]);
    } else {
      if (!/^\d+$/.test(rangePart)) throw new Error(`cron ${name} 字段非法: ${part}`);
      start = Number(rangePart);
      end = stepPart !== undefined ? max : start;
    }
    if (start < min || end > max || start > end) {
      throw new Error(`cron ${name} 超出范围 ${min}-${max}: ${part}`);
    }
    for (let v = start; v <= end; v += step) out.add(v);
  }
  if (out.size === 0) throw new Error(`cron ${name} 字段没有有效值: ${field}`);
  return out;
}

export function normalizeCronExpression(expression) {
  let text = String(expression ?? '').trim();
  if (!text) throw new Error('cron 表达式不能为空');
  if (text.startsWith('@')) {
    const alias = CRON_ALIASES[text.toLowerCase()];
    if (!alias) throw new Error(`不支持的 cron 简写: ${text}`);
    text = alias;
  }
  return text;
}

export function parseCronExpression(expression) {
  const text = normalizeCronExpression(expression);
  const fields = text.split(/\s+/);
  if (fields.length !== 5) throw new Error(`cron 表达式需要 5 个字段（分 时 日 月 周），当前: ${expression}`);
  const minuteSet = parseField(fields[0], 0, 59, 'minute');
  const hourSet = parseField(fields[1], 0, 23, 'hour');
  const domSet = parseField(fields[2], 1, 31, 'day-of-month');
  const monthSet = parseField(fields[3], 1, 12, 'month');
  const dowSet = parseField(fields[4], 0, 7, 'day-of-week');
  if (dowSet.has(7)) { dowSet.delete(7); dowSet.add(0); }
  const sorted = (set) => [...set].sort((a, b) => a - b);
  return {
    expression: text,
    minute: sorted(minuteSet),
    hour: sorted(hourSet),
    dom: sorted(domSet),
    month: sorted(monthSet),
    dow: sorted(dowSet),
    minuteSet, hourSet, domSet, monthSet, dowSet,
    domStar: domSet.size === 31,
    dowStar: dowSet.size === 7,
  };
}

const formatterCache = new Map();

function getFormatter(timeZone) {
  const tz = String(timeZone || 'Asia/Shanghai');
  if (formatterCache.has(tz)) return formatterCache.get(tz);
  let fmt;
  try {
    fmt = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      hourCycle: 'h23',
    });
  } catch (err) {
    throw new Error(`无效的时区: ${tz} (${err.message})`);
  }
  formatterCache.set(tz, fmt);
  return fmt;
}

function zonedParts(date, formatter) {
  const parts = {};
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== 'literal') parts[part.type] = part.value;
  }
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
  };
}

/**
 * Return the first minute strictly after `from` that matches the cron expression in `timeZone`.
 * @param {string} expression - 5-field cron expression or alias.
 * @param {Date} [from] - starting instant.
 * @param {string} [timeZone] - IANA time zone.
 * @returns {Date} next occurrence (UTC instant).
 */
export function nextCronOccurrence(expression, from = new Date(), timeZone = 'Asia/Shanghai') {
  const cron = parseCronExpression(expression);
  const formatter = getFormatter(timeZone);
  const baseDate = from instanceof Date ? from : new Date(from);
  const baseMs = baseDate.getTime();
  if (!Number.isFinite(baseMs)) throw new Error('无效的起始时间');
  let t = Math.floor(baseMs / 60000) * 60000 + 60000;
  // Cover rare schedules such as Feb 29 (up to 8 years across a non-leap century year).
  const limit = t + 10 * 366 * 86400000;
  for (let guard = 0; guard < 500000 && t <= limit; guard++) {
    const date = new Date(t);
    const p = zonedParts(date, formatter);
    const domMatch = cron.domSet.has(p.day);
    const weekday = new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay();
    const dowMatch = cron.dowSet.has(weekday);
    const dayMatch = cron.domStar && cron.dowStar
      ? true
      : cron.domStar
        ? dowMatch
        : cron.dowStar
          ? domMatch
          : (domMatch || dowMatch);
    if (!cron.monthSet.has(p.month) || !dayMatch) {
      t += ((23 - p.hour) * 60 + (59 - p.minute) + 1) * 60000;
      continue;
    }
    if (!cron.hourSet.has(p.hour)) {
      t += (60 - p.minute) * 60000;
      continue;
    }
    if (!cron.minuteSet.has(p.minute)) {
      const nextMinute = cron.minute.find((m) => m > p.minute);
      t += (nextMinute !== undefined ? nextMinute - p.minute : 60 - p.minute) * 60000;
      continue;
    }
    return date;
  }
  throw new Error(`10 年内找不到 cron 表达式 ${expression} 的下一次触发时间`);
}

export function describeCronNext(expression, from, timeZone) {
  const next = nextCronOccurrence(expression, from, timeZone);
  return next.toISOString();
}

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCommand, ensureDir, shellQuote } from './util.js';

export const CRON_MARK_BEGIN = '# >>> auto-review >>>';
export const CRON_MARK_END = '# <<< auto-review <<<';

export async function readCrontab() {
  let res;
  try {
    res = await runCommand('crontab', ['-l'], { timeoutMs: 15000 });
  } catch (err) {
    throw new Error(`无法执行 crontab 命令（请确认 cron 已安装）: ${err.message}`);
  }
  if (res.code === 0) return res.stdout;
  if (/no crontab/i.test(res.stderr || res.stdout || '')) return '';
  throw new Error(`读取 crontab 失败: ${(res.stderr || res.stdout || '').trim().slice(0, 300)}`);
}

export async function writeCrontab(text) {
  const tmp = path.join(os.tmpdir(), `auto-review-crontab-${process.pid}-${Date.now()}.txt`);
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  try {
    const res = await runCommand('crontab', [tmp], { timeoutMs: 15000 });
    if (res.code !== 0) throw new Error(`写入 crontab 失败: ${(res.stderr || res.stdout || '').trim().slice(0, 300)}`);
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
  }
}

export function replaceCronBlock(existing, block) {
  const lines = String(existing || '').split(/\r?\n/);
  const kept = [];
  let inBlock = false;
  for (const ln of lines) {
    const t = ln.trim();
    if (t === CRON_MARK_BEGIN) { inBlock = true; continue; }
    if (t === CRON_MARK_END) { inBlock = false; continue; }
    if (inBlock) continue;
    kept.push(ln);
  }
  while (kept.length && kept[kept.length - 1].trim() === '') kept.pop();
  let out = kept.join('\n');
  if (block && String(block).trim()) {
    const b = String(block).replace(/\s+$/, '');
    out = out ? `${out}\n\n${b}` : b;
  }
  if (out) out += '\n';
  return out;
}

export function validateCronSchedule(schedule) {
  const s = String(schedule || '').trim();
  if (!s) throw new Error('cron 表达式不能为空');
  if (s.startsWith('@')) {
    if (!/^@(yearly|annually|monthly|weekly|daily|midnight|hourly|reboot)$/.test(s)) throw new Error(`不支持的 cron 简写: ${s}`);
    return s;
  }
  const fields = s.split(/\s+/);
  if (fields.length !== 5) throw new Error(`cron 表达式需要 5 个字段（分 时 日 月 周），当前: ${s}`);
  for (const f of fields) {
    if (!/^[0-9A-Za-z*?/,L#-]+$/.test(f)) throw new Error(`cron 字段非法: ${f}`);
  }
  return s;
}

export async function getCronStatus(config) {
  const meta = config._meta;
  const base = { wrapperExists: fs.existsSync(meta.cronWrapper), wrapperPath: meta.cronWrapper, cronLog: meta.cronLog, installed: false, line: null, error: null };
  try {
    const text = await readCrontab();
    const lines = text.split(/\r?\n/);
    const idx = lines.findIndex((ln) => ln.trim() === CRON_MARK_BEGIN);
    const endIdx = lines.findIndex((ln) => ln.trim() === CRON_MARK_END);
    if (idx >= 0 && endIdx > idx) {
      base.installed = true;
      base.line = lines.slice(idx + 1, endIdx).find((ln) => ln.trim() && !ln.trim().startsWith('#')) || null;
    }
  } catch (err) {
    base.error = err.message;
  }
  return base;
}

export async function installCron({ config, schedule }) {
  const meta = config._meta;
  const cronExpr = validateCronSchedule(schedule || config.schedule.cron || '30 2 * * *');
  await ensureDir(config.runtime.stateDir);
  await ensureDir(config.runtime.logDir);
  const nodePath = process.execPath;
  const nodeDir = path.dirname(nodePath);
  const cliPath = path.join(meta.projectRoot, 'bin', 'auto-review.js');
  const proxy = config.schedule.proxy || '';
  const noProxy = config.schedule.noProxy || 'localhost,127.0.0.1';
  const wrapperLines = [
    '#!/usr/bin/env bash',
    '# 由 auto-review install-cron 自动生成；修改配置请重新运行 install-cron。',
    'set -euo pipefail',
    `export HOME=${shellQuote(os.homedir())}`,
    `export PATH=${shellQuote(`${nodeDir}:/usr/local/bin:/usr/bin:/bin`)}`,
  ];
  if (proxy) {
    wrapperLines.push(`export http_proxy=${shellQuote(proxy)}`);
    wrapperLines.push(`export https_proxy=${shellQuote(proxy)}`);
    wrapperLines.push('export HTTP_PROXY="$http_proxy"');
    wrapperLines.push('export HTTPS_PROXY="$https_proxy"');
  }
  const extraCa = config.schedule.nodeExtraCaCerts || process.env.NODE_EXTRA_CA_CERTS || '';
  if (extraCa) {
    const caPath = extraCa === '~' ? os.homedir() : (extraCa.startsWith('~/') ? path.join(os.homedir(), extraCa.slice(2)) : extraCa);
    if (fs.existsSync(caPath)) wrapperLines.push(`export NODE_EXTRA_CA_CERTS=${shellQuote(caPath)}`);
  }
  wrapperLines.push('unset all_proxy ALL_PROXY || true');
  wrapperLines.push(`export NO_PROXY=${shellQuote(noProxy)}`);
  wrapperLines.push('export no_proxy="$NO_PROXY"');
  wrapperLines.push(`cd ${shellQuote(meta.projectRoot)}`);
  wrapperLines.push(`exec ${shellQuote(nodePath)} ${shellQuote(cliPath)} run --config ${shellQuote(meta.configPath)} "$@"`);
  wrapperLines.push('');
  fs.writeFileSync(meta.cronWrapper, wrapperLines.join('\n'), { mode: 0o755 });
  fs.chmodSync(meta.cronWrapper, 0o755);

  const line = `${cronExpr} ${shellQuote(meta.cronWrapper)} >> ${shellQuote(meta.cronLog)} 2>&1`;
  const block = [CRON_MARK_BEGIN, line, CRON_MARK_END].join('\n');
  const existing = await readCrontab();
  const next = replaceCronBlock(existing, block);
  await writeCrontab(next);
  const status = await getCronStatus(config);
  return {
    schedule: cronExpr,
    wrapper: meta.cronWrapper,
    cronLog: meta.cronLog,
    line,
    installed: status.installed,
    crontabLine: status.line,
  };
}

export async function uninstallCron({ config }) {
  const meta = config._meta;
  const existing = await readCrontab();
  const next = replaceCronBlock(existing, '');
  const hadBlock = existing !== next;
  if (hadBlock) await writeCrontab(next);
  let removedWrapper = false;
  if (fs.existsSync(meta.cronWrapper)) {
    fs.rmSync(meta.cronWrapper, { force: true });
    removedWrapper = true;
  }
  return { removedBlock: hadBlock, removedWrapper };
}

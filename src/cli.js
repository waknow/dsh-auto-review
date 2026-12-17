import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { loadConfig, validateConfig, PROJECT_ROOT } from './config.js';
import { createLogger } from './logger.js';
import { createGitLabClient, resolveGitLabToken } from './gitlab.js';
import { runMain, runBaseline, summarizeRunForLog } from './runner.js';
import { loadState, summarizeState } from './state.js';
import { installCron, uninstallCron, getCronStatus } from './cron.js';
import { readCredentialRef, resolveReviewerConfig } from './reviewer.js';
import { runCommand, ensureDir, compactTimestamp, randomId, expandHome } from './util.js';

const HELP = `auto-review - 夜间增量审查内网 GitLab 项目并自动提交修复 MR

用法:
  auto-review <command> [options]

命令:
  run              夜间主流程：发现最近贡献项目 → 对比分支 → 审查 → 修复 → 推送 → 创建指派给本人的 MR
  baseline         通过 GitLab API 记录当前分支 tips 作为基线（不 clone、不审查）
  status           查看状态、监控项目、最近运行与定时任务
  doctor           检查环境、token、SSH、DSH、凭据、代理与定时任务
  install-cron     生成夜间运行脚本并安装 crontab 任务
  uninstall-cron   移除 crontab 任务与运行脚本
  version          显示版本
  help             显示帮助

选项:
  --config <path>    配置文件路径（默认 ./config.json 或 $AUTO_REVIEW_CONFIG）
  --dry-run          仅扫描并打印审查计划（不调用审查器、不推送、不建 MR、不改 state）
  --project <id|path> 仅处理指定项目（可重复）
  --schedule <cron>  install-cron 使用的 cron 表达式（默认取配置 schedule.cron）
  --verbose          输出调试日志
  --json             status 以 JSON 输出
  --help, -h         显示帮助
  --version          显示版本
`;

function readVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));
    return pkg.version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export function parseArgs(argv) {
  const opts = { config: null, dryRun: false, projects: [], verbose: false, json: false, schedule: null, help: false, version: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--config') {
      const v = argv[++i];
      if (!v) throw new Error('--config 需要参数');
      opts.config = v;
    } else if (a.startsWith('--config=')) opts.config = a.slice('--config='.length);
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--project') {
      const v = argv[++i];
      if (!v) throw new Error('--project 需要参数');
      opts.projects.push(v);
    } else if (a.startsWith('--project=')) opts.projects.push(a.slice('--project='.length));
    else if (a === '--verbose' || a === '-v') opts.verbose = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--schedule') {
      const v = argv[++i];
      if (!v) throw new Error('--schedule 需要参数');
      opts.schedule = v;
    } else if (a.startsWith('--schedule=')) opts.schedule = a.slice('--schedule='.length);
    else if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--version') opts.version = true;
    else throw new Error(`未知参数: ${a}`);
  }
  return opts;
}

function tcpReachable(proxyUrl, timeoutMs = 1500) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(proxyUrl); } catch { resolve(false); return; }
    const socket = net.connect({ host: u.hostname, port: Number(u.port) || (u.protocol === 'https:' ? 443 : 80) });
    let done = false;
    const finish = (ok) => { if (done) return; done = true; socket.destroy(); resolve(ok); };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

function makeRunLogger(config, opts) {
  ensureDir(config.runtime.logDir);
  const logFile = opts.dryRun ? null : path.join(config.runtime.logDir, `run-${compactTimestamp()}-${randomId(2)}.log`);
  return createLogger({ verbose: opts.verbose, file: logFile });
}

export async function cmdRun(config, opts = {}) {
  const validation = validateConfig(config);
  if (validation.length) {
    process.stderr.write(`配置错误: ${validation.join('; ')}\n`);
    return 2;
  }
  const logger = makeRunLogger(config, opts);
  logger.info(`auto-review 开始运行${opts.dryRun ? '（dry-run）' : ''}，配置: ${config._meta.configPath}`);
  let summary;
  try {
    summary = await runMain({
      config,
      options: { dryRun: !!opts.dryRun, projects: opts.projects || [], verbose: !!opts.verbose },
      logger,
    });
  } catch (err) {
    logger.error(`运行失败: ${err.message}`);
    if (opts.verbose && err.stack) logger.debug(err.stack);
    return 1;
  }
  if (opts.dryRun) {
    logger.info('dry-run 完成：未调用审查器、未推送、未创建 MR、未修改 state');
    return 0;
  }
  if (summary.baselineOnly) {
    logger.info('首次运行且无基线：已完成基线记录（未审查历史提交）');
    return 0;
  }
  const s = summarizeRunForLog(summary);
  logger.info(`运行完成: 项目 ${s.projects}（成功 ${s.ok}，部分 ${s.partial}，失败 ${s.failed}），审查分支 ${s.reviewedBranches}，MR ${s.mrs}，Issue ${s.issues}，待重试 MR ${s.pendingMrs}，错误 ${s.errors}${logger.file ? `；日志 ${logger.file}` : ''}`);
  for (const m of summary.mrs) logger.info(`  MR: [${m.project}] ${m.web_url || m.sourceBranch}${m.retried ? '（重试成功）' : ''}`);
  for (const i of summary.issues) logger.info(`  Issue: [${i.project}] ${i.web_url || i.title}`);
  for (const e of summary.errors) logger.warn(`  错误: [${e.project || e.projectId || ''}] ${e.stage}${e.branch ? ` (${e.branch})` : ''}: ${e.error}`);
  const failed = summary.projects.filter((p) => p.status === 'failed').length;
  const total = summary.projects.length;
  return total > 0 && failed === total ? 1 : 0;
}

export async function cmdBaseline(config, opts = {}) {
  const validation = validateConfig(config);
  if (validation.length) {
    process.stderr.write(`配置错误: ${validation.join('; ')}\n`);
    return 2;
  }
  const logger = createLogger({ verbose: !!opts.verbose });
  logger.info(`建立基线（不 clone、不审查），配置: ${config._meta.configPath}`);
  const client = createGitLabClient({ config, logger });
  const user = await client.getCurrentUser();
  if (!user || !user.id) throw new Error('无法获取 GitLab 当前用户信息');
  logger.info(`GitLab 用户: ${user.username} (id=${user.id}, ${user.name || ''})`);
  const res = await runBaseline({ config, client, user, logger, projectFilters: opts.projects || [] });
  const allFailed = res.projects.length > 0 && res.projects.every((p) => p.status === 'failed');
  return allFailed ? 1 : 0;
}

export async function cmdStatus(config, opts = {}) {
  const meta = config._meta;
  let state = null;
  let stateError = null;
  try {
    state = loadState(meta.stateFile);
  } catch (err) {
    stateError = err.message;
  }
  const cron = await getCronStatus(config);
  const info = {
    configPath: meta.configPath,
    configExists: meta.configExists,
    stateFile: meta.stateFile,
    state: state ? summarizeState(state) : null,
    stateError,
    projects: state ? Object.values(state.projects).map((p) => ({
      id: p.id,
      pathWithNamespace: p.pathWithNamespace,
      defaultBranch: p.defaultBranch,
      branchCount: Object.keys(p.seenRefs || {}).length,
      reviewedCommits: (p.reviewedCommits || []).length,
      inScope: !!p.inScope,
      lastScannedAt: p.lastScannedAt,
      lastReviewedAt: p.lastReviewedAt,
      lastError: p.lastError || null,
    })) : [],
    pendingMrs: state ? Object.values(state.pendingMrs || {}).map((p) => ({
      projectId: p.projectId, sourceBranch: p.sourceBranch, targetBranch: p.targetBranch, createdAt: p.createdAt,
    })) : [],
    cron,
    logDir: config.runtime.logDir,
    runsDir: meta.runsDir,
  };
  if (opts.json) {
    process.stdout.write(JSON.stringify(info, null, 2) + '\n');
    return 0;
  }
  const s = info.state;
  const lines = [];
  lines.push(`配置文件: ${info.configPath}${info.configExists ? '' : '（不存在，使用默认值）'}`);
  lines.push(`状态文件: ${info.stateFile}`);
  if (stateError) lines.push(`状态读取错误: ${stateError}`);
  if (s) {
    lines.push(`上次运行: ${s.lastRunAt || '从未'}；上次基线: ${s.lastBaselineAt || '从未'}`);
    lines.push(`项目: ${s.totalProjects} 个（在监控范围内 ${s.inScopeProjects} 个）；待重试 MR: ${s.pendingMrs}`);
    if (s.lastRunSummary) {
      lines.push(`最近运行: 项目 ${s.lastRunSummary.projects}，审查分支 ${s.lastRunSummary.reviewedBranches}，MR ${s.lastRunSummary.mrs}，Issue ${s.lastRunSummary.issues}，错误 ${s.lastRunSummary.errors}`);
    }
    for (const p of info.projects) {
      lines.push(`  - ${p.pathWithNamespace || p.id} (${p.id}): ${p.inScope ? '监控中' : '未纳入'}，${p.branchCount} 个分支，已审查提交 ${p.reviewedCommits}${p.lastError ? `，最近错误: ${p.lastError}` : ''}`);
    }
  }
  lines.push(`定时任务: ${cron.installed ? `已安装 (${cron.line})` : `未安装${cron.error ? ` (${cron.error})` : ''}`}${cron.wrapperExists ? '' : '；运行脚本不存在'}`);
  lines.push(`日志目录: ${config.runtime.logDir}`);
  process.stdout.write(lines.join('\n') + '\n');
  return 0;
}

export async function cmdDoctor(config, opts = {}) {
  const meta = config._meta;
  const checks = [];
  const add = (name, status, detail) => checks.push({ name, status, detail });
  const validation = validateConfig(config);
  add('配置文件', meta.configExists ? 'ok' : 'warn', meta.configExists ? meta.configPath : `未找到 ${meta.configPath}，使用默认值`);
  add('配置校验', validation.length ? 'fail' : 'ok', validation.length ? validation.join('; ') : '通过');
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  add('Node 版本', nodeMajor >= 22 ? 'ok' : 'fail', process.version);
  try {
    const g = await runCommand('git', ['--version']);
    add('git', g.code === 0 ? 'ok' : 'fail', (g.stdout || g.stderr || '').trim());
  } catch (err) { add('git', 'fail', err.message); }

  let tokenInfo = null;
  try {
    tokenInfo = resolveGitLabToken(config);
    add('GitLab token', 'ok', `来源: ${tokenInfo.source}`);
  } catch (err) { add('GitLab token', 'fail', err.message); }
  if (tokenInfo) {
    try {
      const client = createGitLabClient({ config });
      const user = await client.getCurrentUser();
      add('GitLab API /user', 'ok', `${user.username} (id=${user.id}, ${user.name || ''})`);
    } catch (err) { add('GitLab API /user', 'fail', err.message); }
  } else {
    add('GitLab API /user', 'fail', '缺少 token');
  }

  try {
    const host = new URL(config.gitlab.baseUrl).hostname;
    const s = await runCommand('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-T', `git@${host}`], { timeoutMs: 15000 });
    const out = `${s.stdout || ''}\n${s.stderr || ''}`;
    const firstLine = out.trim().split('\n')[0] || `exit ${s.code}`;
    add('SSH 免密', /Welcome to GitLab/i.test(out) ? 'ok' : 'fail', firstLine);
  } catch (err) { add('SSH 免密', 'fail', err.message); }

  const rcfg = resolveReviewerConfig(config.review.reviewer);
  if (rcfg.backend === 'dsh') {
    try {
      const d = await runCommand(rcfg.command, ['--version'], { timeoutMs: 15000 });
      const line = (d.stdout || d.stderr || '').trim().split('\n')[0];
      add('DSH 命令', d.code === 0 ? 'ok' : 'fail', line || `exit ${d.code}`);
    } catch (err) { add('DSH 命令', 'fail', `${rcfg.command}: ${err.message}`); }
    let keySource = null;
    if (process.env[rcfg.apiKeyEnv]) keySource = `env:${rcfg.apiKeyEnv}`;
    else if (readCredentialRef(rcfg.apiKeyEnv, rcfg.credentialsFile)) keySource = `credentials:${expandHome(rcfg.credentialsFile)}`;
    add('审查模型凭据', keySource ? 'ok' : 'fail', keySource ? `已配置 (${keySource})` : `未找到 ${rcfg.apiKeyEnv}（环境变量或 ${expandHome(rcfg.credentialsFile)} refs）`);
    const proxyUrl = process.env.https_proxy || process.env.HTTPS_PROXY || config.schedule.proxy;
    if (proxyUrl && /^https?:\/\//.test(proxyUrl)) {
      const reachable = await tcpReachable(proxyUrl, 1500);
      add('LLM 代理', reachable ? 'ok' : 'warn', `${proxyUrl} ${reachable ? '可达' : '不可达（如直连可用可忽略）'}`);
    } else {
      add('LLM 代理', 'warn', '未配置 http(s) 代理');
    }
    const credsPath = expandHome(rcfg.credentialsFile);
    add('DSH 凭据文件', fs.existsSync(credsPath) || process.env[rcfg.apiKeyEnv] ? 'ok' : 'warn', credsPath);
  } else {
    let cmdExists = false;
    if (rcfg.command.includes('/')) cmdExists = fs.existsSync(rcfg.command);
    else {
      try { cmdExists = (await runCommand('which', [rcfg.command], { timeoutMs: 5000 })).code === 0; } catch { cmdExists = false; }
    }
    add('自定义审查器', cmdExists ? 'ok' : 'fail', `${rcfg.command} ${(rcfg.args || []).join(' ')}`.trim());
  }

  try {
    for (const d of [config.runtime.stateDir, config.runtime.cacheDir, config.runtime.logDir]) {
      ensureDir(d);
      fs.accessSync(d, fs.constants.W_OK);
    }
    add('数据目录可写', 'ok', `${config.runtime.stateDir} / ${config.runtime.cacheDir} / ${config.runtime.logDir}`);
  } catch (err) { add('数据目录可写', 'fail', err.message); }

  try {
    loadState(meta.stateFile);
    add('状态文件', 'ok', meta.stateFile);
  } catch (err) { add('状态文件', 'fail', err.message); }

  const cron = await getCronStatus(config);
  if (cron.installed) add('夜间定时任务', 'ok', cron.line || `已安装 (${meta.cronWrapper})`);
  else add('夜间定时任务', 'warn', cron.error || '未安装（可运行 auto-review install-cron）');
  try {
    const p = await runCommand('pgrep', ['-x', 'cron'], { timeoutMs: 5000 });
    add('cron 守护进程', p.code === 0 ? 'ok' : 'warn', p.code === 0 ? '运行中' : '未检测到 (pgrep -x cron)');
  } catch { add('cron 守护进程', 'warn', '无法检测'); }

  for (const c of checks) {
    const icon = c.status === 'ok' ? '✓' : c.status === 'warn' ? '!' : '✗';
    process.stdout.write(`${icon} ${c.name}: ${c.detail}\n`);
  }
  const fails = checks.filter((c) => c.status === 'fail').length;
  const warns = checks.filter((c) => c.status === 'warn').length;
  process.stdout.write(`\n检查完成: ${fails} 个失败，${warns} 个警告，${checks.filter((c) => c.status === 'ok').length} 项正常\n`);
  return fails > 0 ? 1 : 0;
}

export async function cmdInstallCron(config, opts = {}) {
  const res = await installCron({ config, schedule: opts.schedule });
  const lines = [
    '已安装夜间定时任务',
    `cron: ${res.crontabLine || res.line}`,
    `运行脚本: ${res.wrapper}`,
    `日志文件: ${res.cronLog}`,
    `调度表达式: ${res.schedule}（本机时区）`,
  ];
  process.stdout.write(lines.join('\n') + '\n');
  return res.installed ? 0 : 1;
}

export async function cmdUninstallCron(config) {
  const res = await uninstallCron({ config });
  process.stdout.write(`已移除定时任务: ${res.removedBlock ? '是' : '否（未找到托管块）'}；删除运行脚本: ${res.removedWrapper ? '是' : '否'}\n`);
  return 0;
}

export async function main(argv = process.argv.slice(2)) {
  let command = 'help';
  let rest = argv;
  if (argv.length > 0 && !argv[0].startsWith('-')) {
    command = argv[0];
    rest = argv.slice(1);
  }
  const opts = parseArgs(rest);
  if (opts.help || command === 'help') {
    process.stdout.write(HELP);
    return 0;
  }
  if (opts.version || command === 'version') {
    process.stdout.write(`${readVersion()}\n`);
    return 0;
  }
  const commands = ['run', 'baseline', 'status', 'doctor', 'install-cron', 'uninstall-cron'];
  if (!commands.includes(command)) {
    process.stderr.write(`未知命令: ${command}\n\n${HELP}`);
    return 2;
  }
  const config = loadConfig(opts.config);
  switch (command) {
    case 'run': return cmdRun(config, opts);
    case 'baseline': return cmdBaseline(config, opts);
    case 'status': return cmdStatus(config, opts);
    case 'doctor': return cmdDoctor(config, opts);
    case 'install-cron': return cmdInstallCron(config, opts);
    case 'uninstall-cron': return cmdUninstallCron(config, opts);
    default: return 2;
  }
}

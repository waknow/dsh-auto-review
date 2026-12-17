import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

/**
 * Default configuration for the reviewer module (see docs/spec.md §6.1).
 */
export const DEFAULT_REVIEWER_CONFIG = {
  backend: 'dsh',
  command: 'dsh',
  args: [],
  profile: 'headless',
  permissionMode: 'workspace-write',
  approvalPolicy: 'never',
  apiKeyEnv: 'OPENCODE_GO_API_KEY',
  credentialsFile: '~/.dsh/.credentials.yaml',
  timeoutMs: 900000,
  reportDir: '.auto-review',
  reportFile: 'report.json',
  extraArgs: []
};

const VERDICTS = ['no_changes', 'fixed', 'needs_changes'];
const SEVERITIES = ['critical', 'high', 'medium', 'low', 'nit'];
const MAX_CAPTURED_OUTPUT = 2 * 1024 * 1024;

function expandHome(p) {
  if (typeof p !== 'string' || p.length === 0) return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return p;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Merge reviewer config over defaults without mutating inputs.
 */
export function resolveReviewerConfig(raw) {
  const input = isPlainObject(raw) ? raw : {};
  const merged = { ...DEFAULT_REVIEWER_CONFIG };
  for (const key of Object.keys(DEFAULT_REVIEWER_CONFIG)) {
    if (input[key] !== undefined && input[key] !== null) {
      merged[key] = input[key];
    }
  }
  // Keep unknown caller-provided keys (e.g. extraInstructions/maxDiffBytes passed
  // through by the runner) so buildReviewerEnv/runReviewer can honour them.
  for (const key of Object.keys(input)) {
    if (!(key in DEFAULT_REVIEWER_CONFIG) && input[key] !== undefined) {
      merged[key] = input[key];
    }
  }
  merged.args = Array.isArray(merged.args) ? [...merged.args] : [];
  merged.extraArgs = Array.isArray(merged.extraArgs) ? [...merged.extraArgs] : [];
  return merged;
}

function unquoteYamlScalar(rawValue) {
  const value = rawValue.trim();
  if (!value) return null;
  if (value.startsWith('"')) {
    // Prefer proper double-quoted scalar decoding; fall back to stripping quotes.
    const end = value.lastIndexOf('"');
    if (end > 0) {
      const quoted = value.slice(0, end + 1);
      try {
        const parsed = JSON.parse(quoted);
        if (typeof parsed === 'string') return parsed;
      } catch {
        return value.slice(1, end);
      }
    }
    return value.replace(/^"|"$/g, '');
  }
  if (value.startsWith("'")) {
    // YAML single-quoted scalars escape a quote by doubling it.
    let end = -1;
    for (let i = 1; i < value.length; i += 1) {
      if (value[i] === "'") {
        if (value[i + 1] === "'") { i += 1; continue; }
        end = i;
        break;
      }
    }
    if (end > 0) return value.slice(1, end).replace(/''/g, "'");
    return value.replace(/^'|'$/g, '');
  }
  // Strip trailing comments for plain scalars.
  const withoutComment = value.replace(/\s+#.*$/, '').trim();
  if (!withoutComment || withoutComment === '~' || withoutComment === 'null') return null;
  return withoutComment;
}

function findCredentialInYaml(text, name) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  let inRefs = false;
  let refsIndent = null;
  for (const line of lines) {
    if (!inRefs) {
      if (/^refs\s*:\s*(?:#.*)?$/.test(line)) {
        inRefs = true;
      }
      continue;
    }
    if (/^\s*$/.test(line) || /^\s*#/.test(line)) continue;
    const indent = line.match(/^\s*/)[0].length;
    if (indent === 0) break; // next top-level key
    if (refsIndent === null) refsIndent = indent;
    if (indent < refsIndent) break;
    if (indent > refsIndent) continue; // nested value of another ref
    const m = line.match(/^\s*([^:#][^:]*?)\s*:\s*(.*)$/);
    if (!m) continue;
    let key = m[1].trim();
    if ((key.startsWith('"') && key.endsWith('"')) || (key.startsWith("'") && key.endsWith("'"))) {
      key = key.slice(1, -1);
    }
    if (key !== name) continue;
    return unquoteYamlScalar(m[2]);
  }
  return null;
}

/**
 * Read `refs.<name>` from a DSH credentials YAML file. Returns null when absent
 * or unreadable. Never logs or throws secret material.
 */
export function readCredentialRef(name, credentialsFile = DEFAULT_REVIEWER_CONFIG.credentialsFile) {
  if (typeof name !== 'string' || name.length === 0) return null;
  const file = expandHome(credentialsFile || DEFAULT_REVIEWER_CONFIG.credentialsFile);
  if (typeof file !== 'string' || file.length === 0) return null;
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  let value;
  try {
    value = findCredentialInYaml(text, name);
  } catch {
    return null;
  }
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * Build a child-process environment: copy baseEnv, fill apiKeyEnv from the
 * credentials file only when unset, drop ALL_PROXY/all_proxy, keep proxies.
 */
export function buildReviewerEnv({ config, baseEnv = process.env } = {}) {
  const cfg = resolveReviewerConfig(config);
  const sourceEnv = isPlainObject(baseEnv) ? baseEnv : process.env;
  const env = { ...sourceEnv };
  const keyName = cfg.apiKeyEnv;
  if (typeof keyName === 'string' && keyName.length > 0 && !env[keyName]) {
    const value = readCredentialRef(keyName, cfg.credentialsFile);
    if (value) env[keyName] = value;
  }
  delete env.ALL_PROXY;
  delete env.all_proxy;
  return env;
}

function formatCommitList(commits) {
  const list = Array.isArray(commits) ? commits : [];
  if (list.length === 0) return '(no commit metadata provided; inspect the diff and range below)';
  return list.map((commit, index) => {
    const c = isPlainObject(commit) ? commit : {};
    const sha = typeof c.sha === 'string' ? c.sha : '';
    const shortSha = typeof c.shortSha === 'string' && c.shortSha ? c.shortSha : sha.slice(0, 7);
    const authorName = typeof c.authorName === 'string' ? c.authorName : 'unknown';
    const authorEmail = typeof c.authorEmail === 'string' ? c.authorEmail : '';
    const date = typeof c.date === 'string' ? c.date : '';
    const subject = typeof c.subject === 'string' ? c.subject : '';
    const body = typeof c.body === 'string' ? c.body.trim() : '';
    const lines = [
      `${index + 1}. ${shortSha || '(unknown sha)'} ${sha || ''} — ${authorName}${authorEmail ? ` <${authorEmail}>` : ''}${date ? ` (${date})` : ''}`,
      `   Subject: ${subject}`
    ];
    if (body) {
      for (const bodyLine of body.split(/\r?\n/)) lines.push(`   Body: ${bodyLine}`);
    }
    return lines.join('\n');
  }).join('\n');
}

/**
 * Build the complete review task prompt handed to the reviewer backend.
 */
export function buildReviewPrompt({
  project,
  branch,
  baseSha,
  headSha,
  commits,
  diff,
  worktree,
  reportPath,
  extraInstructions,
  maxDiffBytes,
  bot
} = {}) {
  const projectPath = (isPlainObject(project) && (project.path_with_namespace || project.pathWithNamespace || project.path || project.name))
    || (typeof project === 'string' && project)
    || 'unknown-project';
  const branchName = typeof branch === 'string' && branch ? branch : '(unknown branch)';
  const base = typeof baseSha === 'string' && baseSha ? baseSha : '(unknown base sha)';
  const head = typeof headSha === 'string' && headSha ? headSha : '(unknown head sha)';
  const worktreePath = typeof worktree === 'string' && worktree ? worktree : process.cwd();
  const reportFile = (typeof reportPath === 'string' && reportPath)
    || path.join(worktreePath, '.auto-review', 'report.json');
  const botName = (isPlainObject(bot) && bot.name)
    || (typeof bot === 'string' && bot)
    || 'auto-review';
  const diffText = typeof diff === 'string' ? diff : '';
  const diffBytes = Buffer.byteLength(diffText, 'utf8');
  const limit = Number.isFinite(maxDiffBytes) && maxDiffBytes > 0 ? maxDiffBytes : 120000;
  const truncated = diffBytes >= limit
    || /\[(?:diff\s+)?truncated[^\]]*\]/i.test(diffText)
    || /已截断|已省略/.test(diffText)
    || /\btruncated\b/i.test(diffText.slice(-400));
  const commitList = formatCommitList(commits);
  const extra = typeof extraInstructions === 'string' ? extraInstructions.trim() : '';

  const truncationNote = truncated
    ? `NOTE: The diff below is truncated (${diffBytes} bytes; limit ${limit}). The full patch is available in the working tree: run \`git show <sha>\` for each commit (${(Array.isArray(commits) ? commits : []).map((c) => (isPlainObject(c) && (c.shortSha || c.sha)) || '').filter(Boolean).join(', ') || 'listed above'}) or \`git diff ${base}..${head}\` inside ${worktreePath}.`
    : `If the diff below appears incomplete or you need more context, use \`git show <sha>\` for a commit or \`git diff ${base}..${head}\` inside ${worktreePath}.`;

  const sections = [];
  sections.push(`You are ${botName}, an automated senior code-review agent.`);
  sections.push([
    '## Context',
    `- Repository: ${projectPath}`,
    `- Branch: ${branchName}`,
    `- Commit range under review: ${base}..${head}`,
    `- Working tree (also the current directory): ${worktreePath}`,
    `- Required report file: ${reportFile}`
  ].join('\n'));

  sections.push([
    '## Objective',
    'Review ONLY the new commits and diff provided below (the changes introduced on this branch since the base commit).',
    'Do not review or refactor unrelated pre-existing code. Find real defects introduced or exposed by these changes, and fix them directly in the working tree when the fix is clear and safe.'
  ].join('\n'));

  sections.push([
    '## What counts as a real defect',
    'Focus on: correctness bugs (off-by-one, null/undefined dereference, wrong logic, boundary conditions), security vulnerabilities (injection, auth bypass, secret leakage, unsafe deserialization, path traversal), race conditions / concurrency bugs, error-handling bugs, data loss or corruption, performance regressions with real impact, API misuse, and missing or inadequate tests for important behavior.',
    'Do NOT report or make cosmetic/style-only changes (formatting, naming preferences, subjective refactors, comment rewrites, lint nits) unless they hide a real bug. Do not rewrite working code just to make it different.'
  ].join('\n'));

  sections.push([
    '## Rules',
    `1. Work directly in the working tree: ${worktreePath}.`,
    '2. Only modify files needed to fix real defects found in the provided changes. Keep fixes minimal and targeted. Do not modify unrelated files; the only additional file you may create or overwrite is the report file under .auto-review/.',
    '3. Do NOT run git commit, git push, git rebase, git reset, git checkout, or otherwise rewrite branch history or switch branches. Leave all source fixes uncommitted in the working tree.',
    '4. You MAY run existing test, build, or typecheck commands in the working tree to validate your changes (prefer fast, targeted commands; avoid network-dependent commands when possible).',
    '5. Do not add new dependencies unless strictly required; prefer minimal fixes.',
    '6. If there is nothing worth fixing, make NO file modifications and report verdict "no_changes". Never invent issues.',
    `7. You MUST write a strict JSON report to exactly this path: ${reportFile}`,
    '   - Create the .auto-review directory if it does not exist.',
    '   - The file must contain a single valid JSON object (UTF-8, no markdown code fences, no commentary outside the JSON).',
    '   - Writing the report file is required for every outcome, including "no_changes". Do not rely on stdout for the report.'
  ].join('\n'));

  sections.push([
    '## Report schema',
    '```json',
    '{',
    '  "verdict": "no_changes",',
    '  "summary": "One-sentence summary of the review.",',
    '  "findings": [',
    '    { "severity": "high", "file": "src/a.js", "line": 42, "title": "Short title", "detail": "What is wrong and why", "fixed": true }',
    '  ],',
    '  "changed_files": ["src/a.js"],',
    '  "tests_run": ["npm test (pass)"],',
    '  "notes": ""',
    '}',
    '```',
    '- verdict must be exactly one of: "no_changes", "fixed", "needs_changes".',
    '  - no_changes: no real defect requires a change; leave the working tree untouched.',
    '  - fixed: real defects were found and fixed in the working tree; changed_files lists the modified files.',
    '  - needs_changes: real defects were found but not fixed (e.g. too risky or requiring a product decision); explain them in findings/notes.',
    '- findings: array ([] if none). Each entry: severity one of critical|high|medium|low|nit; file (repo-relative path); line (line number in the new file, or null); title; detail; fixed (true if you fixed it, false otherwise).',
    '- changed_files: repo-relative paths of files you actually modified ([] if none).',
    '- tests_run: test commands you ran and their outcome ([] if none).',
    '- notes: optional extra context for the human reviewer.',
    '- All paths in the report must be relative to the repository root.'
  ].join('\n'));

  if (extra) {
    sections.push(`## Additional instructions from the user\nFollow these in addition to the rules above:\n${extra}`);
  }

  sections.push(`## Commits under review\n${commitList}`);

  sections.push([
    '## Diff',
    truncationNote,
    '<<<DIFF_BEGIN>>>',
    diffText,
    '<<<DIFF_END>>>'
  ].join('\n'));

  sections.push([
    '## Final steps',
    'Inspect the diff and relevant files, apply any necessary minimal fixes, run relevant tests when feasible, then write the report JSON file to the exact path above (and only then finish).'
  ].join('\n'));

  return sections.join('\n\n') + '\n';
}

function normalizeStringArray(value, fieldName) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new Error(`Invalid review report: ${fieldName} must be an array`);
  }
  return value.map((item, index) => {
    if (typeof item !== 'string') {
      throw new Error(`Invalid review report: ${fieldName}[${index}] must be a string`);
    }
    return item;
  });
}

function normalizeLine(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function normalizeFinding(finding, index) {
  if (!isPlainObject(finding)) {
    throw new Error(`Invalid review report: findings[${index}] must be an object`);
  }
  let severity = 'medium';
  if (finding.severity !== undefined && finding.severity !== null) {
    if (typeof finding.severity !== 'string') {
      throw new Error(`Invalid review report: findings[${index}].severity must be a string`);
    }
    severity = finding.severity.trim().toLowerCase();
    if (!SEVERITIES.includes(severity)) {
      throw new Error(`Invalid review report: findings[${index}].severity must be one of ${SEVERITIES.join(', ')}`);
    }
  }
  const file = finding.file === undefined || finding.file === null ? '' : finding.file;
  if (typeof file !== 'string') {
    throw new Error(`Invalid review report: findings[${index}].file must be a string`);
  }
  const title = finding.title === undefined || finding.title === null ? '' : finding.title;
  if (typeof title !== 'string') {
    throw new Error(`Invalid review report: findings[${index}].title must be a string`);
  }
  const detail = finding.detail === undefined || finding.detail === null ? '' : finding.detail;
  if (typeof detail !== 'string') {
    throw new Error(`Invalid review report: findings[${index}].detail must be a string`);
  }
  return {
    severity,
    file,
    line: normalizeLine(finding.line),
    title,
    detail,
    fixed: finding.fixed === true
  };
}

/**
 * Parse, validate and normalize the JSON review report text. Throws on invalid input.
 */
export function parseReviewReport(text) {
  if (typeof text !== 'string') {
    throw new Error('Invalid review report: expected JSON text');
  }
  const trimmed = text.replace(/^\uFEFF/, '').trim();
  if (!trimmed) {
    throw new Error('Invalid review report: empty report');
  }
  let raw;
  try {
    raw = JSON.parse(trimmed);
  } catch (err) {
    throw new Error(`Invalid review report: JSON parse error: ${err.message}`);
  }
  if (!isPlainObject(raw)) {
    throw new Error('Invalid review report: expected a JSON object');
  }
  if (typeof raw.verdict !== 'string' || !VERDICTS.includes(raw.verdict)) {
    throw new Error(`Invalid review report: verdict must be one of ${VERDICTS.join(', ')}`);
  }
  if (typeof raw.summary !== 'string') {
    throw new Error('Invalid review report: summary must be a string');
  }
  const findingsRaw = raw.findings === undefined ? [] : raw.findings;
  if (!Array.isArray(findingsRaw)) {
    throw new Error('Invalid review report: findings must be an array');
  }
  let notes = '';
  if (raw.notes !== undefined && raw.notes !== null) {
    if (typeof raw.notes !== 'string') {
      throw new Error('Invalid review report: notes must be a string');
    }
    notes = raw.notes;
  }
  return {
    verdict: raw.verdict,
    summary: raw.summary,
    findings: findingsRaw.map(normalizeFinding),
    changed_files: normalizeStringArray(raw.changed_files, 'changed_files'),
    tests_run: normalizeStringArray(raw.tests_run, 'tests_run'),
    notes
  };
}

function appendCapped(current, chunk) {
  if (current.length >= MAX_CAPTURED_OUTPUT) return current;
  const next = current + chunk;
  if (next.length <= MAX_CAPTURED_OUTPUT) return next;
  return next.slice(0, MAX_CAPTURED_OUTPUT) + '\n...[output truncated]';
}

function killProcessTree(child, signal) {
  if (!child || typeof child.pid !== 'number') return;
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      killer.on('error', () => {});
    } catch {
      try { child.kill(signal); } catch { /* ignore */ }
    }
    return;
  }
  try {
    // The child is spawned detached, so it is the leader of its own process group.
    process.kill(-child.pid, signal);
  } catch {
    try { child.kill(signal); } catch { /* ignore */ }
  }
}

function logMessage(logger, level, message) {
  if (!logger) return;
  try {
    if (typeof logger[level] === 'function') logger[level](message);
    else if (typeof logger === 'function') logger(level, message);
  } catch { /* logging must never break the reviewer */ }
}

function quoteDisplayArg(arg) {
  const s = String(arg);
  return /\s/.test(s) ? JSON.stringify(s) : s;
}

/**
 * Run the configured reviewer backend in `worktree`, wait for its report file,
 * and return a normalized result object. Never throws for process/report issues.
 */
export async function runReviewer({
  worktree,
  mirrorDir,
  project,
  branch,
  baseSha,
  headSha,
  commits,
  diff,
  config,
  logger,
  env,
  extraInstructions,
  maxDiffBytes,
  bot
} = {}) {
  const cfg = resolveReviewerConfig(config);
  const startedAt = Date.now();
  const baseResult = {
    ok: false,
    report: null,
    error: null,
    durationMs: 0,
    command: '',
    stdout: '',
    stderr: '',
    timedOut: false
  };
  const failEarly = (message, extra = {}) => ({
    ...baseResult,
    error: message,
    durationMs: Date.now() - startedAt,
    ...extra
  });

  if (typeof worktree !== 'string' || worktree.length === 0) {
    return failEarly('Invalid worktree path: worktree is required');
  }
  const worktreePath = path.resolve(worktree);
  let reportDirPath;
  let reportPath;
  try {
    reportDirPath = path.resolve(worktreePath, cfg.reportDir || '.auto-review');
    reportPath = path.resolve(reportDirPath, cfg.reportFile || 'report.json');
    await fsp.mkdir(path.dirname(reportPath), { recursive: true });
    // Never pick up a stale report from a previous run.
    await fsp.rm(reportPath, { force: true });
  } catch (err) {
    return failEarly(`Failed to prepare report directory: ${err.message}`);
  }

  if (cfg.backend !== 'dsh' && cfg.backend !== 'custom') {
    return failEarly(`Unknown reviewer backend: ${cfg.backend}`);
  }
  if (typeof cfg.command !== 'string' || cfg.command.length === 0) {
    return failEarly(`Invalid reviewer command for backend ${cfg.backend}`);
  }

  const prompt = buildReviewPrompt({
    project,
    branch,
    baseSha,
    headSha,
    commits,
    diff,
    worktree: worktreePath,
    reportPath,
    extraInstructions: extraInstructions !== undefined ? extraInstructions : cfg.extraInstructions,
    maxDiffBytes: maxDiffBytes !== undefined ? maxDiffBytes : cfg.maxDiffBytes,
    bot: bot !== undefined ? bot : cfg.bot
  });

  let args;
  let command = cfg.command;
  let childEnv;
  try {
    childEnv = buildReviewerEnv({ config: cfg, baseEnv: env ?? process.env });
  } catch (err) {
    return failEarly(`Failed to build reviewer environment: ${err.message}`);
  }
  if (cfg.backend === 'dsh') {
    args = [
      '--profile', cfg.profile,
      '--permission-mode', cfg.permissionMode,
      '--approval-policy', cfg.approvalPolicy,
      ...(mirrorDir ? ['--add-dir', String(mirrorDir)] : []),
      ...cfg.extraArgs,
      '-'
    ];
  } else {
    args = [...cfg.args];
    childEnv.AUTO_REVIEW_REPORT_PATH = reportPath;
  }

  const commandLine = [command, ...args].map(quoteDisplayArg).join(' ');
  const timeoutMs = Number.isFinite(Number(cfg.timeoutMs)) && Number(cfg.timeoutMs) > 0
    ? Number(cfg.timeoutMs)
    : DEFAULT_REVIEWER_CONFIG.timeoutMs;

  logMessage(logger, 'debug', `[reviewer] starting (${cfg.backend}): ${commandLine} (cwd=${worktreePath}, timeout=${timeoutMs}ms)`);

  let child;
  try {
    child = spawn(command, args, {
      cwd: worktreePath,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true
    });
  } catch (err) {
    return failEarly(`Failed to start reviewer command "${command}": ${err.message}`, { command: commandLine });
  }

  let stdout = '';
  let stderr = '';
  if (child.stdout) {
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout = appendCapped(stdout, String(chunk)); });
  }
  if (child.stderr) {
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr = appendCapped(stderr, String(chunk)); });
  }
  if (child.stdin) {
    child.stdin.on('error', () => { /* ignore EPIPE if child exits before reading stdin */ });
    try {
      child.stdin.end(prompt);
    } catch { /* ignore */ }
  }

  let timedOut = false;
  let timeoutHandle = null;
  let killTimer = null;
  const exitInfo = await new Promise((resolve) => {
    let settled = false;
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (killTimer) clearTimeout(killTimer);
      resolve(payload);
    };
    child.once('error', (err) => finish({ spawnError: err, code: null, signal: null }));
    child.once('close', (code, signal) => finish({ spawnError: null, code, signal }));
    timeoutHandle = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      logMessage(logger, 'warn', `[reviewer] timed out after ${timeoutMs}ms; killing process tree (pid=${child.pid})`);
      killProcessTree(child, 'SIGTERM');
      killTimer = setTimeout(() => {
        killProcessTree(child, 'SIGKILL');
      }, 2000);
      if (typeof killTimer.unref === 'function') killTimer.unref();
    }, timeoutMs);
  });
  if (timeoutHandle) clearTimeout(timeoutHandle);
  if (killTimer) clearTimeout(killTimer);

  const durationMs = Date.now() - startedAt;
  const spawnError = exitInfo.spawnError;
  const code = exitInfo.code;
  const signal = exitInfo.signal;

  if (spawnError) {
    const message = `Failed to start reviewer command "${command}": ${spawnError.message}`;
    logMessage(logger, 'warn', `[reviewer] ${message}`);
    return {
      ok: false,
      report: null,
      error: message,
      durationMs,
      command: commandLine,
      stdout,
      stderr,
      timedOut: false
    };
  }

  if (timedOut) {
    const message = `Reviewer timed out after ${timeoutMs}ms`;
    logMessage(logger, 'warn', `[reviewer] ${message}`);
    return {
      ok: false,
      report: null,
      error: message,
      durationMs,
      command: commandLine,
      stdout,
      stderr,
      timedOut: true
    };
  }

  let report = null;
  let reportText = null;
  try {
    reportText = await fsp.readFile(reportPath, 'utf8');
  } catch {
    reportText = null;
  }
  let parseError = null;
  if (reportText === null) {
    const exitDetail = code !== 0
      ? ` (reviewer exited with code ${code}${signal ? `, signal ${signal}` : ''})`
      : '';
    parseError = `Review report not found at ${reportPath}${exitDetail}`;
  } else {
    try {
      report = parseReviewReport(reportText);
    } catch (err) {
      parseError = err.message;
    }
  }

  if (code !== 0 || signal) {
    const exitDetail = `Reviewer exited with ${code !== 0 ? `code ${code}` : `signal ${signal}`}`;
    const message = parseError ? `${exitDetail}; ${parseError}` : exitDetail;
    logMessage(logger, 'warn', `[reviewer] ${message}`);
    return {
      ok: false,
      report,
      error: message,
      durationMs,
      command: commandLine,
      stdout,
      stderr,
      timedOut: false
    };
  }

  if (parseError) {
    logMessage(logger, 'warn', `[reviewer] ${parseError}`);
    return {
      ok: false,
      report: null,
      error: parseError,
      durationMs,
      command: commandLine,
      stdout,
      stderr,
      timedOut: false
    };
  }

  logMessage(logger, 'debug', `[reviewer] completed in ${durationMs}ms with verdict=${report.verdict}`);
  return {
    ok: true,
    report,
    error: null,
    durationMs,
    command: commandLine,
    stdout,
    stderr,
    timedOut: false
  };
}

import path from 'node:path';

const VERDICTS = ['no_changes', 'fixed', 'needs_changes'];
const SEVERITIES = ['critical', 'high', 'medium', 'low', 'nit'];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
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
      `   Subject: ${subject}`,
    ];
    if (body) {
      for (const bodyLine of body.split(/\r?\n/)) lines.push(`   Body: ${bodyLine}`);
    }
    return lines.join('\n');
  }).join('\n');
}

/**
 * Build the complete review task prompt handed to the in-process review Agent.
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
  runId,
  extraInstructions,
  maxDiffBytes,
  bot,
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
  const runIdText = typeof runId === 'string' && runId ? runId : '(unknown run id)';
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
    `- Working tree (work only in this directory; it is not the session default cwd): ${worktreePath}`,
    `- Run ID: ${runIdText}`,
    `- Report delivery: call the auto_review tool with action "finish" for this Run ID`,
  ].join('\n'));

  sections.push([
    '## Objective',
    'Review ONLY the new commits and diff provided below (the changes introduced on this branch since the base commit).',
    'Do not review or refactor unrelated pre-existing code. Find real defects introduced or exposed by these changes, and fix them directly in the working tree when the fix is clear and safe.',
  ].join('\n'));

  sections.push([
    '## What counts as a real defect',
    'Focus on: correctness bugs (off-by-one, null/undefined dereference, wrong logic, boundary conditions), security vulnerabilities (injection, auth bypass, secret leakage, unsafe deserialization, path traversal), race conditions / concurrency bugs, error-handling bugs, data loss or corruption, performance regressions with real impact, API misuse, and missing or inadequate tests for important behavior.',
    'Do NOT report or make cosmetic/style-only changes (formatting, naming preferences, subjective refactors, comment rewrites, lint nits) unless they hide a real bug. Do not rewrite working code just to make it different.',
  ].join('\n'));

  sections.push([
    '## Rules',
    `1. Work directly in the working tree: ${worktreePath}. Use absolute paths or the workdir option so commands and edits happen there, not in the project's main checkout.`,
    '2. Only modify files needed to fix real defects found in the provided changes. Keep fixes minimal and targeted. Do not modify unrelated files.',
    '3. Do NOT run git commit, git push, git rebase, git reset, git checkout, or otherwise rewrite branch history or switch branches. Leave all source fixes uncommitted in the working tree.',
    '4. You MAY run existing test, build, or typecheck commands in the working tree to validate your changes (prefer fast, targeted commands; avoid network-dependent commands when possible).',
    '5. Do not add new dependencies unless strictly required; prefer minimal fixes.',
    '6. If there is nothing worth fixing, make NO file modifications and report verdict "no_changes". Never invent issues.',
    `7. When finished, you MUST call the auto_review tool with action "finish" and runId "${runIdText}" carrying the report fields below (verdict, summary, findings, changed_files, tests_run, notes).`,
    '   - You may optionally call auto_review with action "report" (runId + phase, e.g. reviewing/fixing/testing) to report progress; it does not complete the review.',
    '   - Calling finish is required for every outcome, including "no_changes". Do not rely on stdout or a report file for delivery; the plugin handles commit/push/MR and cleanup.',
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
    '- All paths in the report must be relative to the repository root.',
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
    '<<<DIFF_END>>>',
  ].join('\n'));

  sections.push([
    '## Final steps',
    `Inspect the diff and relevant files, apply any necessary minimal fixes, run relevant tests when feasible, then call auto_review({ action: "finish", runId: "${runIdText}", verdict, summary, findings, changed_files, tests_run, notes }) and only then finish. Do not run git commit or git push yourself.`,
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
    fixed: finding.fixed === true,
  };
}

/**
 * Validate and normalize a review report object. Throws on invalid input.
 */
export function normalizeReviewReport(raw) {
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
    notes,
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
  return normalizeReviewReport(raw);
}

/**
 * Prompt handed to a scheduled/manual session that owns the review turn itself.
 * The session loops prepare -> review -> finish -> prepare until prepare reports done.
 */
export function buildReviewSessionPrompt({ project, workspaceId, extraInstructions } = {}) {
  const projectPath = (isPlainObject(project) && (project.pathWithNamespace || project.path || project.title))
    || (typeof project === 'string' && project)
    || 'unknown-project';
  const wsId = String(workspaceId || (isPlainObject(project) && project.workspaceId) || '');
  const extra = typeof extraInstructions === 'string' ? extraInstructions.trim() : '';
  const lines = [
    `You are the automated code-review session for workspace project ${projectPath} (workspaceId: ${wsId}).`,
    '',
    'Do not inspect code or run other commands first. Follow this tool-driven workflow:',
    `1. Call the auto_review tool with {"action":"prepare","projects":["${wsId}"]}.`,
    '2. If the result has done=true: report its summary/result in one or two sentences and stop.',
    '3. Otherwise keep the returned runId, follow the returned prompt, and work only inside the returned worktree path.',
    `4. While working, optionally call auto_review with {"action":"report","runId":"<runId>","phase":"reviewing|fixing|testing"}.`,
    `5. When finished, call auto_review with {"action":"finish","runId":"<runId>","verdict":"no_changes|fixed|needs_changes","summary":"...","findings":[...],"changed_files":[...],"tests_run":[...],"notes":"..."}. Do NOT run git commit or git push yourself; the plugin handles delivery and cleanup.`,
    `6. Call auto_review with {"action":"prepare","projects":["${wsId}"],"runId":"<runId>"} again and repeat until done=true.`,
    '7. If any tool returns ok:false, report the error message and stop; do not retry or perform the review outside the returned worktree.',
    '',
    'The returned prepare prompt contains the exact branch context, report schema and constraints. Follow it strictly.',
  ];
  if (extra) lines.push('', 'Additional instructions from the user:', extra);
  return lines.join('\n') + '\n';
}

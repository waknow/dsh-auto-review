import { shortSha, truncate } from './util.js';

function normalizeFindings(report) {
  const list = Array.isArray(report?.findings) ? report.findings : [];
  return list.map((f, i) => ({
    severity: String(f?.severity || 'medium').toLowerCase(),
    file: f?.file || '',
    line: f?.line ?? null,
    title: f?.title || `问题 ${i + 1}`,
    detail: f?.detail || '',
    fixed: !!f?.fixed,
  }));
}

export function formatFindingLines(report) {
  const findings = normalizeFindings(report);
  if (!findings.length) return ['- 无具体问题条目'];
  return findings.map((f) => {
    const loc = f.file ? `\`${f.file}${f.line ? `:${f.line}` : ''}\`` : '仓库';
    const state = f.fixed ? '已自动修复' : '未自动修复';
    return `- **${f.severity}** ${loc} **${f.title}**${f.detail ? ` — ${f.detail}` : ''}（${state}）`;
  });
}

export function buildMrTitle({ report, branch }) {
  const summary = String(report?.summary || '').replace(/\s+/g, ' ').trim();
  const suffix = summary || `修复 ${branch} 上审查发现的问题`;
  const title = `fix(auto-review): ${suffix}`;
  return title.length > 100 ? `${title.slice(0, 99)}…` : title;
}

export function buildMrPayload({ project, branch, sourceBranch, baseSha, headSha, commits, review, changedFiles, config, user }) {
  const targetBranch = config.output.targetBranch === 'default' ? project.defaultBranch : branch;
  const title = buildMrTitle({ report: review, branch });
  const verdict = review?.verdict || 'fixed';
  const summary = String(review?.summary || '').trim() || '审查发现的问题已自动修复';
  const lines = [
    '## 🤖 auto-review 自动审查',
    '',
    `**项目**：\`${project.pathWithNamespace}\``,
    `**审查分支**：\`${branch}\``,
    `**目标分支**：\`${targetBranch}\``,
    `**审查提交范围**：\`${baseSha ? shortSha(baseSha) : '∅'}..${shortSha(headSha)}\`（${commits.length} 个提交）`,
    `**审查结论**：\`${verdict}\` — ${summary}`,
    '',
    '### 发现的问题',
    ...formatFindingLines(review),
    '',
    '### 本次 MR 修改的文件',
    ...(changedFiles.length ? changedFiles.map((f) => `- \`${f}\``) : ['- （无）']),
    '',
    '### 审查的提交',
    ...commits.map((c) => `- \`${c.sha}\` ${c.subject}（${c.authorName || c.authorEmail || 'unknown'}）`),
    '',
    '### 说明',
    `本 MR 由 auto-review 在夜间审查后自动生成，修复分支为 \`${sourceBranch}\`，已指派给 @${user.username} 确认。请检查改动并运行相关测试后再合并。`,
    '',
  ];
  const payload = {
    source_branch: sourceBranch,
    target_branch: targetBranch,
    title,
    description: lines.join('\n'),
  };
  if (config.output.assignToSelf !== false && user?.id) payload.assignee_ids = [user.id];
  if (config.output.requestSelfReview !== false && user?.id) payload.reviewer_ids = [user.id];
  if (Array.isArray(config.output.labels) && config.output.labels.length) payload.labels = config.output.labels.join(',');
  return payload;
}

export function buildIssuePayload({ project, branch, headSha, commits, review, config, user }) {
  const rawTitle = `[auto-review] ${branch}@${shortSha(headSha)} 审查发现需要关注的问题`;
  const title = rawTitle.length > 120 ? `${rawTitle.slice(0, 119)}…` : rawTitle;
  const summary = String(review?.summary || '').trim() || '审查发现需要关注的问题';
  const lines = [
    '## 🤖 auto-review 审查发现',
    '',
    `**项目**：\`${project.pathWithNamespace}\``,
    `**分支**：\`${branch}\``,
    `**提交**：\`${shortSha(headSha)}\`（${commits.length} 个提交）`,
    `**结论**：\`${review?.verdict || 'needs_changes'}\` — ${summary}`,
    '',
    '### 发现的问题',
    ...formatFindingLines(review),
    '',
    '### 审查的提交',
    ...commits.map((c) => `- \`${c.sha}\` ${c.subject}（${c.authorName || c.authorEmail || 'unknown'}）`),
    '',
    `@${user.username} 本次审查发现问题但未自动修改，请人工确认。`,
    '',
  ];
  const payload = { title, description: lines.join('\n') };
  if (config.output.assignToSelf !== false && user?.id) payload.assignee_ids = [user.id];
  if (Array.isArray(config.output.issueLabels) && config.output.issueLabels.length) payload.labels = config.output.issueLabels.join(',');
  return payload;
}

export function buildCommitMessage({ project, branch, headSha, commits, report, runId, bot }) {
  const summary = String(report?.summary || '').replace(/\s+/g, ' ').trim() || `修复 ${branch} 上的审查问题`;
  const findings = normalizeFindings(report);
  const flatSummary = summary.replace(/\s+/g, ' ').trim();
  const lines = [
    `fix(auto-review): ${flatSummary.length > 72 ? flatSummary.slice(0, 72) : flatSummary}`,
    '',
    `项目: ${project.pathWithNamespace}`,
    `分支: ${branch}`,
    `审查提交: ${commits.map((c) => c.shortSha).join(', ')}（head ${shortSha(headSha)}）`,
  ];
  if (findings.length) {
    lines.push('', '审查发现:');
    for (const f of findings) {
      lines.push(`- [${f.severity}] ${f.file || '?'}${f.line ? `:${f.line}` : ''} ${f.title}`);
    }
  }
  lines.push('', `Auto-Review-Commit: ${runId}`);
  return lines.join('\n');
}

export function buildSourceBranch({ prefix, branch, date = new Date(), random = '0000' }) {
  const pad = (n) => String(n).padStart(2, '0');
  const ts = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
  const slug = String(branch || 'review')
    .replace(/[^A-Za-z0-9._/-]+/g, '-')
    .replace(/\/{2,}/g, '/')
    .replace(/^[-/.]+|[-/.]+$/g, '')
    .slice(0, 40) || 'review';
  return `${prefix || 'auto-review/'}${slug}-${ts}-${random}`;
}

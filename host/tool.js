/** Model-facing `auto_review` tool bound to the auto-review Host service. */

const ACTIONS = ['status', 'preview', 'run', 'baseline', 'sync', 'prepare', 'report', 'finish'];

function normalizeAction(value) {
  if (value === undefined || value === null || value === '') return 'status';
  const action = String(value).trim().toLowerCase();
  return ACTIONS.includes(action) ? action : null;
}

function normalizeProjects(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return null;
  if (value.some((item) => typeof item !== 'string')) return null;
  return value.map((item) => item.trim()).filter(Boolean);
}

function renderSessions(value) {
  const sessions = Array.isArray(value.sessions) ? value.sessions : [];
  if (sessions.length === 0) return value.message || 'No review sessions were started.';
  const lines = [value.message || `Started ${sessions.length} review session(s).`];
  for (const s of sessions) {
    lines.push(`- ${s.title || s.path || s.workspaceId}: session ${s.sessionId || '?'}`);
  }
  return lines.join('\n');
}

export function buildAutoReviewTool(service) {
  return {
    name: 'auto_review',
    description: [
      'Maintain and drive the DSH workspace auto code review.',
      'The Schedule-triggered (or manual) review session performs the model review itself through a deterministic protocol:',
      'prepare returns the next branch/commit range, diff, worktree path and review instructions; report records progress/heartbeat; finish validates the reported result and lets the plugin commit, push, open MRs/issues, update state and clean up the temporary worktree.',
      'Actions: status (default) reports projects/scheduler/active reviews; prepare claims the next review branch for a project; report updates the active review phase; finish completes a branch review and delivers the result; preview is a dry-run plan; baseline records branch tips; sync resynchronizes managed DSH Automation tasks; run opens review sessions for manual execution.',
      'Parameters: action, optional projects (workspace project ids, titles, or absolute paths to limit the operation), plus prepare/report/finish fields (workspaceId, runId, phase, message, verdict, summary, findings, changed_files, tests_run, notes, report).',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ACTIONS,
          description: 'Operation to perform. Defaults to status. prepare/report/finish implement the review-session protocol; preview is dry-run; baseline records branch tips; sync resyncs automation tasks; run opens manual review sessions.',
        },
        projects: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional workspace project ids, titles, or absolute paths (glob * accepted) to limit the operation. prepare expects one target project per call.',
        },
        workspaceId: {
          type: 'string',
          description: 'Workspace project id for prepare (alternative to projects).',
        },
        runId: {
          type: 'string',
          description: 'Review run id returned by prepare; required for report/finish and reused in subsequent prepare calls.',
        },
        phase: {
          type: 'string',
          description: 'Progress phase for report, e.g. reviewing, fixing, testing.',
        },
        message: {
          type: 'string',
          description: 'Optional progress message for report.',
        },
        verdict: {
          type: 'string',
          enum: ['no_changes', 'fixed', 'needs_changes'],
          description: 'Review verdict for finish.',
        },
        summary: {
          type: 'string',
          description: 'One-sentence review summary for finish.',
        },
        findings: {
          type: 'array',
          items: { type: 'object', additionalProperties: true },
          description: 'Review findings for finish: {severity,file,line,title,detail,fixed}.',
        },
        changed_files: {
          type: 'array',
          items: { type: 'string' },
          description: 'Repo-relative files changed by the review session for finish.',
        },
        tests_run: {
          type: 'array',
          items: { type: 'string' },
          description: 'Test commands run and outcomes for finish.',
        },
        notes: {
          type: 'string',
          description: 'Optional notes for finish.',
        },
        report: {
          type: 'object',
          additionalProperties: true,
          description: 'Optional complete report object for finish (alternative to individual report fields).',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        description: 'Status snapshot, review protocol result, or sync result for the requested auto_review action.',
      },
      render(args, value) {
        return [{ type: 'text', text: renderAutoReviewValue(value, args) }];
      },
    },
    isConcurrencySafe() {
      return false;
    },
    async execute(args = {}) {
      const action = normalizeAction(args?.action);
      if (action === null) {
        return { ok: false, action: String(args?.action), error: { code: 'bad-request', message: `unknown action: ${String(args?.action)}` } };
      }
      const projects = normalizeProjects(args?.projects);
      if (projects === null) {
        return { ok: false, action, error: { code: 'bad-request', message: 'projects must be an array of strings' } };
      }
      try {
        if (action === 'status') {
          const snapshot = await service.status();
          return { ok: true, action, ...snapshot };
        }
        if (action === 'sync') {
          const scheduler = await service.syncScheduler();
          return { ok: true, action, scheduler };
        }
        if (action === 'preview') {
          const result = await service.runJob('preview', { dryRun: true, projects });
          return { action, ...result };
        }
        if (action === 'baseline') {
          const result = await service.runJob('baseline', { projects });
          return { action, ...result };
        }
        if (action === 'run') {
          const result = await service.runJob('run', { projects });
          return { action, ...result };
        }
        if (action === 'prepare') {
          return await service.prepareReview({
            projects,
            workspaceId: typeof args.workspaceId === 'string' ? args.workspaceId : null,
            runId: typeof args.runId === 'string' ? args.runId : null,
          });
        }
        if (action === 'report') {
          return await service.reportReview({
            runId: args.runId,
            phase: args.phase,
            message: args.message,
          });
        }
        return await service.finishReview({
          runId: args.runId,
          report: args.report,
          verdict: args.verdict,
          summary: args.summary,
          findings: args.findings,
          changed_files: args.changed_files,
          tests_run: args.tests_run,
          notes: args.notes,
        });
      } catch (err) {
        return { ok: false, action, error: { code: 'internal', message: err?.message || String(err) } };
      }
    },
  };
}

export function renderAutoReviewValue(value, args = {}) {
  if (!value || typeof value !== 'object') return String(value ?? '');
  const action = value.action || args?.action || 'status';
  if (value.ok === false) {
    const error = value.error || {};
    const suffix = error.code ? ` (${error.code})` : '';
    return `auto_review ${action} failed: ${error.message || 'unknown error'}${suffix}`;
  }
  const lines = [];
  if (action === 'sync') {
    const scheduler = value.scheduler || {};
    lines.push(`Automation tasks synced: available=${scheduler.available === true}, enabled=${scheduler.enabled === true}, tasks=${Array.isArray(scheduler.tasks) ? scheduler.tasks.length : 0}${scheduler.lastError ? `; error: ${scheduler.lastError}` : ''}`);
    return lines.join('\n');
  }
  if (action === 'status') {
    const plugin = value.plugin || {};
    lines.push(`Auto code review status (${plugin.name || 'dsh-auto-review'}${plugin.version ? ` v${plugin.version}` : ''})`);
    if (value.configError) lines.push(`Config error: ${value.configError}`);
    const state = value.state || {};
    lines.push(`Workspace projects: ${state.inScopeProjects ?? 0}/${state.totalProjects ?? 0} tracked${state.disabledProjects ? `, ${state.disabledProjects} review-disabled` : ''}; last run: ${state.lastRunAt || 'never'}; last baseline: ${state.lastBaselineAt || 'never'}; pending MRs: ${state.pendingMrs ?? 0}; active reviews: ${state.activeReviews ?? 0}`);
    const scheduler = value.scheduler || {};
    if (scheduler.available === false) {
      lines.push(`Automation tasks: unavailable${scheduler.lastError ? ` (${scheduler.lastError})` : ''}`);
    } else if (scheduler.enabled) {
      lines.push(`Automation tasks: enabled (${scheduler.cron} ${scheduler.timeZone}); ${Array.isArray(scheduler.tasks) ? scheduler.tasks.length : 0} managed task(s); next run: ${scheduler.nextRunAt || 'unknown'}${scheduler.lastError ? `; error: ${scheduler.lastError}` : ''}`);
    } else {
      lines.push(`Automation tasks: disabled${scheduler.lastError ? `; error: ${scheduler.lastError}` : ''}`);
    }
    const job = value.job || {};
    lines.push(`Job: ${job.status || 'idle'}${job.kind ? ` (${job.kind})` : ''}${job.error ? `; error: ${job.error.message}` : ''}`);
    if (Array.isArray(value.activeReviews) && value.activeReviews.length) {
      lines.push('Active reviews:');
      for (const a of value.activeReviews) {
        lines.push(`- ${a.projectTitle || a.workspaceId} ${a.branch || ''}: ${a.phase || 'running'} (runId ${a.runId || '?'}${a.stale ? ', stale' : ''})`);
      }
    }
    if (Array.isArray(value.projects) && value.projects.length) {
      lines.push('Workspace projects:');
      for (const p of value.projects) {
        const label = p.title || p.path || p.workspaceId;
        const bits = [];
        if (p.eligible === false) bits.push(`skipped: ${p.skipReason || 'ineligible'}${p.skipDetail ? ` (${p.skipDetail})` : ''}`);
        else if (p.reviewEnabled === false) bits.push('review disabled');
        else bits.push(p.inScope ? 'in scope' : 'not scanned yet');
        bits.push(`${p.branchCount ?? 0} branches`, `${p.reviewedCommits ?? 0} reviewed commits`);
        if (p.taskId) bits.push(`task ${p.taskStatus || 'unknown'}${p.taskNextRunAt ? ` next ${p.taskNextRunAt}` : ''}`);
        if (p.activeReview) bits.push(`active ${p.activeReview.branch || '?'} (${p.activeReview.phase || 'running'}${p.activeReview.stale ? ', stale' : ''})`);
        if (p.lastReviewStatus) bits.push(`last review ${p.lastReviewStatus}${p.lastReviewVerdict ? `/${p.lastReviewVerdict}` : ''}`);
        if (p.lastError) bits.push(`last error: ${p.lastError}`);
        lines.push(`- ${label} (${p.path || p.workspaceId}): ${bits.join(', ')}`);
      }
    }
    const recent = Array.isArray(value.recent) ? value.recent : [];
    if (recent.length) {
      lines.push('Recent runs:');
      for (const run of recent.slice(0, 3)) {
        lines.push(`- ${run.runId || 'run'} (${run.finishedAt || '?'}): ${run.projects ?? 0} projects, ${run.reviewedBranches ?? 0} branches, ${run.mrs ?? 0} MRs, ${run.issues ?? 0} issues, ${run.errors ?? 0} errors`);
        for (const mr of (Array.isArray(run.mrsList) ? run.mrsList : []).slice(0, 3)) lines.push(`  MR: ${mr.web_url || mr.sourceBranch || mr.title}`);
        for (const err of (Array.isArray(run.errorList) ? run.errorList : []).slice(0, 3)) lines.push(`  Error: ${err.error || err}`);
      }
    }
    return lines.join('\n');
  }
  if (action === 'baseline') {
    const baseline = value.baseline || {};
    lines.push(`Baseline recorded: ${baseline.projects ?? value.projects ?? 0} workspace projects, ${baseline.branches ?? 0} branches. No commit was reviewed and nothing was pushed.`);
    for (const err of (Array.isArray(value.errors) ? value.errors : []).slice(0, 5)) {
      lines.push(`- Error: ${err.project || ''}: ${err.error || err}`);
    }
    if (value.logFile) lines.push(`Log: ${value.logFile}`);
    return lines.join('\n');
  }
  if (action === 'preview') {
    lines.push(`Preview (dry run) completed: ${value.projects ?? 0} workspace projects scanned. No review session was started, nothing was pushed, and state was not changed.`);
    const planned = Array.isArray(value.planned) ? value.planned : [];
    let shown = 0;
    for (const project of planned) {
      for (const branch of (Array.isArray(project.branches) ? project.branches : [])) {
        if (shown >= 12) break;
        const shas = (Array.isArray(branch.commits) ? branch.commits : []).map((c) => c.shortSha || String(c.sha || '').slice(0, 8)).join(', ');
        lines.push(`- ${project.title || project.pathWithNamespace || project.path || project.workspaceId} ${branch.branch}: ${branch.commits?.length ?? 0} commits (${shas})`);
        shown += 1;
      }
      if (shown >= 12) break;
    }
    if (shown === 0) lines.push('No new commits to review.');
    for (const err of (Array.isArray(value.errors) ? value.errors : []).slice(0, 5)) {
      lines.push(`- Error: ${err.project || ''}${err.branch ? ` (${err.branch})` : ''}: ${err.error || err}`);
    }
    if (value.logFile) lines.push(`Log: ${value.logFile}`);
    return lines.join('\n');
  }
  if (action === 'run') {
    return renderSessions(value);
  }
  if (action === 'prepare') {
    if (value.done) {
      lines.push(`Auto review prepare completed for ${value.project?.title || value.project?.path || value.project?.workspaceId || 'project'}: done=true. ${value.message || ''}`.trim());
      for (const err of (Array.isArray(value.errors) ? value.errors : []).slice(0, 5)) {
        lines.push(`- Error: ${err.project || ''}${err.branch ? ` (${err.branch})` : ''}: ${err.error || err}`);
      }
      if (value.reportPath) lines.push(`Report: ${value.reportPath}`);
      return lines.join('\n');
    }
    lines.push(`Prepared review run ${value.runId} for ${value.project?.title || value.project?.path || 'project'}, branch ${value.branch} (${value.commits?.length ?? 0} commits).`);
    if (value.worktree?.path) lines.push(`Worktree: ${value.worktree.path}`);
    lines.push(`Report result with: auto_review { action: "finish", runId: "${value.runId}", ... }`);
    if (value.prompt) lines.push('', value.prompt);
    return lines.join('\n');
  }
  if (action === 'report') {
    lines.push(`Review progress reported: runId=${value.runId || '?'}, branch=${value.branch || '?'}, phase=${value.phase || '?'}, updatedAt=${value.updatedAt || '?'}`);
    return lines.join('\n');
  }
  if (action === 'finish') {
    lines.push(`Auto review finished ${value.runId || ''} branch ${value.branch || '?'}: verdict=${value.verdict || '?'}, findings=${Array.isArray(value.findings) ? value.findings.length : 0}, changedFiles=${Array.isArray(value.changedFiles) ? value.changedFiles.length : 0}, mrPending=${value.mrPending === true}.`);
    if (value.mr?.web_url) lines.push(`MR: ${value.mr.web_url}`);
    if (value.issue?.web_url) lines.push(`Issue: ${value.issue.web_url}`);
    if (value.reportPath) lines.push(`Report: ${value.reportPath}`);
    lines.push('Call prepare again with the same runId to claim the next branch, or stop if prepare returns done=true.');
    return lines.join('\n');
  }
  lines.push(`Auto review completed${value.runId ? ` (run ${value.runId})` : ''}: ${value.projects ?? 0} workspace projects (${value.okProjects ?? 0} ok, ${value.partialProjects ?? 0} partial, ${value.failedProjects ?? 0} failed), ${value.reviewedBranches ?? 0} branches reviewed, ${value.mrCount ?? 0} MRs, ${value.issueCount ?? 0} issues${value.pendingMrs ? `, ${value.pendingMrs} MRs pending retry` : ''}.`);
  if (Array.isArray(value.errors) && value.errors.length) {
    lines.push('Errors:');
    for (const err of value.errors.slice(0, 5)) {
      lines.push(`- ${err.project || ''}${err.branch ? ` (${err.branch})` : ''} [${err.stage || 'error'}]: ${err.error || err}`);
    }
  }
  if (Array.isArray(value.mrs) && value.mrs.length) {
    lines.push('MRs:');
    for (const mr of value.mrs) lines.push(`- [${mr.project || ''}] ${mr.sourceBranch} -> ${mr.targetBranch}: ${mr.web_url || mr.title}`);
  }
  if (Array.isArray(value.issues) && value.issues.length) {
    lines.push('Issues:');
    for (const issue of value.issues) lines.push(`- [${issue.project || ''}] ${issue.title}: ${issue.web_url || ''}`);
  }
  if (value.logFile) lines.push(`Log: ${value.logFile}`);
  return lines.join('\n');
}

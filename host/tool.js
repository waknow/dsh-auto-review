/** Model-facing `auto_review` tool bound to the auto-review Host service. */

const ACTIONS = ['status', 'preview', 'run', 'baseline', 'sync'];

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

export function buildAutoReviewTool(service) {
  return {
    name: 'auto_review',
    description: [
      'Run or inspect the DSH workspace auto code review.',
      'It maintains the projects registered in the DSH Workspace: each review runs in-process as a DSH session placed under its project, using a temporary Git worktree that is removed afterwards, and opens fix merge requests (or issues) on GitLab when needed.',
      'The plugin is the upper layer of DSH Automation tasks: it keeps one Schedule task per maintainable workspace project, and the Schedule plugin performs the actual automation delivery.',
      'Actions: status (default) reports workspace projects, managed automation tasks, scheduler and recent runs; preview does a dry run that only lists the commits that would be reviewed; run reviews new commits now in-process and opens MRs/issues (external side effects); baseline records the current branch tips as seen without reviewing them; sync resynchronizes the managed DSH Automation tasks with the current Workspace projects.',
      'Parameters: action, optional projects (workspace project ids, titles, or absolute paths to limit the operation).',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ACTIONS,
          description: 'Operation to perform. Defaults to status. preview = dry run (no side effects); run = review in-process and open MRs/issues; baseline = record current branch tips as seen without reviewing; sync = resync managed automation tasks.',
        },
        projects: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional workspace project ids, titles, or absolute paths (glob * accepted) to limit the operation.',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        description: 'Status snapshot, job result, or sync result for the requested auto_review action.',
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
        if (action === 'run') {
          const result = await service.runJob('run', { projects, queue: true });
          return { action, ...result };
        }
        const result = await service.runJob('baseline', { projects });
        return { action, ...result };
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
    lines.push(`Workspace projects: ${state.inScopeProjects ?? 0}/${state.totalProjects ?? 0} tracked; last run: ${state.lastRunAt || 'never'}; last baseline: ${state.lastBaselineAt || 'never'}; pending MRs: ${state.pendingMrs ?? 0}`);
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
    if (Array.isArray(value.projects) && value.projects.length) {
      lines.push('Workspace projects:');
      for (const p of value.projects) {
        const label = p.title || p.path || p.workspaceId;
        const bits = [];
        if (p.eligible === false) bits.push(`skipped: ${p.skipReason || 'ineligible'}${p.skipDetail ? ` (${p.skipDetail})` : ''}`);
        else bits.push(p.inScope ? 'in scope' : 'not scanned yet');
        bits.push(`${p.branchCount ?? 0} branches`, `${p.reviewedCommits ?? 0} reviewed commits`);
        if (p.taskId) bits.push(`task ${p.taskStatus || 'unknown'}${p.taskNextRunAt ? ` next ${p.taskNextRunAt}` : ''}`);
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

/* global window, navigator, document, fetch, AbortController, Intl */
window.__ModuleLoader__.load({
  id: '@local/dsh-auto-review',
  factory(require) {
    'use strict';

    const React = require('react');
    const h = React.createElement;

    const NS = 'autoReview';
    const ROUTE = 'auto-review/';
    const STYLE_ID = 'dsh-auto-review';
    const FETCH_TIMEOUT_MS = 20000;
    const POLL_RUNNING_MS = 2000;
    const POLL_IDLE_MS = 10000;
    const LOG_TAIL_LINES = 30;
    const PREVIEW_COMMITS_PER_BRANCH = 5;
    const REVIEW_TASK_PREFIX = '自动代码审查 · ';
    let dashboardStatusCache = null;
    const ENTRY_ICON_SVG = '<svg width="14" height="14" viewBox="0 0 36 36" fill="none" aria-hidden="true" focusable="false"><path d="M13 8C11.6 8 10.4 8.9 10.4 10.3V14.4C10.4 15.7 9.6 16.8 8.1 18C9.6 19.2 10.4 20.3 10.4 21.6V25.7C10.4 27.1 11.6 28 13 28" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/><path d="M23 8C24.4 8 25.6 8.9 25.6 10.3V14.4C25.6 15.7 26.4 16.8 27.9 18C26.4 19.2 25.6 20.3 25.6 21.6V25.7C25.6 27.1 24.4 28 23 28" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/><path d="M14.5 18.2L17.3 21L21.7 15.8" stroke="currentColor" stroke-width="2.9" stroke-linecap="round" stroke-linejoin="round"/></svg>';

    const DICT = {
      'panel.label': ['自动代码审查', 'Auto code review'],
      'page.title': ['自动代码审查', 'Auto code review'],
      'page.subtitle': ['维护 DSH 工作区中的项目：在当前 DSH 实例内审查新提交、使用独立 worktree 并自动清理，创建修复 MR（不会自动合并）。', 'Maintains DSH Workspace projects: reviews new commits in-process inside this DSH instance, uses a temporary worktree that is removed afterwards, and opens fix MRs (never auto-merges).'],
      'loading': ['正在加载状态…', 'Loading status…'],
      'loadFailed': ['状态加载失败', 'Failed to load status'],
      'refreshFailed': ['刷新状态失败', 'Failed to refresh status'],
      'retry': ['重试', 'Retry'],
      'refresh': ['刷新', 'Refresh'],
      'status.idle': ['空闲', 'Idle'],
      'status.running': ['运行中', 'Running'],
      'status.success': ['成功', 'Success'],
      'status.completedWithFailures': ['部分失败', 'Completed with failures'],
      'status.failed': ['失败', 'Failed'],
      'meta.schedule': ['下次调度', 'Next run'],
      'meta.scheduleDisabled': ['调度已停用', 'Scheduler disabled'],
      'meta.scheduleUnavailable': ['暂无计划', 'Not scheduled'],
      'meta.cron': ['Cron：{{cron}}', 'Cron: {{cron}}'],
      'meta.lastTriggered': ['上次触发：{{time}}', 'Last triggered: {{time}}'],
      'meta.authorScope': ['审查范围', 'Author scope'],
      'meta.authorScope.self': ['仅本人(self)', 'Only me (self)'],
      'meta.authorScope.all': ['全部作者(all)', 'All authors (all)'],
      'meta.config': ['配置文件', 'Config file'],
      'config.missing': ['未找到配置文件', 'Config file missing'],
      'error.state': ['状态读取失败：{{message}}', 'Failed to load state: {{message}}'],
      'state.unavailable': ['状态数据不可用', 'State data unavailable'],
      'error.config': ['配置读取失败', 'Config error'],
      'error.network': ['网络错误', 'Network error'],
      'error.timeout': ['请求超时', 'Request timed out'],
      'error.busy': ['已有任务在运行，请等待完成后再试。', 'A job is already running; wait for it to finish and try again.'],
      'error.generic': ['请求失败', 'Request failed'],
      'error.unknown': ['未知错误', 'Unknown error'],
      'renderFailed': ['页面渲染失败', 'The page failed to render'],
      'configError.missing': ['未找到 config.json（{{path}}），请先按 README 创建配置文件。', 'config.json was not found at {{path}}. Create it as described in the README.'],
      'scheduler.error': ['调度错误：{{message}}', 'Scheduler error: {{message}}'],
      'action.refreshHint': ['重新获取插件状态', 'Fetch the latest plugin status'],
      'action.preview': ['预览', 'Preview'],
      'action.run': ['立即运行', 'Run now'],
      'action.baseline': ['建立基线', 'Baseline'],
      'action.baselineConfirm': ['确认建立基线', 'Confirm baseline'],
      'action.runConfirm': ['确认运行', 'Confirm run'],
      'action.starting': ['正在启动…', 'Starting…'],
      'action.cancel': ['取消', 'Cancel'],
      'action.previewHint': ['预览（dry-run，不修改状态、不推送、不创建 MR）', 'Preview (dry run: no state changes, no pushes, no MRs)'],
      'actions.hint': ['预览：不改状态、不推送；立即运行：会推送分支并创建指派给本人的 MR；建立基线：跳过未审查提交；项目开关控制该项目是否参与审查，停用后会被调度与运行跳过。', 'Preview: no state changes or pushes; Run now: pushes branches and opens MRs assigned to you; Baseline: skips unreviewed commits; the project switch controls whether it participates in review, and disabled projects are skipped by schedules and runs.'],
      'action.runHint': ['立即运行（会推送分支并创建指派给本人的 MR）', 'Run now (pushes branches and opens MRs assigned to you)'],
      'action.baselineHint': ['建立基线（把当前分支 tips 标为已见，跳过未审查提交）', 'Baseline (marks current branch tips as seen and skips unreviewed commits)'],
      'entry.open': ['状态与配置', 'Status and config'],
      'entry.close': ['关闭', 'Close'],
      'entry.hide': ['收起', 'Hide'],
      'entry.show': ['展开', 'Show'],
      'entry.nextRun': ['下次运行 {{time}}', 'Next run {{time}}'],
      'entry.skippedReason': ['已跳过：{{reason}}', 'Skipped: {{reason}}'],
      'entry.empty': ['暂无可维护的工作区项目', 'No maintainable workspace projects'],
      'entry.emptyHint': ['在 DSH 工作区添加 GitLab 项目后，这里会显示每个项目独立的审查控制入口。', 'Add GitLab projects to the DSH Workspace to see an independent review control entry per project here.'],
      'entry.runningProject': ['正在运行当前项目', 'Running this project'],
      'entry.details': ['查看详情', 'View details'],
      'entry.discard': ['放弃更改', 'Discard changes'],
      'entry.discardTitle': ['有未保存的配置修改', 'Unsaved configuration changes'],
      'entry.baselineConfirm': ['只为项目「{{project}}」建立基线：把该项目所有监控分支当前的 tip 标记为已审查，跳过这些未审查提交，也不会创建 MR。确认继续？', 'Create a baseline for {{project}} only: marks the current tip of every monitored branch in that project as reviewed and skips those unreviewed commits; no MRs are created. Continue?'],
      'entry.unscanned': ['尚未审查', 'Not reviewed yet'],
      'entry.projectsSummary': ['可维护 {{eligible}} · 共 {{total}} 个项目', '{{eligible}} maintainable · {{total}} projects'],
      'entry.overviewEnabled': ['参与审查', 'In review'],
      'entry.disabledCount': ['停用 {{count}} 个', '{{count}} disabled'],
      'entry.reviewDisabledHint': ['该项目已停用，不参与定时或手动审查；打开开关后可恢复。', 'This project is disabled and does not participate in scheduled or manual reviews; turn the switch on to resume.'],
      'notice.projectEnabled': ['已启用「{{project}}」参与审查。', '{{project}} now participates in review.'],
      'notice.projectDisabled': ['已停用「{{project}}」的审查。', '{{project}} no longer participates in review.'],
      'entry.showSkipped': ['显示已跳过（{{count}}）', 'Show skipped ({{count}})'],
      'entry.hideSkipped': ['隐藏已跳过（{{count}}）', 'Hide skipped ({{count}})'],
      'entry.shortPreview': ['预览', 'Preview'],
      'entry.shortRun': ['运行', 'Run'],
      'entry.shortBaseline': ['基线', 'Baseline'],
      'entry.runConfirm': ['运行会为项目「{{project}}」推送修复分支、创建指派给本人的 MR/Issue，并把已处理提交记入已审查记录。确认继续？', 'Running will push fix branches for {{project}}, open MRs/issues assigned to you, and record the handled commits as reviewed. Continue?'],
      'entry.scopeHint': ['以下操作作用于全部可维护项目：预览不会改动状态或推送；立即运行会推送分支并创建指派给本人的 MR；建立基线会跳过未审查提交。', 'These actions apply to all maintainable projects: Preview makes no state changes or pushes; Run now pushes branches and opens MRs assigned to you; Baseline skips unreviewed commits.'],
      'entry.headerHint': ['打开自动代码审查控制台', 'Open the auto code review console'],
      'entry.rowAction': ['审查控制', 'Review controls'],
      'entry.rowActionHint': ['打开「{{project}}」的自动代码审查控制', 'Open auto code review controls for {{project}}'],
      'entry.overviewProjects': ['可维护项目', 'Maintainable projects'],
      'entry.overviewNextRun': ['下次运行', 'Next run'],
      'entry.overviewTasks': ['受管任务', 'Managed tasks'],
      'entry.overviewLastRun': ['上次运行', 'Last run'],
      'entry.overviewPending': ['待重试 MR', 'Pending MRs'],
      'entry.skippedCount': ['跳过 {{count}} 个', '{{count}} skipped'],
      'entry.managedCount': ['{{count}} 个', '{{count}}'],
      'entry.lastRunSummary': ['审查分支 {{branches}} · MR {{mrs}} · Issue {{issues}} · 错误 {{errors}}', '{{branches}} branches · {{mrs}} MRs · {{issues}} issues · {{errors}} errors'],
      'entry.projectSection': ['项目审查', 'Project reviews'],
      'entry.jobResult': ['最近任务：{{ok}} 成功 · {{partial}} 部分成功 · {{failed}} 失败 · {{mrs}} MR · {{issues}} Issue · {{errors}} 错误', 'Latest job: {{ok}} ok · {{partial}} partial · {{failed}} failed · {{mrs}} MRs · {{issues}} issues · {{errors}} errors'],
      'entry.jobRunning': ['正在运行 {{kind}}…', 'Running {{kind}}…'],
      'baseline.confirmText': ['建立基线会把所有监控分支当前的 tip 标记为已审查，跳过这些未审查的提交，也不会创建 MR。确认继续？', 'Baseline marks the current tip of every monitored branch as reviewed and skips those unreviewed commits; no MRs are created. Continue?'],
      'run.confirmText': ['立即运行会为全部可维护项目推送修复分支、创建指派给本人的 MR/Issue，并推进已审查记录。确认继续？', 'Running now pushes fix branches for every maintainable project, opens MRs/issues assigned to you, and advances the reviewed history. Continue?'],
      'notice.preview': ['已启动预览任务。', 'Preview job started.'],
      'notice.run': ['已启动运行任务。', 'Run job started.'],
      'notice.baseline': ['已启动基线任务。', 'Baseline job started.'],
      'section.summary': ['摘要', 'Summary'],
      'section.job': ['当前任务', 'Current job'],
      'section.jobResult': ['最近任务结果', 'Latest job result'],
      'section.pending': ['待重试 MR', 'Pending MR retries'],
      'section.projects': ['工作区项目', 'Workspace projects'],
      'section.projectsCount': ['共 {{count}} 个项目', '{{count}} projects'],
      'section.recent': ['最近运行', 'Recent runs'],
      'section.recentCount': ['最近 {{count}} 条', 'Last {{count}}'],
      'section.logs': ['运行日志', 'Run logs'],
      'stats.projects': ['可维护项目', 'Maintainable projects'],
      'stats.projectsSub': ['共 {{total}} 个 · 跳过 {{skipped}} 个', '{{total}} total · {{skipped}} skipped'],
      'stats.lastRun': ['上次运行', 'Last run'],
      'stats.lastRunNever': ['尚未运行', 'Never'],
      'stats.lastRunBaselineOnly': ['尚未运行（仅基线）', 'Not run yet (baseline only)'],
      'stats.lastBaseline': ['上次基线：{{time}}', 'Last baseline: {{time}}'],
      'stats.latestRun': ['最近运行统计', 'Latest run'],
      'stats.latestRunNone': ['还没有运行记录', 'No runs yet'],
      'stats.branches': ['审查分支', 'Reviewed branches'],
      'stats.mrs': ['MR', 'MRs'],
      'stats.issues': ['Issue', 'Issues'],
      'stats.errors': ['错误', 'Errors'],
      'stats.pending': ['待重试 MR', 'Pending MR retries'],
      'stats.pendingSub': ['创建 MR 失败后等待重试', 'MR creation failures awaiting retry'],
      'stats.pendingNone': ['当前没有待重试的 MR', 'No pending MRs'],
      'stats.runId': ['运行 ID：{{id}}', 'Run ID: {{id}}'],
      'job.kind.run': ['运行', 'Run'],
      'job.kind.preview': ['预览', 'Preview'],
      'job.kind.baseline': ['建立基线', 'Baseline'],
      'job.kind.unknown': ['任务', 'Job'],
      'job.elapsed': ['已运行 {{duration}}', 'Elapsed {{duration}}'],
      'job.startedAt': ['开始于 {{time}}', 'Started {{time}}'],
      'job.finishedAt': ['结束于 {{time}}', 'Finished {{time}}'],
      'job.failed': ['任务失败', 'Job failed'],
      'job.logsMore': ['仅显示最后 {{count}} 行，共 {{total}} 行', 'Showing the last {{count}} of {{total}} lines'],
      'job.logsEmpty': ['暂无日志', 'No logs yet'],
      'job.waiting': ['等待日志输出…', 'Waiting for log output…'],
      'job.result.projectsBreakdown': ['成功 {{ok}} · 部分成功 {{partial}} · 失败 {{failed}}', '{{ok}} ok · {{partial}} partial · {{failed}} failed'],
      'job.result.logFile': ['日志文件', 'Log file'],
      'job.result.previewTitle': ['预览计划', 'Preview plan'],
      'job.result.previewEmpty': ['没有计划审查的提交', 'No commits planned for review'],
      'job.result.previewSummary': ['{{projects}} 个项目 · {{branches}} 个分支', '{{projects}} projects · {{branches}} branches'],
      'job.result.commitMore': ['还有 {{count}} 个提交', '+{{count}} more commits'],
      'job.result.baselineTitle': ['基线结果', 'Baseline result'],
      'job.result.baselineSummary': ['已标记 {{projects}} 个项目 / {{branches}} 个分支', 'Marked {{projects}} projects / {{branches}} branches'],
      'job.result.baselineSummaryProjects': ['已标记 {{projects}} 个项目', 'Marked {{projects}} projects'],
      'job.result.mrs': ['创建的 MR', 'Created MRs'],
      'job.result.issues': ['创建的 Issue', 'Created issues'],
      'job.result.errors': ['错误', 'Errors'],
      'job.result.noEntries': ['本次没有创建 MR、Issue 或记录错误。', 'No MRs, issues or errors were produced.'],
      'job.result.notOk': ['本次任务未完全成功，请查看错误摘要。', 'The job did not fully succeed; see the errors above.'],
      'link.mrFallback': ['MR !{{iid}}', 'MR !{{iid}}'],
      'link.issueFallback': ['Issue #{{iid}}', 'Issue #{{iid}}'],
      'link.newTab': ['在新标签页打开', 'Open in a new tab'],
      'pending.hint': ['上次创建 MR 失败，已保存待重试；下次运行时会自动重试。', 'MR creation failed last time and was saved; it will be retried on the next run.'],
      'pending.source': ['源分支', 'Source branch'],
      'pending.target': ['目标分支', 'Target branch'],
      'pending.createdAt': ['创建于 {{time}}', 'Created {{time}}'],
      'projects.empty': ['还没有发现监控项目', 'No projects discovered yet'],
      'projects.emptyHint': ['请先在工作区中添加项目，并确认项目是带有 Git remote 的 Git 仓库。', 'Add projects to the DSH Workspace and make sure each is a Git repository with a remote.'],
      'projects.defaultBranch': ['默认分支', 'Default branch'],
      'projects.branches': ['{{count}} 个分支', '{{count}} branches'],
      'projects.commits': ['{{count}} 个提交', '{{count}} commits'],
      'projects.reviewed': ['已审查 {{count}} 个提交', '{{count}} commits reviewed'],
      'projects.inScope': ['监控中', 'In scope'],
      'projects.outScope': ['范围外', 'Out of scope'],
      'projects.lastScanned': ['最近扫描', 'Last scanned'],
      'projects.neverScanned': ['尚未扫描', 'Never scanned'],
      'projects.error': ['最近错误', 'Last error'],
      'projects.task': ['自动化任务', 'Automation'],
      'projects.taskActive': ['已同步', 'Synced'],
      'projects.taskPaused': ['已暂停', 'Paused'],
      'projects.taskEnded': ['已结束', 'Ended'],
      'projects.taskMissing': ['未同步', 'Not synced'],
      'projects.skipped': ['已跳过', 'Skipped'],
      'projects.skipReason': ['跳过原因', 'Skip reason'],
      'projects.taskBadge': ['自动化任务 · {{status}}', 'Automation · {{status}}'],
      'projects.scannedShort': ['已扫描', 'Scanned'],
      'projects.reviewSwitch': ['参与审查', 'Include in review'],
      'projects.reviewSwitchHint': ['切换该项目是否参与自动与手动审查', 'Toggle whether this project participates in scheduled and manual reviews'],
      'projects.disabled': ['已停用审查', 'Review disabled'],
      'skipReason.filtered': ['不在包含范围', 'Not in include list'],
      'skipReason.excluded': ['已排除', 'Excluded'],
      'skipReason.missing-path': ['项目路径不存在', 'Project path missing'],
      'skipReason.not-git': ['非 Git 仓库', 'Not a Git repository'],
      'skipReason.git-error': ['读取仓库失败', 'Git error'],
      'skipReason.no-remote': ['未配置 Git remote', 'No git remote'],
      'skipReason.remote-not-gitlab': ['remote 不是 GitLab 主机', 'Remote is not the GitLab host'],
      'skipReason.unknown-gitlab-path': ['无法解析 GitLab 路径', 'Unknown GitLab path'],
      'skipReason.duplicate': ['重复仓库', 'Duplicate repository'],
      'skipReason.duplicateOf': ['与「{{project}}」重复', 'Duplicate of {{project}}'],
      'skipReason.archived': ['GitLab 项目已归档', 'Archived GitLab project'],
      'skipReason.other': ['已跳过', 'Skipped'],
      'projects.path': ['路径', 'Path'],
      'recent.empty': ['还没有真实运行记录', 'No real runs recorded yet'],
      'recent.emptyHint': ['预览不会写入运行记录；执行「立即运行」或等待夜间调度后会显示在这里。', 'Previews are not recorded; run now or wait for the nightly schedule to see runs here.'],
      'recent.projects': ['项目 {{count}}', '{{count}} projects'],
      'recent.reviewedBranches': ['审查分支 {{count}}', '{{count}} reviewed branches'],
      'recent.mrs': ['MR {{count}}', '{{count}} MRs'],
      'recent.issues': ['Issue {{count}}', '{{count}} issues'],
      'recent.errors': ['错误 {{count}}', '{{count}} errors'],
      'recent.duration': ['耗时 {{duration}}', 'Duration {{duration}}'],
      'recent.mrList': ['MR 链接', 'MR links'],
      'recent.issueList': ['Issue 链接', 'Issue links'],
      'recent.errorList': ['错误摘要', 'Errors'],
      'recent.dryRun': ['预览', 'Preview'],
      'footer.config': ['配置文件：{{path}}', 'Config file: {{path}}'],
      'footer.stateDir': ['状态目录：{{path}}', 'State directory: {{path}}'],
      'footer.notFound': ['未找到 config.json；请先按 README 创建配置。', 'config.json not found; create it as described in the README.'],
      'duration.s': ['{{seconds}} 秒', '{{seconds}}s'],
      'duration.ms': ['{{minutes}} 分 {{seconds}} 秒', '{{minutes}}m {{seconds}}s'],
      'duration.hm': ['{{hours}} 时 {{minutes}} 分', '{{hours}}h {{minutes}}m'],
      'tab.dashboard': ['运行状态', 'Status'],
      'tab.config': ['配置', 'Configuration'],
      'tabs.label': ['页面切换', 'Page sections'],
      'page.configTitle': ['配置', 'Configuration'],
      'page.configSubtitle': ['通过表单修改 config.json，保存后立即生效；调度配置会自动重新同步。', 'Edit config.json through this form. Saved values take effect immediately and scheduling is resynchronized.'],
      'config.loading': ['正在加载配置…', 'Loading configuration…'],
      'config.loadFailed': ['配置加载失败', 'Failed to load configuration'],
      'config.path': ['配置文件：{{path}}', 'Config file: {{path}}'],
      'config.missingHint': ['配置文件不存在，保存后会创建它。', 'The config file does not exist yet; saving creates it.'],
      'config.save': ['保存配置', 'Save configuration'],
      'config.saving': ['正在保存…', 'Saving…'],
      'config.reset': ['重置', 'Reset'],
      'config.dirty': ['有未保存的更改', 'Unsaved changes'],
      'config.upToDate': ['所有更改已保存', 'All changes saved'],
      'config.saved': ['配置已保存。', 'Configuration saved.'],
      'config.saveFailed': ['保存配置失败', 'Failed to save configuration'],
      'config.validationFailed': ['配置校验失败', 'Configuration validation failed'],
      'config.resetConfirm': ['放弃当前未保存的更改并恢复为已保存的配置？', 'Discard unsaved changes and restore the saved configuration?'],
      'config.numberInvalid': ['{{field}} 必须是数字。', '{{field}} must be a number.'],
      'config.nextRun': ['下次调度：{{time}}', 'Next run: {{time}}'],
      'config.schedulerMode': ['当前调度方式：{{mode}}', 'Active scheduler: {{mode}}'],
      'config.schedulerMode.dsh': ['DSH 自动化任务', 'DSH Automation tasks'],
      'config.schedulerMode.builtin': ['插件内置调度器', 'Plugin built-in scheduler'],
      'config.schedulerMode.fallback': ['DSH 自动化任务不可用，已回退内置调度器', 'DSH Automation tasks unavailable; using the built-in scheduler'],
      'config.schedulerError': ['调度错误：{{message}}', 'Scheduler error: {{message}}'],
      'config.schedulerTasks': ['受管自动化任务：{{count}} 个', 'Managed automation tasks: {{count}}'],
      'config.schedulerUnavailable': ['DSH 自动化任务服务不可用', 'DSH Automation tasks service unavailable'],
      'config.rowOverride': ['插件行配置覆盖了 {{field}}，在配置页修改该项不会生效。', 'Plugin row config overrides {{field}}; changes here will not take effect.'],
      'config.rowOverride.enabled': ['schedule.enabled（调度启用）', 'schedule.enabled'],
      'config.rowOverride.cron': ['schedule.cron（调度表达式）', 'schedule.cron'],
      'config.rowOverride.timeZone': ['schedule.timeZone（时区）', 'schedule.timeZone'],
      'config.tokenPlaceholderSet': ['已配置（留空保持不变）', 'Configured (leave blank to keep)'],
      'config.tokenPlaceholderEmpty': ['未配置', 'Not configured'],
      'config.tokenClear': ['清除已保存的 Token', 'Clear saved token'],
      'config.option.backend.dsh': ['dsh（DSH headless）', 'dsh (DSH headless)'],
      'config.option.backend.custom': ['custom（自定义命令）', 'custom (custom command)'],
      'config.option.target.source': ['source（被审查分支）', 'source (reviewed branch)'],
      'config.option.target.default': ['default（项目默认分支）', 'default (project default branch)'],
      'config.section.workspace': ['工作区项目', 'Workspace projects'],
      'config.section.gitlab': ['GitLab', 'GitLab'],
      'config.section.review': ['审查', 'Review'],
      'config.section.reviewer': ['审查器', 'Reviewer'],
      'config.section.output': ['输出与 Bot', 'Output and bot'],
      'config.section.runtime': ['运行时', 'Runtime'],
      'config.section.schedule': ['定时运行', 'Schedule'],
      'config.field.gitlab.baseUrl': ['GitLab 地址', 'GitLab URL'],
      'config.field.gitlab.username': ['用户名', 'Username'],
      'config.field.gitlab.token': ['GitLab Token', 'GitLab token'],
      'config.field.gitlab.tokenEnv': ['Token 环境变量', 'Token env var'],
      'config.field.gitlab.useGlabConfig': ['使用 glab 配置', 'Use glab config'],
      'config.field.gitlab.projectLookbackDays': ['贡献回看天数', 'Contribution lookback days'],
      'config.field.gitlab.authorScope': ['审查范围', 'Author scope'],
      'config.field.gitlab.authorEmails': ['本人邮箱', 'Author emails'],
      'config.field.gitlab.authorNames': ['本人姓名', 'Author names'],
      'config.field.gitlab.includeProjects': ['包含项目', 'Include projects'],
      'config.field.gitlab.excludeProjects': ['排除项目', 'Exclude projects'],
      'config.field.gitlab.includeArchived': ['包含归档项目', 'Include archived projects'],
      'config.field.gitlab.maxProjects': ['单次最多项目数', 'Max projects per run'],
      'config.field.gitlab.minAccessLevel': ['最低权限级别', 'Minimum access level'],
      'config.field.gitlab.eventsMaxPages': ['Events 最大页数', 'Max event pages'],
      'config.field.review.initialLookbackDays': ['初始回看天数', 'Initial lookback days'],
      'config.field.review.timeWindowSlackHours': ['时间窗口冗余小时', 'Time window slack hours'],
      'config.field.review.maxCommitsPerReview': ['单分支最多提交数', 'Max commits per review'],
      'config.field.review.maxDiffBytes': ['diff 最大字节数', 'Max diff bytes'],
      'config.field.review.extraInstructions': ['附加审查说明', 'Extra review instructions'],
      'config.field.review.reviewer.backend': ['审查器后端', 'Reviewer backend'],
      'config.field.review.reviewer.command': ['审查器命令', 'Reviewer command'],
      'config.field.review.reviewer.args': ['审查器参数', 'Reviewer args'],
      'config.field.review.reviewer.profile': ['DSH Profile', 'DSH profile'],
      'config.field.review.reviewer.permissionMode': ['权限模式', 'Permission mode'],
      'config.field.review.reviewer.approvalPolicy': ['审批策略', 'Approval policy'],
      'config.field.review.reviewer.apiKeyEnv': ['模型 API Key 环境变量', 'Model API key env var'],
      'config.field.review.reviewer.credentialsFile': ['凭据文件', 'Credentials file'],
      'config.field.review.reviewer.timeoutMs': ['单分支审查超时（毫秒）', 'Review timeout (ms)'],
      'config.field.review.reviewer.reportDir': ['报告目录', 'Report directory'],
      'config.field.review.reviewer.reportFile': ['报告文件名', 'Report file'],
      'config.field.review.reviewer.extraArgs': ['额外参数', 'Extra args'],
      'config.field.workspace.includeProjects': ['包含项目', 'Include projects'],
      'config.field.workspace.excludeProjects': ['排除项目', 'Exclude projects'],
      'config.field.workspace.requireGitLabRemote': ['仅保留 GitLab 仓库', 'Only GitLab repositories'],
      'config.field.workspace.includeArchived': ['包含归档项目', 'Include archived projects'],
      'config.field.workspace.remote': ['Git remote 名称', 'Git remote name'],
      'config.field.gitlab.apiTimeoutMs': ['GitLab API 超时（毫秒）', 'GitLab API timeout (ms)'],
      'config.field.review.timeoutMs': ['单次审查超时（毫秒）', 'Review timeout (ms)'],
      'config.field.review.reportDir': ['报告目录', 'Report directory'],
      'config.field.review.reportFile': ['报告文件名', 'Report file'],
      'config.field.review.agentPreset': ['审查 Agent Preset', 'Review agent preset'],
      'config.field.output.branchPrefix': ['修复分支前缀', 'Fix branch prefix'],
      'config.field.output.skipBranches': ['跳过的分支', 'Skip branches'],
      'config.field.output.targetBranch': ['MR 目标分支', 'MR target branch'],
      'config.field.output.assignToSelf': ['指派给本人', 'Assign to me'],
      'config.field.output.requestSelfReview': ['请求本人评审', 'Request my review'],
      'config.field.output.labels': ['MR 标签', 'MR labels'],
      'config.field.output.createIssueWhenNoFix': ['无修复时创建 Issue', 'Create issue when there is no fix'],
      'config.field.output.issueLabels': ['Issue 标签', 'Issue labels'],
      'config.field.bot.name': ['Bot 名称', 'Bot name'],
      'config.field.bot.email': ['Bot 邮箱', 'Bot email'],
      'config.field.runtime.stateDir': ['状态目录', 'State directory'],
      'config.field.runtime.cacheDir': ['缓存目录', 'Cache directory'],
      'config.field.runtime.logDir': ['日志目录', 'Log directory'],
      'config.field.runtime.maxParallel': ['最大并行数', 'Max parallel'],
      'config.field.runtime.cloneFilter': ['Clone 过滤', 'Clone filter'],
      'config.field.runtime.gitTimeoutMs': ['Git 超时（毫秒）', 'Git timeout (ms)'],
      'config.field.runtime.keepWorktrees': ['保留临时 worktree', 'Keep worktrees'],
      'config.field.runtime.runLogKeep': ['保留运行记录数', 'Kept run logs'],
      'config.field.schedule.enabled': ['启用定时运行', 'Enable scheduled runs'],
      'config.field.schedule.mode': ['调度方式', 'Scheduler mode'],
      'config.field.schedule.cron': ['Cron 表达式', 'Cron expression'],
      'config.field.schedule.timeZone': ['时区', 'Time zone'],
      'config.field.schedule.proxy': ['HTTP 代理', 'HTTP proxy'],
      'config.field.schedule.noProxy': ['NO_PROXY', 'NO_PROXY'],
      'config.field.schedule.nodeExtraCaCerts': ['额外 CA 证书', 'Extra CA certificates'],
      'config.hint.gitlab.baseUrl': ['例如 https://gitlab.next-stage.com.cn；API 直连不走代理。', 'For example https://gitlab.next-stage.com.cn; the API connects directly without a proxy.'],
      'config.hint.gitlab.username': ['仅用于展示与辅助，实际用户取自 /user。', 'Display/helper only; the actual user comes from /user.'],
      'config.hint.gitlab.token': ['留空保持现有值；也可通过环境变量或 glab 配置提供。', 'Leave blank to keep the current value; an env var or glab config can also provide it.'],
      'config.hint.gitlab.tokenEnv': ['读取该环境变量中的 token（默认 GITLAB_TOKEN）。', 'Reads the token from this environment variable (default GITLAB_TOKEN).'],
      'config.hint.gitlab.useGlabConfig': ['未配置 token 时从 glab 配置读取。', 'Falls back to the glab config when no token is set.'],
      'config.hint.gitlab.projectLookbackDays': ['只看最近 N 天有本人贡献事件的项目。', 'Only considers projects with your contributions in the last N days.'],
      'config.hint.gitlab.authorScope': ['all 审查新提交的全部作者；self 只审查本人提交。', 'all reviews every author of new commits; self reviews only your commits.'],
      'config.hint.gitlab.authorEmails': ['每行一个；self 模式补充匹配（忽略大小写）。', 'One per line; extra self-mode matching (case-insensitive).'],
      'config.hint.gitlab.authorNames': ['每行一个；self 模式补充匹配（精确姓名）。', 'One per line; extra self-mode matching (exact name).'],
      'config.hint.gitlab.includeProjects': ['每行一个 id 或 path_with_namespace，支持 * 通配；非空时不再查询 events。', 'One id or path_with_namespace per line, * supported; when set, events are not queried.'],
      'config.hint.gitlab.excludeProjects': ['每行一个 id 或 path_with_namespace，支持 * 通配。', 'One id or path_with_namespace per line, * supported.'],
      'config.hint.gitlab.minAccessLevel': ['低于该 GitLab access_level 的项目跳过（Developer=30）。', 'Projects below this GitLab access_level are skipped (Developer=30).'],
      'config.hint.review.initialLookbackDays': ['仅在首次运行（无 lastRunAt）时生效；0 表示只建立基线。', 'Only used on the first run (no lastRunAt); 0 means baseline only.'],
      'config.hint.review.timeWindowSlackHours': ['新项目或 force-push 时额外回看的小时数。', 'Extra hours looked back for new projects or force-pushes.'],
      'config.hint.review.maxDiffBytes': ['提示词中的 diff 超出时截断。', 'Truncates the diff in the prompt when it exceeds this size.'],
      'config.hint.review.extraInstructions': ['追加给审查器的说明，例如报告语言要求。', 'Extra instructions for the reviewer, such as report language requirements.'],
      'config.hint.review.reviewer.command': ['dsh 后端为 dsh；custom 时为自定义可执行文件。', 'dsh for the dsh backend; a custom executable for custom.'],
      'config.hint.review.reviewer.args': ['每行一个参数；主要供 custom 后端使用。', 'One argument per line; mainly for the custom backend.'],
      'config.hint.review.reviewer.credentialsFile': ['环境变量缺失时从该 YAML 的 refs 段读取。', 'When the env var is missing, reads the refs section of this YAML file.'],
      'config.hint.review.reviewer.reportDir': ['审查报告在临时工作区中的相对目录（不纳入提交）。', 'Relative report directory in the temporary worktree (never committed).'],
      'config.hint.review.reviewer.extraArgs': ['每行一个参数。', 'One argument per line.'],
      'config.hint.output.skipBranches': ['每行一个 glob。', 'One glob per line.'],
      'config.hint.output.labels': ['每行一个；项目内需已存在。', 'One per line; each label must exist in the project.'],
      'config.hint.output.issueLabels': ['每行一个。', 'One per line.'],
      'config.hint.runtime.stateDir': ['state.json、运行报告与日志默认存放位置。', 'Default location for state.json, run reports, and logs.'],
      'config.hint.runtime.cacheDir': ['bare 镜像仓库与临时 worktree。', 'Bare mirrors and temporary worktrees.'],
      'config.hint.runtime.logDir': ['留空使用 <stateDir>/logs。', 'Leave blank to use <stateDir>/logs.'],
      'config.hint.runtime.maxParallel': ['最大并发 active review 数；0 表示不限。', 'Max concurrent active reviews; 0 means unlimited.'],
      'config.hint.runtime.cloneFilter': ['默认 blob:none；留空使用完整 clone。', 'Defaults to blob:none; blank uses a full clone.'],
      'config.hint.runtime.keepWorktrees': ['调试用；开启后审查结束不清理工作区。', 'Debugging only; keeps worktrees after the review.'],
      'config.hint.workspace.includeProjects': ['每行一个工作区项目 id、标题或路径，支持 * 通配；留空表示全部工作区项目。', 'One workspace project id, title, or path per line; * supported. Empty means every workspace project.'],
      'config.hint.workspace.excludeProjects': ['每行一个工作区项目 id、标题或路径，支持 * 通配。', 'One workspace project id, title, or path per line; * supported.'],
      'config.hint.workspace.requireGitLabRemote': ['开启时跳过 remote 主机不是 gitlab.baseUrl 主机的项目。', 'When on, projects whose remote host differs from gitlab.baseUrl are skipped.'],
      'config.hint.workspace.includeArchived': ['默认跳过 GitLab 已归档项目。', 'GitLab archived projects are skipped by default.'],
      'config.hint.workspace.remote': ['用于 fetch 与推送分支的 git remote 名称。', 'Git remote name used to fetch and push branches.'],
      'config.hint.review.timeoutMs': ['单个分支在进程内审查会话的等待超时。', 'Timeout for one in-process review session turn.'],
      'config.hint.review.reportDir': ['审查报告在临时 worktree 中的相对目录（不纳入提交）。', 'Relative report directory in the temporary worktree (never committed).'],
      'config.hint.review.reportFile': ['审查会话写出的 JSON 报告文件名。', 'JSON report filename written by the review session.'],
      'config.hint.review.agentPreset': ['留空使用 DSH 默认 Agent preset。', 'Leave blank to use the DSH default Agent preset.'],
      'config.hint.schedule.enabled': ['关闭后插件会暂停所有受管 DSH 自动化任务。', 'When off, the plugin pauses every managed DSH Automation task.'],
      'config.hint.schedule.mode': ['dsh：在 DSH 自动化任务中同步受管任务，到点由新会话调用 auto_review（多一次模型调用）；builtin：Host 进程内直接触发，不经过模型（切换到 builtin 会删除受管的 DSH 自动化任务及其历史）。', 'dsh: syncs a managed DSH Automation task whose new session calls auto_review (one extra model turn); builtin: triggers directly inside the Host process without a model (switching to builtin deletes the managed DSH Automation task and its history).'],
      'config.hint.schedule.cron': ['5 字段（分 时 日 月 周），如 30 2 * * *；支持 @daily 等简写。', 'Five fields (minute hour day-of-month month day-of-week), e.g. 30 2 * * *; aliases like @daily are accepted.'],
      'config.hint.schedule.timeZone': ['IANA 时区，如 Asia/Shanghai。', 'IANA time zone, e.g. Asia/Shanghai.'],
      'config.hint.schedule.proxy': ['审查器访问外网模型时使用。', 'Used by the reviewer to reach external model APIs.'],
      'config.hint.schedule.noProxy': ['内网 GitLab 地址需直连。', 'Intranet GitLab addresses must bypass the proxy.'],
      'config.hint.schedule.nodeExtraCaCerts': ['可选的证书文件路径。', 'Optional certificate file path.'],
      'footer.hint': ['本插件按工作区项目维护 DSH 自动化任务（Schedule 负责到点执行）；调度配置来自「配置」页的 schedule.* 或插件行 scheduler.*（行配置优先）。审查会话在当前 DSH 实例内运行并直接归属对应项目；每个分支使用独立 worktree，完成后自动删除；审查范围由 gitlab.authorScope（all/self）控制。', 'This plugin maintains DSH Automation (Schedule) tasks per Workspace project; Schedule owns timed execution. Scheduling comes from schedule.* on the Configuration page or the plugin row scheduler.* (row config wins). Review sessions run in-process in this DSH instance and belong to their project; each branch uses a temporary worktree that is removed afterwards. Review scope is controlled by gitlab.authorScope (all/self).'],
    };

    const ZH = {};
    const EN = {};
    for (const key of Object.keys(DICT)) {
      ZH[key] = DICT[key][0];
      EN[key] = DICT[key][1];
    }

    const CONFIG_SECTIONS = [
      {
        id: 'workspace',
        titleKey: 'config.section.workspace',
        fields: [
          { path: 'workspace.includeProjects', type: 'list' },
          { path: 'workspace.excludeProjects', type: 'list' },
          { path: 'workspace.remote', type: 'text' },
          { path: 'workspace.requireGitLabRemote', type: 'checkbox' },
          { path: 'workspace.includeArchived', type: 'checkbox' },
        ],
      },
      {
        id: 'gitlab',
        titleKey: 'config.section.gitlab',
        fields: [
          { path: 'gitlab.baseUrl', type: 'text' },
          { path: 'gitlab.username', type: 'text' },
          { path: 'gitlab.token', type: 'password' },
          { path: 'gitlab.tokenEnv', type: 'text' },
          { path: 'gitlab.useGlabConfig', type: 'checkbox' },
          { path: 'gitlab.apiTimeoutMs', type: 'number' },
          { path: 'gitlab.authorScope', type: 'select', options: [['all', 'meta.authorScope.all'], ['self', 'meta.authorScope.self']] },
          { path: 'gitlab.authorEmails', type: 'list' },
          { path: 'gitlab.authorNames', type: 'list' },
        ],
      },
      {
        id: 'review',
        titleKey: 'config.section.review',
        fields: [
          { path: 'review.agentPreset', type: 'text' },
          { path: 'review.timeoutMs', type: 'number' },
          { path: 'review.reportDir', type: 'text' },
          { path: 'review.reportFile', type: 'text' },
          { path: 'review.initialLookbackDays', type: 'number' },
          { path: 'review.timeWindowSlackHours', type: 'number' },
          { path: 'review.maxCommitsPerReview', type: 'number' },
          { path: 'review.maxDiffBytes', type: 'number' },
          { path: 'review.extraInstructions', type: 'textarea' },
        ],
      },
      {
        id: 'output',
        titleKey: 'config.section.output',
        fields: [
          { path: 'output.branchPrefix', type: 'text' },
          { path: 'output.targetBranch', type: 'select', options: [['source', 'config.option.target.source'], ['default', 'config.option.target.default']] },
          { path: 'output.assignToSelf', type: 'checkbox' },
          { path: 'output.requestSelfReview', type: 'checkbox' },
          { path: 'output.createIssueWhenNoFix', type: 'checkbox' },
          { path: 'output.skipBranches', type: 'list' },
          { path: 'output.labels', type: 'list' },
          { path: 'output.issueLabels', type: 'list' },
          { path: 'bot.name', type: 'text' },
          { path: 'bot.email', type: 'text' },
        ],
      },
      {
        id: 'runtime',
        titleKey: 'config.section.runtime',
        fields: [
          { path: 'runtime.stateDir', type: 'text' },
          { path: 'runtime.cacheDir', type: 'text' },
          { path: 'runtime.logDir', type: 'text' },
          { path: 'runtime.maxParallel', type: 'number' },
          { path: 'runtime.gitTimeoutMs', type: 'number' },
          { path: 'runtime.runLogKeep', type: 'number' },
        ],
      },
      {
        id: 'schedule',
        titleKey: 'config.section.schedule',
        fields: [
          { path: 'schedule.enabled', type: 'checkbox' },
          { path: 'schedule.cron', type: 'text' },
          { path: 'schedule.timeZone', type: 'text' },
        ],
      },
    ];

    // The host locale service is optional at boot; local dictionaries remain the
    // fallback so labels render even before the service is available.
    let localeService = null;
    let localeOwner = 0;

    function uiLang() {
      try {
        if (localeService && typeof localeService.getSnapshot === 'function') {
          const snapshot = localeService.getSnapshot();
          const active = snapshot && typeof snapshot.active === 'string' ? snapshot.active : '';
          if (active !== '') return /^zh/i.test(active) ? 'zh' : 'en';
        }
      } catch (_) { /* fall back to the browser language */ }
      try {
        return /^zh/i.test(String(navigator.language || '')) ? 'zh' : 'en';
      } catch (_) {
        return 'en';
      }
    }

    function translate(key, params) {
      const table = uiLang() === 'zh' ? ZH : EN;
      let value = table[key] !== undefined ? table[key] : key;
      if (params !== undefined) {
        value = String(value).replace(/\{\{(\w+)\}\}/g, function replace(_match, name) {
          return params[name] === undefined ? '' : String(params[name]);
        });
      }
      return value;
    }

    function dictHas(key) {
      return Object.prototype.hasOwnProperty.call(DICT, key);
    }

    function skipReasonLabel(reason, t) {
      const code = asString(reason);
      if (code === '') return t('projects.skipped');
      const key = 'skipReason.' + code;
      return dictHas(key) ? t(key) : code;
    }

    function projectSkipReasonText(project, allProjects, t) {
      const entry = asObject(project) || {};
      const code = asString(entry.skipReason);
      if (code === 'duplicate') {
        const duplicateId = asString(entry.duplicateOf);
        const duplicate = asArray(allProjects).map(asObject).find(function findDuplicate(item) {
          return item !== undefined && asString(item.workspaceId || item.id) === duplicateId;
        });
        if (duplicate !== undefined) {
          return t('skipReason.duplicateOf', { project: asString(duplicate.title) || duplicateId });
        }
      }
      return skipReasonLabel(code, t);
    }

    function sortProjects(list) {
      const rank = function rankProject(entry) {
        const project = asObject(entry) || {};
        if (project.eligible === false) return 2;
        return project.reviewEnabled === false ? 1 : 0;
      };
      return asArray(list).slice().sort(function compareProjects(left, right) {
        const a = asObject(left) || {};
        const b = asObject(right) || {};
        const byRank = rank(left) - rank(right);
        if (byRank !== 0) return byRank;
        const byScope = Number(b.inScope === true) - Number(a.inScope === true);
        if (byScope !== 0) return byScope;
        return (asString(a.title) || '').localeCompare(asString(b.title) || '');
      });
    }

    function useT() {
      const [, setRevision] = React.useState(0);
      React.useEffect(function subscribeLocale() {
        const locale = localeService;
        if (!locale || typeof locale.subscribe !== 'function') return undefined;
        let active = true;
        let dispose = null;
        try {
          dispose = locale.subscribe(function onLocaleChange() {
            if (active) setRevision(function bump(n) { return n + 1; });
          });
        } catch (_) {
          dispose = null;
        }
        return function unsubscribeLocale() {
          active = false;
          if (typeof dispose === 'function') {
            try { dispose(); } catch (_) { /* ignore */ }
          }
        };
      }, []);
      return translate;
    }

    function asObject(value) {
      return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : undefined;
    }

    function asArray(value) {
      return Array.isArray(value) ? value : [];
    }

    function asString(value, fallback) {
      return typeof value === 'string' ? value : (fallback === undefined ? '' : fallback);
    }

    function asNumber(value, fallback) {
      return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
    }

    function cloneJson(value) {
      if (value === undefined) return undefined;
      try { return JSON.parse(JSON.stringify(value)); } catch (_) { return value; }
    }

    function getConfigPathValue(obj, dotted) {
      let current = obj;
      const parts = String(dotted).split('.');
      for (let i = 0; i < parts.length; i += 1) {
        if (asObject(current) === undefined) return undefined;
        current = current[parts[i]];
      }
      return current;
    }

    function setConfigPathValueMutable(obj, dotted, value) {
      const parts = String(dotted).split('.');
      let current = obj;
      for (let i = 0; i < parts.length - 1; i += 1) {
        if (asObject(current[parts[i]]) === undefined) current[parts[i]] = {};
        current = current[parts[i]];
      }
      current[parts[parts.length - 1]] = value;
    }

    function updateConfigPath(config, dotted, value) {
      const next = cloneJson(asObject(config) || {});
      setConfigPathValueMutable(next, dotted, value);
      return next;
    }

    function normalizeConfigForSave(config) {
      const out = cloneJson(asObject(config) || {});
      for (let s = 0; s < CONFIG_SECTIONS.length; s += 1) {
        const fields = CONFIG_SECTIONS[s].fields;
        for (let f = 0; f < fields.length; f += 1) {
          const field = fields[f];
          if (field.type === 'list') {
            const current = getConfigPathValue(out, field.path);
            const list = asArray(current).map(function trimItem(item) { return String(item).trim(); }).filter(Boolean);
            setConfigPathValueMutable(out, field.path, list);
          }
        }
      }
      return out;
    }

    function errorText(error) {
      if (error === null || error === undefined) return '';
      if (typeof error === 'string') return error;
      if (typeof error === 'number' || typeof error === 'boolean') return String(error);
      const obj = asObject(error);
      if (obj !== undefined) {
        const message = obj.message !== undefined ? errorText(obj.message) : '';
        const code = obj.code !== undefined ? asString(obj.code) : '';
        if (message && code) return code + ': ' + message;
        if (message) return message;
        if (obj.error !== undefined) {
          const inner = errorText(obj.error);
          const scope = [asString(obj.project || obj.pathWithNamespace), asString(obj.branch), asString(obj.stage)].filter(Boolean).join(' · ');
          if (scope && inner) return scope + ' · ' + inner;
          return inner || scope;
        }
        if (code) return code;
        try { return JSON.stringify(error); } catch (_) { return String(error); }
      }
      return String(error);
    }

    function configErrorText(error) {
      if (error === null || error === undefined) return '';
      const obj = asObject(error);
      if (obj !== undefined && typeof obj.message === 'string' && obj.message !== '') return obj.message;
      return errorText(error);
    }

    function errorDetailText(item) {
      const obj = asObject(item);
      if (obj === undefined) return errorText(item);
      const scope = [asString(obj.project || obj.pathWithNamespace), asString(obj.branch), asString(obj.stage)].filter(Boolean).join(' · ');
      const detail = obj.error !== undefined ? errorText(obj.error) : errorText(obj);
      if (scope && detail) return scope + ' · ' + detail;
      return detail || scope;
    }

    function parseTime(value) {
      if (typeof value === 'string' && value !== '') {
        const ms = Date.parse(value);
        if (Number.isFinite(ms)) return ms;
      }
      return null;
    }

    function formatDateTime(value, timeZone) {
      const ms = parseTime(value);
      if (ms === null) return '—';
      const locale = uiLang() === 'zh' ? 'zh-CN' : 'en-US';
      try {
        const options = { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false };
        if (timeZone) options.timeZone = timeZone;
        return new Intl.DateTimeFormat(locale, options).format(new Date(ms));
      } catch (_) {
        try {
          return new Intl.DateTimeFormat(locale, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(new Date(ms));
        } catch (__) {
          try { return new Date(ms).toLocaleString(); } catch (___) { return '—'; }
        }
      }
    }

    function pad2(value) {
      return value < 10 ? '0' + String(value) : String(value);
    }

    function formatDuration(totalSeconds) {
      const sec = Math.max(0, Math.floor(Number(totalSeconds) || 0));
      if (sec < 60) return translate('duration.s', { seconds: sec });
      if (sec < 3600) return translate('duration.ms', { minutes: Math.floor(sec / 60), seconds: pad2(sec % 60) });
      return translate('duration.hm', { hours: Math.floor(sec / 3600), minutes: pad2(Math.floor((sec % 3600) / 60)) });
    }

    function durationBetween(startValue, endValue) {
      const start = parseTime(startValue);
      const end = parseTime(endValue);
      if (start === null || end === null) return '';
      return formatDuration(Math.max(0, (end - start) / 1000));
    }

    function safeUrl(value) {
      const text = asString(value).trim();
      return /^https?:\/\//i.test(text) ? text : '';
    }

    function buildProjectUrl(baseUrl, pathWithNamespace) {
      const base = asString(baseUrl).trim().replace(/\/+$/, '');
      const path = asString(pathWithNamespace).replace(/^\/+/, '');
      if (safeUrl(base) === '' || path === '') return '';
      return base + '/' + path;
    }

    function routeUrl(path) {
      const value = asString(path);
      if (value === '') return ROUTE.replace(/\/$/, '');
      if (value.indexOf(ROUTE) === 0) return value;
      return ROUTE + value.replace(/^\//, '');
    }

    async function requestJson(path, options) {
      const opts = options || {};
      let controller = null;
      let timer = null;
      let externalAbortHandler = null;
      try {
        if (typeof AbortController === 'function') {
          controller = new AbortController();
          timer = setTimeout(function abortAfterTimeout() {
            try { controller.abort(); } catch (_) { /* ignore */ }
          }, asNumber(opts.timeoutMs, FETCH_TIMEOUT_MS));
        }
        const init = { method: asString(opts.method) || 'GET', credentials: 'same-origin' };
        if (opts.body !== undefined) {
          init.headers = { 'content-type': 'application/json' };
          init.body = JSON.stringify(opts.body);
        }
        if (controller !== null) {
          init.signal = controller.signal;
          if (opts.signal) {
            if (opts.signal.aborted) {
              try { controller.abort(); } catch (_) { /* ignore */ }
            } else {
              externalAbortHandler = function externalAbort() {
                try { controller.abort(); } catch (_) { /* ignore */ }
              };
              opts.signal.addEventListener('abort', externalAbortHandler, { once: true });
            }
          }
        } else if (opts.signal) {
          init.signal = opts.signal;
        }
        const response = await fetch(routeUrl(path), init);
        let payload = null;
        try { payload = await response.json(); } catch (_) { payload = null; }
        const envelope = asObject(payload);
        if (envelope !== undefined && envelope.ok === true) return { ok: true, status: response.status, value: envelope.value };
        const error = envelope !== undefined && asObject(envelope.error) !== undefined
          ? envelope.error
          : { code: 'internal', message: 'HTTP ' + String(response.status) };
        return { ok: false, status: response.status, error: error };
      } catch (error) {
        const externallyAborted = !!(opts.signal && opts.signal.aborted);
        const aborted = (error && error.name === 'AbortError') || externallyAborted;
        if (externallyAborted) return { ok: false, status: 0, error: { code: 'aborted', message: 'Aborted' } };
        if (aborted) return { ok: false, status: 0, error: { code: 'timeout', message: asString(error && error.message) || 'Request timed out' } };
        return { ok: false, status: 0, error: { code: 'network', message: asString(error && error.message) } };
      } finally {
        if (timer !== null) {
          try { clearTimeout(timer); } catch (_) { /* ignore */ }
        }
        if (opts.signal && externalAbortHandler) {
          try { opts.signal.removeEventListener('abort', externalAbortHandler); } catch (_) { /* ignore */ }
        }
      }
    }

    function PanelIcon(props) {
      const requested = props && typeof props.size === 'number' && props.size > 0 ? props.size : 18;
      return h('span', {
        className: 'ar-panel-icon',
        style: { width: requested, height: requested },
      },
        h('svg', {
          width: requested,
          height: requested,
          viewBox: '0 0 36 36',
          fill: 'none',
          'aria-hidden': 'true',
          focusable: 'false',
        },
          h('path', { d: 'M13 8C11.6 8 10.4 8.9 10.4 10.3V14.4C10.4 15.7 9.6 16.8 8.1 18C9.6 19.2 10.4 20.3 10.4 21.6V25.7C10.4 27.1 11.6 28 13 28', stroke: 'currentColor', strokeWidth: 2.6, strokeLinecap: 'round', strokeLinejoin: 'round' }),
          h('path', { d: 'M23 8C24.4 8 25.6 8.9 25.6 10.3V14.4C25.6 15.7 26.4 16.8 27.9 18C26.4 19.2 25.6 20.3 25.6 21.6V25.7C25.6 27.1 24.4 28 23 28', stroke: 'currentColor', strokeWidth: 2.6, strokeLinecap: 'round', strokeLinejoin: 'round' }),
          h('path', { d: 'M14.5 18.2L17.3 21L21.7 15.8', stroke: 'currentColor', strokeWidth: 2.9, strokeLinecap: 'round', strokeLinejoin: 'round' })));
    }

    class PageBoundary extends React.Component {
      constructor(props) {
        super(props);
        this.state = { failed: false };
        this.reset = this.reset.bind(this);
      }

      static getDerivedStateFromError() {
        return { failed: true };
      }

      componentDidCatch(error) {
        try { console.error('[dsh-auto-review] dashboard render failed', error); } catch (_) { /* ignore */ }
      }

      reset() {
        this.setState({ failed: false });
      }

      render() {
        if (!this.state.failed) return this.props.children;
        return h('div', { className: 'ar-page' },
          h('div', { className: 'ar-inner' },
            h('div', { className: 'ar-banner ar-banner-error', role: 'alert' },
              h('div', { className: 'ar-banner-title' }, translate('renderFailed')),
              h('button', { type: 'button', className: 'ar-btn', onClick: this.reset }, translate('retry')))));
      }
    }

    function DashboardPage(props) {
      const initialTab = props && props.initialTab === 'config' ? 'config' : 'dashboard';
      const [tab, setTab] = React.useState(initialTab);
      const [visitedConfig, setVisitedConfig] = React.useState(initialTab === 'config');
      const selectTab = React.useCallback(function selectPageTab(next) {
        if (next === 'config') setVisitedConfig(true);
        setTab(next);
      }, []);
      return h(PageBoundary, null,
        h('div', {
          id: 'ar-tabpanel-dashboard',
          role: 'tabpanel',
          'aria-labelledby': 'ar-dashboard-tab-dashboard',
          style: { display: tab === 'dashboard' ? 'contents' : 'none' },
        },
          h(DashboardView, { tab: tab, setTab: selectTab })),
        visitedConfig
          ? h('div', {
              id: 'ar-tabpanel-config',
              role: 'tabpanel',
              'aria-labelledby': 'ar-config-tab-config',
              style: { display: tab === 'config' ? 'contents' : 'none' },
            },
              h(ConfigView, { tab: tab, setTab: selectTab, onDirtyChange: props && props.onConfigDirtyChange }))
          : null);
    }

    class AutoReviewEntryBoundary extends React.Component {
      constructor(props) {
        super(props);
        this.state = { failed: false };
      }

      static getDerivedStateFromError() {
        return { failed: true };
      }

      componentDidCatch(error) {
        try { console.error('[dsh-auto-review] automation entry render failed', error); } catch (_) { /* ignore */ }
      }

      render() {
        if (this.state.failed) return null;
        return this.props.children;
      }
    }

    function AutoReviewAutomationEntry(props) {
      const t = useT();
      const embedded = !!(props && props.embedded);
      const [snapshot, setSnapshot] = React.useState(null);
      const [loading, setLoading] = React.useState(true);
      const [loadError, setLoadError] = React.useState(null);
      const [refreshing, setRefreshing] = React.useState(false);
      const [pollEpoch, setPollEpoch] = React.useState(0);
      const [actionBusy, setActionBusy] = React.useState(false);
      const [actionKind, setActionKind] = React.useState(null);
      const [actionProjectId, setActionProjectId] = React.useState(null);
      const [runningProjectId, setRunningProjectId] = React.useState(null);
      const [actionError, setActionError] = React.useState(null);
      const [notice, setNotice] = React.useState('');
      const [confirmBaselineId, setConfirmBaselineId] = React.useState(null);
      const [confirmRunId, setConfirmRunId] = React.useState(null);
      const [highlightProject, setHighlightProject] = React.useState('');
      const [collapsed, setCollapsed] = React.useState(function readCollapsed() {
        try { return window.localStorage.getItem('dsh-auto-review:collapsed') === '1'; } catch (_) { return false; }
      });
      const [showSkipped, setShowSkipped] = React.useState(false);
      const [modalOpen, setModalOpen] = React.useState(false);
      const [modalEpoch, setModalEpoch] = React.useState(0);
      const [modalDirty, setModalDirty] = React.useState(false);
      const [confirmDiscard, setConfirmDiscard] = React.useState(false);
      const aliveRef = React.useRef(true);
      const inflightRef = React.useRef(false);
      const actionAbortRef = React.useRef(null);
      const closeButtonRef = React.useRef(null);
      const openButtonRef = React.useRef(null);
      const dialogRef = React.useRef(null);
      const confirmActionRef = React.useRef(null);
      const runConfirmActionRef = React.useRef(null);
      const baselineTriggerRef = React.useRef(null);
      const runTriggerRef = React.useRef(null);
      const restoreBaselineFocusRef = React.useRef(false);
      const restoreRunFocusRef = React.useRef(false);
      const discardCancelRef = React.useRef(null);
      const cardsRef = React.useRef(null);
      const lastFocusEpochRef = React.useRef(0);

      React.useEffect(function trackAlive() {
        aliveRef.current = true;
        return function cleanupAlive() {
          aliveRef.current = false;
          inflightRef.current = false;
          if (actionAbortRef.current) {
            try { actionAbortRef.current.abort(); } catch (_) { /* ignore */ }
            actionAbortRef.current = null;
          }
        };
      }, []);

      React.useEffect(function pollStatus() {
        if (modalOpen) return undefined;
        let disposed = false;
        let timer = null;
        let controller = null;
        let first = true;
        async function tick() {
          if (disposed) return;
          controller = typeof AbortController === 'function' ? new AbortController() : null;
          const result = await requestJson(ROUTE + 'status', { signal: controller ? controller.signal : undefined });
          if (disposed) return;
          if (result.ok) {
            setSnapshot(asObject(result.value) || null);
            setLoadError(null);
          } else if (!(result.error && result.error.code === 'aborted')) {
            setLoadError(result.error || { code: 'internal', message: 'HTTP ' + String(result.status) });
          }
          if (first) {
            first = false;
            setLoading(false);
            setRefreshing(false);
          }
          if (!disposed) {
            const data = result.ok ? asObject(result.value) : null;
            const nextJob = data && asObject(data.job) ? asObject(data.job) : null;
            const delay = nextJob && nextJob.status === 'running' ? POLL_RUNNING_MS : POLL_IDLE_MS;
            timer = setTimeout(tick, delay);
          }
        }
        tick();
        return function stopPolling() {
          disposed = true;
          if (timer) clearTimeout(timer);
          if (controller) { try { controller.abort(); } catch (_) { /* ignore */ } }
        };
      }, [pollEpoch, modalOpen]);

      const snap = asObject(snapshot) || {};
      const job = asObject(snap.job) || {};
      const jobStatus = ['idle', 'running', 'success', 'failed'].indexOf(job.status) >= 0 ? job.status : 'idle';
      const jobResultObj = asObject(job.result);
      const resultFailed = jobStatus === 'success' && jobResultObj !== undefined && jobResultObj.ok === false;
      const effectiveStatus = resultFailed ? 'failed' : jobStatus;
      const statusText = jobStatus === 'success' && resultFailed ? t('status.completedWithFailures') : t('status.' + effectiveStatus);
      const busy = jobStatus === 'running' || refreshing || actionBusy;
      const projects = sortProjects(asArray(snap.projects));
      const eligibleProjects = projects.filter(function isEligible(entry) {
        const project = asObject(entry);
        return !project || project.eligible !== false;
      });
      const skippedProjects = projects.filter(function isSkipped(entry) {
        const project = asObject(entry);
        return project !== undefined && project.eligible === false;
      });
      const enabledProjects = eligibleProjects.filter(function isEnabled(entry) {
        const project = asObject(entry);
        return project === undefined || project.reviewEnabled !== false;
      });
      const disabledCount = eligibleProjects.length - enabledProjects.length;
      const state = asObject(snap.state) || {};
      const scheduler = asObject(snap.scheduler) || {};
      const scheduleTimeZone = asString(scheduler.timeZone);
      const config = asObject(snap.config) || {};
      const gitlab = asObject(config.gitlab) || {};
      const baseUrl = asString(gitlab.baseUrl);
      const plugin = asObject(snap.plugin) || {};
      const version = asString(plugin.version);
      const totalProjects = asNumber(state.totalProjects, projects.length);
      const hasConfigError = snap.configError !== null && snap.configError !== undefined && snap.configError !== false && snap.configError !== '';
      const hasStateError = snap.stateError !== null && snap.stateError !== undefined && snap.stateError !== false && snap.stateError !== '';
      const tasks = asArray(scheduler.tasks);
      const activeTasks = tasks.filter(function isActiveTask(entry) {
        const task = asObject(entry);
        return task !== undefined && task.status === 'active';
      }).length;
      const pendingMrs = asArray(snap.pendingMrs);
      const pendingCount = pendingMrs.length > 0 ? pendingMrs.length : asNumber(state.pendingMrs, 0);
      const schedulerAvailable = scheduler.available !== false;
      const schedulerEnabled = schedulerAvailable && scheduler.enabled !== false;
      let nextRunText = t('meta.scheduleUnavailable');
      if (!schedulerAvailable) nextRunText = t('config.schedulerUnavailable');
      else if (!schedulerEnabled) nextRunText = t('meta.scheduleDisabled');
      else if (scheduler.nextRunAt) nextRunText = formatDateTime(scheduler.nextRunAt, scheduleTimeZone || undefined);
      const recent = asArray(snap.recent);
      const lastRunSummary = asObject(state.lastRunSummary);
      const latestRun = lastRunSummary || (recent.length > 0 ? asObject(recent[0]) : undefined);
      const lastRunAt = asString(state.lastRunAt) || (latestRun ? asString(latestRun.finishedAt || latestRun.startedAt) : '');
      const lastRunValue = hasStateError
        ? t('state.unavailable')
        : (lastRunAt ? formatDateTime(lastRunAt) : (state.lastBaselineAt ? t('stats.lastRunBaselineOnly') : t('stats.lastRunNever')));
      let lastRunSub = '';
      if (!hasStateError) {
        if (latestRun) {
          lastRunSub = t('entry.lastRunSummary', {
            branches: asNumber(latestRun.reviewedBranches, 0),
            mrs: asNumber(latestRun.mrs, asArray(latestRun.mrsList).length),
            issues: asNumber(latestRun.issues, asArray(latestRun.issuesList).length),
            errors: asNumber(latestRun.errors, asArray(latestRun.errorList).length),
          });
        } else if (state.lastBaselineAt) {
          lastRunSub = t('stats.lastBaseline', { time: formatDateTime(state.lastBaselineAt) });
        }
      }

      const overviewSubParts = [];
      if (skippedProjects.length > 0) overviewSubParts.push(t('entry.skippedCount', { count: skippedProjects.length }));
      if (disabledCount > 0) overviewSubParts.push(t('entry.disabledCount', { count: disabledCount }));
      const overviewSub = overviewSubParts.join(' · ');

      React.useEffect(function clearRunningProject() {
        if (jobStatus !== 'running' && runningProjectId !== null) setRunningProjectId(null);
      }, [jobStatus, runningProjectId]);

      React.useEffect(function clearFinishedNotice() {
        if (jobStatus === 'success' || jobStatus === 'failed') setNotice('');
      }, [jobStatus]);

      React.useEffect(function focusBaselineConfirm() {
        if (confirmBaselineId === null) return;
        const target = confirmActionRef.current;
        if (target && typeof target.focus === 'function') {
          try { target.focus(); } catch (_) { /* ignore */ }
        }
      }, [confirmBaselineId]);

      React.useEffect(function restoreBaselineTriggerFocus() {
        if (confirmBaselineId !== null || !restoreBaselineFocusRef.current) return;
        restoreBaselineFocusRef.current = false;
        const target = baselineTriggerRef.current;
        if (target && target.isConnected !== false && typeof target.focus === 'function') {
          try { target.focus(); } catch (_) { /* ignore */ }
        }
      }, [confirmBaselineId]);

      React.useEffect(function focusRunConfirm() {
        if (confirmRunId === null) return;
        const target = runConfirmActionRef.current;
        if (target && typeof target.focus === 'function') {
          try { target.focus(); } catch (_) { /* ignore */ }
        }
      }, [confirmRunId]);

      React.useEffect(function restoreRunTriggerFocus() {
        if (confirmRunId !== null || !restoreRunFocusRef.current) return;
        restoreRunFocusRef.current = false;
        const target = runTriggerRef.current;
        if (target && target.isConnected !== false && typeof target.focus === 'function') {
          try { target.focus(); } catch (_) { /* ignore */ }
        }
      }, [confirmRunId]);

      React.useEffect(function focusDiscardConfirm() {
        if (!confirmDiscard) return;
        const target = discardCancelRef.current;
        if (target && typeof target.focus === 'function') {
          try { target.focus(); } catch (_) { /* ignore */ }
        }
      }, [confirmDiscard]);

      React.useEffect(function applyFocusRequest() {
        const request = props && asObject(props.focusRequest);
        const name = request ? asString(request.name) : '';
        const epoch = request ? asNumber(request.epoch, 0) : 0;
        if (name === '' || epoch === 0 || lastFocusEpochRef.current === epoch || !snapshot) return;
        const match = projects.find(function findFocusedProject(entry) {
          const project = asObject(entry);
          return project !== undefined && (asString(project.title) === name || asString(project.workspaceId || project.id) === name);
        });
        if (!match) return;
        lastFocusEpochRef.current = epoch;
        const project = asObject(match) || {};
        setHighlightProject(asString(project.workspaceId || project.id));
        if (project.eligible === false) setShowSkipped(true);
      }, [props && props.focusRequest, snapshot, projects]);

      React.useEffect(function focusHighlightedProject() {
        if (highlightProject === '') return undefined;
        const scrollTimer = setTimeout(function scrollToHighlightedProject() {
          const root = cardsRef.current;
          if (!root || typeof root.querySelectorAll !== 'function') return;
          const cards = root.querySelectorAll('[data-ar-project-id]');
          for (let i = 0; i < cards.length; i += 1) {
            if (cards[i].getAttribute('data-ar-project-id') !== highlightProject) continue;
            if (typeof cards[i].scrollIntoView === 'function') {
              try { cards[i].scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } catch (_) { /* ignore */ }
            }
            if (typeof cards[i].focus === 'function') {
              try { cards[i].focus({ preventScroll: true }); } catch (_) { /* ignore */ }
            }
            break;
          }
        }, 60);
        const clearTimer = setTimeout(function clearHighlightedProject() { setHighlightProject(''); }, 5000);
        return function cleanupHighlightTimers() {
          clearTimeout(scrollTimer);
          clearTimeout(clearTimer);
        };
      }, [highlightProject]);

      React.useEffect(function focusModalClose() {
        if (!modalOpen) return undefined;
        const target = closeButtonRef.current;
        if (target && typeof target.focus === 'function') {
          try { target.focus(); } catch (_) { /* ignore */ }
        }
        return function restoreModalOpenerFocus() {
          const opener = openButtonRef.current;
          if (opener && typeof opener.focus === 'function') {
            try { opener.focus(); } catch (_) { /* ignore */ }
          }
        };
      }, [modalOpen]);

      const onRefresh = function onRefresh() {
        if (busy) return;
        setActionError(null);
        setNotice('');
        setRefreshing(true);
        setPollEpoch(function (n) { return n + 1; });
      };

      const startProjectAction = function startProjectAction(kind, project, projectTitle) {
        const workspaceId = asString(project.workspaceId || project.id);
        if (!workspaceId || busy || inflightRef.current) return;
        let path = ROUTE + 'run';
        let body = { projects: [workspaceId] };
        if (kind === 'preview') {
          body = { dryRun: true, projects: [workspaceId] };
        } else if (kind === 'baseline') {
          path = ROUTE + 'baseline';
          body = { projects: [workspaceId] };
        }
        inflightRef.current = true;
        setActionBusy(true);
        setActionKind(kind);
        setActionProjectId(workspaceId);
        setActionError(null);
        setNotice('');
        restoreBaselineFocusRef.current = kind === 'baseline';
        restoreRunFocusRef.current = kind === 'run';
        setConfirmBaselineId(null);
        setConfirmRunId(null);
        if (actionAbortRef.current) {
          try { actionAbortRef.current.abort(); } catch (_) { /* ignore */ }
        }
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        actionAbortRef.current = controller;
        requestJson(path, { method: 'POST', body: body, signal: controller ? controller.signal : undefined }).then(function done(result) {
          if (!aliveRef.current) return;
          if (result.ok) {
            setRunningProjectId(workspaceId);
            const nextJob = result.value && asObject(result.value.job) ? result.value.job : null;
            if (nextJob) {
              setSnapshot(function mergeJob(prev) {
                if (!prev || asObject(prev) === undefined) return prev;
                return Object.assign({}, prev, { job: nextJob });
              });
            }
            setNotice(t('notice.' + kind) + (projectTitle ? ' · ' + projectTitle : ''));
            setPollEpoch(function (n) { return n + 1; });
          } else {
            setActionError({ status: result.status, error: result.error });
            if (result.status === 409 || (result.error && result.error.code === 'busy')) {
              setPollEpoch(function (n) { return n + 1; });
            }
          }
        }).finally(function finish() {
          if (actionAbortRef.current === controller) actionAbortRef.current = null;
          inflightRef.current = false;
          if (aliveRef.current) {
            setActionBusy(false);
            setActionKind(null);
            setActionProjectId(null);
          }
        });
      };

      const toggleProjectEnabled = function toggleProjectEnabled(projectEntry, nextEnabled) {
        const project = asObject(projectEntry) || {};
        const workspaceId = asString(project.workspaceId || project.id);
        if (!workspaceId || busy || inflightRef.current) return;
        const name = asString(project.title) || workspaceId;
        inflightRef.current = true;
        setActionBusy(true);
        setActionKind('toggle');
        setActionProjectId(workspaceId);
        setActionError(null);
        setNotice('');
        setConfirmBaselineId(null);
        setConfirmRunId(null);
        if (actionAbortRef.current) {
          try { actionAbortRef.current.abort(); } catch (_) { /* ignore */ }
        }
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        actionAbortRef.current = controller;
        requestJson(ROUTE + 'project', { method: 'POST', body: { workspaceId: workspaceId, enabled: nextEnabled === true }, signal: controller ? controller.signal : undefined }).then(function done(result) {
          if (!aliveRef.current) return;
          if (result.ok) {
            const value = asObject(result.value) || {};
            const nextProject = asObject(value.project) || {};
            const reviewEnabled = nextProject.reviewEnabled !== false;
            setSnapshot(function mergeProject(prev) {
              if (!prev || asObject(prev) === undefined) return prev;
              const merged = Object.assign({}, prev);
              if (asObject(value.scheduler) !== undefined) merged.scheduler = value.scheduler;
              merged.projects = asArray(prev.projects).map(function updateProject(entry) {
                const item = asObject(entry);
                if (!item || asString(item.workspaceId || item.id) !== workspaceId) return entry;
                return Object.assign({}, item, { reviewEnabled: reviewEnabled });
              });
              dashboardStatusCache = merged;
              return merged;
            });
            setNotice(t(reviewEnabled ? 'notice.projectEnabled' : 'notice.projectDisabled', { project: name }));
            setPollEpoch(function (n) { return n + 1; });
          } else {
            setActionError({ status: result.status, error: result.error });
            if (result.status === 409 || (result.error && result.error.code === 'busy')) {
              setPollEpoch(function (n) { return n + 1; });
            }
          }
        }).finally(function finish() {
          if (actionAbortRef.current === controller) actionAbortRef.current = null;
          inflightRef.current = false;
          if (aliveRef.current) {
            setActionBusy(false);
            setActionKind(null);
            setActionProjectId(null);
          }
        });
      };

      const openPanel = function openPanel() {
        setModalEpoch(function (n) { return n + 1; });
        setModalDirty(false);
        setConfirmDiscard(false);
        setModalOpen(true);
      };

      const closeModalNow = function closeModalNow() {
        setConfirmDiscard(false);
        setModalDirty(false);
        setModalOpen(false);
        setPollEpoch(function (n) { return n + 1; });
      };

      const requestCloseModal = function requestCloseModal() {
        if (modalDirty) {
          setConfirmDiscard(true);
          return;
        }
        closeModalNow();
      };

      const toggleCollapsed = function toggleCollapsed() {
        setCollapsed(function (value) {
          const next = !value;
          try { window.localStorage.setItem('dsh-auto-review:collapsed', next ? '1' : '0'); } catch (_) { /* ignore */ }
          return next;
        });
      };

      let actionErrorText = '';
      if (actionError) {
        const err = asObject(actionError.error) || {};
        if (actionError.status === 409 || err.code === 'busy') actionErrorText = t('error.busy');
        else actionErrorText = errorText(actionError.error) || t('error.generic');
      }

      const head = h('div', { className: 'ar-auto-head' },
        h('div', { className: 'ar-auto-head-main' },
          h('h2', { className: 'ar-auto-title' }, t('page.title')),
          h('span', { className: 'ar-status ar-status-' + effectiveStatus, role: 'status' },
            h('span', { className: 'ar-status-dot', 'aria-hidden': 'true' }),
            statusText),
          version !== '' ? h('span', { className: 'ar-version' }, 'v' + version) : null),
        h('div', { className: 'ar-auto-head-actions' },
          h('button', { type: 'button', className: 'ar-btn ar-btn-sm', onClick: onRefresh, disabled: busy, 'aria-busy': refreshing ? 'true' : undefined, title: t('action.refreshHint') }, t('refresh')),
          h('button', { type: 'button', ref: openButtonRef, className: 'ar-btn ar-btn-sm ar-btn-primary', onClick: openPanel }, t('entry.open')),
          embedded ? null : h('button', { type: 'button', className: 'ar-btn ar-btn-sm', onClick: toggleCollapsed, 'aria-expanded': collapsed ? 'false' : 'true', 'aria-controls': 'ar-auto-projects-body' }, collapsed ? t('entry.show') : t('entry.hide'))));

      if (loading && !snapshot) {
        return h('section', { className: 'ar-auto-panel', 'aria-label': t('page.title') },
          h('div', { className: 'ar-auto-inner' },
            head,
            h('div', { className: 'ar-auto-state', role: 'status' },
              h('div', { className: 'ar-spinner', 'aria-hidden': 'true' }),
              h('span', null, t('loading')))));
      }

      if (!snapshot) {
        return h('section', { className: 'ar-auto-panel', 'aria-label': t('page.title') },
          h('div', { className: 'ar-auto-inner' },
            head,
            h('div', { className: 'ar-banner ar-banner-error', role: 'alert' },
              h('div', { className: 'ar-banner-title' }, t('loadFailed')),
              h('p', { className: 'ar-banner-text' }, errorText(loadError) || t('error.unknown'))),
            h('div', { className: 'ar-auto-state' },
              h('button', { type: 'button', className: 'ar-btn ar-btn-sm', onClick: onRefresh, disabled: refreshing }, refreshing ? t('loading') : t('retry')))));
      }

      const projectCards = eligibleProjects.map(function projectCard(projectEntry, index) {
        const project = asObject(projectEntry) || {};
        const workspaceId = asString(project.workspaceId || project.id);
        const name = asString(project.title) || asString(project.pathWithNamespace) || asString(project.path) || ('#' + String(project.id !== undefined ? project.id : index));
        const taskActive = project.taskStatus === 'active';
        const taskLabel = !project.taskId
          ? t('projects.taskMissing')
          : taskActive
            ? t('projects.taskActive')
            : project.taskStatus === 'ended'
              ? t('projects.taskEnded')
              : t('projects.taskPaused');
        const url = buildProjectUrl(baseUrl, project.pathWithNamespace);
        const isRunningProject = runningProjectId === workspaceId && jobStatus === 'running';
        const startingPreview = actionBusy && actionKind === 'preview' && actionProjectId === workspaceId;
        const startingRun = actionBusy && actionKind === 'run' && actionProjectId === workspaceId;
        const startingBaseline = actionBusy && actionKind === 'baseline' && actionProjectId === workspaceId;
        const nextRun = taskActive && project.taskNextRunAt
          ? t('entry.nextRun', { time: formatDateTime(project.taskNextRunAt, scheduleTimeZone || undefined) })
          : '';
        const schedulerNextRun = asString(scheduler.nextRunAt);
        const showCardNextRun = nextRun !== '' && asString(project.taskNextRunAt) !== schedulerNextRun;
        const repo = asString(project.pathWithNamespace) || asString(project.path);
        const reviewed = asNumber(project.reviewedCommits, 0);
        const scannedAt = asString(project.lastScannedAt);
        const scannedText = scannedAt
          ? t('projects.lastScanned') + ' ' + formatDateTime(scannedAt, scheduleTimeZone || undefined)
          : '';
        const highlightThis = highlightProject !== '' && highlightProject === workspaceId;
        const reviewEnabled = project.reviewEnabled !== false;
        const togglingThis = actionBusy && actionKind === 'toggle' && actionProjectId === workspaceId;
        const reviewDisabledHint = t('entry.reviewDisabledHint');
        const reviewBadge = reviewed > 0
          ? { text: t('projects.reviewed', { count: reviewed }), cls: ' ar-badge-success' }
          : (scannedAt
              ? { text: t('projects.scannedShort'), cls: ' ar-badge-business' }
              : { text: t('entry.unscanned'), cls: '' });
        const taskText = t('projects.taskBadge', { status: taskLabel });
        const confirmBaselineThis = confirmBaselineId === workspaceId;
        const confirmRunThis = confirmRunId === workspaceId;
        const confirmThis = reviewEnabled && (confirmBaselineThis || confirmRunThis);
        const confirmDomId = 'ar-auto-confirm-' + String(index);
        return h('article', {
          className: 'ar-auto-card' + (highlightThis ? ' ar-auto-card-highlight' : '') + (reviewEnabled ? '' : ' ar-auto-card-disabled'),
          key: workspaceId !== '' ? workspaceId : name + '-' + index,
          'data-ar-project-id': workspaceId || name,
          'data-ar-project-title': name,
          tabIndex: -1,
          onKeyDown: confirmThis ? function onCardKeyDown(event) {
            if (event.key === 'Escape' || event.key === 'Esc') {
              event.preventDefault();
              event.stopPropagation();
              restoreBaselineFocusRef.current = confirmBaselineThis;
              restoreRunFocusRef.current = confirmRunThis;
              setConfirmBaselineId(null);
              setConfirmRunId(null);
            }
          } : undefined,
        },
          h('div', { className: 'ar-auto-card-head' },
            h('div', { className: 'ar-auto-card-title-wrap' },
              h('h3', { className: 'ar-auto-card-title' },
                url !== ''
                  ? h('a', { className: 'ar-link', href: url, target: '_blank', rel: 'noopener noreferrer', title: t('link.newTab') }, name)
                  : h('span', null, name)),
              h('span', { className: 'ar-badge' + reviewBadge.cls }, reviewBadge.text),
              !reviewEnabled ? h('span', { className: 'ar-badge ar-badge-warn', title: reviewDisabledHint }, t('projects.disabled')) : null,
              isRunningProject ? h('span', { className: 'ar-badge ar-badge-business' }, t('entry.runningProject')) : null),
            h('button', { type: 'button', role: 'switch', className: 'ar-switch', 'aria-checked': reviewEnabled ? 'true' : 'false', 'aria-label': t('projects.reviewSwitch') + ' · ' + name, title: reviewEnabled ? t('projects.reviewSwitchHint') : reviewDisabledHint, disabled: busy, 'aria-busy': togglingThis ? 'true' : undefined, onClick: function toggleReview() { toggleProjectEnabled(project, !reviewEnabled); } },
              h('span', { className: 'ar-switch-label' }, t('projects.reviewSwitch')),
              h('span', { className: 'ar-switch-track', 'aria-hidden': 'true' }, h('span', { className: 'ar-switch-thumb' })))),
          h('div', { className: 'ar-auto-card-meta' },
            repo !== '' ? h('span', { className: 'ar-auto-card-meta-item ar-auto-card-repo', title: repo }, repo) : null,
            h('span', { className: 'ar-auto-card-meta-item ar-auto-card-task', 'data-active': taskActive ? 'true' : 'false', title: t('projects.task') + ': ' + taskLabel + (nextRun !== '' ? ' · ' + nextRun : '') }, taskText),
            scannedText !== '' ? h('span', { className: 'ar-auto-card-meta-item' }, scannedText) : null,
            showCardNextRun ? h('span', { className: 'ar-auto-card-meta-item' }, nextRun) : null),
          !reviewEnabled ? h('div', { className: 'ar-auto-card-notice' }, reviewDisabledHint) : null,
          project.lastError
            ? h('div', { className: 'ar-auto-card-meta' },
                h('span', { className: 'ar-auto-card-error' }, t('projects.error') + ': ' + errorText(project.lastError)))
            : null,
          h('div', { className: 'ar-auto-card-footer' },
            h('div', { className: 'ar-auto-card-actions' },
              h('button', { type: 'button', className: 'ar-btn ar-btn-sm', disabled: busy || !reviewEnabled, 'aria-busy': startingPreview ? 'true' : undefined, 'aria-label': t('action.preview') + ' · ' + name, title: !reviewEnabled ? reviewDisabledHint : t('action.previewHint'), onClick: function previewProject() { if (reviewEnabled) startProjectAction('preview', project, name); } }, startingPreview ? t('action.starting') : t('entry.shortPreview')),
              h('button', { type: 'button', className: 'ar-btn ar-btn-sm ar-btn-primary', disabled: busy || !reviewEnabled, 'aria-busy': startingRun ? 'true' : undefined, 'aria-expanded': confirmRunThis ? 'true' : 'false', 'aria-controls': confirmRunThis ? confirmDomId : undefined, 'aria-label': t('action.run') + ' · ' + name, title: !reviewEnabled ? reviewDisabledHint : t('action.runHint'), onClick: function askRun(event) {
                if (busy || !reviewEnabled) return;
                runTriggerRef.current = event.currentTarget;
                setActionError(null);
                setNotice('');
                if (confirmRunThis) {
                  restoreRunFocusRef.current = true;
                  setConfirmRunId(null);
                } else {
                  setConfirmBaselineId(null);
                  setConfirmRunId(workspaceId);
                }
              } }, startingRun ? t('action.starting') : t('entry.shortRun')),
              h('button', { type: 'button', className: 'ar-btn ar-btn-sm ar-btn-warn', disabled: busy || !reviewEnabled, 'aria-busy': startingBaseline ? 'true' : undefined, 'aria-expanded': confirmBaselineThis ? 'true' : 'false', 'aria-controls': confirmBaselineThis ? confirmDomId : undefined, 'aria-label': t('action.baseline') + ' · ' + name, title: !reviewEnabled ? reviewDisabledHint : t('action.baselineHint'), onClick: function askBaseline(event) {
                if (busy || !reviewEnabled) return;
                baselineTriggerRef.current = event.currentTarget;
                setActionError(null);
                setNotice('');
                if (confirmBaselineThis) {
                  restoreBaselineFocusRef.current = true;
                  setConfirmBaselineId(null);
                } else {
                  setConfirmRunId(null);
                  setConfirmBaselineId(workspaceId);
                }
              } }, startingBaseline ? t('action.starting') : t('entry.shortBaseline')))),
          confirmThis ? h('div', {
            id: confirmDomId,
            className: 'ar-auto-card-confirm',
            role: 'alertdialog',
            'aria-labelledby': confirmDomId + '-title',
            'aria-describedby': confirmDomId + '-text',
          },
            h('p', { id: confirmDomId + '-title', className: 'ar-auto-confirm-text' }, (confirmRunThis ? t('action.run') : t('action.baseline')) + ' · ' + name),
            h('p', { id: confirmDomId + '-text', className: 'ar-auto-confirm-text' }, confirmRunThis ? t('entry.runConfirm', { project: name }) : t('entry.baselineConfirm', { project: name })),
            h('div', { className: 'ar-auto-confirm-actions' },
              h('button', { type: 'button', className: 'ar-btn ar-btn-sm', disabled: actionBusy, 'aria-label': t('action.cancel') + ' · ' + name, onClick: function cancelConfirm() {
                restoreBaselineFocusRef.current = confirmBaselineThis;
                restoreRunFocusRef.current = confirmRunThis;
                setConfirmBaselineId(null);
                setConfirmRunId(null);
              } }, t('action.cancel')),
              h('button', { type: 'button', ref: confirmRunThis ? runConfirmActionRef : confirmActionRef, className: 'ar-btn ar-btn-sm ' + (confirmRunThis ? 'ar-btn-primary' : 'ar-btn-warn'), disabled: busy, 'aria-busy': (confirmRunThis ? startingRun : startingBaseline) ? 'true' : undefined, 'aria-label': (confirmRunThis ? t('action.runConfirm') : t('action.baselineConfirm')) + ' · ' + name, onClick: function confirmProjectAction() { startProjectAction(confirmRunThis ? 'run' : 'baseline', project, name); } }, (confirmRunThis ? startingRun : startingBaseline) ? t('action.starting') : (confirmRunThis ? t('action.runConfirm') : t('action.baselineConfirm'))))) : null);
      });

      const modal = modalOpen ? h('div', {
        className: 'ar-modal-root',
        onKeyDown: function onModalKeyDown(event) {
          if (event.key === 'Escape' || event.key === 'Esc') {
            event.preventDefault();
            event.stopPropagation();
            if (confirmDiscard) setConfirmDiscard(false);
            else requestCloseModal();
            return;
          }
          if (event.key === 'Tab') {
            const dialog = dialogRef.current;
            if (dialog && typeof dialog.querySelectorAll === 'function') {
              const nodes = Array.prototype.slice.call(dialog.querySelectorAll('button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')).filter(function visibleNode(node) {
                return !node || typeof node.getClientRects !== 'function' || node.getClientRects().length > 0;
              });
              if (nodes.length > 0) {
                const first = nodes[0];
                const last = nodes[nodes.length - 1];
                const active = typeof document !== 'undefined' ? document.activeElement : null;
                const outside = !active || active === dialog || !dialog.contains(active);
                if (event.shiftKey && (active === first || outside)) {
                  event.preventDefault();
                  if (typeof last.focus === 'function') last.focus();
                } else if (!event.shiftKey && (active === last || outside)) {
                  event.preventDefault();
                  if (typeof first.focus === 'function') first.focus();
                }
              }
            }
          }
        },
      },
        h('div', { className: 'ar-modal-mask', 'aria-hidden': 'true', onClick: function closeFromMask() { requestCloseModal(); } }),
        h('div', { ref: dialogRef, className: 'ar-modal-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'ar-modal-title', tabIndex: -1 },
          h('div', { className: 'ar-modal-head' },
            h('h2', { id: 'ar-modal-title', className: 'ar-modal-title' }, t('entry.open')),
            h('button', { type: 'button', ref: closeButtonRef, className: 'ar-btn ar-btn-sm', onClick: requestCloseModal }, t('entry.close'))),
          confirmDiscard ? h('div', { className: 'ar-modal-discard', role: 'alertdialog', 'aria-labelledby': 'ar-modal-discard-title' },
            h('div', { className: 'ar-banner ar-banner-warn' },
              h('div', { id: 'ar-modal-discard-title', className: 'ar-banner-title' }, t('entry.discardTitle')),
              h('p', { className: 'ar-banner-text' }, t('config.resetConfirm')),
              h('div', { className: 'ar-banner-actions' },
                h('button', { type: 'button', ref: discardCancelRef, className: 'ar-btn ar-btn-sm', onClick: function keepEditing() { setConfirmDiscard(false); } }, t('action.cancel')),
                h('button', { type: 'button', className: 'ar-btn ar-btn-sm ar-btn-warn', onClick: closeModalNow }, t('entry.discard'))))) : null,
          h('div', { className: 'ar-modal-body' },
            h(PageBoundary, null, h(DashboardPage, { key: modalEpoch, initialTab: 'dashboard', onConfigDirtyChange: setModalDirty }))))): null;

      const jobResult = jobStatus === 'success' && jobResultObj !== undefined ? jobResultObj : null;
      const jobResultLine = jobResult !== null ? t('entry.jobResult', {
        ok: asNumber(jobResult.okProjects, 0),
        partial: asNumber(jobResult.partialProjects, 0),
        failed: asNumber(jobResult.failedProjects, 0),
        mrs: asNumber(jobResult.mrCount, asArray(jobResult.mrs).length),
        issues: asNumber(jobResult.issueCount, asArray(jobResult.issues).length),
        errors: asArray(jobResult.errors).length,
      }) : '';
      return h(React.Fragment, null,
        h('section', { className: 'ar-auto-panel', 'aria-label': t('page.title') },
          h('div', { className: 'ar-auto-inner' },
            head,
            jobStatus === 'running' ? h('div', { className: 'ar-auto-result', role: 'status' },
              t('entry.jobRunning', { kind: jobKindLabel(asString(job.kind), t) })) : null,
            jobResult !== null ? h('div', { className: 'ar-auto-result', role: 'status' },
              h('span', null, jobResultLine),
              h('button', { type: 'button', className: 'ar-btn ar-btn-xs', onClick: openPanel }, t('entry.details'))) : null,
            hasConfigError ? h('div', { className: 'ar-banner ar-banner-error', role: 'alert' },
              h('div', { className: 'ar-banner-title' }, t('error.config')),
              h('p', { className: 'ar-banner-text' }, errorText(snap.configError) || t('error.unknown'))) : null,
            scheduler.lastError ? h('div', { className: 'ar-banner ar-banner-warn', role: 'status' },
              h('p', { className: 'ar-banner-text' }, t('scheduler.error', { message: errorText(scheduler.lastError) }))) : null,
            loadError ? h('div', { className: 'ar-banner ar-banner-error', role: 'alert' },
              h('p', { className: 'ar-banner-text' }, t('refreshFailed') + ': ' + (errorText(loadError) || t('error.unknown')))) : null,
            jobStatus === 'failed' && job.error ? h('div', { className: 'ar-banner ar-banner-error', role: 'alert' },
              h('p', { className: 'ar-banner-text' }, t('job.failed') + ': ' + (errorText(job.error) || t('error.unknown')))) : null,
            resultFailed ? h('div', { className: 'ar-banner ar-banner-warn', role: 'status' },
              h('p', { className: 'ar-banner-text' }, t('job.result.notOk'))) : null,
            actionError ? h('div', { className: 'ar-banner ar-banner-error', role: 'alert' },
              h('p', { className: 'ar-banner-text' }, actionErrorText || t('error.generic'))) : null,
            notice !== '' ? h('div', { className: 'ar-banner ar-banner-success', role: 'status' },
              h('p', { className: 'ar-banner-text' }, notice)) : null,
            (!embedded && collapsed) ? null : h('div', { id: 'ar-auto-projects-body', className: 'ar-auto-body' },
              h('section', { className: 'ar-auto-overview', 'aria-label': t('section.summary') },
                h('div', { className: 'ar-auto-overview-item' },
                  h('span', { className: 'ar-auto-overview-label' }, t('entry.overviewEnabled')),
                  h('span', { className: 'ar-auto-overview-value' }, String(enabledProjects.length) + ' / ' + String(totalProjects)),
                  overviewSub !== '' ? h('span', { className: 'ar-auto-overview-sub' }, overviewSub) : null),
                h('div', { className: 'ar-auto-overview-item' },
                  h('span', { className: 'ar-auto-overview-label' }, t('entry.overviewNextRun')),
                  h('span', { className: 'ar-auto-overview-value' }, nextRunText),
                  h('span', { className: 'ar-auto-overview-sub' }, t('entry.overviewTasks') + ' · ' + t('entry.managedCount', { count: activeTasks }))),
                h('div', { className: 'ar-auto-overview-item' },
                  h('span', { className: 'ar-auto-overview-label' }, t('entry.overviewLastRun')),
                  h('span', { className: 'ar-auto-overview-value' + (!lastRunAt ? ' ar-auto-overview-value-muted' : '') }, lastRunValue),
                  lastRunSub !== '' ? h('span', { className: 'ar-auto-overview-sub' }, lastRunSub) : null),
                h('div', { className: 'ar-auto-overview-item' },
                  h('span', { className: 'ar-auto-overview-label' }, t('entry.overviewPending')),
                  h('span', { className: 'ar-auto-overview-value' + (hasStateError || pendingCount === 0 ? ' ar-auto-overview-value-muted' : '') }, hasStateError ? '—' : String(pendingCount)),
                  h('span', { className: 'ar-auto-overview-sub' }, hasStateError ? t('state.unavailable') : (pendingCount > 0 ? t('stats.pendingSub') : t('stats.pendingNone'))))),
              h('div', { className: 'ar-auto-section-head' },
                h('h3', { className: 'ar-auto-section-title' }, t('entry.projectSection')),
                h('span', { className: 'ar-section-count' }, t('section.projectsCount', { count: eligibleProjects.length }))),
              h('p', { className: 'ar-hint ar-auto-hint' }, t('actions.hint')),
              eligibleProjects.length === 0
                ? (hasConfigError
                    ? h('div', { className: 'ar-empty' },
                        h('div', { className: 'ar-empty-title' }, t('error.config')),
                        h('p', { className: 'ar-hint' }, errorText(snap.configError) || t('error.unknown')),
                        h('button', { type: 'button', className: 'ar-btn ar-btn-sm', onClick: openPanel }, t('entry.open')))
                    : h('div', { className: 'ar-empty' },
                        h('div', { className: 'ar-empty-title' }, t('entry.empty')),
                        h('p', { className: 'ar-hint' }, t('entry.emptyHint'))))
                : h('div', { ref: cardsRef, className: 'ar-auto-projects' }, projectCards),
              skippedProjects.length > 0 ? h('div', { className: 'ar-auto-skipped' },
                h('button', { type: 'button', className: 'ar-auto-skipped-toggle', 'aria-expanded': showSkipped ? 'true' : 'false', onClick: function toggleSkipped() { setShowSkipped(function (value) { return !value; }); } }, showSkipped ? t('entry.hideSkipped', { count: skippedProjects.length }) : t('entry.showSkipped', { count: skippedProjects.length })),
                showSkipped ? h('div', { className: 'ar-auto-skipped-list' }, skippedProjects.map(function skippedChip(entry, index) {
                  const project = asObject(entry) || {};
                  const name = asString(project.title) || asString(project.pathWithNamespace) || asString(project.path) || ('#' + String(index));
                  const detail = asString(project.skipDetail);
                  const reasonText = projectSkipReasonText(project, projects, t);
                  const fullHint = name + ' · ' + reasonText + (detail !== '' ? ' · ' + detail : '');
                  return h('span', { className: 'ar-auto-skip-chip', title: fullHint, 'aria-label': fullHint, key: name + '-' + index }, name + ' · ' + reasonText);
                })) : null) : null))),
        modal);
    }

    function AutomationPageHost(props) {
      const OriginalPage = props.original;
      const scheduleProps = props.scheduleProps;
      const [tab, setTab] = React.useState('tasks');
      const [overlayTop, setOverlayTop] = React.useState(0);
      const [focusRequest, setFocusRequest] = React.useState(null);
      const hostRef = React.useRef(null);
      const groupRef = React.useRef(null);
      const tabButtonRef = React.useRef(null);
      const headerButtonRef = React.useRef(null);
      const tabClassesRef = React.useRef(null);
      const tabRef = React.useRef('tasks');
      const updateOverlayTopRef = React.useRef(null);
      const savedOriginalActiveRef = React.useRef(null);
      const originalTabClickRef = React.useRef(false);
      const focusEpochRef = React.useRef(0);
      useT();
      const lang = uiLang();

      const activateReview = React.useCallback(function activateReview(projectName) {
        originalTabClickRef.current = false;
        setTab('review');
        const name = asString(projectName);
        if (name === '') {
          setFocusRequest(null);
          return;
        }
        focusEpochRef.current += 1;
        setFocusRequest({ name: name, epoch: focusEpochRef.current });
      }, []);

      const syncUnderlyingInert = function syncUnderlyingInert(active) {
        const host = hostRef.current;
        if (!host) return;
        const marked = host.querySelectorAll('[data-ar-review-inert]');
        for (let i = 0; i < marked.length; i += 1) {
          const previousDisplay = marked[i].getAttribute('data-ar-review-display');
          if (previousDisplay !== null) {
            marked[i].style.display = previousDisplay;
            marked[i].removeAttribute('data-ar-review-display');
            marked[i].removeAttribute('data-ar-review-hidden');
          }
          marked[i].removeAttribute('data-ar-review-inert');
          marked[i].removeAttribute('inert');
          marked[i].removeAttribute('aria-hidden');
        }
        if (!active) return;
        const root = host.querySelector('[data-testid="task-manager-page"]');
        if (!root) return;
        const mark = function markNode(node) {
          if (!node || typeof node.setAttribute !== 'function') return;
          node.setAttribute('data-ar-review-inert', '1');
          node.setAttribute('inert', '');
          node.setAttribute('aria-hidden', 'true');
        };
        const group = groupRef.current;
        const filters = group && group.parentElement ? group.parentElement : null;
        const pageContent = filters && filters.parentElement ? filters.parentElement : null;
        if (pageContent) {
          const children = pageContent.children;
          let afterFilters = false;
          for (let i = 0; i < children.length; i += 1) {
            const child = children[i];
            if (child === filters) {
              afterFilters = true;
              continue;
            }
            if (afterFilters) mark(child);
          }
        }
        const rootChildren = root.children;
        for (let i = 0; i < rootChildren.length; i += 1) {
          const child = rootChildren[i];
          if (pageContent && child.contains && child.contains(pageContent)) continue;
          mark(child);
          // The Automation page keeps an open task detail pane as a sibling of
          // the list pane. Hide it while the review console is active so its
          // header does not stay visible above or beside the review overlay.
          if (child.style) {
            child.setAttribute('data-ar-review-display', child.style.display || '');
            child.setAttribute('data-ar-review-hidden', '1');
            child.style.display = 'none';
          }
        }
        if (updateOverlayTopRef.current) updateOverlayTopRef.current();
      };

      const syncRowActionWidth = function syncRowActionWidth(li, action) {
        if (!li || !action || typeof li.style === 'undefined') return;
        let width = 0;
        try {
          const rect = action.getBoundingClientRect();
          if (rect && rect.width > 0) width = rect.width;
        } catch (_) { /* ignore */ }
        if (width <= 0) {
          try { width = action.offsetWidth || 0; } catch (_) { width = 0; }
        }
        if (width > 0) li.style.setProperty('--ar-row-action-width', String(Math.ceil(width)) + 'px');
      };

      React.useEffect(function installReviewTab() {
        const host = hostRef.current;
        if (!host) return undefined;
        let disposed = false;
        let group = null;
        let button = null;
        let headerButton = null;
        let observer = null;
        let retryTimer = null;
        let enhanceTimer = null;

        const findGroup = function findGroup() {
          const groups = host.querySelectorAll('[role="group"]');
          for (let i = 0; i < groups.length; i += 1) {
            if (groups[i].querySelector && groups[i].querySelector('button[aria-pressed]')) return groups[i];
          }
          return null;
        };

        const updateTop = function updateTop() {
          if (disposed || !host || !group) return;
          const hostRect = host.getBoundingClientRect();
          const groupRect = group.getBoundingClientRect();
          const next = Math.max(0, Math.round(groupRect.bottom - hostRect.top));
          setOverlayTop(function keepTop(prev) { return prev === next ? prev : next; });
        };
        updateOverlayTopRef.current = updateTop;

        const onGroupClick = function onGroupClick(event) {
          const target = event.target;
          if (target && typeof target.closest === 'function' && target.closest('[data-ar-review-tab]')) return;
          originalTabClickRef.current = true;
          setTab('tasks');
        };

        const onReviewTabClick = function onReviewTabClick(event) {
          event.preventDefault();
          event.stopPropagation();
          activateReview('');
        };

        const onHeaderEntryClick = function onHeaderEntryClick(event) {
          event.preventDefault();
          event.stopPropagation();
          activateReview('');
        };

        const setTextIfChanged = function setTextIfChanged(node, text) {
          if (node && node.textContent !== text) node.textContent = text;
        };

        const findHeadingActions = function findHeadingActions() {
          const pageRoot = host.querySelector('[data-testid="task-manager-page"]') || host;
          const heading = pageRoot.querySelector('h1');
          if (!heading || !heading.parentElement) return null;
          const headingRow = heading.parentElement;
          const createGroup = headingRow.querySelector('[role="group"]');
          const actions = createGroup && createGroup.parentElement ? createGroup.parentElement : headingRow;
          return { actions: actions, createGroup: createGroup };
        };

        const ensureHeaderEntry = function ensureHeaderEntry() {
          const target = findHeadingActions();
          if (!target) return;
          if (!headerButton) {
            headerButton = document.createElement('button');
            headerButton.type = 'button';
            headerButton.className = 'ar-sched-entry';
            headerButton.setAttribute('data-ar-review-entry', 'header');
            const icon = document.createElement('span');
            icon.className = 'ar-sched-entry-icon';
            icon.setAttribute('aria-hidden', 'true');
            icon.innerHTML = ENTRY_ICON_SVG;
            const label = document.createElement('span');
            label.setAttribute('data-ar-entry-label', '1');
            label.textContent = translate('page.title');
            headerButton.appendChild(icon);
            headerButton.appendChild(label);
            const hint = translate('entry.headerHint');
            headerButton.title = hint;
            headerButton.setAttribute('aria-label', hint);
            headerButton.addEventListener('click', onHeaderEntryClick);
            headerButtonRef.current = headerButton;
          }
          const beforeCreate = target.createGroup && target.createGroup.parentNode === target.actions
            && headerButton.parentNode === target.actions && headerButton.nextElementSibling === target.createGroup;
          if (!beforeCreate && (headerButton.parentNode !== target.actions || (target.createGroup && target.createGroup.parentNode === target.actions))) {
            if (target.createGroup && target.createGroup.parentNode === target.actions) target.actions.insertBefore(headerButton, target.createGroup);
            else target.actions.appendChild(headerButton);
          }
        };

        const parseManagedTaskTitle = function parseManagedTaskTitle(rowButton) {
          const label = asString(rowButton && typeof rowButton.getAttribute === 'function' ? rowButton.getAttribute('aria-label') : '');
          const prefixes = [REVIEW_TASK_PREFIX, translate('page.title') + ' · '];
          for (let i = 0; i < prefixes.length; i += 1) {
            const prefix = prefixes[i];
            if (prefix !== '' && label.indexOf(prefix) === 0) return label.slice(prefix.length).trim();
          }
          return '';
        };

        const ensureRowActions = function ensureRowActions() {
          const rows = host.querySelectorAll('li > button[aria-label]');
          for (let i = 0; i < rows.length; i += 1) {
            const rowButton = rows[i];
            const li = rowButton.parentElement;
            if (!li) continue;
            const projectName = parseManagedTaskTitle(rowButton);
            if (projectName === '') continue;
            if (li.getAttribute('data-ar-row-host') !== '1') li.setAttribute('data-ar-row-host', '1');
            let action = null;
            for (let c = 0; c < li.children.length; c += 1) {
              const child = li.children[c];
              if (child && typeof child.getAttribute === 'function' && child.getAttribute('data-ar-row-action') === '1') {
                action = child;
                break;
              }
            }
            if (!action) {
              action = document.createElement('button');
              action.type = 'button';
              action.className = 'ar-sched-row-entry';
              action.setAttribute('data-ar-row-action', '1');
              action.addEventListener('click', function onRowEntryClick(event) {
                event.preventDefault();
                event.stopPropagation();
                activateReview(action.getAttribute('data-ar-project') || '');
              });
              li.appendChild(action);
            }
            if (action.getAttribute('data-ar-project') !== projectName) action.setAttribute('data-ar-project', projectName);
            setTextIfChanged(action, translate('entry.rowAction'));
            const hint = translate('entry.rowActionHint', { project: projectName });
            if (action.title !== hint) action.title = hint;
            if (action.getAttribute('aria-label') !== hint) action.setAttribute('aria-label', hint);
            syncRowActionWidth(li, action);
          }
          const existing = host.querySelectorAll('[data-ar-row-action="1"]');
          for (let i = 0; i < existing.length; i += 1) {
            const action = existing[i];
            const li = action.parentElement;
            const rowButton = li ? li.querySelector('button[aria-label]:not([data-ar-row-action])') : null;
            if (!rowButton || parseManagedTaskTitle(rowButton) === '') {
              if (action.parentNode) action.parentNode.removeChild(action);
              if (li) li.removeAttribute('data-ar-row-host');
            }
          }
        };

        const scheduleEnsure = function scheduleEnsure() {
          if (disposed || enhanceTimer !== null) return;
          enhanceTimer = setTimeout(function runScheduledEnsure() {
            enhanceTimer = null;
            ensure();
          }, 16);
        };

        const ensure = function ensure() {
          if (disposed) return;
          if (!host.isConnected) return;
          ensureHeaderEntry();
          ensureRowActions();
          const found = findGroup();
          if (!found) {
            if (retryTimer === null) {
              retryTimer = setTimeout(function retryFindGroup() { retryTimer = null; ensure(); }, 120);
            }
            return;
          }
          if (retryTimer !== null) {
            clearTimeout(retryTimer);
            retryTimer = null;
          }
          if (group !== found) {
            if (group) group.removeEventListener('click', onGroupClick, true);
            group = found;
            group.addEventListener('click', onGroupClick, true);
            groupRef.current = group;
          }
          const baseBtn = group.querySelector('button[aria-pressed="false"]:not([data-ar-review-tab])')
            || group.querySelector('button[aria-pressed]:not([data-ar-review-tab])');
          const activeBtn = group.querySelector('button[aria-pressed="true"]:not([data-ar-review-tab])');
          const baseClass = baseBtn ? baseBtn.className : '';
          const activeClass = activeBtn ? activeBtn.className : baseClass;
          tabClassesRef.current = { baseClass: baseClass, activeClass: activeClass };
          if (!button) {
            button = document.createElement('button');
            button.type = 'button';
            button.setAttribute('data-ar-review-tab', '1');
            button.setAttribute('aria-pressed', 'false');
            setTextIfChanged(button, translate('page.title'));
            button.className = baseClass;
            button.addEventListener('click', onReviewTabClick);
            tabButtonRef.current = button;
          }
          if (button.parentNode !== group) group.appendChild(button);
          const currentTab = tabRef.current || 'tasks';
          const classes = tabClassesRef.current;
          button.className = currentTab === 'review' ? classes.activeClass : classes.baseClass;
          button.setAttribute('aria-pressed', currentTab === 'review' ? 'true' : 'false');
          updateTop();
          syncUnderlyingInert(currentTab === 'review');
        };

        if (typeof MutationObserver === 'function') {
          observer = new MutationObserver(function onHostMutation() { scheduleEnsure(); });
          observer.observe(host, { childList: true, subtree: true });
        }
        ensure();
        const onResize = function onResize() { updateTop(); };
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
          window.addEventListener('resize', onResize);
        }
        let resizeObserver = null;
        if (typeof ResizeObserver === 'function') {
          resizeObserver = new ResizeObserver(onResize);
          resizeObserver.observe(host);
        }

        return function cleanupReviewTab() {
          disposed = true;
          if (retryTimer !== null) clearTimeout(retryTimer);
          if (enhanceTimer !== null) clearTimeout(enhanceTimer);
          if (observer) { try { observer.disconnect(); } catch (_) { /* ignore */ } }
          if (resizeObserver) { try { resizeObserver.disconnect(); } catch (_) { /* ignore */ } }
          if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
            window.removeEventListener('resize', onResize);
          }
          if (group) group.removeEventListener('click', onGroupClick, true);
          if (button) {
            button.removeEventListener('click', onReviewTabClick);
            if (button.parentNode) button.parentNode.removeChild(button);
          }
          if (headerButton) {
            headerButton.removeEventListener('click', onHeaderEntryClick);
            if (headerButton.parentNode) headerButton.parentNode.removeChild(headerButton);
          }
          const rowActions = host.querySelectorAll('[data-ar-row-action="1"]');
          for (let i = 0; i < rowActions.length; i += 1) {
            if (rowActions[i].parentNode) rowActions[i].parentNode.removeChild(rowActions[i]);
          }
          const rowHosts = host.querySelectorAll('[data-ar-row-host]');
          for (let i = 0; i < rowHosts.length; i += 1) rowHosts[i].removeAttribute('data-ar-row-host');
          const inertNodes = host.querySelectorAll('[data-ar-review-inert]');
          for (let i = 0; i < inertNodes.length; i += 1) {
            const previousDisplay = inertNodes[i].getAttribute('data-ar-review-display');
            if (previousDisplay !== null) {
              inertNodes[i].style.display = previousDisplay;
              inertNodes[i].removeAttribute('data-ar-review-display');
              inertNodes[i].removeAttribute('data-ar-review-hidden');
            }
            inertNodes[i].removeAttribute('data-ar-review-inert');
            inertNodes[i].removeAttribute('inert');
            inertNodes[i].removeAttribute('aria-hidden');
          }
          groupRef.current = null;
          tabButtonRef.current = null;
          headerButtonRef.current = null;
          updateOverlayTopRef.current = null;
        };
      }, []);

      React.useEffect(function syncReviewTabButton() {
        tabRef.current = tab;
        const button = tabButtonRef.current;
        const classes = tabClassesRef.current;
        const title = translate('page.title');
        if (button) {
          if (button.textContent !== title) button.textContent = title;
          if (classes) {
            button.setAttribute('aria-pressed', tab === 'review' ? 'true' : 'false');
            button.className = tab === 'review' ? classes.activeClass : classes.baseClass;
          }
        }
        const headerButton = headerButtonRef.current;
        if (headerButton) {
          const label = headerButton.querySelector('[data-ar-entry-label]');
          if (label && label.textContent !== title) label.textContent = title;
          const hint = translate('entry.headerHint');
          if (headerButton.title !== hint) headerButton.title = hint;
          if (headerButton.getAttribute('aria-label') !== hint) headerButton.setAttribute('aria-label', hint);
          const active = tab === 'review' ? 'true' : 'false';
          if (headerButton.getAttribute('data-active') !== active) headerButton.setAttribute('data-active', active);
          const display = tab === 'review' ? 'none' : '';
          if (headerButton.style.display !== display) headerButton.style.display = display;
        }
        const host = hostRef.current;
        if (host) {
          const actions = host.querySelectorAll('[data-ar-row-action="1"]');
          const rowLabel = translate('entry.rowAction');
          for (let i = 0; i < actions.length; i += 1) {
            const action = actions[i];
            if (action.textContent !== rowLabel) action.textContent = rowLabel;
            const project = action.getAttribute('data-ar-project') || '';
            const hint = translate('entry.rowActionHint', { project: project });
            if (action.title !== hint) action.title = hint;
            if (action.getAttribute('aria-label') !== hint) action.setAttribute('aria-label', hint);
            syncRowActionWidth(action.parentElement, action);
          }
        }
        syncUnderlyingInert(tab === 'review');
        const group = groupRef.current;
        if (!group || !classes) return;
        const originals = Array.prototype.slice.call(group.querySelectorAll('button[aria-pressed]:not([data-ar-review-tab])'));
        if (tab === 'review') {
          for (const original of originals) {
            if (original.getAttribute('aria-pressed') === 'true' || original.className === classes.activeClass) {
              if (!savedOriginalActiveRef.current) savedOriginalActiveRef.current = { el: original, className: original.className };
              original.className = classes.baseClass;
              original.setAttribute('aria-pressed', 'false');
            }
          }
        } else {
          const saved = savedOriginalActiveRef.current;
          if (saved && !originalTabClickRef.current && saved.el && saved.el.isConnected !== false) {
            saved.el.className = saved.className;
            saved.el.setAttribute('aria-pressed', 'true');
          }
          savedOriginalActiveRef.current = null;
          originalTabClickRef.current = false;
        }
      }, [tab, lang]);

      return h('div', { ref: hostRef, className: 'ar-sched-host', 'data-ar-tab': tab },
        h('div', { className: 'ar-sched-body' }, h(OriginalPage, scheduleProps)),
        tab === 'review' ? h('div', { className: 'ar-review-overlay', style: { top: String(overlayTop) + 'px' } },
          h(AutoReviewEntryBoundary, null, h(AutoReviewAutomationEntry, { embedded: true, focusRequest: focusRequest }))) : null);
    }

    function StatCard(props) {
      return h('div', { className: 'ar-stat' + (props.tone ? ' ar-stat-' + props.tone : '') },
        h('div', { className: 'ar-stat-label' }, props.label),
        h('div', { className: 'ar-stat-value' + (props.muted ? ' ar-stat-value-muted' : '') }, props.value),
        props.children ? props.children : null,
        props.sub ? h('div', { className: 'ar-stat-sub' }, props.sub) : null);
    }

    function Metrics(props) {
      const items = asArray(props.items);
      return h('div', { className: 'ar-metrics' }, items.map(function metricRow(item, index) {
        const row = asObject(item) || {};
        const tone = asString(row.tone);
        return h('div', { className: 'ar-metric', key: asString(row.label) + '-' + index },
          h('span', { className: 'ar-metric-value' + (tone === 'error' ? ' ar-error-text' : '') }, String(row.value === undefined ? 0 : row.value)),
          h('span', { className: 'ar-metric-label' }, asString(row.label)));
      }));
    }

    function LogTail(props) {
      const t = props.t;
      const job = asObject(props.job) || {};
      const logs = asArray(job.logs).filter(function keepString(line) { return typeof line === 'string'; });
      const tail = logs.slice(-LOG_TAIL_LINES);
      const emptyText = props.emptyText || t('job.logsEmpty');
      return h('div', { className: 'ar-log-wrap' },
        h('div', { className: 'ar-log-caption' },
          h('span', null, t('section.logs')),
          logs.length > LOG_TAIL_LINES ? h('span', null, t('job.logsMore', { count: tail.length, total: logs.length })) : null),
        h('pre', { className: 'ar-log', tabIndex: 0, 'aria-label': t('section.logs') }, tail.length > 0 ? tail.join('\n') : emptyText));
    }

    function jobKindLabel(kind, t) {
      if (kind === 'run' || kind === 'preview' || kind === 'baseline') return t('job.kind.' + kind);
      return t('job.kind.unknown');
    }

    function JobRunningPanel(props) {
      const t = props.t;
      const job = asObject(props.job) || {};
      const startedMs = parseTime(job.startedAt);
      const elapsed = startedMs === null ? '—' : formatDuration(Math.max(0, (props.now - startedMs) / 1000));
      return h('section', { className: 'ar-section' },
        h('div', { className: 'ar-section-head' },
          h('h2', { className: 'ar-section-title' }, t('section.job')),
          h('span', { className: 'ar-badge ar-badge-business' }, jobKindLabel(job.kind, t)),
          h('span', { className: 'ar-section-count' }, t('job.elapsed', { duration: elapsed })),
          startedMs !== null ? h('span', { className: 'ar-section-count' }, t('job.startedAt', { time: formatDateTime(job.startedAt) })) : null),
        h(LogTail, { job: job, t: t, emptyText: t('job.waiting') }));
    }

    function JobFailedPanel(props) {
      const t = props.t;
      const job = asObject(props.job) || {};
      const message = errorText(job.error) || (job.result ? errorText(asObject(job.result) && job.result.error) : '') || t('error.unknown');
      return h('section', { className: 'ar-section ar-section-failed' },
        h('div', { className: 'ar-section-head' },
          h('h2', { className: 'ar-section-title' }, t('section.job')),
          h('span', { className: 'ar-badge ar-badge-error' }, jobKindLabel(job.kind, t)),
          h('span', { className: 'ar-badge ar-badge-error' }, t('status.failed')),
          job.finishedAt ? h('span', { className: 'ar-section-count' }, t('job.finishedAt', { time: formatDateTime(job.finishedAt) })) : null),
        h('div', { className: 'ar-banner ar-banner-error', role: 'alert' },
          h('div', { className: 'ar-banner-title' }, t('job.failed')),
          h('p', { className: 'ar-banner-text' }, message)),
        h(LogTail, { job: job, t: t, emptyText: t('job.logsEmpty') }));
    }

    function renderLinkItem(item, index, kind, t) {
      const obj = asObject(item) || {};
      const project = asString(obj.project || obj.pathWithNamespace);
      const branch = asString(obj.branch);
      const source = asString(obj.sourceBranch);
      const target = asString(obj.targetBranch);
      const title = asString(obj.title);
      const url = safeUrl(obj.web_url || obj.webUrl);
      const iid = obj.iid !== undefined && obj.iid !== null ? obj.iid : '?';
      const fallback = kind === 'issue' ? t('link.issueFallback', { iid: iid }) : t('link.mrFallback', { iid: iid });
      const scopeParts = [];
      if (project) scopeParts.push(project);
      if (branch) scopeParts.push(branch);
      const flow = source || target ? (source && target && source !== target ? source + ' → ' + target : (source || target)) : '';
      const label = title || fallback;
      return h('li', { key: kind + '-' + index },
        scopeParts.length > 0 ? h('span', { className: 'ar-run-scope' }, scopeParts.join(' · ')) : null,
        url !== ''
          ? h('a', { className: 'ar-link', href: url, target: '_blank', rel: 'noopener noreferrer', title: t('link.newTab') }, label)
          : h('span', { className: 'ar-run-fallback' }, label),
        flow !== '' ? h('span', { className: 'ar-run-flow' }, flow) : null);
    }

    function LinkList(props) {
      const t = props.t;
      const items = asArray(props.items);
      if (items.length === 0) return null;
      const kind = props.kind === 'issue' ? 'issue' : 'mr';
      return h('div', { className: 'ar-result-group' },
        h('div', { className: 'ar-result-title' }, props.title),
        h('ul', { className: 'ar-run-list' }, items.map(function linkRow(item, index) {
          return renderLinkItem(item, index, kind, t);
        })));
    }

    function ErrorList(props) {
      const t = props.t;
      const items = asArray(props.items);
      if (items.length === 0) return null;
      return h('div', { className: 'ar-result-group' },
        h('div', { className: 'ar-result-title' }, props.title),
        h('ul', { className: 'ar-run-list' }, items.map(function errorRow(item, index) {
          const text = errorDetailText(item);
          return h('li', { key: 'error-' + index, className: 'ar-run-error' }, text || t('error.unknown'));
        })));
    }

    function PlannedPreview(props) {
      const t = props.t;
      const planned = asArray(props.planned);
      if (planned.length === 0) {
        return h('div', { className: 'ar-result-group' },
          h('div', { className: 'ar-result-title' }, t('job.result.previewTitle')),
          h('div', { className: 'ar-hint' }, t('job.result.previewEmpty')));
      }
      const totalBranches = planned.reduce(function countBranches(sum, entry) {
        const obj = asObject(entry);
        return sum + (obj ? asArray(obj.branches).length : 0);
      }, 0);
      return h('div', { className: 'ar-result-group' },
        h('div', { className: 'ar-result-title' }, t('job.result.previewTitle') + ' · ' + t('job.result.previewSummary', { projects: planned.length, branches: totalBranches })),
        h('div', { className: 'ar-plan' }, planned.map(function projectPlan(entry, index) {
          const obj = asObject(entry) || {};
          const name = asString(obj.pathWithNamespace || obj.project) || ('#' + String(index));
          const branches = asArray(obj.branches);
          return h('div', { className: 'ar-plan-project', key: name + '-' + index },
            h('div', { className: 'ar-plan-project-name' }, name),
            branches.length === 0
              ? h('div', { className: 'ar-hint' }, t('job.result.previewEmpty'))
              : branches.map(function branchPlan(branchEntry, branchIndex) {
                  const branch = asObject(branchEntry) || {};
                  const commits = asArray(branch.commits);
                  const shown = commits.slice(0, PREVIEW_COMMITS_PER_BRANCH);
                  const more = commits.length - shown.length;
                  return h('div', { className: 'ar-plan-branch', key: asString(branch.branch) + '-' + branchIndex },
                    h('div', { className: 'ar-plan-branch-head' },
                      h('code', { className: 'ar-code' }, asString(branch.branch) || '—'),
                      h('span', { className: 'ar-section-count' }, t('projects.commits', { count: commits.length }))),
                    commits.length === 0 ? null : h('ul', { className: 'ar-plan-commits' },
                      shown.map(function commitRow(commitEntry, commitIndex) {
                        const commit = asObject(commitEntry) || {};
                        const sha = asString(commit.shortSha || commit.sha).slice(0, 8);
                        return h('li', { key: sha + '-' + commitIndex },
                          h('span', { className: 'ar-commit-sha' }, sha || '—'),
                          h('span', { className: 'ar-commit-subject' }, asString(commit.subject)));
                      }),
                      more > 0 ? h('li', { key: 'more' }, h('span', { className: 'ar-hint' }, t('job.result.commitMore', { count: more }))) : null));
                }));
        })));
    }

    function BaselineResult(props) {
      const t = props.t;
      const baseline = asObject(props.baseline) || {};
      const projects = asNumber(baseline.projects, 0);
      const branches = typeof baseline.branches === 'number' && Number.isFinite(baseline.branches) ? baseline.branches : null;
      const summary = branches === null
        ? t('job.result.baselineSummaryProjects', { projects: projects })
        : t('job.result.baselineSummary', { projects: projects, branches: branches });
      return h('div', { className: 'ar-result-group' },
        h('div', { className: 'ar-result-title' }, t('job.result.baselineTitle')),
        h('div', { className: 'ar-result-summary' }, summary));
    }

    function JobResultPanel(props) {
      const t = props.t;
      const job = asObject(props.job) || {};
      const result = asObject(job.result);
      if (result === undefined) return null;
      const kindRaw = asString(result.kind || job.kind, 'run');
      const mrs = asArray(result.mrs);
      const issues = asArray(result.issues);
      let errors = asArray(result.errors);
      const planned = Array.isArray(result.planned) ? result.planned : null;
      const baseline = asObject(result.baseline);
      if (errors.length === 0 && baseline !== undefined) {
        const baselineErrors = asArray(baseline.errors);
        if (baselineErrors.length > 0) errors = baselineErrors;
      }
      const finishedAt = result.finishedAt || job.finishedAt || null;
      const mrCount = asNumber(result.mrCount, mrs.length);
      const issueCount = asNumber(result.issueCount, issues.length);
      const pending = asNumber(result.pendingMrs, 0);
      const stats = [
        { label: t('stats.projects'), value: asNumber(result.projects, 0) },
        { label: t('stats.branches'), value: asNumber(result.reviewedBranches, 0) },
        { label: t('stats.mrs'), value: mrCount },
        { label: t('stats.issues'), value: issueCount },
        { label: t('stats.errors'), value: errors.length, tone: errors.length > 0 ? 'error' : '' },
      ];
      if (pending > 0) stats.push({ label: t('stats.pending'), value: pending });
      const okProjects = asNumber(result.okProjects, -1);
      const partialProjects = asNumber(result.partialProjects, -1);
      const failedProjects = asNumber(result.failedProjects, -1);
      const hasBreakdown = okProjects >= 0 || partialProjects >= 0 || failedProjects >= 0;
      const breakdown = hasBreakdown
        ? t('job.result.projectsBreakdown', { ok: Math.max(0, okProjects), partial: Math.max(0, partialProjects), failed: Math.max(0, failedProjects) })
        : '';
      const hasNoEntries = planned === null && baseline === undefined && mrs.length === 0 && issues.length === 0 && errors.length === 0 && pending === 0 && result.ok !== false;
      return h('section', { className: 'ar-section' },
        h('div', { className: 'ar-section-head' },
          h('h2', { className: 'ar-section-title' }, t('section.jobResult')),
          h('span', { className: 'ar-badge' }, jobKindLabel(kindRaw, t)),
          result.runId ? h('span', { className: 'ar-section-count ar-mono' }, asString(result.runId)) : null,
          finishedAt ? h('span', { className: 'ar-section-count' }, t('job.finishedAt', { time: formatDateTime(finishedAt) })) : null),
        h(Metrics, { items: stats }),
        breakdown !== '' ? h('div', { className: 'ar-hint' }, breakdown) : null,
        planned !== null ? h(PlannedPreview, { planned: planned, t: t }) : null,
        baseline !== undefined ? h(BaselineResult, { baseline: baseline, t: t }) : null,
        result.ok === false && errors.length === 0 ? h('div', { className: 'ar-hint ar-error-text' }, t('job.result.notOk')) : null,
        hasNoEntries ? h('div', { className: 'ar-hint' }, t('job.result.noEntries')) : null,
        h(LinkList, { title: t('job.result.mrs'), items: mrs, kind: 'mr', t: t }),
        h(LinkList, { title: t('job.result.issues'), items: issues, kind: 'issue', t: t }),
        h(ErrorList, { title: t('job.result.errors'), items: errors, t: t }),
        asString(result.logFile) !== '' ? h('div', { className: 'ar-result-meta' },
          h('span', { className: 'ar-meta-label' }, t('job.result.logFile')),
          h('code', { className: 'ar-code' }, asString(result.logFile))) : null);
    }

    function PendingMrsSection(props) {
      const t = props.t;
      const pendingMrs = asArray(props.pendingMrs);
      if (pendingMrs.length === 0) return null;
      return h('section', { className: 'ar-section ar-section-warn' },
        h('div', { className: 'ar-section-head' },
          h('h2', { className: 'ar-section-title' }, t('section.pending')),
          h('span', { className: 'ar-badge ar-badge-warn' }, String(pendingMrs.length))),
        h('p', { className: 'ar-hint' }, t('pending.hint')),
        h('div', { className: 'ar-list' }, pendingMrs.map(function pendingRow(item, index) {
          const pending = asObject(item) || {};
          const name = asString(pending.pathWithNamespace || pending.project) || ('#' + String(index));
          const source = asString(pending.sourceBranch) || '—';
          const target = asString(pending.targetBranch) || '—';
          return h('div', { className: 'ar-row', key: name + '-' + index },
            h('div', { className: 'ar-row-main' }, h('span', { className: 'ar-row-title' }, name)),
            h('div', { className: 'ar-row-meta' },
              h('span', { className: 'ar-meta-item' }, t('pending.source') + ' ', h('code', { className: 'ar-code' }, source)),
              h('span', { className: 'ar-meta-item' }, t('pending.target') + ' ', h('code', { className: 'ar-code' }, target)),
              pending.createdAt ? h('span', { className: 'ar-meta-item' }, t('pending.createdAt', { time: formatDateTime(pending.createdAt) })) : null));
        })));
    }

    function ProjectsSection(props) {
      const t = props.t;
      const list = asArray(props.projects);
      const baseUrl = asString(props.baseUrl);
      return h('section', { className: 'ar-section' },
        h('div', { className: 'ar-section-head' },
          h('h2', { className: 'ar-section-title' }, t('section.projects')),
          h('span', { className: 'ar-section-count' }, t('section.projectsCount', { count: list.length }))),
        list.length === 0
          ? (props.unavailable
              ? h('div', { className: 'ar-empty' }, h('div', { className: 'ar-empty-title' }, t('state.unavailable')))
              : h('div', { className: 'ar-empty' },
                  h('div', { className: 'ar-empty-title' }, t('projects.empty')),
                  h('p', { className: 'ar-hint' }, t('projects.emptyHint'))))
          : h('div', { className: 'ar-list' }, list.map(function projectRow(projectEntry, index) {
              const project = asObject(projectEntry) || {};
              const name = asString(project.title) || asString(project.pathWithNamespace) || asString(project.path) || ('#' + String(project.id !== undefined ? project.id : index));
              const url = buildProjectUrl(baseUrl, project.pathWithNamespace);
              const eligible = project.eligible !== false;
              const inScope = project.inScope === true;
              const reviewEnabled = project.reviewEnabled !== false;
              const workspaceId = asString(project.workspaceId || project.id);
              const lastError = project.lastError;
              const scannedAt = asString(project.lastScannedAt);
              const scanned = scannedAt ? t('projects.lastScanned') + ' ' + formatDateTime(scannedAt) : t('projects.neverScanned');
              const skipped = !eligible;
              const skipDetail = asString(project.skipDetail);
              const skipReasonText = skipped ? projectSkipReasonText(project, list, t) : '';
              const taskActive = project.taskStatus === 'active';
              const unscanned = !skipped && !scannedAt && !inScope;
              const taskLabel = !project.taskId
                ? t('projects.taskMissing')
                : taskActive
                  ? t('projects.taskActive')
                  : project.taskStatus === 'ended'
                    ? t('projects.taskEnded')
                    : t('projects.taskPaused');
              const metaItems = [];
              if (asString(project.path) !== '') {
                metaItems.push(h('span', { className: 'ar-meta-item' }, t('projects.path') + ' ', h('code', { className: 'ar-code' }, asString(project.path))));
              }
              if (skipped) {
                if (skipDetail !== '') metaItems.push(h('span', { className: 'ar-meta-item ar-meta-detail' }, skipDetail));
              } else {
                if (asString(project.defaultBranch) !== '' || !unscanned) {
                  metaItems.push(h('span', { className: 'ar-meta-item' }, t('projects.defaultBranch') + ' ', h('code', { className: 'ar-code' }, asString(project.defaultBranch) || '—')));
                }
                if (!unscanned) {
                  metaItems.push(h('span', { className: 'ar-meta-item' }, t('projects.branches', { count: asNumber(project.branchCount, 0) })));
                  metaItems.push(h('span', { className: 'ar-meta-item' }, t('projects.reviewed', { count: asNumber(project.reviewedCommits, 0) })));
                }
                metaItems.push(h('span', { className: 'ar-meta-item' }, scanned));
              }
              return h('div', { className: 'ar-row', key: asString(project.id) + '-' + name + '-' + index },
                h('div', { className: 'ar-row-main' },
                  url !== ''
                    ? h('a', { className: 'ar-row-title ar-link', href: url, target: '_blank', rel: 'noopener noreferrer', title: t('link.newTab') }, name)
                    : h('span', { className: 'ar-row-title' }, name),
                  skipped
                    ? h('span', { className: 'ar-badge ar-badge-warn', title: skipDetail || skipReasonText }, skipReasonText)
                    : h('span', { className: 'ar-badge' + (inScope ? ' ar-badge-success' : '') }, unscanned ? t('entry.unscanned') : (inScope ? t('projects.inScope') : t('projects.outScope'))),
                  !skipped && !reviewEnabled ? h('span', { className: 'ar-badge ar-badge-warn', title: t('entry.reviewDisabledHint') }, t('projects.disabled')) : null,
                  !skipped
                    ? h('span', { className: 'ar-badge' + (taskActive ? ' ar-badge-success' : '') }, t('projects.task') + ': ' + taskLabel)
                    : null,
                  !skipped && typeof props.onToggleProject === 'function'
                    ? h('button', {
                        type: 'button', role: 'switch', className: 'ar-switch',
                        'aria-checked': reviewEnabled ? 'true' : 'false',
                        'aria-label': t('projects.reviewSwitch') + ' · ' + name,
                        title: reviewEnabled ? t('projects.reviewSwitchHint') : t('entry.reviewDisabledHint'),
                        disabled: props.busy === true,
                        onClick: function toggleRow() { props.onToggleProject(project, !reviewEnabled); },
                      },
                        h('span', { className: 'ar-switch-label' }, t('projects.reviewSwitch')),
                        h('span', { className: 'ar-switch-track', 'aria-hidden': 'true' }, h('span', { className: 'ar-switch-thumb' })))
                    : null),
                h('div', { className: 'ar-row-meta' }, metaItems),
                lastError ? h('div', { className: 'ar-row-error' },
                  h('span', null, t('projects.error') + ': '),
                  h('span', null, errorText(lastError))) : null);
            })));
    }

    function RecentSection(props) {
      const t = props.t;
      const limit = asNumber(props.limit, 5);
      const list = asArray(props.recent).slice(0, limit > 0 ? limit : 5);
      return h('section', { className: 'ar-section' },
        h('div', { className: 'ar-section-head' },
          h('h2', { className: 'ar-section-title' }, t('section.recent')),
          list.length > 0 ? h('span', { className: 'ar-section-count' }, t('section.recentCount', { count: list.length })) : null),
        list.length === 0
          ? (props.unavailable
              ? h('div', { className: 'ar-empty' }, h('div', { className: 'ar-empty-title' }, t('state.unavailable')))
              : h('div', { className: 'ar-empty' },
                  h('div', { className: 'ar-empty-title' }, t('recent.empty')),
                  h('p', { className: 'ar-hint' }, t('recent.emptyHint'))))
          : h('div', { className: 'ar-list' }, list.map(function recentRow(runEntry, index) {
              const run = asObject(runEntry) || {};
              const mrs = asArray(run.mrsList);
              const issues = asArray(run.issuesList);
              const errors = asArray(run.errorList);
              const mrCount = asNumber(run.mrs, mrs.length);
              const issueCount = asNumber(run.issues, issues.length);
              const errorCount = asNumber(run.errors, errors.length);
              const runId = asString(run.runId) || ('run-' + String(index));
              const started = run.startedAt || run.finishedAt;
              const duration = run.startedAt && run.finishedAt ? durationBetween(run.startedAt, run.finishedAt) : '';
              return h('div', { className: 'ar-run', key: runId + '-' + index },
                h('div', { className: 'ar-run-head' },
                  h('span', { className: 'ar-run-id' }, runId),
                  run.dryRun ? h('span', { className: 'ar-badge' }, t('recent.dryRun')) : null,
                  started ? h('span', { className: 'ar-run-time' }, formatDateTime(started)) : null,
                  duration !== '' ? h('span', { className: 'ar-run-time' }, t('recent.duration', { duration: duration })) : null),
                h('div', { className: 'ar-run-stats' },
                  h('span', null, t('recent.projects', { count: asNumber(run.projects, 0) })),
                  h('span', null, t('recent.reviewedBranches', { count: asNumber(run.reviewedBranches, 0) })),
                  h('span', null, t('recent.mrs', { count: mrCount })),
                  h('span', null, t('recent.issues', { count: issueCount })),
                  h('span', { className: errorCount > 0 ? 'ar-error-text' : '' }, t('recent.errors', { count: errorCount }))),
                h(LinkList, { title: t('recent.mrList'), items: mrs, kind: 'mr', t: t }),
                h(LinkList, { title: t('recent.issueList'), items: issues, kind: 'issue', t: t }),
                h(ErrorList, { title: t('recent.errorList'), items: errors, t: t }));
            })));
    }

    function DashboardView(props) {
      const t = useT();
      const tab = props && props.tab ? props.tab : 'dashboard';
      const setTab = props && typeof props.setTab === 'function' ? props.setTab : function noopTab() {};
      const [snapshot, setSnapshot] = React.useState(function initialSnapshot() { return dashboardStatusCache; });
      const [loading, setLoading] = React.useState(function initialLoading() { return dashboardStatusCache === null; });
      const [loadError, setLoadError] = React.useState(null);
      const [refreshing, setRefreshing] = React.useState(false);
      const [pollEpoch, setPollEpoch] = React.useState(0);
      const [actionBusy, setActionBusy] = React.useState(false);
      const [actionKind, setActionKind] = React.useState(null);
      const [actionError, setActionError] = React.useState(null);
      const [notice, setNotice] = React.useState('');
      const [confirmKind, setConfirmKind] = React.useState(null);
      const [now, setNow] = React.useState(Date.now());
      const aliveRef = React.useRef(true);
      const inflightRef = React.useRef(false);
      const pendingRefreshRef = React.useRef(false);
      const actionAbortRef = React.useRef(null);
      const confirmButtonRef = React.useRef(null);
      const baselineButtonRef = React.useRef(null);
      const runButtonRef = React.useRef(null);

      React.useEffect(function trackAlive() {
        aliveRef.current = true;
        return function cleanupAlive() {
          aliveRef.current = false;
          inflightRef.current = false;
          if (actionAbortRef.current) {
            try { actionAbortRef.current.abort(); } catch (_) { /* ignore */ }
            actionAbortRef.current = null;
          }
        };
      }, []);

      React.useEffect(function pollStatus() {
        if (tab !== 'dashboard') return undefined;
        let disposed = false;
        let timer = null;
        let controller = null;
        let first = true;

        async function tick() {
          if (disposed) return;
          controller = typeof AbortController === 'function' ? new AbortController() : null;
          const result = await requestJson(ROUTE + 'status', { signal: controller ? controller.signal : undefined });
          if (disposed) return;
          if (result.ok) {
            const nextSnapshot = asObject(result.value) || null;
            if (nextSnapshot !== null) dashboardStatusCache = nextSnapshot;
            setSnapshot(nextSnapshot);
            setLoadError(null);
          } else if (!(result.error && result.error.code === 'aborted')) {
            setLoadError(result.error || { code: 'internal', message: 'HTTP ' + String(result.status) });
          }
          if (first) {
            first = false;
            setLoading(false);
            if (pendingRefreshRef.current) {
              pendingRefreshRef.current = false;
              setRefreshing(false);
            }
          }
          if (!disposed) {
            const data = result.ok ? asObject(result.value) : null;
            const nextJob = data && asObject(data.job) ? asObject(data.job) : null;
            const delay = nextJob && nextJob.status === 'running' ? POLL_RUNNING_MS : POLL_IDLE_MS;
            timer = setTimeout(tick, delay);
          }
        }

        tick();
        return function stopPolling() {
          disposed = true;
          if (timer) clearTimeout(timer);
          if (controller) { try { controller.abort(); } catch (_) { /* ignore */ } }
        };
      }, [pollEpoch, tab]);

      const currentJob = snapshot && asObject(snapshot.job) ? asObject(snapshot.job) : null;
      const currentStatus = currentJob ? currentJob.status : 'idle';
      const currentStartedAt = currentJob ? currentJob.startedAt : null;
      React.useEffect(function runClock() {
        if (currentStatus !== 'running') return undefined;
        setNow(Date.now());
        const timer = setInterval(function tickClock() { setNow(Date.now()); }, 1000);
        return function stopClock() { clearInterval(timer); };
      }, [currentStatus, currentStartedAt]);

      React.useEffect(function clearFinishedNotice() {
        if (currentStatus === 'success' || currentStatus === 'failed') setNotice('');
      }, [currentStatus]);

      React.useEffect(function focusActionConfirm() {
        if (confirmKind === null) return;
        const target = confirmButtonRef.current;
        if (target && typeof target.focus === 'function') {
          try { target.focus(); } catch (_) { /* ignore */ }
        }
      }, [confirmKind]);

      const jobRunning = currentStatus === 'running';
      const busy = jobRunning || refreshing || actionBusy;
      const confirmBaseline = confirmKind === 'baseline';
      const confirmRun = confirmKind === 'run';

      const cancelConfirm = function cancelConfirm() {
        const kind = confirmKind;
        setConfirmKind(null);
        const target = kind === 'run' ? runButtonRef.current : baselineButtonRef.current;
        if (target && typeof target.focus === 'function') {
          try { target.focus(); } catch (_) { /* ignore */ }
        }
      };

      const onRefresh = function onRefresh() {
        if (busy || pendingRefreshRef.current) return;
        setActionError(null);
        setNotice('');
        setConfirmKind(null);
        setRefreshing(true);
        pendingRefreshRef.current = true;
        setPollEpoch(function (n) { return n + 1; });
      };

      const runAction = function runAction(kind) {
        if (busy || inflightRef.current) return;
        let path = ROUTE + 'run';
        let body = {};
        if (kind === 'preview') {
          body = { dryRun: true };
        } else if (kind === 'baseline') {
          path = ROUTE + 'baseline';
          body = {};
        }
        inflightRef.current = true;
        setActionError(null);
        setNotice('');
        setConfirmKind(null);
        setActionBusy(true);
        setActionKind(kind);
        if (actionAbortRef.current) {
          try { actionAbortRef.current.abort(); } catch (_) { /* ignore */ }
        }
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        actionAbortRef.current = controller;
        requestJson(path, { method: 'POST', body: body, signal: controller ? controller.signal : undefined }).then(function done(result) {
          if (!aliveRef.current) return;
          if (result.ok) {
            const nextJob = result.value && asObject(result.value.job) ? result.value.job : null;
            if (nextJob) {
              setSnapshot(function mergeJob(prev) {
                if (!prev || asObject(prev) === undefined) return prev;
                const merged = Object.assign({}, prev, { job: nextJob });
                dashboardStatusCache = merged;
                return merged;
              });
            }
            setNotice(translate('notice.' + kind));
            setPollEpoch(function (n) { return n + 1; });
          } else {
            setActionError({ status: result.status, error: result.error });
            if (result.status === 409 || (result.error && result.error.code === 'busy')) {
              setPollEpoch(function (n) { return n + 1; });
            }
          }
        }).finally(function finish() {
          if (actionAbortRef.current === controller) actionAbortRef.current = null;
          inflightRef.current = false;
          if (aliveRef.current) {
            setActionBusy(false);
            setActionKind(null);
          }
        });
      };

      const toggleProjectReview = function toggleProjectReview(projectEntry, nextEnabled) {
        const project = asObject(projectEntry) || {};
        const workspaceId = asString(project.workspaceId || project.id);
        if (!workspaceId || busy || inflightRef.current) return;
        const name = asString(project.title) || workspaceId;
        inflightRef.current = true;
        setActionError(null);
        setNotice('');
        setConfirmKind(null);
        setActionBusy(true);
        setActionKind('toggle');
        if (actionAbortRef.current) {
          try { actionAbortRef.current.abort(); } catch (_) { /* ignore */ }
        }
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        actionAbortRef.current = controller;
        requestJson(ROUTE + 'project', { method: 'POST', body: { workspaceId: workspaceId, enabled: nextEnabled === true }, signal: controller ? controller.signal : undefined }).then(function done(result) {
          if (!aliveRef.current) return;
          if (result.ok) {
            const value = asObject(result.value) || {};
            const nextProject = asObject(value.project) || {};
            const reviewEnabled = nextProject.reviewEnabled !== false;
            setSnapshot(function mergeProject(prev) {
              if (!prev || asObject(prev) === undefined) return prev;
              const merged = Object.assign({}, prev);
              if (asObject(value.scheduler) !== undefined) merged.scheduler = value.scheduler;
              merged.projects = asArray(prev.projects).map(function updateProject(entry) {
                const item = asObject(entry);
                if (!item || asString(item.workspaceId || item.id) !== workspaceId) return entry;
                return Object.assign({}, item, { reviewEnabled: reviewEnabled });
              });
              dashboardStatusCache = merged;
              return merged;
            });
            setNotice(translate(reviewEnabled ? 'notice.projectEnabled' : 'notice.projectDisabled', { project: name }));
            setPollEpoch(function (n) { return n + 1; });
          } else {
            setActionError({ status: result.status, error: result.error });
            if (result.status === 409 || (result.error && result.error.code === 'busy')) {
              setPollEpoch(function (n) { return n + 1; });
            }
          }
        }).finally(function finish() {
          if (actionAbortRef.current === controller) actionAbortRef.current = null;
          inflightRef.current = false;
          if (aliveRef.current) {
            setActionBusy(false);
            setActionKind(null);
          }
        });
      };

      if (loading && !snapshot) {
        return h('div', { className: 'ar-page' },
          h('div', { className: 'ar-inner' },
            h(PageTabs, { tab: tab, setTab: setTab, t: t, idPrefix: 'ar-dashboard' }),
            h('header', { className: 'ar-header' },
              h('h1', { className: 'ar-title' }, t('page.title'))),
            h('div', { className: 'ar-state' },
              h('div', { className: 'ar-spinner', 'aria-hidden': 'true' }),
              h('span', null, t('loading')))));
      }

      if (!snapshot) {
        return h('div', { className: 'ar-page' },
          h('div', { className: 'ar-inner' },
            h(PageTabs, { tab: tab, setTab: setTab, t: t, idPrefix: 'ar-dashboard' }),
            h('header', { className: 'ar-header' },
              h('h1', { className: 'ar-title' }, t('page.title'))),
            h('div', { className: 'ar-banner ar-banner-error', role: 'alert' },
              h('div', { className: 'ar-banner-title' }, t('loadFailed')),
              h('p', { className: 'ar-banner-text' }, errorText(loadError) || t('error.unknown')),
              h('div', { className: 'ar-banner-actions' },
                h('button', { type: 'button', className: 'ar-btn', onClick: onRefresh, disabled: refreshing }, refreshing ? t('loading') : t('retry'))))));
      }

      const snap = asObject(snapshot) || {};
      const plugin = asObject(snap.plugin) || {};
      const config = asObject(snap.config) || {};
      const state = asObject(snap.state) || {};
      const scheduler = asObject(snap.scheduler) || {};
      const gitlab = asObject(config.gitlab) || {};
      const projects = sortProjects(asArray(snap.projects));
      const pendingMrs = asArray(snap.pendingMrs);
      const recent = asArray(snap.recent);
      const recentLimit = asNumber(snap.recentLimit, 5);
      const version = asString(plugin.version);
      const baseUrl = asString(gitlab.baseUrl);
      const configPath = asString(config.configPath);
      const configExists = config.configExists !== false;
      const configError = snap.configError;
      const hasConfigError = configError !== null && configError !== undefined && configError !== false && configError !== '';
      const stateError = snap.stateError;
      const hasStateError = stateError !== null && stateError !== undefined && stateError !== false && stateError !== '';
      const authorScope = asString(gitlab.authorScope) === 'self' ? 'self' : 'all';
      const job = asObject(snap.job) || {};
      const jobStatus = ['idle', 'running', 'success', 'failed'].indexOf(job.status) >= 0 ? job.status : 'idle';
      const jobResultObj = asObject(job.result);
      const resultFailed = jobStatus === 'success' && jobResultObj !== undefined && jobResultObj.ok === false;
      const effectiveStatus = resultFailed ? 'failed' : jobStatus;
      const statusText = jobStatus === 'success' && resultFailed ? t('status.completedWithFailures') : t('status.' + effectiveStatus);

      const eligibleProjects = projects.filter(function countEligible(entry) {
        const project = asObject(entry);
        return project === undefined || project.eligible !== false;
      });
      const eligibleCount = eligibleProjects.length;
      const totalProjects = projects.length > 0 ? projects.length : asNumber(state.totalProjects, 0);
      const skippedCount = Math.max(0, totalProjects - eligibleCount);
      const pendingCount = pendingMrs.length > 0 ? pendingMrs.length : asNumber(state.pendingMrs, 0);
      const latestFromRecent = recent.length > 0 ? asObject(recent[0]) : undefined;
      const lastRunSummary = asObject(state.lastRunSummary);
      const hasRunHistory = recent.length > 0 || lastRunSummary !== undefined;
      const latest = latestFromRecent || lastRunSummary;
      const latestStats = latest ? {
        runId: asString(latest.runId),
        reviewedBranches: asNumber(latest.reviewedBranches, 0),
        mrs: asNumber(latest.mrs, asArray(latest.mrsList).length),
        issues: asNumber(latest.issues, asArray(latest.issuesList).length),
        errors: asNumber(latest.errors, asArray(latest.errorList).length),
      } : null;
      const lastRunAt = hasRunHistory ? (state.lastRunAt || (latest && (latest.finishedAt || latest.startedAt)) || null) : null;
      const lastRunValue = hasStateError
        ? t('state.unavailable')
        : (hasRunHistory
          ? (lastRunAt ? formatDateTime(lastRunAt) : t('stats.lastRunNever'))
          : (state.lastBaselineAt ? t('stats.lastRunBaselineOnly') : t('stats.lastRunNever')));
      const lastRunSub = hasStateError
        ? ''
        : (latestStats
            ? t('entry.lastRunSummary', {
                branches: latestStats.reviewedBranches,
                mrs: latestStats.mrs,
                issues: latestStats.issues,
                errors: latestStats.errors,
              })
            : (state.lastBaselineAt ? t('stats.lastBaseline', { time: formatDateTime(state.lastBaselineAt) }) : ''));

      const schedulerAvailable = scheduler.available !== false;
      const schedulerEnabled = schedulerAvailable && scheduler.enabled !== false;
      const scheduleTimeZone = asString(scheduler.timeZone);
      let scheduleText = t('meta.scheduleUnavailable');
      if (!schedulerAvailable) {
        scheduleText = t('config.schedulerUnavailable');
      } else if (!schedulerEnabled) {
        scheduleText = t('meta.scheduleDisabled');
      } else if (scheduler.nextRunAt) {
        const formattedNext = formatDateTime(scheduler.nextRunAt, scheduleTimeZone || undefined);
        scheduleText = formattedNext + (scheduleTimeZone ? ' (' + scheduleTimeZone + ')' : '');
      }
      const scheduleSubParts = [];
      if (asString(scheduler.cron) !== '') scheduleSubParts.push(t('meta.cron', { cron: asString(scheduler.cron) }));
      if (asArray(scheduler.tasks).length > 0) scheduleSubParts.push(t('config.schedulerTasks', { count: asArray(scheduler.tasks).length }));
      if (scheduler.lastTriggeredAt) scheduleSubParts.push(t('meta.lastTriggered', { time: formatDateTime(scheduler.lastTriggeredAt, scheduleTimeZone || undefined) }));
      const scheduleSub = scheduleSubParts.join(' · ');

      let actionErrorTextValue = '';
      if (actionError) {
        const err = asObject(actionError.error) || {};
        if (actionError.status === 409 || err.code === 'busy') {
          actionErrorTextValue = t('error.busy');
        } else if (err.code === 'network') {
          const message = asString(err.message);
          actionErrorTextValue = t('error.network') + (message ? ': ' + message : '');
        } else if (err.code === 'timeout') {
          actionErrorTextValue = t('error.timeout');
        } else {
          actionErrorTextValue = errorText(actionError.error) || t('error.generic');
        }
      }

      const startingPreview = actionBusy && actionKind === 'preview';
      const startingRun = actionBusy && actionKind === 'run';
      const startingBaseline = actionBusy && actionKind === 'baseline';

      const latestItems = latestStats ? [
        { label: t('stats.branches'), value: latestStats.reviewedBranches },
        { label: t('stats.mrs'), value: latestStats.mrs },
        { label: t('stats.issues'), value: latestStats.issues },
        { label: t('stats.errors'), value: latestStats.errors, tone: latestStats.errors > 0 ? 'error' : '' },
      ] : [];

      return h('div', { className: 'ar-page' },
        h('div', { className: 'ar-inner' },
          h(PageTabs, { tab: tab, setTab: setTab, t: t, idPrefix: 'ar-dashboard' }),
          h('header', { className: 'ar-header' },
            h('div', { className: 'ar-title-row' },
              h('h1', { className: 'ar-title' }, t('page.title')),
              h('span', { className: 'ar-status ar-status-' + effectiveStatus, role: 'status' },
                h('span', { className: 'ar-status-dot', 'aria-hidden': 'true' }),
                statusText),
              version !== '' ? h('span', { className: 'ar-version' }, 'v' + version) : null),
            h('p', { className: 'ar-subtitle' }, t('page.subtitle')),
            h('div', { className: 'ar-header-meta' },
              h('div', { className: 'ar-meta-row' },
                h('span', { className: 'ar-meta-label' }, t('meta.schedule')),
                h('span', { className: 'ar-meta-value' }, scheduleText,
                  scheduleSub !== '' ? h('span', { className: 'ar-meta-sub' }, scheduleSub) : null)),
              h('div', { className: 'ar-meta-row' },
                h('span', { className: 'ar-meta-label' }, t('meta.authorScope')),
                h('span', { className: 'ar-meta-value' }, authorScope === 'self' ? t('meta.authorScope.self') : t('meta.authorScope.all'))),
              h('div', { className: 'ar-meta-row' },
                h('span', { className: 'ar-meta-label' }, t('meta.config')),
                h('code', { className: 'ar-code ar-meta-value' }, configPath || '—'),
                !configExists ? h('span', { className: 'ar-badge ar-badge-warn' }, t('config.missing')) : null))),
          hasConfigError ? h('div', { className: 'ar-banner ar-banner-error', role: 'alert' },
            h('div', { className: 'ar-banner-title' }, t('error.config')),
            h('p', { className: 'ar-banner-text' }, errorText(configError) || t('error.unknown')))
            : (!configExists ? h('div', { className: 'ar-banner ar-banner-warn', role: 'status' },
                h('p', { className: 'ar-banner-text' }, t('configError.missing', { path: configPath || 'config.json' }))) : null),
          scheduler.lastError ? h('div', { className: 'ar-banner ar-banner-warn', role: 'status' },
            h('p', { className: 'ar-banner-text' }, t('scheduler.error', { message: errorText(scheduler.lastError) }))) : null,
          hasStateError ? h('div', { className: 'ar-banner ar-banner-error', role: 'alert' },
            h('p', { className: 'ar-banner-text' }, t('error.state', { message: errorText(stateError) }))) : null,
          loadError ? h('div', { className: 'ar-banner ar-banner-error', role: 'alert' },
            h('div', { className: 'ar-banner-title' }, t('refreshFailed')),
            h('p', { className: 'ar-banner-text' }, errorText(loadError) || t('error.unknown'))) : null,
          h('div', { className: 'ar-actions' },
            h('button', { type: 'button', className: 'ar-btn', onClick: onRefresh, disabled: busy, 'aria-busy': refreshing ? 'true' : undefined, title: t('action.refreshHint') }, t('refresh')),
            h('button', { type: 'button', className: 'ar-btn', onClick: function preview() { runAction('preview'); }, disabled: busy, 'aria-busy': startingPreview ? 'true' : undefined, title: t('action.previewHint') }, startingPreview ? t('action.starting') : t('action.preview')),
            h('button', { type: 'button', ref: runButtonRef, className: 'ar-btn ar-btn-primary', onClick: function askRun() {
              if (busy) return;
              setActionError(null);
              setNotice('');
              setConfirmKind(confirmRun ? null : 'run');
            }, disabled: busy, 'aria-busy': startingRun ? 'true' : undefined, 'aria-expanded': confirmRun ? 'true' : 'false', 'aria-controls': confirmRun ? 'ar-action-confirm' : undefined, title: t('action.runHint') }, startingRun ? t('action.starting') : t('action.run')),
            h('button', { type: 'button', ref: baselineButtonRef, className: 'ar-btn ar-btn-warn', onClick: function askBaseline() {
              if (busy) return;
              setActionError(null);
              setNotice('');
              setConfirmKind(confirmBaseline ? null : 'baseline');
            }, disabled: busy, 'aria-busy': startingBaseline ? 'true' : undefined, 'aria-expanded': confirmBaseline ? 'true' : 'false', 'aria-controls': confirmBaseline ? 'ar-action-confirm' : undefined, title: t('action.baselineHint') }, startingBaseline ? t('action.starting') : t('action.baseline'))),
          h('p', { className: 'ar-hint ar-actions-hint' }, t('entry.scopeHint')),
          confirmKind !== null ? h('div', {
            id: 'ar-action-confirm',
            className: 'ar-confirm',
            role: 'alertdialog',
            'aria-label': confirmRun ? t('action.run') : t('action.baseline'),
            onKeyDown: function onConfirmKeyDown(event) {
              if (event.key === 'Escape' || event.key === 'Esc') {
                event.preventDefault();
                event.stopPropagation();
                cancelConfirm();
              }
            },
          },
            h('div', { className: 'ar-confirm-text' }, confirmRun ? t('run.confirmText') : t('baseline.confirmText')),
            h('div', { className: 'ar-confirm-actions' },
              h('button', { type: 'button', className: 'ar-btn', onClick: cancelConfirm, disabled: actionBusy }, t('action.cancel')),
              h('button', { type: 'button', ref: confirmButtonRef, className: 'ar-btn ' + (confirmRun ? 'ar-btn-primary' : 'ar-btn-warn'), onClick: function confirmAction() { runAction(confirmRun ? 'run' : 'baseline'); }, disabled: busy, 'aria-busy': (confirmRun ? startingRun : startingBaseline) ? 'true' : undefined }, (confirmRun ? startingRun : startingBaseline) ? t('action.starting') : (confirmRun ? t('action.runConfirm') : t('action.baselineConfirm'))))) : null,
          actionError ? h('div', { className: 'ar-banner ar-banner-error', role: 'alert' },
            h('p', { className: 'ar-banner-text' }, actionErrorTextValue || t('error.generic'))) : null,
          notice !== '' ? h('div', { className: 'ar-banner ar-banner-success', role: 'status' },
            h('p', { className: 'ar-banner-text' }, notice)) : null,
          h('section', { className: 'ar-stats', 'aria-label': t('section.summary') },
            h(StatCard, { label: t('stats.projects'), value: hasStateError ? '—' : String(eligibleCount) + ' / ' + String(totalProjects), sub: hasStateError ? t('state.unavailable') : t('stats.projectsSub', { total: totalProjects, skipped: skippedCount }) }),
            h(StatCard, { label: t('stats.lastRun'), value: lastRunValue, sub: lastRunSub }),
            h('div', { className: 'ar-stat' },
              h('div', { className: 'ar-stat-label' }, t('stats.latestRun')),
              !hasStateError && latestStats
                ? h(Metrics, { items: latestItems })
                : h('div', { className: 'ar-stat-value ar-stat-value-muted' }, hasStateError ? t('state.unavailable') : t('stats.latestRunNone')),
              latestStats && latestStats.runId !== '' ? h('div', { className: 'ar-stat-sub ar-mono' }, t('stats.runId', { id: latestStats.runId })) : null),
            h(StatCard, { label: t('stats.pending'), value: hasStateError ? '—' : String(pendingCount), sub: hasStateError ? t('state.unavailable') : (pendingCount > 0 ? t('stats.pendingSub') : t('stats.pendingNone')), tone: pendingCount > 0 ? 'warn' : '' })),
          jobRunning ? h(JobRunningPanel, { job: job, now: now, t: t }) : null,
          jobStatus === 'failed' && job.error ? h(JobFailedPanel, { job: job, t: t }) : null,
          jobStatus === 'success' && jobResultObj !== undefined ? h(JobResultPanel, { job: job, t: t }) : null,
          h(PendingMrsSection, { pendingMrs: pendingMrs, t: t }),
          h(ProjectsSection, { projects: projects, baseUrl: baseUrl, unavailable: hasStateError, t: t, onToggleProject: toggleProjectReview, busy: busy }),
          h(RecentSection, { recent: recent, limit: recentLimit, unavailable: hasStateError, t: t }),
          h('footer', { className: 'ar-footer' },
            h('p', null, t('footer.config', { path: configPath || '—' })),
            !configExists ? h('p', { className: 'ar-error-text' }, t('footer.notFound')) : null,
            asString(config.stateDir) !== '' ? h('p', null, t('footer.stateDir', { path: asString(config.stateDir) })) : null,
            h('p', null, t('footer.hint')))));
    }

    function PageTabs(props) {
      const t = props.t;
      const tab = props.tab || 'dashboard';
      const idPrefix = asString(props.idPrefix) || 'ar-page';
      const refs = React.useRef({});
      const items = [
        { id: 'dashboard', labelKey: 'tab.dashboard' },
        { id: 'config', labelKey: 'tab.config' },
      ];
      const select = function select(item, focus) {
        if (typeof props.setTab === 'function') props.setTab(item.id);
        if (focus) {
          const node = refs.current[item.id];
          if (node && typeof node.focus === 'function') {
            try { node.focus(); } catch (_) { /* ignore */ }
          }
        }
      };
      const onKeyDown = function onKeyDown(event) {
        const currentIndex = items.findIndex(function findItem(item) { return item.id === tab; });
        let nextIndex = -1;
        if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % items.length;
        else if (event.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + items.length) % items.length;
        else if (event.key === 'Home') nextIndex = 0;
        else if (event.key === 'End') nextIndex = items.length - 1;
        if (nextIndex < 0) return;
        event.preventDefault();
        select(items[nextIndex], true);
      };
      return h('div', { className: 'ar-tabs', role: 'tablist', 'aria-label': t('tabs.label') },
        items.map(function tabButton(item) {
          const active = tab === item.id;
          return h('button', {
            key: item.id,
            id: idPrefix + '-tab-' + item.id,
            ref: function storeTabRef(node) { refs.current[item.id] = node; },
            type: 'button',
            role: 'tab',
            'aria-selected': active ? 'true' : 'false',
            'aria-controls': 'ar-tabpanel-' + item.id,
            tabIndex: active ? 0 : -1,
            className: 'ar-tab' + (active ? ' ar-tab-active' : ''),
            onClick: function selectTab() {
              if (!active) select(item, false);
            },
            onKeyDown: onKeyDown,
          }, t(item.labelKey));
        }));
    }

    function ConfigField(props) {
      const t = props.t;
      const field = props.field;
      const value = props.value;
      const disabled = props.disabled === true;
      const label = t('config.field.' + field.path);
      const hintKey = 'config.hint.' + field.path;
      const hint = dictHas(hintKey) ? t(hintKey) : '';
      const id = 'ar-cfg-' + field.path.replace(/\./g, '-');
      const hintId = hint !== '' ? id + '-hint' : undefined;
      const invalidProps = props.invalid === true ? { 'aria-invalid': 'true' } : {};
      const describedBy = hintId !== undefined ? { 'aria-describedby': hintId } : {};
      const onChange = function handleChange(next) {
        if (typeof props.onChange === 'function') props.onChange(field.path, next);
      };
      if (field.type === 'checkbox') {
        return h('div', { className: 'ar-field ar-field-check' },
          h('label', { className: 'ar-check-row', htmlFor: id },
            h('input', {
              id: id,
              type: 'checkbox',
              checked: value === true,
              disabled: disabled,
              ...describedBy,
              ...invalidProps,
              onChange: function onCheck(event) { onChange(event.target.checked); },
            }),
            h('span', { className: 'ar-field-label' }, label)),
          hint !== '' ? h('div', { className: 'ar-field-hint', id: hintId }, hint) : null);
      }
      let control;
      if (field.type === 'select') {
        const current = asString(value);
        const options = asArray(field.options);
        control = h('select', {
          id: id,
          className: 'ar-select',
          value: current,
          disabled: disabled,
          ...describedBy,
          ...invalidProps,
          onChange: function onSelect(event) { onChange(event.target.value); },
        }, options.map(function optionRow(option) {
          const optionValue = asString(option[0]);
          return h('option', { key: optionValue, value: optionValue }, t(asString(option[1])));
        }));
      } else if (field.type === 'number') {
        const current = typeof value === 'number' || typeof value === 'string' ? value : '';
        control = h('input', {
          id: id,
          className: 'ar-input',
          type: 'number',
          step: 'any',
          value: current,
          disabled: disabled,
          ...describedBy,
          ...invalidProps,
          onChange: function onNumber(event) {
            const raw = event.target.value;
            onChange(raw === '' ? '' : Number(raw));
          },
        });
      } else if (field.type === 'textarea' || field.type === 'list') {
        const text = field.type === 'list' ? asArray(value).join('\n') : asString(value);
        control = h('textarea', {
          id: id,
          className: 'ar-textarea',
          rows: field.path === 'review.extraInstructions' ? 4 : 3,
          value: text,
          disabled: disabled,
          ...describedBy,
          ...invalidProps,
          onChange: function onText(event) {
            if (field.type === 'list') onChange(event.target.value.split('\n'));
            else onChange(event.target.value);
          },
        });
      } else if (field.type === 'password') {
        control = h('input', {
          id: id,
          className: 'ar-input',
          type: 'password',
          autoComplete: 'new-password',
          value: asString(value),
          disabled: disabled,
          ...describedBy,
          ...invalidProps,
          placeholder: props.tokenConfigured ? t('config.tokenPlaceholderSet') : t('config.tokenPlaceholderEmpty'),
          onChange: function onPassword(event) { onChange(event.target.value); },
        });
      } else {
        control = h('input', {
          id: id,
          className: 'ar-input',
          type: 'text',
          value: asString(value),
          disabled: disabled,
          ...describedBy,
          ...invalidProps,
          onChange: function onText(event) { onChange(event.target.value); },
        });
      }
      const wide = field.type === 'list' || field.type === 'textarea';
      return h('div', { className: 'ar-field' + (wide ? ' ar-field-wide' : '') },
        h('label', { className: 'ar-field-label', htmlFor: id }, label),
        control,
        field.path === 'gitlab.token' && props.tokenConfigured && asString(value) === ''
          ? h('label', { className: 'ar-check-row ar-token-clear' },
              h('input', {
                type: 'checkbox',
                checked: props.clearToken === true,
                disabled: disabled,
                onChange: function onClear(event) {
                  if (typeof props.onClearTokenChange === 'function') props.onClearTokenChange(event.target.checked);
                },
              }),
              h('span', null, t('config.tokenClear')))
          : null,
        hint !== '' ? h('div', { className: 'ar-field-hint', id: hintId }, hint) : null);
    }

    function ConfigView(props) {
      const t = useT();
      const tab = props && props.tab ? props.tab : 'config';
      const setTab = props && typeof props.setTab === 'function' ? props.setTab : function noopTab() {};
      const [data, setData] = React.useState(null);
      const [draft, setDraft] = React.useState(null);
      const [loading, setLoading] = React.useState(true);
      const [loadError, setLoadError] = React.useState(null);
      const [reloadEpoch, setReloadEpoch] = React.useState(0);
      const [saving, setSaving] = React.useState(false);
      const [saveError, setSaveError] = React.useState(null);
      const [notice, setNotice] = React.useState('');
      const [clearToken, setClearToken] = React.useState(false);
      const aliveRef = React.useRef(true);
      const abortRef = React.useRef(null);
      const saveErrorRef = React.useRef(null);
      const serverConfig = data ? (asObject(data.config) || {}) : {};
      const hasUserChanges = draft !== null && data !== null
        && (JSON.stringify(draft) !== JSON.stringify(serverConfig) || clearToken === true);
      const needsCreate = data !== null && data.exists === false;
      const dirty = hasUserChanges || needsCreate;

      React.useEffect(function reportDirtyChange() {
        if (props && typeof props.onDirtyChange === 'function') props.onDirtyChange(dirty);
      }, [dirty]);

      React.useEffect(function clearDirtyOnUnmount() {
        return function cleanupDirtyFlag() {
          if (props && typeof props.onDirtyChange === 'function') props.onDirtyChange(false);
        };
      }, []);

      React.useEffect(function trackAlive() {
        aliveRef.current = true;
        return function cleanupAlive() {
          aliveRef.current = false;
          if (abortRef.current) {
            try { abortRef.current.abort(); } catch (_) { /* ignore */ }
            abortRef.current = null;
          }
        };
      }, []);

      React.useEffect(function loadConfig() {
        let disposed = false;
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        abortRef.current = controller;
        setLoading(true);
        setLoadError(null);
        requestJson(ROUTE + 'config', { signal: controller ? controller.signal : undefined }).then(function done(result) {
          if (disposed || !aliveRef.current) return;
          if (result.ok) {
            const value = asObject(result.value) || {};
            setData(value);
            setDraft(cloneJson(asObject(value.config) || {}));
            setClearToken(false);
            setLoadError(null);
          } else if (!(result.error && result.error.code === 'aborted')) {
            setLoadError(result.error || { code: 'internal', message: 'HTTP ' + String(result.status) });
          }
          setLoading(false);
        });
        return function stopLoad() {
          disposed = true;
          if (controller) {
            try { controller.abort(); } catch (_) { /* ignore */ }
          }
        };
      }, [reloadEpoch]);

      React.useEffect(function pollScheduler() {
        if (tab !== 'config') return undefined;
        let disposed = false;
        let timer = null;
        async function tick() {
          const result = await requestJson(ROUTE + 'status');
          if (disposed) return;
          if (result.ok) {
            const value = asObject(result.value) || {};
            const sched = asObject(value.scheduler);
            if (sched) {
              setData(function mergeScheduler(prev) {
                if (!prev) return prev;
                return Object.assign({}, prev, { scheduler: sched });
              });
            }
          }
          if (!disposed) timer = setTimeout(tick, POLL_IDLE_MS);
        }
        tick();
        return function stopPoll() {
          disposed = true;
          if (timer) clearTimeout(timer);
        };
      }, [tab]);

      React.useEffect(function guardUnload() {
        if (!dirty) return undefined;
        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined;
        const handler = function onBeforeUnload(event) {
          event.preventDefault();
          event.returnValue = '';
          return '';
        };
        window.addEventListener('beforeunload', handler);
        return function removeGuard() {
          try { window.removeEventListener('beforeunload', handler); } catch (_) { /* ignore */ }
        };
      }, [dirty]);

      React.useEffect(function scrollToSaveError() {
        if (!saveError) return;
        const node = saveErrorRef.current;
        if (node && typeof node.scrollIntoView === 'function') {
          try { node.scrollIntoView({ block: 'nearest' }); } catch (_) { /* ignore */ }
        }
      }, [saveError]);

      const tabs = h(PageTabs, { tab: tab, setTab: setTab, t: t, idPrefix: 'ar-config' });

      const changeField = function changeField(path, value) {
        setDraft(function update(prev) { return updateConfigPath(prev || {}, path, value); });
        if (path === 'gitlab.token' && String(value) !== '') setClearToken(false);
        setSaveError(null);
        setNotice('');
      };

      const changeClearToken = function changeClearToken(value) {
        setClearToken(value === true);
        setSaveError(null);
        setNotice('');
      };

      const onReset = function onReset() {
        if (saving) return;
        if (hasUserChanges && typeof window !== 'undefined' && typeof window.confirm === 'function'
          && !window.confirm(t('config.resetConfirm'))) {
          return;
        }
        setDraft(cloneJson(serverConfig));
        setClearToken(false);
        setSaveError(null);
        setNotice('');
      };

      const onSave = function onSave() {
        if (saving || draft === null) return;
        for (let s = 0; s < CONFIG_SECTIONS.length; s += 1) {
          const fields = CONFIG_SECTIONS[s].fields;
          for (let f = 0; f < fields.length; f += 1) {
            const field = fields[f];
            if (field.type !== 'number') continue;
            const value = getConfigPathValue(draft, field.path);
            if (typeof value !== 'number' || !Number.isFinite(value)) {
              setSaveError({
                status: 0,
                error: { code: 'invalid-config', message: t('config.numberInvalid', { field: t('config.field.' + field.path) }) },
              });
              setNotice('');
              if (typeof document !== 'undefined') {
                const node = document.getElementById('ar-cfg-' + field.path.replace(/\./g, '-'));
                if (node && typeof node.focus === 'function') {
                  try { node.focus(); } catch (_) { /* ignore */ }
                }
              }
              return;
            }
          }
        }
        setSaving(true);
        setSaveError(null);
        setNotice('');
        if (abortRef.current) {
          try { abortRef.current.abort(); } catch (_) { /* ignore */ }
        }
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        abortRef.current = controller;
        const body = { config: normalizeConfigForSave(draft), clearToken: clearToken === true };
        requestJson(ROUTE + 'config', {
          method: 'POST',
          body: body,
          signal: controller ? controller.signal : undefined,
        }).then(function done(result) {
          if (!aliveRef.current) return;
          if (result.ok) {
            const value = asObject(result.value) || {};
            setData(value);
            setDraft(cloneJson(asObject(value.config) || {}));
            setClearToken(false);
            setSaveError(null);
            const sched = asObject(value.scheduler) || {};
            const tz = asString(sched.timeZone);
            const nextText = sched.nextRunAt
              ? t('config.nextRun', { time: formatDateTime(sched.nextRunAt, tz || undefined) + (tz ? ' (' + tz + ')' : '') })
              : '';
            setNotice(t('config.saved') + (nextText !== '' ? ' ' + nextText : ''));
          } else {
            setSaveError({ status: result.status, error: result.error });
          }
        }).finally(function finish() {
          if (aliveRef.current) setSaving(false);
        });
      };

      if (loading && !data) {
        return h('div', { className: 'ar-page' },
          h('div', { className: 'ar-inner' },
            tabs,
            h('header', { className: 'ar-header' },
              h('h1', { className: 'ar-title' }, t('page.configTitle'))),
            h('div', { className: 'ar-state', role: 'status' },
              h('div', { className: 'ar-spinner', 'aria-hidden': 'true' }),
              h('span', null, t('config.loading')))));
      }

      if (!data) {
        return h('div', { className: 'ar-page' },
          h('div', { className: 'ar-inner' },
            tabs,
            h('header', { className: 'ar-header' },
              h('h1', { className: 'ar-title' }, t('page.configTitle'))),
            h('div', { className: 'ar-banner ar-banner-error', role: 'alert' },
              h('div', { className: 'ar-banner-title' }, t('config.loadFailed')),
              h('p', { className: 'ar-banner-text' }, configErrorText(loadError) || t('error.unknown')),
              h('div', { className: 'ar-banner-actions' },
                h('button', {
                  type: 'button',
                  className: 'ar-btn',
                  onClick: function retryLoad() { setReloadEpoch(function (n) { return n + 1; }); },
                }, t('retry'))))));
      }

      const path = asString(data.path);
      const exists = data.exists !== false;
      const tokenConfigured = data.tokenConfigured === true;
      const scheduler = asObject(data.scheduler) || {};
      const schedMode = scheduler.available === false
        ? t('config.schedulerUnavailable')
        : t('config.schedulerMode.dsh');
      const scheduleInfoParts = [t('config.schedulerMode', { mode: schedMode })];
      if (scheduler.available !== false) scheduleInfoParts.push(t('config.schedulerTasks', { count: asArray(scheduler.tasks).length }));
      if (scheduler.nextRunAt) {
        const tz = asString(scheduler.timeZone);
        scheduleInfoParts.push(t('config.nextRun', { time: formatDateTime(scheduler.nextRunAt, tz || undefined) + (tz ? ' (' + tz + ')' : '') }));
      }
      const rowOverrides = asObject(scheduler.rowOverrides) || {};
      const overrideList = [];
      if (rowOverrides.enabled) overrideList.push(t('config.rowOverride.enabled'));
      if (rowOverrides.cron) overrideList.push(t('config.rowOverride.cron'));
      if (rowOverrides.timeZone) overrideList.push(t('config.rowOverride.timeZone'));
      const listSep = uiLang() === 'zh' ? '、' : ', ';
      const saveErrorText = saveError ? configErrorText(saveError.error) : '';
      const saveErrorIsValidation = !!saveError && asObject(saveError.error) !== undefined
        && asString(asObject(saveError.error).code) === 'invalid-config';
      const saveButton = function saveButton(extraClass) {
        return h('button', {
          type: 'button',
          className: 'ar-btn ar-btn-primary' + (extraClass ? ' ' + extraClass : ''),
          onClick: onSave,
          disabled: saving || !dirty || draft === null,
          'aria-busy': saving ? 'true' : undefined,
        }, saving ? t('config.saving') : t('config.save'));
      };
      const resetButton = function resetButton() {
        return h('button', {
          type: 'button',
          className: 'ar-btn',
          onClick: onReset,
          disabled: saving || !dirty,
        }, t('config.reset'));
      };

      return h('div', { className: 'ar-page' },
        h('div', { className: 'ar-inner' },
          tabs,
          h('header', { className: 'ar-header' },
            h('div', { className: 'ar-title-row' },
              h('h1', { className: 'ar-title' }, t('page.configTitle')),
              hasUserChanges
                ? h('span', { className: 'ar-badge ar-badge-warn' }, t('config.dirty'))
                : (needsCreate
                  ? h('span', { className: 'ar-badge ar-badge-warn' }, t('config.missing'))
                  : h('span', { className: 'ar-badge ar-badge-success' }, t('config.upToDate')))),
            h('p', { className: 'ar-subtitle' }, t('page.configSubtitle')),
            h('div', { className: 'ar-header-meta' },
              h('div', { className: 'ar-meta-row' },
                h('span', { className: 'ar-meta-label' }, t('meta.config')),
                h('code', { className: 'ar-code ar-meta-value' }, path || '—'),
                !exists ? h('span', { className: 'ar-badge ar-badge-warn' }, t('config.missing')) : null))),
          !exists
            ? h('div', { className: 'ar-banner ar-banner-warn', role: 'status' },
                h('p', { className: 'ar-banner-text' }, t('config.missingHint')))
            : null,
          loadError
            ? h('div', { className: 'ar-banner ar-banner-error', role: 'alert' },
                h('p', { className: 'ar-banner-text' }, t('config.loadFailed') + ': ' + (configErrorText(loadError) || t('error.unknown'))))
            : null,
          saveError
            ? h('div', { ref: saveErrorRef, className: 'ar-banner ar-banner-error', role: 'alert' },
                h('div', { className: 'ar-banner-title' },
                  saveErrorIsValidation ? t('config.validationFailed') : t('config.saveFailed')),
                h('p', { className: 'ar-banner-text' }, saveErrorText || t('error.unknown')))
            : null,
          notice !== ''
            ? h('div', { className: 'ar-banner ar-banner-success', role: 'status' },
                h('p', { className: 'ar-banner-text' }, notice))
            : null,
          h('div', { className: 'ar-actions' }, saveButton(''), resetButton()),
          CONFIG_SECTIONS.map(function sectionView(section) {
            const isSchedule = section.id === 'schedule';
            return h('section', {
              key: section.id,
              className: 'ar-section',
              'aria-label': t(section.titleKey),
            },
              h('div', { className: 'ar-section-head' },
                h('h2', { className: 'ar-section-title' }, t(section.titleKey)),
                isSchedule ? h('span', { className: 'ar-section-count' }, scheduleInfoParts.join(' · ')) : null),
              isSchedule && overrideList.length > 0
                ? h('div', { className: 'ar-banner ar-banner-warn', role: 'status' },
                    h('p', { className: 'ar-banner-text' }, t('config.rowOverride', { field: overrideList.join(listSep) })))
                : null,
              isSchedule && asString(scheduler.lastError) !== ''
                ? h('div', { className: 'ar-banner ar-banner-warn', role: 'status' },
                    h('p', { className: 'ar-banner-text' }, t('config.schedulerError', { message: asString(scheduler.lastError) })))
                : null,
              h('div', { className: 'ar-form-grid' }, section.fields.map(function fieldView(field) {
                return h(ConfigField, {
                  key: field.path,
                  field: field,
                  value: getConfigPathValue(draft, field.path),
                  t: t,
                  tokenConfigured: tokenConfigured,
                  clearToken: clearToken,
                  onClearTokenChange: changeClearToken,
                  onChange: changeField,
                  disabled: saving,
                  invalid: saveErrorText !== '' && saveErrorText.indexOf(field.path) >= 0,
                });
              })));
          }),
          h('div', { className: 'ar-form-footer' },
            saveButton(''),
            resetButton(),
            h('span', { className: 'ar-hint' }, dirty ? t('config.dirty') : t('config.upToDate'))),
          h('footer', { className: 'ar-footer' },
            h('p', null, t('footer.config', { path: path || '—' })),
            h('p', null, t('footer.hint')))));
    }

    const CSS = [
      ".ar-page{height:100%;box-sizing:border-box;overflow:auto;padding:24px 28px 48px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);font-size:13px;line-height:1.55;}",
      ".ar-inner{display:flex;flex-direction:column;gap:16px;min-width:0;max-width:1080px;margin:0 auto;}",
      ".ar-header{display:flex;flex-direction:column;gap:8px;}",
      ".ar-tabs{display:flex;align-items:center;gap:4px;border-bottom:.5px solid var(--dsw-alias-border-l3);}",
      ".ar-tab{position:relative;box-sizing:border-box;height:32px;padding:0 12px;border:0;border-bottom:2px solid transparent;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:13px;font-weight:500;cursor:pointer;}",
      ".ar-tab:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover);}",
      ".ar-tab:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary));outline-offset:-2px;}",
      ".ar-tab-active{color:var(--dsw-alias-label-primary);border-bottom-color:var(--dsw-alias-brand-primary);}",
      ".ar-form-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:12px 16px;align-items:start;}",
      ".ar-field{display:flex;flex-direction:column;gap:4px;min-width:0;}",
      ".ar-field-wide{grid-column:1/-1;}",
      ".ar-field-check{justify-content:center;}",
      ".ar-field-label{font-size:12px;font-weight:500;color:var(--dsw-alias-label-secondary);}",
      ".ar-field-hint{font-size:11px;line-height:1.45;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere;}",
      ".ar-input,.ar-select,.ar-textarea{box-sizing:border-box;width:100%;min-width:0;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;}",
      ".ar-input,.ar-select{height:32px;padding:0 9px;}",
      ".ar-textarea{padding:8px 9px;resize:vertical;line-height:1.55;font-family:var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:11.5px;}",
      ".ar-input:focus-visible,.ar-select:focus-visible,.ar-textarea:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary));outline-offset:1px;}",
      ".ar-input[aria-invalid=\"true\"],.ar-select[aria-invalid=\"true\"],.ar-textarea[aria-invalid=\"true\"]{border-color:var(--dsw-alias-state-error-primary);}",
      ".ar-input:disabled,.ar-select:disabled,.ar-textarea:disabled{opacity:.6;cursor:default;}",
      ".ar-check-row{display:inline-flex;align-items:center;gap:8px;font-size:12px;color:var(--dsw-alias-label-primary);cursor:pointer;}",
      ".ar-check-row input{width:14px;height:14px;margin:0;accent-color:var(--dsw-alias-brand-primary);}",
      ".ar-token-clear{margin-top:2px;color:var(--dsw-alias-label-secondary);}",
      ".ar-form-footer{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding-top:4px;}",
      ".ar-title-row{display:flex;align-items:center;flex-wrap:wrap;gap:10px;}",
      ".ar-title{margin:0;font-size:20px;font-weight:500;line-height:28px;color:var(--dsw-alias-label-primary);}",
      ".ar-version{flex:none;padding:0 7px;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;font-size:11px;line-height:18px;color:var(--dsw-alias-label-tertiary);}",
      ".ar-subtitle{margin:0;font-size:13px;color:var(--dsw-alias-label-secondary);}",
      ".ar-status{display:inline-flex;align-items:center;flex:none;gap:6px;height:22px;padding:0 9px;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);font-size:12px;font-weight:500;white-space:nowrap;}",
      ".ar-status-dot{flex:none;width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-state-idle-primary);}",
      ".ar-status-running{color:var(--dsw-alias-state-business-primary);border-color:var(--dsw-alias-state-business-primary);}",
      ".ar-status-running .ar-status-dot{background:var(--dsw-alias-state-business-primary);animation:ar-pulse 1.2s ease-in-out infinite;}",
      ".ar-status-success{color:var(--dsw-alias-state-success-primary);border-color:var(--dsw-alias-state-success-primary);}",
      ".ar-status-success .ar-status-dot{background:var(--dsw-alias-state-success-primary);}",
      ".ar-status-failed{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary);}",
      ".ar-status-failed .ar-status-dot{background:var(--dsw-alias-state-error-primary);}",
      "@keyframes ar-pulse{0%,100%{opacity:1}50%{opacity:.3}}",
      ".ar-header-meta{display:flex;flex-direction:column;gap:4px;padding:10px 12px;border:1px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-md,10px);background:var(--dsw-alias-bg-layer-1);}",
      ".ar-meta-row{display:flex;align-items:baseline;flex-wrap:wrap;gap:4px 10px;min-width:0;font-size:12px;}",
      ".ar-meta-label{flex:none;min-width:84px;color:var(--dsw-alias-label-tertiary);}",
      ".ar-meta-value{flex:1;min-width:0;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere;}",
      ".ar-meta-sub{display:block;margin-top:2px;font-size:11px;color:var(--dsw-alias-label-tertiary);}",
      ".ar-code{font-family:var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:11.5px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere;}",
      ".ar-mono{font-family:var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);}",
      ".ar-actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px;}",
      ".ar-btn{box-sizing:border-box;height:30px;padding:0 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;font-weight:500;line-height:28px;cursor:pointer;white-space:nowrap;}",
      ".ar-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);}",
      ".ar-btn:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary));outline-offset:1px;}",
      ".ar-btn:disabled{opacity:.5;cursor:default;}",
      ".ar-btn-primary{border-color:transparent;background:var(--dsw-alias-button-primary-fill,var(--dsw-alias-brand-primary));color:var(--dsw-alias-label-primary-foreground);}",
      ".ar-btn-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover,var(--dsw-alias-brand-primary));}",
      ".ar-btn-warn{border-color:var(--dsw-alias-state-warn-primary);color:var(--dsw-alias-state-warn-label);}",
      ".ar-btn-sm{height:26px;padding:0 9px;font-size:11.5px;line-height:24px;}",
      ".ar-btn-xs{height:23px;padding:0 7px;font-size:11px;line-height:21px;}",
      ".ar-banner{display:flex;flex-direction:column;gap:4px;padding:10px 12px;border:1px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-md,10px);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);font-size:12px;}",
      ".ar-banner-title{font-weight:600;color:inherit;}",
      ".ar-banner-text{margin:0;overflow-wrap:anywhere;color:inherit;}",
      ".ar-banner-actions{display:flex;gap:8px;margin-top:4px;}",
      ".ar-banner-error{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary);}",
      ".ar-banner-warn{border-color:var(--dsw-alias-state-warn-primary);color:var(--dsw-alias-state-warn-label);}",
      ".ar-banner-success{border-color:var(--dsw-alias-state-success-primary);color:var(--dsw-alias-state-success-primary);}",
      ".ar-confirm{display:flex;flex-direction:column;gap:8px;padding:12px;border:1px solid var(--dsw-alias-state-warn-primary);border-radius:var(--dsw-radius-md,10px);background:var(--dsw-alias-bg-layer-1);}",
      ".ar-confirm-text{font-size:12px;color:var(--dsw-alias-label-secondary);}",
      ".ar-confirm-actions{display:flex;flex-wrap:wrap;gap:8px;}",
      ".ar-stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:12px;}",
      ".ar-stat{display:flex;flex-direction:column;gap:4px;min-width:0;padding:12px 14px;border:1px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-lg,12px);background:var(--dsw-alias-bg-layer-1);}",
      ".ar-stat-label{font-size:12px;color:var(--dsw-alias-label-tertiary);}",
      ".ar-stat-value{font-size:16px;font-weight:500;line-height:24px;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere;font-variant-numeric:tabular-nums;}",
      ".ar-stat-value-muted{color:var(--dsw-alias-label-tertiary);font-size:13px;font-weight:400;}",
      ".ar-stat-sub{font-size:11px;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere;}",
      ".ar-stat-warn .ar-stat-value{color:var(--dsw-alias-state-warn-label);}",
      ".ar-stat-error .ar-stat-value{color:var(--dsw-alias-state-error-primary);}",
      ".ar-metrics{display:flex;flex-wrap:wrap;gap:8px 16px;margin-top:2px;}",
      ".ar-metric{display:flex;flex-direction:column;min-width:44px;}",
      ".ar-metric-value{font-size:17px;font-weight:500;line-height:22px;color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums;}",
      ".ar-metric-label{font-size:11px;color:var(--dsw-alias-label-tertiary);}",
      ".ar-error-text{color:var(--dsw-alias-state-error-primary);}",
      ".ar-section{display:flex;flex-direction:column;gap:10px;min-width:0;padding:14px 16px;border:1px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-lg,12px);background:var(--dsw-alias-bg-layer-1);}",
      ".ar-section-failed{border-color:var(--dsw-alias-state-error-primary);}",
      ".ar-section-warn{border-color:var(--dsw-alias-state-warn-primary);}",
      ".ar-section-head{display:flex;align-items:center;flex-wrap:wrap;gap:8px;min-width:0;}",
      ".ar-section-title{margin:0;font-size:14px;font-weight:600;color:var(--dsw-alias-label-primary);}",
      ".ar-section-count{font-size:11px;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere;}",
      ".ar-hint{margin:0;font-size:12px;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere;}",
      ".ar-actions-hint{margin-top:-8px;}",
      ".ar-empty{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;padding:20px 12px;border:1px dashed var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md,10px);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-tertiary);font-size:12px;text-align:center;}",
      ".ar-empty-title{font-size:13px;color:var(--dsw-alias-label-secondary);}",
      ".ar-badge{display:inline-flex;align-items:center;flex:none;height:18px;padding:0 7px;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:16px;white-space:nowrap;}",
      ".ar-badge-success{color:var(--dsw-alias-state-success-primary);border-color:var(--dsw-alias-state-success-primary);}",
      ".ar-badge-error{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary);}",
      ".ar-badge-warn{color:var(--dsw-alias-state-warn-label);border-color:var(--dsw-alias-state-warn-primary);}",
      ".ar-badge-business{color:var(--dsw-alias-state-business-primary);border-color:var(--dsw-alias-state-business-primary);}",
      ".ar-list{display:flex;flex-direction:column;}",
      ".ar-row{display:flex;flex-direction:column;gap:4px;min-width:0;padding:10px 0;border-bottom:.5px solid var(--dsw-alias-border-l3);}",
      ".ar-row:first-child{padding-top:2px;}",
      ".ar-row:last-child{border-bottom:0;padding-bottom:2px;}",
      ".ar-row-main{display:flex;align-items:center;flex-wrap:wrap;gap:8px;min-width:0;}",
      ".ar-row-title{min-width:0;font-size:13px;font-weight:500;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere;}",
      ".ar-link{min-width:0;color:var(--dsw-alias-link,var(--dsw-alias-brand-primary));text-decoration:none;overflow-wrap:anywhere;}",
      ".ar-row-main>*,.ar-row-meta>*,.ar-run-head>*,.ar-run-list li>*,.ar-meta-row>*,.ar-section-head>*{min-width:0;}",
      ".ar-link:hover{text-decoration:underline;}",
      ".ar-link:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary));outline-offset:2px;border-radius:2px;}",
      ".ar-row-meta{display:flex;align-items:center;flex-wrap:wrap;gap:4px 12px;font-size:12px;color:var(--dsw-alias-label-tertiary);}",
      ".ar-meta-item{display:inline-flex;align-items:baseline;gap:4px;min-width:0;}",
      ".ar-meta-detail{color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere;}",
      ".ar-row-error{display:flex;flex-wrap:wrap;gap:0 4px;font-size:12px;color:var(--dsw-alias-state-error-primary);overflow-wrap:anywhere;}",
      ".ar-log-wrap{display:flex;flex-direction:column;gap:4px;min-width:0;}",
      ".ar-log-caption{display:flex;justify-content:space-between;flex-wrap:wrap;gap:4px 8px;font-size:11px;color:var(--dsw-alias-label-tertiary);}",
      ".ar-log{box-sizing:border-box;height:220px;margin:0;padding:10px 12px;overflow:auto;border:1px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-md,10px);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-secondary);font-family:var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:11.5px;line-height:1.55;white-space:pre-wrap;overflow-wrap:anywhere;}",
      ".ar-log:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary));outline-offset:1px;}",
      ".ar-result-group{display:flex;flex-direction:column;gap:4px;min-width:0;}",
      ".ar-result-title{font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary);}",
      ".ar-result-summary{font-size:12px;color:var(--dsw-alias-label-secondary);}",
      ".ar-result-meta{display:flex;flex-wrap:wrap;align-items:baseline;gap:8px;font-size:12px;}",
      ".ar-run{display:flex;flex-direction:column;gap:8px;min-width:0;padding:12px 0;border-bottom:.5px solid var(--dsw-alias-border-l3);}",
      ".ar-run:first-child{padding-top:2px;}",
      ".ar-run:last-child{border-bottom:0;padding-bottom:2px;}",
      ".ar-run-head{display:flex;align-items:center;flex-wrap:wrap;gap:6px 10px;}",
      ".ar-run-id{font-family:var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:12px;font-weight:500;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere;}",
      ".ar-run-time{font-size:12px;color:var(--dsw-alias-label-tertiary);}",
      ".ar-run-stats{display:flex;flex-wrap:wrap;gap:4px 12px;font-size:12px;color:var(--dsw-alias-label-secondary);}",
      ".ar-run-list{display:flex;flex-direction:column;gap:3px;margin:0;padding:0;list-style:none;font-size:12px;}",
      ".ar-run-list li{display:flex;flex-wrap:wrap;align-items:baseline;gap:2px 6px;min-width:0;}",
      ".ar-run-scope{color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere;}",
      ".ar-run-flow{font-family:var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:11px;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere;}",
      ".ar-run-fallback{color:var(--dsw-alias-label-primary);overflow-wrap:anywhere;}",
      ".ar-run-error{color:var(--dsw-alias-state-error-primary);overflow-wrap:anywhere;}",
      ".ar-plan{display:flex;flex-direction:column;gap:8px;max-height:320px;overflow:auto;padding-right:2px;}",
      ".ar-plan-project{display:flex;flex-direction:column;gap:6px;min-width:0;padding:8px 10px;border:1px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-md,10px);background:var(--dsw-alias-bg-base);}",
      ".ar-plan-project-name{font-size:12px;font-weight:600;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere;}",
      ".ar-plan-branch{display:flex;flex-direction:column;gap:3px;min-width:0;padding-left:8px;border-left:2px solid var(--dsw-alias-border-l2);}",
      ".ar-plan-branch-head{display:flex;align-items:baseline;flex-wrap:wrap;gap:4px 8px;}",
      ".ar-plan-commits{display:flex;flex-direction:column;gap:2px;margin:0;padding:0;list-style:none;}",
      ".ar-plan-commits li{display:flex;align-items:baseline;gap:6px;min-width:0;}",
      ".ar-commit-sha{flex:none;font-family:var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:11px;color:var(--dsw-alias-label-tertiary);}",
      ".ar-commit-subject{min-width:0;font-size:11.5px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere;}",
      ".ar-state{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;padding:48px 16px;color:var(--dsw-alias-label-secondary);font-size:13px;}",
      ".ar-spinner{width:20px;height:20px;border:2px solid var(--dsw-alias-border-l2);border-top-color:var(--dsw-alias-brand-primary);border-radius:50%;animation:ar-spin .8s linear infinite;}",
      "@keyframes ar-spin{to{transform:rotate(360deg)}}",
      ".ar-footer{display:flex;flex-direction:column;gap:4px;padding-top:4px;border-top:.5px solid var(--dsw-alias-border-l3);font-size:12px;color:var(--dsw-alias-label-tertiary);}",
      ".ar-footer p{margin:0;overflow-wrap:anywhere;}",
      ".ar-sched-host{position:relative;box-sizing:border-box;display:flex;flex-direction:column;width:100%;height:100%;min-width:0;min-height:0;overflow:hidden;}",
      ".ar-sched-body{display:flex;flex:1;flex-direction:column;min-width:0;min-height:0;overflow:hidden;}",
      ".ar-sched-body>*{flex:1;min-width:0;min-height:0;}",
      ".ar-sched-entry{box-sizing:border-box;display:inline-flex;align-items:center;gap:6px;height:32px;padding:0 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:20px;white-space:nowrap;cursor:pointer;}",
      ".ar-sched-entry:hover{background:var(--dsw-alias-interactive-bg-hover);}",
      ".ar-sched-entry:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary));outline-offset:1px;}",
      ".ar-sched-entry[data-active=\"true\"]{background:var(--dsw-alias-interactive-bg-hover);}",
      ".ar-sched-entry-icon{display:inline-flex;align-items:center;justify-content:center;flex:none;line-height:0;color:var(--dsw-alias-label-secondary);}",
      ".ar-sched-entry-icon svg{display:block;width:14px;height:14px;}",
      ".ar-sched-row-entry{position:absolute;top:50%;right:16px;z-index:1;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;height:28px;padding:0 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;line-height:20px;white-space:nowrap;transform:translateY(-50%);cursor:pointer;}",
      ".ar-sched-row-entry:hover{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l2);background:var(--dsw-alias-interactive-bg-hover);}",
      ".ar-sched-row-entry:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary));outline-offset:1px;}",
      "li[data-ar-row-host=\"1\"]{position:relative;}",
      "li[data-ar-row-host=\"1\"]>button:first-child{padding-right:calc(var(--ar-row-action-width,78px) + 24px);}",
      ".ar-review-overlay{position:absolute;left:0;right:0;bottom:0;z-index:5;display:flex;flex-direction:column;box-sizing:border-box;overflow:hidden;background:var(--dsw-alias-bg-base);}",
      ".ar-review-overlay .ar-auto-panel{flex:1 1 auto;padding-top:14px;padding-bottom:0;border-bottom:0;background:var(--dsw-alias-bg-base);}",
      ".ar-auto-panel{box-sizing:border-box;display:flex;flex-direction:column;width:100%;height:100%;min-height:0;padding:14px 0 0;overflow:hidden;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.55;}",
      ".ar-auto-inner{box-sizing:border-box;display:flex;flex:1 1 auto;flex-direction:column;gap:10px;width:100%;max-width:calc(960px + 2*clamp(24px,4vw,48px));min-height:0;margin:0 auto;padding:0 clamp(24px,4vw,48px);}",
      ".ar-auto-head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px 12px;min-width:0;}",
      ".ar-auto-head-main{display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px;min-width:0;}",
      ".ar-auto-title{margin:0;font-size:14px;font-weight:600;line-height:22px;color:var(--dsw-alias-label-primary);}",
      ".ar-auto-count{font-size:12px;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere;}",
      ".ar-auto-head-actions{display:flex;flex-wrap:wrap;align-items:center;gap:6px;}",
      ".ar-auto-state{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;padding:14px 8px;color:var(--dsw-alias-label-secondary);font-size:12px;}",
      ".ar-auto-result{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px 10px;min-width:0;font-size:12px;color:var(--dsw-alias-label-secondary);}",
      ".ar-auto-body{display:flex;flex:1 1 auto;flex-direction:column;gap:10px;min-height:0;overflow:auto;padding-right:2px;padding-bottom:36px;scrollbar-gutter:stable;}",
      ".ar-auto-overview{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px;}",
      ".ar-auto-overview-item{display:flex;flex-direction:column;gap:2px;min-width:0;padding:10px 12px;border:1px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-lg,12px);background:var(--dsw-alias-bg-layer-1);}",
      ".ar-auto-overview-label{font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-tertiary);}",
      ".ar-auto-overview-value{font-size:14px;font-weight:500;line-height:20px;color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums;overflow-wrap:anywhere;}",
      ".ar-auto-overview-value-muted{color:var(--dsw-alias-label-tertiary);font-weight:400;}",
      ".ar-auto-overview-sub{font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere;}",
      ".ar-auto-section-head{display:flex;align-items:center;flex-wrap:wrap;gap:4px 10px;min-width:0;}",
      ".ar-auto-section-title{margin:0;font-size:13px;font-weight:600;line-height:20px;color:var(--dsw-alias-label-primary);}",
      ".ar-auto-hint{margin:0;font-size:11px;line-height:1.45;color:var(--dsw-alias-label-tertiary);}",
      ".ar-auto-projects{display:grid;grid-template-columns:repeat(auto-fill,minmax(320px,1fr));gap:10px;align-items:stretch;}",
      ".ar-auto-card{display:flex;flex-direction:column;gap:7px;min-width:0;padding:10px 12px;border:1px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-lg,12px);background:var(--dsw-alias-bg-layer-1);}",
      ".ar-auto-card:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px;}",
      ".ar-auto-card-highlight{border-color:var(--dsw-alias-state-business-primary);}",
      ".ar-auto-card-head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px 10px;min-width:0;}",
      ".ar-auto-card-title-wrap{display:flex;flex:1 1 130px;flex-wrap:wrap;align-items:center;gap:4px 6px;min-width:0;}",
      ".ar-auto-card-title{flex:0 1 auto;min-width:0;margin:0;font-size:13px;font-weight:600;line-height:20px;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere;}",
      ".ar-auto-card-meta{display:flex;flex-wrap:wrap;align-items:center;gap:2px 10px;min-width:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);}",
      ".ar-auto-card-meta-item{min-width:0;overflow-wrap:anywhere;}",
      ".ar-auto-card-meta-item+.ar-auto-card-meta-item::before{content:'· ';color:var(--dsw-alias-label-caption);}",
      ".ar-auto-card-task{color:var(--dsw-alias-label-secondary);}",
      ".ar-auto-card-task[data-active=\"false\"]{color:var(--dsw-alias-state-warn-label);}",
      ".ar-auto-card-repo{font-family:var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:11px;}",
      ".ar-auto-card-error{min-width:0;color:var(--dsw-alias-state-error-primary);overflow-wrap:anywhere;}",
      ".ar-auto-card-actions{display:flex;flex:none;flex-wrap:wrap;align-items:center;gap:4px;}",
      ".ar-auto-card-actions .ar-btn-sm{height:28px;padding:0 10px;font-size:12px;line-height:26px;}",
      ".ar-auto-card-disabled{background:var(--dsw-alias-bg-base);}",
      ".ar-auto-card-disabled .ar-auto-card-title{color:var(--dsw-alias-label-tertiary);}",
      ".ar-auto-card-notice{font-size:11.5px;line-height:1.45;color:var(--dsw-alias-state-warn-label);overflow-wrap:anywhere;}",
      ".ar-auto-card-footer{display:flex;justify-content:flex-end;margin-top:auto;padding-top:2px;}",
      ".ar-auto-card-disabled .ar-btn:disabled{border-color:var(--dsw-alias-border-l3);background:transparent;color:var(--dsw-alias-label-tertiary);opacity:.7;}",
      ".ar-switch{display:inline-flex;flex:none;align-items:center;gap:5px;height:28px;padding:0 7px;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-secondary);font:inherit;font-size:11.5px;line-height:20px;white-space:nowrap;cursor:pointer;}",
      ".ar-switch:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);}",
      ".ar-switch:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary));outline-offset:1px;}",
      ".ar-switch:disabled{opacity:.55;cursor:not-allowed;}",
      ".ar-switch-label{white-space:nowrap;}",
      ".ar-switch-track{position:relative;display:inline-block;flex:none;width:26px;height:15px;border-radius:999px;background:var(--dsw-alias-border-l2);transition:background .15s ease;}",
      ".ar-switch-thumb{position:absolute;top:2px;left:2px;width:11px;height:11px;border-radius:50%;background:var(--dsw-alias-bg-layer-1);transition:transform .15s ease;}",
      ".ar-switch[aria-checked=\"true\"] .ar-switch-track{background:var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary));}",
      ".ar-switch[aria-checked=\"true\"] .ar-switch-thumb{transform:translateX(11px);}",
      ".ar-auto-skipped{display:flex;flex-direction:column;gap:5px;min-width:0;padding-top:2px;}",
      ".ar-auto-skipped-toggle{align-self:flex-start;padding:2px 0;border:0;background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:12px;line-height:24px;cursor:pointer;}",
      ".ar-auto-skipped-toggle:hover{color:var(--dsw-alias-label-primary);}",
      ".ar-auto-skipped-toggle:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary));outline-offset:2px;border-radius:2px;}",
      ".ar-auto-skipped-list{display:flex;flex-wrap:wrap;gap:4px;min-width:0;}",
      ".ar-auto-skip-chip{display:inline-block;max-width:100%;padding:2px 8px;border:1px solid var(--dsw-alias-border-l3);border-radius:999px;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
      ".ar-auto-card-confirm{display:flex;flex-direction:column;gap:6px;padding:9px 10px;border:1px solid var(--dsw-alias-state-warn-primary);border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-bg-base);}",
      ".ar-auto-confirm-text{margin:0;font-size:11px;line-height:1.5;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere;}",
      ".ar-auto-confirm-actions{display:flex;flex-wrap:wrap;gap:5px;}",
      ".ar-modal-root{position:fixed;inset:0;z-index:1000;display:flex;align-items:center;justify-content:center;box-sizing:border-box;padding:max(24px,var(--dsh-frame-overlay-top,24px)) 24px;}",
      ".ar-modal-mask{position:absolute;inset:0;background:var(--dsw-alias-bg-mask-1);backdrop-filter:var(--dsw-mask-blur);}",
      ".ar-modal-dialog{position:relative;z-index:1;box-sizing:border-box;display:flex;flex-direction:column;width:min(1120px,100%);height:min(860px,100%);max-height:100%;overflow:hidden;border-radius:var(--dsw-radius-panel,16px);background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-base));box-shadow:var(--dsw-elevation-prominent);}",
      ".ar-modal-head{display:flex;flex:none;align-items:center;justify-content:space-between;gap:10px;padding:12px 16px;border-bottom:1px solid var(--dsw-alias-border-l3);}",
      ".ar-modal-discard{display:flex;flex:none;padding:8px 16px 0;}",
      ".ar-modal-discard>*{flex:1;}",
      ".ar-modal-title{margin:0;font-size:14px;font-weight:600;line-height:22px;color:var(--dsw-alias-label-primary);}",
      ".ar-modal-body{display:flex;flex:1;flex-direction:column;min-width:0;min-height:0;overflow:hidden;}",
      ".ar-modal-body>*{flex:1;min-width:0;min-height:0;}",
      ".ar-panel-icon{display:inline-flex;align-items:center;justify-content:center;flex:none;color:inherit;line-height:0;}",
      "@media (max-width:720px){",
      "  .ar-page{padding:16px 14px 32px;}",
      "  .ar-stats{grid-template-columns:repeat(auto-fit,minmax(160px,1fr));}",
      "  .ar-meta-row{flex-direction:column;align-items:flex-start;gap:2px;}",
      "  .ar-meta-label{min-width:0;}",
      "  .ar-log{height:180px;}",
      "  .ar-auto-panel{padding:12px 0 0;}",
      "  .ar-review-overlay .ar-auto-panel{padding-top:12px;}",
      "  .ar-auto-inner{padding:0 20px;}",
      "  .ar-auto-projects{grid-template-columns:minmax(0,1fr);}",
      "  .ar-auto-overview{grid-template-columns:repeat(2,minmax(0,1fr));}",
      "  .ar-sched-row-entry{right:10px;}",
      "  li[data-ar-row-host=\"1\"]>button:first-child{padding-right:calc(var(--ar-row-action-width,78px) + 18px);}",
      "  .ar-modal-root{padding:max(12px,var(--dsh-frame-overlay-top,12px)) 12px;}",
      "}",
      "@media (max-width:430px){",
      "  .ar-auto-overview{grid-template-columns:minmax(0,1fr);}",
      "}",
      "@media (prefers-reduced-motion:reduce){",
      "  .ar-status-running .ar-status-dot,.ar-spinner{animation:none;}",
      "}",
    ].join('');

    function ensureStyle(doc) {
      if (!doc || typeof doc.createElement !== 'function' || !doc.head) return function noop() {};
      const existing = typeof doc.querySelector === 'function'
        ? doc.querySelector('style[data-plugin-css="' + STYLE_ID + '"]')
        : null;
      if (existing !== null) return function keep() {};
      const tag = doc.createElement('style');
      tag.dataset.pluginCss = STYLE_ID;
      tag.textContent = CSS;
      doc.head.appendChild(tag);
      return function remove() { if (tag.parentNode) tag.parentNode.removeChild(tag); };
    }

    return {
      inject: ['slots', 'locale'],
      apply: function apply(ctx) {
        if (!ctx) return;
        try {
          const locale = ctx.locale;
          if (locale && typeof locale.register === 'function') {
            const owner = ++localeOwner;
            localeService = locale;
            ctx.effect(function registerDictionaries() {
              let dispose = null;
              try {
                dispose = locale.register(NS, { zh: ZH, en: EN });
              } catch (error) {
                if (localeOwner === owner && localeService === locale) localeService = null;
                throw error;
              }
              return function cleanupLocale() {
                if (typeof dispose === 'function') {
                  try { dispose(); } catch (_) { /* ignore */ }
                }
                if (localeOwner === owner && localeService === locale) localeService = null;
              };
            }, 'dsh-auto-review: locale');
          }
        } catch (error) {
          try { console.error('[dsh-auto-review] locale registration failed', error); } catch (_) { /* ignore */ }
        }
        try {
          ctx.effect(function injectStyles() {
            return ensureStyle(typeof document !== 'undefined' ? document : null);
          }, 'dsh-auto-review: styles');
        } catch (_) { /* style injection is best-effort */ }
        const slots = ctx.slots;
        if (!slots || typeof slots.entries !== 'function' || typeof slots.subscribe !== 'function') return;
        try {
          ctx.effect(function mountAutomationEntry() {
            let disposed = false;
            let wrappedEntry = null;
            let wrappedComponent = null;
            let originalComponent = null;
            let fallbackDisposers = [];
            let fallbackTimer = null;

            const disposeFallback = function disposeFallback() {
              if (fallbackTimer !== null) {
                clearTimeout(fallbackTimer);
                fallbackTimer = null;
              }
              if (fallbackDisposers.length === 0) return;
              for (const dispose of fallbackDisposers) {
                try { dispose(); } catch (_) { /* ignore */ }
              }
              fallbackDisposers = [];
            };

            const mountFallback = function mountFallback() {
              fallbackTimer = null;
              if (disposed || fallbackDisposers.length > 0) return;
              const disposers = [];
              try {
                if (typeof slots.register === 'function') {
                  disposers.push(slots.register({
                    name: 'sidebar.panellist',
                    id: 'dsh-auto-review',
                    order: 12,
                    label: function panelLabel() { return translate('panel.label'); },
                  }, PanelIcon));
                }
              } catch (_) { /* sidebar may not be declared */ }
              try {
                if (typeof slots.register === 'function') {
                  disposers.push(slots.register({ name: 'main', key: 'dsh-auto-review', locale: NS }, DashboardPage));
                }
              } catch (_) { /* main panel may not be declared */ }
              fallbackDisposers = disposers;
              if (disposers.length > 0) {
                try { console.warn('[dsh-auto-review] Automation tasks page not found; using the fallback sidebar entry'); } catch (_) { /* ignore */ }
              }
            };

            const restore = function restore() {
              if (wrappedEntry && wrappedEntry.component === wrappedComponent) {
                wrappedEntry.component = originalComponent;
              }
              wrappedEntry = null;
              wrappedComponent = null;
              originalComponent = null;
            };

            const pulseMainSlot = function pulseMainSlot() {
              if (typeof slots.register !== 'function') return;
              let dispose = null;
              try {
                dispose = slots.register({
                  name: 'main',
                  key: 'schedules',
                  priority: 1,
                }, function AutoReviewSlotPulse() { return null; });
              } catch (_) {
                return;
              }
              try { dispose(); } catch (_) { /* ignore */ }
            };

            const sync = function sync() {
              if (disposed) return;
              let entries = [];
              try { entries = slots.entries('main') || []; } catch (_) { entries = []; }
              const target = entries.find(function findScheduleEntry(entry) {
                return entry && entry.options && entry.options.key === 'schedules';
              });
              if (!target) {
                restore();
                if (fallbackTimer === null && fallbackDisposers.length === 0) {
                  fallbackTimer = setTimeout(mountFallback, 1500);
                }
                return;
              }
              disposeFallback();
              if (target.component && target.component.__arWrappedSchedule === true) return;
              if (wrappedEntry && wrappedEntry !== target) restore();
              if (typeof target.component !== 'function') {
                try { console.error('[dsh-auto-review] Automation tasks page component is not wrappable'); } catch (_) { /* ignore */ }
                return;
              }
              const original = target.component;
              const WrappedSchedulePage = function WrappedSchedulePage(props) {
                return h(AutomationPageHost, { original: original, scheduleProps: props });
              };
              WrappedSchedulePage.__arWrappedSchedule = true;
              target.component = WrappedSchedulePage;
              wrappedEntry = target;
              wrappedComponent = WrappedSchedulePage;
              originalComponent = original;
              pulseMainSlot();
            };

            let unsubscribe = null;
            try { unsubscribe = slots.subscribe('main', sync); } catch (_) { unsubscribe = null; }
            sync();
            return function cleanupAutomationEntry() {
              disposed = true;
              if (typeof unsubscribe === 'function') {
                try { unsubscribe(); } catch (_) { /* ignore */ }
              }
              disposeFallback();
              restore();
            };
          }, 'dsh-auto-review: automation page entry');
        } catch (error) {
          try { console.error('[dsh-auto-review] slot registration failed', error); } catch (_) { /* ignore */ }
        }
      },
    };
  },
});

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

    const DICT = {
      'panel.label': ['自动代码审查', 'Auto code review'],
      'page.title': ['自动代码审查', 'Auto code review'],
      'page.subtitle': ['监控最近贡献的 GitLab 项目，自动审查新提交并创建修复 MR（不会自动合并）。', 'Reviews new commits in recently contributed GitLab projects and opens fix MRs (never auto-merges).'],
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
      'action.starting': ['正在启动…', 'Starting…'],
      'action.cancel': ['取消', 'Cancel'],
      'action.previewHint': ['预览（dry-run，不修改状态、不推送、不创建 MR）', 'Preview (dry run: no state changes, no pushes, no MRs)'],
      'actions.hint': ['预览：不改状态、不推送；立即运行：会推送分支并创建指派给本人的 MR；建立基线：跳过未审查提交。', 'Preview: no state changes or pushes; Run now: pushes branches and opens MRs assigned to you; Baseline: skips unreviewed commits.'],
      'action.runHint': ['立即运行（会推送分支并创建指派给本人的 MR）', 'Run now (pushes branches and opens MRs assigned to you)'],
      'action.baselineHint': ['建立基线（把当前分支 tips 标为已见，跳过未审查提交）', 'Baseline (marks current branch tips as seen and skips unreviewed commits)'],
      'baseline.confirmText': ['建立基线会把所有监控分支当前的 tip 标记为已审查，跳过这些未审查的提交，也不会创建 MR。确认继续？', 'Baseline marks the current tip of every monitored branch as reviewed and skips those unreviewed commits; no MRs are created. Continue?'],
      'notice.preview': ['已启动预览任务。', 'Preview job started.'],
      'notice.run': ['已启动运行任务。', 'Run job started.'],
      'notice.baseline': ['已启动基线任务。', 'Baseline job started.'],
      'section.summary': ['摘要', 'Summary'],
      'section.job': ['当前任务', 'Current job'],
      'section.jobResult': ['最近任务结果', 'Latest job result'],
      'section.pending': ['待重试 MR', 'Pending MR retries'],
      'section.projects': ['监控项目', 'Projects'],
      'section.projectsCount': ['共 {{count}} 个项目', '{{count}} projects'],
      'section.recent': ['最近运行', 'Recent runs'],
      'section.recentCount': ['最近 {{count}} 条', 'Last {{count}}'],
      'section.logs': ['运行日志', 'Run logs'],
      'stats.projects': ['监控项目', 'Monitored projects'],
      'stats.projectsSub': ['范围内 {{inScope}} · 共 {{total}}', '{{inScope}} in scope · {{total}} total'],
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
      'projects.emptyHint': ['请检查 config.json 与凭据（glab/GITLAB_TOKEN），然后建立基线或等待调度运行。', 'Check config.json and credentials (glab/GITLAB_TOKEN), then establish a baseline or wait for the scheduler.'],
      'projects.defaultBranch': ['默认分支', 'Default branch'],
      'projects.branches': ['{{count}} 个分支', '{{count}} branches'],
      'projects.commits': ['{{count}} 个提交', '{{count}} commits'],
      'projects.reviewed': ['已审查 {{count}} 个提交', '{{count}} commits reviewed'],
      'projects.inScope': ['监控中', 'In scope'],
      'projects.outScope': ['范围外', 'Out of scope'],
      'projects.lastScanned': ['最近扫描', 'Last scanned'],
      'projects.neverScanned': ['尚未扫描', 'Never scanned'],
      'projects.error': ['最近错误', 'Last error'],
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
      'footer.hint': ['调度由 config.json 的 schedule.cron/timeZone 或插件行配置 scheduler.cron/timeZone 决定（行配置优先）；修改调度后需重载插件生效。审查范围由 gitlab.authorScope（all/self）控制；其他设置在下次任务开始时自动读取生效。', 'Scheduling comes from schedule.cron/timeZone in config.json or scheduler.cron/timeZone in the plugin row (row config wins); reload the plugin after changing the schedule. Review scope is controlled by gitlab.authorScope (all/self); other settings are read automatically when the next job starts.'],
      'footer.notFound': ['未找到 config.json；请先按 README 创建配置。', 'config.json not found; create it as described in the README.'],
      'duration.s': ['{{seconds}} 秒', '{{seconds}}s'],
      'duration.ms': ['{{minutes}} 分 {{seconds}} 秒', '{{minutes}}m {{seconds}}s'],
      'duration.hm': ['{{hours}} 时 {{minutes}} 分', '{{hours}}h {{minutes}}m'],
    };

    const ZH = {};
    const EN = {};
    for (const key of Object.keys(DICT)) {
      ZH[key] = DICT[key][0];
      EN[key] = DICT[key][1];
    }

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
      return h(PageBoundary, null, h(DashboardView, props));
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
              const name = asString(project.pathWithNamespace) || ('#' + String(project.id !== undefined ? project.id : index));
              const url = buildProjectUrl(baseUrl, project.pathWithNamespace);
              const inScope = project.inScope !== false;
              const lastError = project.lastError;
              const scanned = project.lastScannedAt ? t('projects.lastScanned') + ' ' + formatDateTime(project.lastScannedAt) : t('projects.neverScanned');
              return h('div', { className: 'ar-row', key: asString(project.id) + '-' + name + '-' + index },
                h('div', { className: 'ar-row-main' },
                  url !== ''
                    ? h('a', { className: 'ar-row-title ar-link', href: url, target: '_blank', rel: 'noopener noreferrer', title: t('link.newTab') }, name)
                    : h('span', { className: 'ar-row-title' }, name),
                  h('span', { className: 'ar-badge' + (inScope ? ' ar-badge-success' : '') }, inScope ? t('projects.inScope') : t('projects.outScope'))),
                h('div', { className: 'ar-row-meta' },
                  h('span', { className: 'ar-meta-item' }, t('projects.defaultBranch') + ' ', h('code', { className: 'ar-code' }, asString(project.defaultBranch) || '—')),
                  h('span', { className: 'ar-meta-item' }, t('projects.branches', { count: asNumber(project.branchCount, 0) })),
                  h('span', { className: 'ar-meta-item' }, t('projects.reviewed', { count: asNumber(project.reviewedCommits, 0) })),
                  h('span', { className: 'ar-meta-item' }, scanned)),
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

    function DashboardView() {
      const t = useT();
      const [snapshot, setSnapshot] = React.useState(null);
      const [loading, setLoading] = React.useState(true);
      const [loadError, setLoadError] = React.useState(null);
      const [refreshing, setRefreshing] = React.useState(false);
      const [pollEpoch, setPollEpoch] = React.useState(0);
      const [actionBusy, setActionBusy] = React.useState(false);
      const [actionKind, setActionKind] = React.useState(null);
      const [actionError, setActionError] = React.useState(null);
      const [notice, setNotice] = React.useState('');
      const [confirmBaseline, setConfirmBaseline] = React.useState(false);
      const [now, setNow] = React.useState(Date.now());
      const aliveRef = React.useRef(true);
      const inflightRef = React.useRef(false);
      const pendingRefreshRef = React.useRef(false);
      const actionAbortRef = React.useRef(null);
      const confirmButtonRef = React.useRef(null);
      const baselineButtonRef = React.useRef(null);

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
      }, [pollEpoch]);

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

      React.useEffect(function focusBaselineConfirm() {
        if (!confirmBaseline) return;
        const target = confirmButtonRef.current;
        if (target && typeof target.focus === 'function') {
          try { target.focus(); } catch (_) { /* ignore */ }
        }
      }, [confirmBaseline]);

      const jobRunning = currentStatus === 'running';
      const busy = jobRunning || refreshing || actionBusy;

      const cancelBaseline = function cancelBaseline() {
        setConfirmBaseline(false);
        const target = baselineButtonRef.current;
        if (target && typeof target.focus === 'function') {
          try { target.focus(); } catch (_) { /* ignore */ }
        }
      };

      const onRefresh = function onRefresh() {
        if (busy || pendingRefreshRef.current) return;
        setActionError(null);
        setNotice('');
        setConfirmBaseline(false);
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
        setConfirmBaseline(false);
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
                return Object.assign({}, prev, { job: nextJob });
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

      if (loading && !snapshot) {
        return h('div', { className: 'ar-page' },
          h('div', { className: 'ar-inner' },
            h('header', { className: 'ar-header' },
              h('h1', { className: 'ar-title' }, t('page.title'))),
            h('div', { className: 'ar-state' },
              h('div', { className: 'ar-spinner', 'aria-hidden': 'true' }),
              h('span', null, t('loading')))));
      }

      if (!snapshot) {
        return h('div', { className: 'ar-page' },
          h('div', { className: 'ar-inner' },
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
      const projects = asArray(snap.projects);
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

      const totalProjects = asNumber(state.totalProjects, projects.length);
      const inScopeProjects = asNumber(state.inScopeProjects, projects.filter(function inScopeCount(entry) {
        const project = asObject(entry);
        return project === undefined || project.inScope !== false;
      }).length);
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
      const lastRunSub = hasStateError ? '' : (state.lastBaselineAt ? t('stats.lastBaseline', { time: formatDateTime(state.lastBaselineAt) }) : '');

      const schedulerEnabled = scheduler.enabled !== false;
      const scheduleTimeZone = asString(scheduler.timeZone);
      let scheduleText = t('meta.scheduleUnavailable');
      if (!schedulerEnabled) {
        scheduleText = t('meta.scheduleDisabled');
      } else if (scheduler.nextRunAt) {
        const formattedNext = formatDateTime(scheduler.nextRunAt, scheduleTimeZone || undefined);
        scheduleText = formattedNext + (scheduleTimeZone ? ' (' + scheduleTimeZone + ')' : '');
      }
      const scheduleSubParts = [];
      if (asString(scheduler.cron) !== '') scheduleSubParts.push(t('meta.cron', { cron: asString(scheduler.cron) }));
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
            h('button', { type: 'button', className: 'ar-btn ar-btn-primary', onClick: function runNow() { runAction('run'); }, disabled: busy, 'aria-busy': startingRun ? 'true' : undefined, title: t('action.runHint') }, startingRun ? t('action.starting') : t('action.run')),
            h('button', { type: 'button', ref: baselineButtonRef, className: 'ar-btn ar-btn-warn', onClick: function askBaseline() {
              if (busy) return;
              setActionError(null);
              setNotice('');
              setConfirmBaseline(true);
            }, disabled: busy, 'aria-busy': startingBaseline ? 'true' : undefined, 'aria-expanded': confirmBaseline ? 'true' : undefined, title: t('action.baselineHint') }, startingBaseline ? t('action.starting') : t('action.baseline'))),
          h('p', { className: 'ar-hint ar-actions-hint' }, t('actions.hint')),
          confirmBaseline ? h('div', {
            className: 'ar-confirm',
            role: 'alertdialog',
            'aria-label': t('action.baseline'),
            onKeyDown: function onConfirmKeyDown(event) {
              if (event.key === 'Escape' || event.key === 'Esc') {
                event.preventDefault();
                event.stopPropagation();
                cancelBaseline();
              }
            },
          },
            h('div', { className: 'ar-confirm-text' }, t('baseline.confirmText')),
            h('div', { className: 'ar-confirm-actions' },
              h('button', { type: 'button', className: 'ar-btn', onClick: cancelBaseline, disabled: actionBusy }, t('action.cancel')),
              h('button', { type: 'button', ref: confirmButtonRef, className: 'ar-btn ar-btn-warn', onClick: function confirmBaselineAction() { runAction('baseline'); }, disabled: busy, 'aria-busy': startingBaseline ? 'true' : undefined }, startingBaseline ? t('action.starting') : t('action.baselineConfirm')))) : null,
          actionError ? h('div', { className: 'ar-banner ar-banner-error', role: 'alert' },
            h('p', { className: 'ar-banner-text' }, actionErrorTextValue || t('error.generic'))) : null,
          notice !== '' ? h('div', { className: 'ar-banner ar-banner-success', role: 'status' },
            h('p', { className: 'ar-banner-text' }, notice)) : null,
          h('section', { className: 'ar-stats', 'aria-label': t('section.summary') },
            h(StatCard, { label: t('stats.projects'), value: hasStateError ? '—' : String(inScopeProjects) + ' / ' + String(totalProjects), sub: hasStateError ? t('state.unavailable') : t('stats.projectsSub', { inScope: inScopeProjects, total: totalProjects }) }),
            h(StatCard, { label: t('stats.lastRun'), value: lastRunValue, sub: lastRunSub }),
            h('div', { className: 'ar-stat' },
              h('div', { className: 'ar-stat-label' }, t('stats.latestRun')),
              !hasStateError && latestStats
                ? h(Metrics, { items: latestItems })
                : h('div', { className: 'ar-stat-value ar-stat-value-muted' }, hasStateError ? t('state.unavailable') : t('stats.latestRunNone')),
              latestStats && latestStats.runId !== '' ? h('div', { className: 'ar-stat-sub ar-mono' }, latestStats.runId) : null),
            h(StatCard, { label: t('stats.pending'), value: hasStateError ? '—' : String(pendingCount), sub: hasStateError ? t('state.unavailable') : (pendingCount > 0 ? t('stats.pendingSub') : t('stats.pendingNone')), tone: pendingCount > 0 ? 'warn' : '' })),
          jobRunning ? h(JobRunningPanel, { job: job, now: now, t: t }) : null,
          jobStatus === 'failed' && job.error ? h(JobFailedPanel, { job: job, t: t }) : null,
          jobStatus === 'success' && jobResultObj !== undefined ? h(JobResultPanel, { job: job, t: t }) : null,
          h(PendingMrsSection, { pendingMrs: pendingMrs, t: t }),
          h(ProjectsSection, { projects: projects, baseUrl: baseUrl, unavailable: hasStateError, t: t }),
          h(RecentSection, { recent: recent, limit: recentLimit, unavailable: hasStateError, t: t }),
          h('footer', { className: 'ar-footer' },
            h('p', null, t('footer.config', { path: configPath || '—' })),
            !configExists ? h('p', { className: 'ar-error-text' }, t('footer.notFound')) : null,
            asString(config.stateDir) !== '' ? h('p', null, t('footer.stateDir', { path: asString(config.stateDir) })) : null,
            h('p', null, t('footer.hint')))));
    }

    const CSS = [
      ".ar-page{height:100%;box-sizing:border-box;overflow:auto;padding:24px 28px 48px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);font-size:13px;line-height:1.55;}",
      ".ar-inner{display:flex;flex-direction:column;gap:16px;min-width:0;max-width:1080px;margin:0 auto;}",
      ".ar-header{display:flex;flex-direction:column;gap:8px;}",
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
      ".ar-panel-icon{display:inline-flex;align-items:center;justify-content:center;flex:none;color:inherit;line-height:0;}",
      "@media (max-width:720px){",
      "  .ar-page{padding:16px 14px 32px;}",
      "  .ar-stats{grid-template-columns:repeat(auto-fit,minmax(160px,1fr));}",
      "  .ar-meta-row{flex-direction:column;align-items:flex-start;gap:2px;}",
      "  .ar-meta-label{min-width:0;}",
      "  .ar-log{height:180px;}",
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
        if (!slots || typeof slots.inject !== 'function' || typeof slots.register !== 'function') return;
        try {
          slots.inject('sidebar.panellist', function sidebarPanel() {
            return slots.register({
              name: 'sidebar.panellist',
              id: 'dsh-auto-review',
              order: 12,
              label: function panelLabel() { return translate('panel.label'); },
            }, PanelIcon);
          });
          slots.inject('main', function mainPanel() {
            return slots.register({ name: 'main', key: 'dsh-auto-review', locale: NS }, DashboardPage);
          });
        } catch (error) {
          try { console.error('[dsh-auto-review] slot registration failed', error); } catch (_) { /* ignore */ }
        }
      },
    };
  },
});

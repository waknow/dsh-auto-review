# auto-review DSH 插件契约（Plugin mode）

> 目标：把现有自动审查工具包装为 DSH Web profile 的插件 bundle：`@local/dsh-auto-review`（row id `dsh-auto-review`）。保留现有 CLI 与核心模块，Host 插件直接复用 `src/` 核心，新增侧边栏仪表盘页面、`auto_review` Agent 工具与内置夜间调度器。

## 1. 包与文件归属

- 包名：`@local/dsh-auto-review`；bundle row id：`dsh-auto-review`（不能叫 `auto-review`，已被内置授权审查插件占用）。
- 工作目录：`/home/zhumq/projects/tools/auto-review`（同时是该 bundle 的 checkout；`plugin_manager install_bundle` 以 link 方式安装）。
- Lead 负责：`package.json`、`cordis.patch.yml`、`index.js`、`host/**`、`src/**`、`README.md`、`docs/**`、`config*.json`、`bin/**`、安装与联调。
- plugin-ui 负责（只允许写这 4 个文件）：`client.js`、`icon.svg`、`locale/en.json`、`locale/zh.json`。
- plugin-tester 负责（只允许写这些新文件）：`test/schedule.test.js`、`test/plugin.test.js`、`test/helpers/plugin-harness.js`（可 import 现有 `test/helpers/mock-gitlab.js`、`git-fixture.js`，不要改现有测试/helper；需要改动先告诉 Lead）。
- 环境：DSH Web GUI `http://127.0.0.1:3081`，profile `web`；`config.json` 与 state 已存在（baseline 10 项目/30 分支）；现有外部 crontab 在插件验证后由 Lead 卸载，改由插件内置调度器负责。

## 2. Host HTTP API（供 Client UI 与测试；路由前缀 `/auto-review`，注册到 `ctx.webServer`）

- 所有响应为 JSON envelope：成功 `{ "ok": true, "value": <payload> }`；失败 `{ "ok": false, "error": { "code": "...", "message": "..." } }`。
- Client 使用文档相对路径 `fetch('auto-review/status')`（GUI 带 `<base href="./">`）。
- 校验：POST 必须 `Content-Type: application/json`；若带 `Origin` 头，host 必须与 `Host` 头一致（同源）；不使用 loopback 限制（允许 tailscale 访问）。

### GET `/auto-review/status` → `StatusSnapshot`

```json
{
  "plugin": { "name": "@local/dsh-auto-review", "version": "0.2.0" },
  "config": {
    "configPath": "/home/zhumq/projects/tools/auto-review/config.json",
    "configExists": true,
    "gitlab": { "baseUrl": "https://gitlab.next-stage.com.cn", "username": "zhumq", "authorScope": "all", "projectLookbackDays": 30 },
    "review": { "backend": "dsh", "timeoutMs": 900000, "maxCommitsPerReview": 20, "maxDiffBytes": 120000 },
    "output": { "targetBranch": "source", "assignToSelf": true, "requestSelfReview": true, "createIssueWhenNoFix": true, "branchPrefix": "auto-review/" },
    "stateDir": "~/.local/state/auto-review", "logDir": "~/.local/state/auto-review/logs"
  },
  "configError": null,
  "state": { "lastRunAt": "ISO|null", "lastBaselineAt": "ISO|null", "totalProjects": 10, "inScopeProjects": 10, "pendingMrs": 0, "lastRunSummary": {} },
  "projects": [ { "id": 145, "pathWithNamespace": "rdc/pegasus", "defaultBranch": "master", "branchCount": 5, "reviewedCommits": 12, "inScope": true, "lastScannedAt": "ISO|null", "lastReviewedAt": "ISO|null", "lastError": null } ],
  "pendingMrs": [ { "projectId": 145, "pathWithNamespace": "rdc/pegasus", "sourceBranch": "auto-review/...", "targetBranch": "master", "createdAt": "ISO" } ],
  "scheduler": { "enabled": true, "cron": "30 2 * * *", "timeZone": "Asia/Shanghai", "nextRunAt": "ISO|null", "lastTriggeredAt": "ISO|null", "lastError": null },
  "job": { "status": "idle", "kind": null, "startedAt": null, "finishedAt": null, "error": null, "logs": [], "result": null },
  "recent": [ {
    "runId": "20261217-170126-4c20", "startedAt": "ISO", "finishedAt": "ISO", "dryRun": false,
    "projects": 10, "reviewedBranches": 1, "mrs": 1, "issues": 0, "errors": 0,
    "mrsList": [ { "project": "rdc/pegasus", "branch": "master", "sourceBranch": "auto-review/...", "targetBranch": "master", "title": "...", "web_url": "...", "iid": 1 } ],
    "issuesList": [ { "project": "rdc/pegasus", "branch": "master", "title": "...", "web_url": "...", "iid": 1 } ],
    "errorList": [ { "project": "rdc/pegasus", "branch": "master", "stage": "review", "error": "..." } ],
    "reviews": [ { "project": "rdc/pegasus", "branch": "master", "verdict": "fixed", "summary": "...", "mrUrl": "...", "issueUrl": null, "commitSha": "..." } ]
  } ],
  "recentLimit": 5
}
```

- `job.status`: `idle` | `running` | `success` | `failed`；`job.kind`: `run` | `preview` | `baseline` | null；`logs` 为最近 100 行日志（字符串数组）。`job.result` 为 `JobResult`（见下）或 null。
- `recent`：从 `runs/<runId>/report.json` 读取最近 5 条真实运行（不含 dry-run）；无则 `[]`。
- `scheduler` 来自内置 `CronScheduler`；`nextRunAt` 为下一次计划运行的 UTC ISO 时间。

### POST `/auto-review/run`  body: `{ "dryRun"?: boolean, "projects"?: string[] }`

- 异步启动 job：`dryRun=true` → kind=`preview`；否则 kind=`run`。立即返回 `{ "ok": true, "value": { "job": <JobSnapshot> } }`。
- 已有 job 在运行 → HTTP 409 + `{ "ok": false, "error": { "code": "busy", "message": "..." } }`。

### POST `/auto-review/baseline`  body: `{ "projects"?: string[] }`

- 异步启动 `baseline` job；立即返回 `{ "ok": true, "value": { "job": <JobSnapshot> } }`；忙时同上 409。

### `JobResult`（`job.result`，也用于 `auto_review` 工具返回值）

```json
{
  "ok": true, "kind": "run", "runId": "...", "startedAt": "ISO", "finishedAt": "ISO", "dryRun": false,
  "projects": 10, "okProjects": 9, "partialProjects": 1, "failedProjects": 0,
  "reviewedBranches": 1, "mrCount": 1, "issueCount": 0, "pendingMrs": 0,
  "mrs": [ { "project": "rdc/pegasus", "branch": "master", "sourceBranch": "...", "targetBranch": "master", "title": "...", "web_url": "...", "iid": 1 } ],
  "issues": [ { "project": "rdc/pegasus", "branch": "master", "title": "...", "web_url": "...", "iid": 1 } ],
  "errors": [ { "project": "rdc/pegasus", "branch": "master", "stage": "review", "error": "..." } ],
  "baseline": null,
  "planned": null,
  "logFile": "/home/.../logs/run-....log"
}
```

- `preview`：`dryRun=true`，`planned = [{ project, pathWithNamespace, branches: [{ branch, headSha, baseSha, commits: [{ sha, shortSha, subject }] }] }]`，不改 state、不推送、不建 MR。
- `baseline`：`baseline = { projects: 10, branches: 30, errors: [...] }`，不审查、不 clone。
- 异常（token 缺失、GitLab API 不可用、配置非法）：job.status=`failed`，`error={code,message}`，`result.ok=false`。

## 3. Agent 工具 `auto_review`

- 名称：`auto_review`；通过 `ctx.inject(['tools'], toolCtx => toolCtx.effect(() => toolCtx.tools.register(tool)))` 注册（参考 `dsh-gitlab/host/tool.js`）。
- parameters：`{ type:'object', properties: { action: { type:'string', enum:['status','preview','run','baseline'], description:'...' }, projects: { type:'array', items:{ type:'string' }, description:'Optional GitLab project ids or path_with_namespace values.' } }, additionalProperties:false }`，`action` 默认 `status`。
- 返回值：`action=status` → `{ ok:true, action:'status', ...StatusSnapshot }`；`preview/run/baseline` → `{ ok:true, action, ...JobResult }`；忙/失败 → `{ ok:false, action, error:{code,message} }`（不要对预期错误 throw）。
- output：`{ schema: { type:'object', additionalProperties:true }, render(args, value) { return [{ type:'text', text }] } }`；render 输出简洁文本：状态摘要（项目数、上次运行、调度下次运行、最近 MR/错误、当前 job）/ 运行结果（项目统计、MR 链接、Issue 链接、错误、日志路径）/ 预览计划（最多展示若干分支与提交）/ 基线结果。
- 工具描述中说明副作用：`run` 会推送分支并创建指派给本人的 MR；`baseline` 会把当前分支 tips 标为已见（跳过未审查提交）；`preview` 无副作用。
- `isConcurrencySafe()` 返回 false。

## 4. 调度器（Host）

- 配置来源：插件 row config `scheduler: { enabled: true, cron: '', timeZone: 'Asia/Shanghai', runOnStart: false }`；`cron` 为空时取 `config.json` 的 `schedule.cron`；`timeZone` 取 row config → `config.json` `schedule.timeZone` → `Asia/Shanghai`。
- 使用 `setTimeout` 计算下一次匹配时间；到点若空闲则执行 `run` job，忙则跳过并记日志；执行后计算下一次。插件卸载/重载时清理定时器。
- 仅当 DSH Host 进程在运行时才会触发；不会补跑停机期间错过的触发（runOnStart 默认 false）。
- `nextCronOccurrence(expression, fromDate, timeZone)` 在 `src/schedule.js` 实现（支持 5 字段 cron 的 `*`、列表、范围、步长与 `@daily` 等简写），带单元测试。

## 5. Client UI（plugin-ui 负责）

- `client.js` 模块格式：`window.__ModuleLoader__.load({ id: '@local/dsh-auto-review', factory(require) { const React = require('react'); const h = React.createElement; ...; return { inject: ['slots','locale'], apply(ctx) { ... } }; } });`
- 注册槽位：
  - `sidebar.panellist`：`{ name:'sidebar.panellist', id:'dsh-auto-review', order: 12, label: () => T('panel.label') }`，组件为 `PanelIcon`（当前色 inline SVG，尺寸取 `props.size ?? 18`）。
  - `main`：`{ name:'main', key:'dsh-auto-review', locale: NS }`，组件为 `DashboardPage`。
- 不注册 `settings.section`；不引入或 `require` 任何 `@deepseek-ai/dsh-client-*` 包；React 只从 `require('react')` 取。
- 样式：在 `ctx.effect` 中向 `<head>` 注入 `<style data-plugin-css="dsh-auto-review">`（卸载时移除）；选择器统一 `ar-` 前缀；只用 `--dsw-alias-*` 主题变量（可带 fallback，但不要写死明暗主题的纯色背景/文字色）；布局参考 DSH 设置/管理页（卡片分组、表格/列表、圆角、间距）。
- 页面行为（中文/英文，跟随 `navigator.language`，并提供本地 `translate` 回退；同时 `ctx.locale.register(NS, { zh, en })`）：
  - 挂载即 GET `auto-review/status`；job 运行中每 2s 轮询，空闲时每 10s 轮询；卸载清理 timer 与 AbortController。
  - 顶部：标题「自动代码审查 / Auto code review」、状态徽标（空闲/运行中/成功/失败）、下次调度时间（显示本地时间 + timeZone）、配置路径。
  - 操作按钮：刷新、预览（POST run `{dryRun:true}`）、立即运行（POST run `{}`）、建立基线（先内联二次确认，再 POST baseline）；job 运行中或请求进行中禁用按钮；请求失败/409 busy 显示明确错误文本。
  - 摘要卡片：监控项目（inScope/total）、上次运行时间、最近运行统计（审查分支/MR/Issue/错误）、待重试 MR 数。
  - 运行中面板：kind 标签、已运行秒数（可用 1s 本地计时）、日志尾部（最后 ~30 行，等宽字体、可滚动、固定高度）。
  - 项目列表：每行项目 path_with_namespace、默认分支、分支数、已审查提交数、监控状态、最近扫描时间、lastError（错误色）；项目名可链接到 `${config.gitlab.baseUrl}/${pathWithNamespace}`（新标签打开，若 baseUrl 可用）。
  - 最近运行：最多 5 条（recent），显示 runId/时间、统计、MR 链接、Issue 链接、错误摘要；无记录时显示空状态。
  - 待重试 MR（pendingMrs）非空时显示提示列表。
  - 底部提示：配置文件位置；说明修改 config.json 后重载插件生效。
  - 空/加载/错误/配置读取失败（status.configError）状态都要有可读提示；`job.status==='failed'` 显示错误信息与日志尾部。
- `icon.svg`：36x36 `viewBox="0 0 36 36"`，原创、简洁、可辨识的代码审查图标（如代码花括号/分支 + 对勾），透明背景，无 `<style>`/`<script>`/`<text>`/`<image>`/`foreignObject`，大小 <256KiB；与侧边栏 18px 图标视觉一致。
- `locale/en.json` / `locale/zh.json`：`{ "meta": { "title": "...", "description": "..." } }`。标题：en `Auto code review`，zh `自动代码审查`；描述说明：监控最近贡献的 GitLab 项目、夜间自动审查并创建指派给本人的修复 MR；提供 `auto_review` 工具、侧边栏仪表盘与内置夜间调度；依赖 config.json 与 DSH/代理环境；不自动合并。不要写 `meta.detail`。

## 6. 测试（plugin-tester 负责）

- `test/schedule.test.js`：`parseCronExpression`、`nextCronOccurrence` 覆盖 `30 2 * * *`、列表/范围/步长、`@daily`、周日 0/7、月份/日期边界、时区（Asia/Shanghai 与跨 UTC 日期、DST 时区如 America/New_York 基本断言）、非法表达式抛错。
- `test/plugin.test.js`：用 fake Cordis ctx（含 `webServer.register`、`effect`、`inject`、`tools.register`、`logger`）或直接测 `AutoReviewService`/路由 handler/tool 定义：
  - `AutoReviewService.status()` 初始状态（config/state/projects/scheduler/job/recent）；
  - `baseline` → `run`（Mock GitLab + 本地裸仓库 + 假审查器）产生 MR、job 状态 success、logs 非空、result 字段完整、state 更新；
  - `preview`：不改 state、result.planned 含分支与提交；
  - 并发：job 运行中再次触发返回 busy（路由 409 / service 返回 busy）；
  - 路由：GET status envelope、POST run/baseline、错误方法/非法 JSON/跨源 Origin 拒绝；
  - 工具：`buildAutoReviewTool(service)` 的 action=status/preview/run/baseline 与 render 文本包含关键信息；
  - 调度器：可注入 fake timer/clock 的 `CronScheduler` 验证按时触发、忙时跳过、stop 清理（若接口不允许注入则直接测 nextRunAt 计算）。
- 测试独立临时目录、不依赖外网/真实 GitLab，跑完清理。运行 `node --test test/schedule.test.js test/plugin.test.js` 与 `npm test` 全部通过。

## 7. 验收与验证（Lead）

- 安装 bundle：`plugin_manager install_bundle target=/home/zhumq/projects/tools/auto-review`，检查返回 `application`/`warnings`；`list_plugins`/`GET /auto-review/status` 确认插件行与调度器已激活。
- 用 Playwright 打开 `http://127.0.0.1:3081`，验证侧边栏入口、仪表盘渲染、状态数据、预览/刷新交互、明暗主题与中英文；检查无 console 错误/槽位崩溃。
- 新会话验证 `auto_review` 工具可见可用（或通过工具单测 + 实际会话）；卸载外部 crontab，确认仅插件调度器生效。
- UX 审查：由独立子 agent 通过浏览器检查发现性、主流程、反馈与视觉一致性，修复合理问题。

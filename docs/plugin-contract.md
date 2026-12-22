# auto-review DSH 插件契约（当前）

> `@local/dsh-auto-review`（row id `dsh-auto-review`）是 DSH Web profile 的插件 bundle。插件以工作区项目为维护对象，作为 DSH 自动化任务（Schedule）的上层维护者与审查会话协议服务：定时/手动会话自身执行模型审查，通过 `prepare/report/finish` 工具由插件完成扫描、临时 worktree、交付、状态与清理。

## 1. 包与文件归属

- 包名：`@local/dsh-auto-review`；bundle row id `dsh-auto-review`；工作目录 `/home/zhumq/projects/tools/auto-review`（link 安装）。
- Host：`index.js`、`host/**`、`src/**`；Client：`client.js`、`icon.svg`、`locale/*.json`；配置样例 `config.example.json`；文档 `README.md`、`docs/**`。
- 插件不再调用 `dsh` 可执行文件，不包含独立 CLI/cron 入口。

## 2. 依赖的 DSH 服务

- 必需（定时协议/插件主机）：`webServer`（路由）、`tools`（auto_review 工具）、`workspaceRegistry`（工作区项目）、`schedule`（自动化任务）。
- 手动 `run` 入口额外需要：`agents`（打开审查会话）、`agentPresets`（挂载 preset）、`agentDefaultModel`（默认模型选择）、`sessionController`（投递工作流提示词）、`sessions`/`sessionTitle`/`fs`（可选）。插件不再依赖 `worktrees`/`workingDirectory`/`subagents`，也不再等待审查 turn。
- 定时任务会话由 DSH Schedule 按受管任务的 `target` 创建，本身即审查会话；手动入口通过 `openReviewSession`：`ctx.agents.create`（`meta.cwd`=项目目录、`setup: presets.mount`）→ `workspace.attachSession(sessionId)` → 可选 `sessionTitle.rename` → `sessionController.prompt` 投递工作流提示词后立即返回。

## 3. HTTP API（前缀 `/auto-review`，注册到 `ctx.webServer`）

- 响应 envelope：成功 `{ ok:true, value }`；失败 `{ ok:false, error:{ code, message } }`。
- 校验：POST 需 `Content-Type: application/json`；带 `Origin` 时须与 `Host` 同源。
- `GET /status`：`StatusSnapshot`：
  - `plugin`、`config`（新配置结构摘要）、`configError`、`state`（lastRunAt/lastBaselineAt/totalProjects/inScopeProjects/disabledProjects/pendingMrs/activeReviews/lastRunSummary）、`stateFile`、`logDir`、`runsDir`。
  - `activeReviews[]`：`runId, workspaceId, projectTitle, path, branch, baseSha, headSha, phase, source, startedAt, updatedAt, stale, worktreePath`。
  - `projects[]`：`workspaceId, id, title, path, pathWithNamespace, remoteUrl, eligible, skipReason, skipDetail, duplicateOf, defaultBranch, branchCount, reviewedCommits, inScope, reviewEnabled, lastScannedAt, lastReviewedAt, lastError, lastReviewStatus, lastReviewVerdict, lastReviewRunId, lastReviewFinishedAt, lastReviewError, activeReview, taskId, taskStatus, taskNextRunAt`。
  - `scheduler`：`{ mode:'dsh', source:'dsh-schedule', available, enabled, cron, timeZone, nextRunAt, lastTriggeredAt, lastError, tasks:[{ taskId, workspaceId, title, projectTitle, projectPath, status, active, cron, timeZone, scheduledAt, updatedAt, lastDeliveryAt }], rowOverrides, syncing }`。
  - `pendingMrs[]`、`job`（status/kind/startedAt/finishedAt/error/logs/result）、`recent[]`（最近 5 条真实运行）、`recentLimit`。
- `POST /project` body `{ workspaceId, enabled }`：手动启用/停用项目审查，写入 `state.json` 的 `reviewEnabled` 并重新同步受管任务，返回 `{ project:{ workspaceId, title, reviewEnabled }, scheduler }`；参数非法 400、未知/跳过项目 400/404、任务运行中 409。
- `POST /run` body `{ dryRun?, projects? }`：异步启动 `preview`（dryRun）或手动 `run`（为可维护项目打开审查会话后立即完成）；忙 409。
- `POST /baseline` body `{ projects? }`：异步启动 baseline。
- `POST /sync`：重新同步受管 Schedule 任务，返回 `{ scheduler }`。
- `GET /config`：`{ path, exists, config:<EditableConfig>, tokenConfigured, scheduler }`；token 始终返回空串。
- `POST /config` body `{ config, clearToken? }`：按 `EDITABLE_CONFIG_SCHEMA` 校验，保留未知字段与既有 token，原子写入（0600）后重新同步 Schedule；校验失败 400 `invalid-config`。
- `JobResult`（job.result / auto_review run/preview/baseline 返回值）：含 `ok, kind, runId, startedAt, finishedAt, dryRun, projects, okProjects, partialProjects, failedProjects, reviewedBranches, mrCount, issueCount, pendingMrs, mrs[], issues[], errors[], reviews[], baseline, planned, logFile`。`planned` 结构：`[{ project, workspaceId, title, path, pathWithNamespace, branches:[{ branch, headSha, baseSha, commits:[{sha,shortSha,subject}] }] }]`。`reviews[]` 含 `reviewSessionId`、MR/Issue 链接、commitSha。

## 4. Agent 工具 `auto_review`

- 通过 `ctx.inject(['tools'], ...)` 注册；parameters：`{ action: 'status'|'preview'|'run'|'baseline'|'sync', projects?: string[] }`，默认 `status`。
- `projects` 匹配工作区项目 id/标题/路径/basename（支持 `*`）。
- parameters：`{ action, projects?, workspaceId?, runId?, phase?, message?, verdict?, summary?, findings?, changed_files?, tests_run?, notes?, report? }`；action 支持 `status|preview|run|baseline|sync|prepare|report|finish`。
- 返回值：`status` 为 `{ ok:true, action:'status', ...StatusSnapshot }`；`preview/run/baseline` 为 `{ action, ...JobResult }`；`sync` 为 `{ ok:true, action:'sync', scheduler }`；`prepare` 返回 `{ ok, action:'prepare', done, runId, project, branch?, baseSha?, headSha?, commits?, worktree?, diff?, prompt?, baselineOnly?, message?, error? }`（`runId` 重复调用幂等，`done=true` 表示无待审分支）；`report` 返回相位心跳确认；`finish` 接收报告字段或 `report` 对象，由插件校验/提交/推送/MR/Issue/清理并返回交付结果；预期错误以 `{ ok:false, action, error:{ code, message } }` 返回。
- output render 输出简洁文本摘要；`isConcurrencySafe()` 返回 false。

## 5. 自动化任务（Schedule）上层维护

- 每可维护工作区项目一条受管任务：标题 `自动代码审查 · <项目标题>`（≤120），prompt 要求会话通过 `auto_review {action:"prepare",projects:["<workspaceId>"]}` → 按返回 prompt/worktree 审查 → `report` → `finish` → 再次 `prepare` 直到 `done=true`，并带标记 `[managed-by:dsh-auto-review:<workspaceId>]`；target `{ kind:'new', create:{ cwd: project.path, agentPreset? } }`；timing `{ kind:'cron', cron:{ expression, time_zone } }`。
- 同步时机：controller start、配置保存、`auto_review sync`、`POST /sync`、`POST /project`。项目移除/不可维护时删除受管任务；旧版单任务标记删除；`schedule.enabled=false`、项目 `reviewEnabled=false` 或插件 dispose 时暂停受管任务（不再支持 builtin 回退）；项目重新启用后恢复或创建任务。
- 任务 id 映射保存于 `<stateDir>/dsh-schedule-tasks.json`。

## 6. 审查执行与 worktree

- `src/runner.js` 协议（服务层在 `withStateLock` 中调用）：
  - `prepareReview`：项目发现/启用校验 → 同 `runId` 幂等返回现有 active review，否则同项目锁/stale 清理/`runtime.maxParallel` 容量检查（超限 `busy`）→ 首次无 `lastRunAt` 且 `initialLookbackDays=0` 时只建基线（`done=true, baselineOnly=true`）→ `git fetch`/分支扫描/`scanner.planProject` → 取第一个未失败待审分支生成 diff/prompt、创建普通 `git worktree add -b <worktreeBranch> <repo>/.agents/worktrees/<name> <headSha>`、写 `state.activeReviews[runId]`、重试项目 pending MR。
  - `reportReview`：按 `runId` 更新 `phase/updatedAt/message`，不改 `seenRefs`。
  - `finishReview`：`normalizeReviewReport` 校验对象；非法返回 `invalid-report` 并保留 active/worktree；合法后检查 `git status --porcelain`（排除报告目录）判断真实改动：有改动 → bot 身份提交（含 `Auto-Review-Commit: <runId>` trailer）→ 推送 `auto-review/<...>` → 创建 MR（失败写 `pendingMrs`）；无改动有 findings → Issue（可选）；否则记录。成功/异常 `finally` 清理 worktree/临时分支与 active review，更新 `seenRefs`/`reviewedCommits`/`lastReview*`/`runs/<runId>/report.json`/`summary.md`；异常不推进 `seenRefs`。
- `src/review-session.js`：`openReviewSession` 仅用于手动 `run` 入口打开 DSH 会话（`ctx.agents.create` + `agentPresets.resolve/mount` + `workspace.attachSession` + 可选 `sessionTitle.rename`）；不创建 worktree、不等待 turn、不 dispose。
- `src/manual-review.js`：`launchManualReviewSessions` 为每个可维护项目调用 `openReviewSession` 并通过 `sessionController.prompt` 投递 `buildReviewSessionPrompt` 后立即返回；会话自行调用 prepare/report/finish。
- `src/reviewer.js`：`buildReviewPrompt`（分支级，指示在 worktree 工作并通过 `auto_review finish` 上报，禁止自行 commit/push）、`buildReviewSessionPrompt`（会话级 prepare/finish 闭环）、`normalizeReviewReport`/`parseReviewReport` 维护报告 schema；diff 截断与额外说明保留。

## 7. Client UI

- 不注册 `sidebar.panellist` 与独立 `main` 面板；在 DSH 自动化任务页面（`main` key `schedules`）内注入三类插件交互入口：
  - 页头操作区（「新建」旁）注入「自动代码审查」快捷按钮，点击切换到审查标签；
  - 状态标签栏注入「自动代码审查」标签；
  - 每条受管任务行（`aria-label` 以 `自动代码审查 · ` 开头）右侧注入「审查控制」按钮，点击切换到审查标签并定位、高亮对应项目卡片。
- 审查标签页占满标签栏以下可用高度：顶部标题 + 摘要条展示可维护/跳过项目数、下次运行与受管任务数、上次运行统计、待重试 MR；下方项目卡片网格主徽章显示审查状态（尚未审查/已扫描/已审查 N 个提交），仓库路径、自动化任务状态与最近扫描为次要信息，每张卡片提供「参与审查」`role=switch` 开关（调用 `POST /auto-review/project`，停用项目禁用预览/运行/基线并显示停用提示）与预览/运行/基线操作（运行与基线均内联确认），并显示最近错误；跳过项目折叠显示本地化原因（详情在 title/aria-label 与状态弹窗内联）。激活审查标签时隐藏页头快捷按钮与 Schedule 任务详情侧栏（返回任务列表时恢复），仅将原任务列表的搜索区/列表区/详情区设为 `inert` 与 `aria-hidden`，页头与标签栏保持可操作。
- 页头提供刷新与「状态与配置」弹窗；弹窗内复用原「运行状态」「配置」页签的全部功能，统计口径统一为可维护项目（eligible）而非旧 state.inScope，跳过项目仅显示路径与原因/详情，顶部操作明确作用于全部可维护项目且运行/基线均需确认，页签 ID 按视图加前缀避免重复。卸载或热重载时恢复原自动化任务页面组件、移除注入的按钮/属性与订阅。
- 运行状态：摘要卡片（工作区项目数、上次运行、最近统计、待重试 MR）、调度下次运行与受管任务数、当前任务/日志、待重试 MR、工作区项目列表（标题、路径、可维护/跳过原因、监控状态、参与审查开关、默认分支、分支数、已审查提交数、受管任务状态、最近错误）、最近运行（MR/Issue/错误链接）、底部配置/状态目录与提示。
- 配置页：按 `CONFIG_SECTIONS`（workspace/gitlab/review/output/runtime/schedule）编辑全部可编辑字段（文本/数字/布尔/下拉/列表/文本域/密码/token 清除），显示调度可用性、受管任务数、下次运行、插件行覆盖提示与调度错误；保存/重置/校验/未保存拦截。
- 样式使用 `ar-` 前缀与 `--dsw-alias-*` 主题 token；中英文跟随 DSH locale/浏览器语言。

## 8. 测试与验收

- `test/reviewer.test.js`：提示词与报告解析。
- `test/workspace.test.js`：remote 解析、工作区项目发现/过滤/跳过原因/重复仓库去重/remote 主机匹配/GitLab 元数据合并。
- `test/config.test.js`：配置加载/校验/token 掩码保存；ScheduleController 创建/更新/删除/暂停/旧任务清理/不可用状态/状态快照。
- `test/plugin.test.js`：baseline/preview、prepare/report/finish（修复 MR、无改动、needs_changes Issue、非法报告保留、finish 失败重试、stale/锁、并发上限与多项目并发、首次自动基线）、tool/routes（含 `POST /project` 项目开关、任务暂停/恢复与运行跳过）、手动 run 会话启动、plugin apply。
- `test/schedule.test.js`：cron 解析与下次触发计算。
- 验收：安装 bundle 后侧边栏无独立插件入口；自动化任务页头出现「自动代码审查」按钮，状态标签栏出现「自动代码审查」标签，受管任务行出现「审查控制」按钮；通过页头/标签/任务行进入审查视图后，可见摘要条与每个可维护工作区项目的独立审查控制卡片及状态/配置入口，任务行入口会定位并高亮对应项目；切回任务标签恢复任务列表与可访问性；项目卡片与运行状态项目行可切换「参与审查」开关，停用后受管任务暂停且 preview/run/baseline 跳过该项目，重新启用后恢复；新会话可见 `auto_review` 工具；`preview` 不产生会话/不改 state；实际运行时有权限的会话归属项目、worktree 在结束后删除；`npm test` 与 `npm run check` 全部通过。

# auto-review 设计约定（与当前实现一致）

> 面向维护者：模块边界、配置、状态、算法与接口。用户使用说明见 README.md。

## 1. 目标与架构调整

- **项目来源**：DSH 工作区项目（`ctx.workspaceRegistry.list()`），不再从 GitLab events 扫描；工作区中的项目即需要维护的项目。
- **执行位置**：所有审查在当前 DSH 实例内完成，不再 spawn `dsh --profile headless` 子进程，也不再提供独立 CLI/cron。插件**不创建/等待嵌套的审查子会话**：定时触发的会话本身就是审查会话，手动 `run` 也只为可维护项目打开展示会话后立即返回。
- **调用协议**：审查会话通过 `auto_review` 工具执行 `prepare -> review(模型自身) -> report -> finish -> prepare ...` 闭环；插件负责扫描/状态机/临时 worktree/交付/清理，不做模型审查动作。
- **独立 worktree**：`prepare` 为单分支创建普通 `git worktree add -b <name> <repo>/.agents/worktrees/<name> <headSha>`；`finish`、失败/超时清理时执行 `git worktree remove --force`、`git worktree prune` 并删除本地临时分支。
- **自动化上层维护**：复用 DSH 自动化任务（`ctx.schedule`）。本插件为每个可维护工作区项目维护一条受管 Schedule 任务（`new` 会话目标、`create.cwd`=项目目录）；创建/投递/执行/补跑由 Schedule 插件负责，本插件只维护任务配置、提示词、映射文件与状态聚合。移除插件内置调度器与 builtin 回退。
- **输出不变**：`finish` 校验报告并检查真实改动；有源码改动则 bot 提交、推送 `auto-review/*` 分支并创建指派/评审给本人的 MR；有 findings 无改动按配置创建 Issue；MR 创建失败进入 `pendingMrs` 下次重试。

## 2. 目录结构

```
index.js                      DSH 插件 Host 入口
client.js                     浏览器端：自动化任务页内的「自动代码审查」标签页 + 状态/配置弹窗
host/service.js               任务编排、状态快照、配置读写、工作区项目列表
host/schedule-controller.js   按工作区项目同步 DSH Schedule 受管任务
host/tool.js                  auto_review 工具（status/preview/run/baseline/sync/prepare/report/finish）
host/routes.js                /auto-review/* HTTP 接口
host/http.js                  HTTP 辅助
src/config.js                 默认配置、加载、校验、可编辑配置 schema
src/workspace-projects.js     工作区项目发现、过滤、去重、GitLab 元数据合并
src/git.js                    本地仓库 fetch、远端分支、worktree、提交、推送
src/scanner.js                新提交规划
src/reviewer.js               审查提示词与报告解析
src/review-session.js         手动 run 入口的 DSH 会话创建
src/manual-review.js          手动 run 的会话打开与工作流提示词投递
src/runner.js                 基线、preview、prepare/report/finish、worktree、pending MR、运行报告
src/mr.js                     MR / Issue / 提交信息
src/state.js                  state.json 读写
src/gitlab.js                 GitLab HTTP 客户端与 token 解析
src/logger.js / src/util.js / src/schedule.js
test/                         单测与插件集成测试
```

## 3. 配置（默认值见 `src/config.js` 与 `config.example.json`）

- `workspace`: `includeProjects`/`excludeProjects`（工作区项目 id/标题/路径/basename，支持 `*` glob）、`requireGitLabRemote`（默认 true）、`includeArchived`（false）、`remote`（`origin`）。
- `gitlab`: `baseUrl`、`username`、`token`、`tokenEnv`、`useGlabConfig`、`authorScope`（all|self）、`authorEmails`、`authorNames`、`apiTimeoutMs`。
- `review`: `agentPreset`（空=DSH 默认）、`timeoutMs`（900000，active review 租约/心跳超时）、`reportDir`（`.auto-review`，忽略前缀）、`reportFile`（`report.json`）、`initialLookbackDays`（0）、`timeWindowSlackHours`（12）、`maxCommitsPerReview`（20）、`maxDiffBytes`（120000）、`extraInstructions`。
- `output`: `branchPrefix`、`skipBranches`、`targetBranch`（source|default）、`assignToSelf`、`requestSelfReview`、`labels`、`createIssueWhenNoFix`、`issueLabels`。
- `bot`: `name` / `email`。
- `runtime`: `stateDir`、`cacheDir`、`logDir`、`maxParallel`（0=不限，正数=最大并发 active review 数）、`gitTimeoutMs`、`runLogKeep`。
- `schedule`: `enabled`、`cron`、`timeZone`。
- 路径支持 `~`；相对路径相对 config 文件目录。插件行 `scheduler.{enabled,cron,timeZone}` 非空/为 false 时覆盖 `config.json` 的 `schedule.*`。

## 4. 工作区项目发现（`src/workspace-projects.js`）

- 读取 `workspaceRegistry.list()`（测试可注入 `workspaces` 数组）。
- 过滤：显式 `projects` 参数（来自工具/接口）优先作为 include 并绕过配置 exclude；否则使用 `workspace.includeProjects`，再应用 `workspace.excludeProjects`。匹配 id/标题/路径/path_with_namespace/remoteUrl/basename 及 `*` glob。
- 每个项目执行 `git rev-parse --show-toplevel` 与 `git remote get-url <remote>`：
  - 非目录 → `missing-path`；非 git → `not-git`；无 remote → `no-remote`。
  - 解析 remote（scp/ssh/https，本地路径返回 null）。`requireGitLabRemote=true` 时要求 remote 主机等于 `gitlab.baseUrl` 主机，否则 `remote-not-gitlab`。
  - `pathWithNamespace` 优先取 remote 路径，否则取项目标题。
  - 同一 remote 仓库（同一 GitLab host+path 或同一 remote URL）只保留第一个工作区项目，其余 `duplicate` 并指向 `duplicateOf`。
- 所有项目返回 `eligible`、`skipReason`、`skipDetail`；仅 `eligible` 项目参与 baseline/run/schedule。`eligible` 项目还需 `state.json` 中 `reviewEnabled !== false` 才实际参与；停用项目保留在工作区/控制台列表中但被 baseline/preview/run/schedule 跳过（显式 `projects` 参数也不能绕过）。
- 运行时通过 `GitLabClient.getProject(pathWithNamespace)` 合并 `gitlabProjectId`、`defaultBranch`、`webUrl`、`sshUrl` 等元数据（缓存于本次运行）。

## 5. 状态（`state.json`，version 2）

以工作区项目 id（`workspaceId`）为键：

```json
{
  "version": 2,
  "lastRunAt": "ISO|null",
  "lastBaselineAt": "ISO|null",
  "projects": {
    "ws-1": {
      "workspaceId": "ws-1",
      "title": "pegasus",
      "path": "/home/.../pegasus",
      "pathWithNamespace": "rdc/pegasus",
      "gitlabProjectId": 145,
      "defaultBranch": "master",
      "seenRefs": { "master": "sha" },
      "reviewedCommits": ["sha"],
      "lastScannedAt": "ISO",
      "lastReviewedAt": "ISO",
      "inScope": true,
      "reviewEnabled": true,
      "lastError": null,
      "lastReviewStatus": "ok|partial|failed|null",
      "lastReviewVerdict": "no_changes|fixed|needs_changes|null",
      "lastReviewRunId": "runId|null",
      "lastReviewFinishedAt": "ISO|null"
    }
  },
  "pendingMrs": {
    "ws-1": { "workspaceId": "ws-1", "gitlabProjectId": 145, "sourceBranch": "auto-review/...", "targetBranch": "master", "projectTitle": "...", "title": "...", "payload": {} }
  },
  "activeReviews": {
    "runId": { "runId": "...", "workspaceId": "ws-1", "branch": "main", "baseSha": "...", "headSha": "...", "worktreePath": "...", "worktreeBranch": "...", "phase": "prepared|reviewing|fixing|testing", "startedAt": "ISO", "updatedAt": "ISO" }
  },
  "lastRunSummary": { "runId": "...", "projects": 1, "reviewedBranches": 1, "mrs": 1, "issues": 0, "pendingMrs": 0, "errors": 0 }
}
```

- `seenRefs` 为上次成功扫描的分支 tip；失败分支保持旧值，已删除分支移除。
- `reviewedCommits` 为已送入审查并完成处理的提交 sha，上限 3000。
- `inScope` 表示上次 run 是否纳入监控；全量 run 开始时旧项目置 false，处理到的项目置 true。
- `reviewEnabled` 表示项目是否参与审查（缺省视为 `true`）；由 `POST /auto-review/project` 手动切换并持久化，停用项目不参与 baseline/preview/run，受管 Schedule 任务暂停，重新启用后恢复。
- `pendingMrs` 在推送成功但 MR 创建失败时写入；下次 run 开头重试（先查 open MR 再创建）。
- `activeReviews` 是并发审查的运行锁/状态机，以 `runId` 为键；每个项目同时最多一条 active review。`prepare` 写入、`report` 只刷新 `phase/updatedAt`、`finish` 删除并清理；超过 `review.timeoutMs` 未刷新的条目在下次 `prepare` 时作为 stale 清理（删除 worktree/临时分支）。
- `lastReview*` 字段由 `finish`/`prepare` 更新，供 `status` 展示最近一次审查结果。
- 旧版 v1 state 以 GitLab 数字项目 id 为键，读取时按 GitLab id/项目路径兼容匹配（`getProjectStateForProject`），run/baseline 时迁移到工作区项目 id（`adoptLegacyProjectState`），保留 `seenRefs`/`reviewedCommits`；pending 引用的旧键暂不删除。

## 6. 增量规划（`src/scanner.js`）

- 对工作区位仓库执行 `git fetch --prune --no-tags --no-recurse-submodules <remote>`，分支取 `refs/remotes/<remote>/*`（排除 `HEAD`），排除 `output.skipBranches`，默认分支优先、其余按 committerdate 倒序。
- `git log --no-merges --max-count=500 ...`；过滤 `reviewedCommits`、本次已规划提交、bot 提交（name/email 或 `Auto-Review-Commit:` trailer）；`authorScope=self` 时仅本人。
- 已纳入项目：`seenRefs` 相同跳过；祖先前进审查 `old..head`；force-push 用 `head --not old` + `lastScannedAt-slack`；新分支用 `head --not <seen tips>` 或时间窗。
- 新项目/重新纳入：时间窗 `lastRunAt - slack` 或 `initialLookbackDays`；无 `lastRunAt` 且 `initialLookbackDays=0` 只建基线。
- 每分支取最新 `maxCommitsPerReview` 个提交；baseSha 缺失取最早提交的父提交。

## 7. 审查会话协议（`src/runner.js` / `src/manual-review.js` / `src/review-session.js`）

- 插件服务层：`prepareReview/reportReview/finishReview` 通过 `withStateLock` 串行化状态读改写；模型审查期间不持有锁，支持多项目并发。`runtime.maxParallel=0` 不限，正数在 `prepare` 时检查 `state.activeReviews` 数量并返回 `busy`。
- `prepare`：解析项目（必须 eligible 且 `reviewEnabled`）、执行 `git fetch`/分支扫描/scanner 规划、按 workspaceId 抢锁并清理 stale active review；首次运行无 `lastRunAt` 且 `initialLookbackDays=0` 时只建基线并返回 `done=true, baselineOnly=true`；否则为第一个未失败待审分支生成 diff/prompt、创建临时 worktree、写 `state.activeReviews[runId]` 并返回 `{runId, branch, baseSha, headSha, commits, worktree, diff, prompt}`。同一 `runId` 重复 `prepare` 幂等返回同一分支；不同项目可并发，同一项目重叠返回 `busy`。
- `report`：按 `runId` 更新 active review 的 `phase`/`updatedAt`/`message` 心跳，不改 `seenRefs`。
- `finish`：接收 `{verdict,summary,findings,changed_files,tests_run,notes}`（或 `report` 对象），用 `normalizeReviewReport` 校验；非法报告返回 `invalid-report` 并保留 active review/worktree 让会话修正；合法报告后检查 worktree 改动：
  - 有改动 → `git add -A -- . :(exclude)<reportDir>` → bot 身份提交（含 `Auto-Review-Commit: <runId>` trailer）→ 推送 `auto-review/<...>` 分支 → 创建 MR；MR 失败写 `pendingMrs`；
  - 无改动但有 findings 且 `createIssueWhenNoFix` → 创建 Issue（可选）；
  - 无改动无 findings → 仅记录；
  - 成功后更新 `seenRefs[branch]=headSha`、`reviewedCommits`、`lastReview*` 与 `runs/<runId>/report.json`/`summary.md`；`finally` 删除 active review、清理 worktree 与本地临时分支。
- 失败分支不推进 `seenRefs`；`finish` 内部异常同样记录失败、清理 worktree/锁，下一次新 `runId` 可重试。`prepare` 在分支清单为空时刷新所有非失败分支的 `seenRefs`，并 finalize 运行报告。
- 初始 `pendingMrs` 在 `prepare` 建立运行上下文后按项目重试（先查 open MR 再创建）。
- 手动 `run`：`launchManualReviewSessions` 通过 `openReviewSession`（`agents.create` + `agentPresets.resolve/mount` + `workspace.attachSession` + 可选 `sessionTitle.rename`）打开 DSH 会话，`sessionController.prompt` 投递 `buildReviewSessionPrompt` 工作流提示词后立即返回；会话随后自行调用 `prepare/report/finish`，插件不等待 turn。

## 8. 自动化任务上层维护（`host/schedule-controller.js`）

- 通过 `ctx.get('schedule')` 或 `ctx.inject(['schedule'], ...)` 接入；无 Schedule 服务时状态 `available=false`，不再提供内置调度回退。
- 启动、配置保存、`auto_review action=sync`、`POST /auto-review/sync` 触发同步：
  - 读取 `service.listScheduleProjects()`（工作区发现后的 eligible 项目，附带 state 中的 `reviewEnabled`）。
  - 遍历 `schedule.catalog()`：识别标记 `[managed-by:dsh-auto-review:<workspaceId>]`；删除旧版单任务标记 `[managed-by:dsh-auto-review]`；删除不在可维护项目集合中的受管任务。
  - 对每个项目：标题 `自动代码审查 · <title>`（≤120）、指令要求会话通过 `auto_review prepare/report/finish` 循环完成审查 + 标记、timing 为 cron（`schedule.cron/timeZone`）、target `{kind:'new', create:{cwd: project.path, agentPreset?}}`；已存在则按差异 `schedule.edit`（带 `expectedUpdatedAt`），不存在且 `settings.enabled && project.reviewEnabled !== false` 时 `schedule.create`。
  - `schedule.enabled=false` 或项目 `reviewEnabled=false`：更新/暂停现有任务，不再创建新任务；项目被移除则删除任务；重新启用后恢复或创建任务。
  - 任务 id 映射写 `<stateDir>/dsh-schedule-tasks.json`。
- `statusInfo()` 从 catalog 刷新受管任务列表并聚合 `nextRunAt`（最早）、`lastTriggeredAt`（最新 lastDelivery）、`tasks[]`。
- `dispose()`（仅当前活动 controller）暂停全部受管任务，避免插件停用后自动创建的会话调用不存在的工具。

## 9. 插件 Host 接口

- `index.js`：`inject=['webServer']`；创建 `AutoReviewService` 与 `ScheduleController`；row config 含 `configFile`、`agentTool`、`dashboard`、`scheduler.{enabled,cron,timeZone}`；注册路由、启动 controller、注册 `auto_review` 工具；卸载时 dispose controller、路由与工具。
- `host/service.js`：`status()` 返回插件、配置（新结构）、state、工作区项目（合并 state —— 兼容旧版数字键与当前工作区键 —— 与受管任务/task 状态/skipReason/reviewEnabled/activeReview/lastReview*）、activeReviews、pendingMrs、scheduler（`available/enabled/cron/timeZone/nextRunAt/lastTriggeredAt/tasks/lastError`）、job、recent；`listProjects` 委托工作区发现；`listScheduleProjects` 返回 eligible 并附带 `reviewEnabled`；`setProjectReviewEnabled(workspaceId, enabled)` 持久化项目开关并重新同步任务；`prepareReview/reportReview/finishReview` 在 `withStateLock` 下调用 runner；`startJob/runJob` 执行 `preview/baseline` 与手动 `run`（打开审查会话后立即完成 job）；`syncScheduler` 重新同步任务；`getConfigForUi/updateConfig` 使用可编辑 schema，token 掩码，保存后重新同步。
- `host/routes.js`：`GET /auto-review/status`、`GET /auto-review/config`、`POST /auto-review/config`、`POST /auto-review/project`（body `{workspaceId, enabled}`；未知项目 404、busy 409）、`POST /auto-review/run`、`POST /auto-review/baseline`、`POST /auto-review/sync`；JSON envelope，POST 要求 JSON content-type 与同源 Origin，忙碌 409。
- `host/tool.js`：`auto_review` 工具 action `status|preview|run|baseline|sync|prepare|report|finish` + `projects/workspaceId/runId/phase/message/verdict/summary/findings/changed_files/tests_run/notes/report`；输出简洁文本（prepare 渲染 prompt）；`isConcurrencySafe=false`。
- `client.js`：不注册独立侧边栏入口；在 DSH「自动化任务」页面（`main` key `schedules`）内注入页头「自动代码审查」快捷按钮、状态标签栏「自动代码审查」标签，以及每条受管任务行右侧的「审查控制」入口（切到审查标签并定位/高亮对应项目卡片；按钮宽度动态测量并写入 CSS 变量以避免中英文/窄屏重叠）。审查标签页覆盖标签栏下方内容区并占满剩余高度：标题 + 摘要条 + 项目卡片网格（主徽章为审查状态：「尚未审查」/「已扫描」/「已审查 N 个提交」；自动化任务状态、仓库路径与最近扫描为次要元数据；与全局计划相同的下次运行不重复显示） + 跳过项目折叠列表（本地化原因，详情写入 title 与 aria-label）。卡片「运行」与「基线」均先内联确认（焦点移入确认按钮，取消/Escape 还原焦点）；激活审查标签时隐藏页头快捷按钮、隐藏任务详情侧栏并重算覆盖层顶部位置（返回任务列表时恢复）、将原搜索/列表区设为 `inert` 与 `aria-hidden`，页头与标签栏继续可操作。状态与配置弹窗的统计口径与审查标签页一致（可维护项目 eligible / 跳过数量），运行状态页的跳过项目只显示路径与原因/详情，页签按钮使用独立 ID 前缀；项目卡片与运行状态项目行均提供 `role=switch` 的「参与审查」开关（调用 `POST /auto-review/project`，停用项目禁用预览/运行/基线并显示停用提示）；弹窗顶部操作作用于全部参与审查的可维护项目，「立即运行」与「建立基线」均需内联确认（`role=alertdialog`），未保存修改的丢弃确认会移入焦点。卸载时移除所有注入节点/属性并恢复被包裹的自动化任务页面组件。

## 10. 测试

`npm test` = `node --test test/config.test.js test/reviewer.test.js test/schedule.test.js test/workspace.test.js test/plugin.test.js test/client.test.js`。测试使用本地 git fixture（本地 bare origin + 工作区仓库）、Mock GitLab 与假 DSH 服务；新协议测试直接驱动 `prepare/report/finish`，覆盖并发上限、项目锁、stale 清理、非法报告保留、finish 失败重试、手动 run 会话启动等，不依赖外网、真实 DSH Host 或模型 API。

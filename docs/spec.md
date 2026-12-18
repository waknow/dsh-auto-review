# auto-review 设计约定（与当前实现一致）

> 面向维护者：模块边界、配置、状态、算法与接口。用户使用说明见 README.md。

## 1. 目标与架构调整

- **项目来源**：DSH 工作区项目（`ctx.workspaceRegistry.list()`），不再从 GitLab events 扫描；工作区中的项目即需要维护的项目。
- **执行位置**：所有审查在当前 DSH 实例内完成（`ctx.agents` / `ctx.agentPresets` / `ctx.sessionController`），不再 spawn `dsh --profile headless` 子进程，也不再提供独立 CLI/cron。
- **会话归属**：每个分支的审查会话是普通 DSH Session，`cwd` = 项目目录，并通过 `workspace.attachSession` 加入对应工作区项目，直接显示在项目下。
- **独立 worktree**：审查在临时 Git worktree 中进行；优先复用 `@deepseek-ai/dsh-experimental-worktree` 的 `ctx.worktrees.create/exit`，完成后由插件显式 `git worktree remove --force`、`git worktree prune` 并删除本地临时分支。未复用其归档清理（不满足立即删除且会保留分支）。
- **自动化上层维护**：复用 DSH 自动化任务（`ctx.schedule`）。本插件为每个可维护工作区项目维护一条受管 Schedule 任务（`new` 会话目标、`create.cwd`=项目目录）；创建/投递/执行/补跑由 Schedule 插件负责，本插件只维护任务配置、提示词、映射文件与状态聚合。移除插件内置调度器与 builtin 回退。
- **输出不变**：仍需 GitLab token 与 SSH/remote 推送能力；有源码改动则 bot 提交、推送 `auto-review/*` 分支并创建指派/评审给本人的 MR；有 findings 无改动按配置创建 Issue；MR 创建失败进入 `pendingMrs` 下次重试。

## 2. 目录结构

```
index.js                      DSH 插件 Host 入口
client.js                     浏览器端：自动化任务页内的「自动代码审查」标签页 + 状态/配置弹窗
host/service.js               任务编排、状态快照、配置读写、工作区项目列表
host/schedule-controller.js   按工作区项目同步 DSH Schedule 受管任务
host/tool.js                  auto_review 工具（status/preview/run/baseline/sync）
host/routes.js                /auto-review/* HTTP 接口
host/http.js                  HTTP 辅助
src/config.js                 默认配置、加载、校验、可编辑配置 schema
src/workspace-projects.js     工作区项目发现、过滤、去重、GitLab 元数据合并
src/git.js                    本地仓库 fetch、远端分支、worktree、提交、推送
src/scanner.js                新提交规划
src/reviewer.js               审查提示词与报告解析
src/review-session.js         进程内审查会话、worktree 生命周期、turn 等待/超时
src/runner.js                 基线、主流程、pending MR 重试、运行报告
src/mr.js                     MR / Issue / 提交信息
src/state.js                  state.json 读写
src/gitlab.js                 GitLab HTTP 客户端与 token 解析
src/logger.js / src/util.js / src/schedule.js
test/                         单测与插件集成测试
```

## 3. 配置（默认值见 `src/config.js` 与 `config.example.json`）

- `workspace`: `includeProjects`/`excludeProjects`（工作区项目 id/标题/路径/basename，支持 `*` glob）、`requireGitLabRemote`（默认 true）、`includeArchived`（false）、`remote`（`origin`）。
- `gitlab`: `baseUrl`、`username`、`token`、`tokenEnv`、`useGlabConfig`、`authorScope`（all|self）、`authorEmails`、`authorNames`、`apiTimeoutMs`。
- `review`: `agentPreset`（空=DSH 默认）、`timeoutMs`（900000）、`reportDir`（`.auto-review`）、`reportFile`（`report.json`）、`initialLookbackDays`（0）、`timeWindowSlackHours`（12）、`maxCommitsPerReview`（20）、`maxDiffBytes`（120000）、`extraInstructions`。
- `output`: `branchPrefix`、`skipBranches`、`targetBranch`（source|default）、`assignToSelf`、`requestSelfReview`、`labels`、`createIssueWhenNoFix`、`issueLabels`。
- `bot`: `name` / `email`。
- `runtime`: `stateDir`、`cacheDir`、`logDir`、`maxParallel`、`gitTimeoutMs`、`runLogKeep`。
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
- 所有项目返回 `eligible`、`skipReason`、`skipDetail`；仅 `eligible` 项目参与 baseline/run/schedule。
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
      "lastError": null
    }
  },
  "pendingMrs": {
    "ws-1": { "workspaceId": "ws-1", "gitlabProjectId": 145, "sourceBranch": "auto-review/...", "targetBranch": "master", "projectTitle": "...", "title": "...", "payload": {} }
  },
  "lastRunSummary": { "runId": "...", "projects": 1, "reviewedBranches": 1, "mrs": 1, "issues": 0, "pendingMrs": 0, "errors": 0 }
}
```

- `seenRefs` 为上次成功扫描的分支 tip；失败分支保持旧值，已删除分支移除。
- `reviewedCommits` 为已送入审查并完成处理的提交 sha，上限 3000。
- `inScope` 表示上次 run 是否纳入监控；全量 run 开始时旧项目置 false，处理到的项目置 true。
- `pendingMrs` 在推送成功但 MR 创建失败时写入；下次 run 开头重试（先查 open MR 再创建）。

## 6. 增量规划（`src/scanner.js`）

- 对工作区位仓库执行 `git fetch --prune --no-tags --no-recurse-submodules <remote>`，分支取 `refs/remotes/<remote>/*`（排除 `HEAD`），排除 `output.skipBranches`，默认分支优先、其余按 committerdate 倒序。
- `git log --no-merges --max-count=500 ...`；过滤 `reviewedCommits`、本次已规划提交、bot 提交（name/email 或 `Auto-Review-Commit:` trailer）；`authorScope=self` 时仅本人。
- 已纳入项目：`seenRefs` 相同跳过；祖先前进审查 `old..head`；force-push 用 `head --not old` + `lastScannedAt-slack`；新分支用 `head --not <seen tips>` 或时间窗。
- 新项目/重新纳入：时间窗 `lastRunAt - slack` 或 `initialLookbackDays`；无 `lastRunAt` 且 `initialLookbackDays=0` 只建基线。
- 每分支取最新 `maxCommitsPerReview` 个提交；baseSha 缺失取最早提交的父提交。

## 7. 进程内审查（`src/review-session.js` / `src/runner.js`）

- `openReviewSession`：解析 preset（`agentPresets.resolve`，空=默认），读取 `agentDefaultModel.currentSelection()`，在项目目录调用 `ctx.agents.create({ sessionId, meta: { cwd, agentPreset }, agentOptions, setup: presets.mount })`；随后调用 `workspace.get(workspaceId).attachSession(sessionId)` 加入项目；可选通过 `sessionTitle.rename` 命名（`自动审查 · 项目 · 分支`）。
- 提示词通过 `ctx.sessionController.prompt({ requestId, sessionId, mode: 'queue', content: [{type:'text',text}] })` 提交；等待 `agent.whenIdle()`，循环检查 `subagents.waitForTreeWork`；监听 `agent/error` / `session/event` 记录失败；超时调用 `agent.cancel({kind:'user'})`。结束后 `ctx.sessions.flush` 并 `handle.dispose()`（保留持久化 session 与工作区归属）。
- worktree：优先 `ctx.worktrees.create(agent, { name, from: headSha })`；失败/不可用时回退 `git worktree add -b <name> <repo>/.agents/worktrees/<name> <headSha>` 并调用 `ctx.workingDirectory.set`。名称无斜杠、唯一；目录位于项目 `.agents/worktrees/`。清理时调用 `ctx.worktrees.exit(agent)`（或回退恢复工作目录），再 `git worktree remove --force`、`prune`、`git branch -D`。
- 报告：清除旧报告后要求审查会话写出 worktree 内 `.auto-review/report.json`；读取并校验 schema（verdict/summary/findings/changed_files/tests_run/notes）。缺失/非法视为分支失败。
- 以 `git status --porcelain`（排除报告目录）判断真实改动：有改动 → `git add -A -- . :(exclude)<reportDir>` → bot 身份提交（含 `Auto-Review-Commit: <runId>` trailer）→ 推送到 `auto-review/<...>` 分支（优先 GitLab `ssh_url_to_repo`，否则项目 remote URL）→ 创建 MR；无改动但有 findings → Issue（可选）；否则仅记录。
- 每次分支审查结束（成功/失败/超时）都在 `finally` 中清理 worktree、删除本地临时分支、销毁审查会话。
- 产物：`logs/run-*.log`、`runs/<runId>/report.json` 与 `summary.md`，保留最近 `runLogKeep` 份。

## 8. 自动化任务上层维护（`host/schedule-controller.js`）

- 通过 `ctx.get('schedule')` 或 `ctx.inject(['schedule'], ...)` 接入；无 Schedule 服务时状态 `available=false`，不再提供内置调度回退。
- 启动、配置保存、`auto_review action=sync`、`POST /auto-review/sync` 触发同步：
  - 读取 `service.listScheduleProjects()`（工作区发现后的 eligible 项目）。
  - 遍历 `schedule.catalog()`：识别标记 `[managed-by:dsh-auto-review:<workspaceId>]`；删除旧版单任务标记 `[managed-by:dsh-auto-review]`；删除不在可维护项目集合中的受管任务。
  - 对每个项目：标题 `自动代码审查 · <title>`（≤120）、指令调用 `auto_review {action:"run", projects:["<workspaceId>"]}` + 标记、timing 为 cron（`schedule.cron/timeZone`）、target `{kind:'new', create:{cwd: project.path, agentPreset?}}`；已存在则按差异 `schedule.edit`（带 `expectedUpdatedAt`），不存在且启用则 `schedule.create`。
  - `schedule.enabled=false`：更新/暂停现有任务，不再创建新任务；项目被移除则删除任务。
  - 任务 id 映射写 `<stateDir>/dsh-schedule-tasks.json`。
- `statusInfo()` 从 catalog 刷新受管任务列表并聚合 `nextRunAt`（最早）、`lastTriggeredAt`（最新 lastDelivery）、`tasks[]`。
- `dispose()`（仅当前活动 controller）暂停全部受管任务，避免插件停用后自动创建的会话调用不存在的工具。

## 9. 插件 Host 接口

- `index.js`：`inject=['webServer']`；创建 `AutoReviewService` 与 `ScheduleController`；row config 含 `configFile`、`agentTool`、`dashboard`、`scheduler.{enabled,cron,timeZone}`；注册路由、启动 controller、注册 `auto_review` 工具；卸载时 dispose controller、路由与工具。
- `host/service.js`：`status()` 返回插件、配置（新结构）、state、工作区项目（合并 state 与受管任务/task 状态/skipReason）、pendingMrs、scheduler（`available/enabled/cron/timeZone/nextRunAt/lastTriggeredAt/tasks/lastError`）、job、recent；`listProjects` 委托工作区发现；`listScheduleProjects` 返回 eligible；`startJob/runJob` 异步执行 `run/preview/baseline`；`syncScheduler` 重新同步任务；`getConfigForUi/updateConfig` 使用可编辑 schema，token 掩码，保存后重新同步。
- `host/routes.js`：`GET /auto-review/status`、`GET /auto-review/config`、`POST /auto-review/config`、`POST /auto-review/run`、`POST /auto-review/baseline`、`POST /auto-review/sync`；JSON envelope，POST 要求 JSON content-type 与同源 Origin，忙碌 409。
- `host/tool.js`：`auto_review` 工具 action `status|preview|run|baseline|sync` + `projects`；输出简洁文本；`isConcurrencySafe=false`。
- `client.js`：不注册独立侧边栏入口；在 DSH「自动化任务」页面（`main` key `schedules`）的状态标签栏注入「自动代码审查」标签，并覆盖标签下方内容区作为独立标签页。每个可维护工作区项目一张紧凑卡片，提供预览/立即运行/建立基线等独立操作与状态展示；跳过项目可展开查看。状态与配置通过弹窗复用运行状态页和配置页（仍按新 schema 分组编辑）。卸载时移除标签并恢复被包裹的自动化任务页面组件。

## 10. 测试

`npm test` = `node --test test/config.test.js test/reviewer.test.js test/schedule.test.js test/workspace.test.js test/plugin.test.js`。测试使用本地 git fixture（本地 bare origin + 工作区仓库）、Mock GitLab 与假 DSH 服务（agents/sessionController/workspaceRegistry/worktrees/schedule/workingDirectory），不依赖外网、真实 DSH Host 或模型 API。

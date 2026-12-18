# auto-review DSH 插件契约（当前）

> `@local/dsh-auto-review`（row id `dsh-auto-review`）是 DSH Web profile 的插件 bundle。插件以工作区项目为维护对象，在当前 DSH 实例内创建审查会话与临时 worktree，并作为 DSH 自动化任务（Schedule）的上层维护者。

## 1. 包与文件归属

- 包名：`@local/dsh-auto-review`；bundle row id `dsh-auto-review`；工作目录 `/home/zhumq/projects/tools/auto-review`（link 安装）。
- Host：`index.js`、`host/**`、`src/**`；Client：`client.js`、`icon.svg`、`locale/*.json`；配置样例 `config.example.json`；文档 `README.md`、`docs/**`。
- 插件不再调用 `dsh` 可执行文件，不包含独立 CLI/cron 入口。

## 2. 依赖的 DSH 服务

- 必需：`webServer`（路由）、`tools`（auto_review 工具）、`workspaceRegistry`（工作区项目）、`agents`（创建审查 Agent）、`agentPresets`（挂载 preset）、`agentDefaultModel`（默认模型选择）、`sessionController`（提交审查提示词）、`sessions`（flush）、`schedule`（自动化任务）。
- 可选/复用：`worktrees`（`@deepseek-ai/dsh-experimental-worktree` 的创建/进入/退出，缺失或失败时回退普通 git worktree）、`workingDirectory`、`subagents`（等待子代理树）、`sessionTitle`、`fs`。
- 审查会话在 `ctx.agents.create` 中通过 `setup: presets.mount` 挂载 preset，`meta.cwd` 为项目目录，`meta.agentPreset` 记录解析后的 preset；随后 `workspace.attachSession(sessionId)` 加入项目。

## 3. HTTP API（前缀 `/auto-review`，注册到 `ctx.webServer`）

- 响应 envelope：成功 `{ ok:true, value }`；失败 `{ ok:false, error:{ code, message } }`。
- 校验：POST 需 `Content-Type: application/json`；带 `Origin` 时须与 `Host` 同源。
- `GET /status`：`StatusSnapshot`：
  - `plugin`、`config`（新配置结构摘要）、`configError`、`state`（lastRunAt/lastBaselineAt/totalProjects/inScopeProjects/pendingMrs/lastRunSummary）、`stateFile`、`logDir`、`runsDir`。
  - `projects[]`：`workspaceId, id, title, path, pathWithNamespace, remoteUrl, eligible, skipReason, skipDetail, duplicateOf, defaultBranch, branchCount, reviewedCommits, inScope, lastScannedAt, lastReviewedAt, lastError, taskId, taskStatus, taskNextRunAt`。
  - `scheduler`：`{ mode:'dsh', source:'dsh-schedule', available, enabled, cron, timeZone, nextRunAt, lastTriggeredAt, lastError, tasks:[{ taskId, workspaceId, title, projectTitle, projectPath, status, active, cron, timeZone, scheduledAt, updatedAt, lastDeliveryAt }], rowOverrides, syncing }`。
  - `pendingMrs[]`、`job`（status/kind/startedAt/finishedAt/error/logs/result）、`recent[]`（最近 5 条真实运行）、`recentLimit`。
- `POST /run` body `{ dryRun?, projects? }`：异步启动 `preview`（dryRun）或 `run`；忙 409。
- `POST /baseline` body `{ projects? }`：异步启动 baseline。
- `POST /sync`：重新同步受管 Schedule 任务，返回 `{ scheduler }`。
- `GET /config`：`{ path, exists, config:<EditableConfig>, tokenConfigured, scheduler }`；token 始终返回空串。
- `POST /config` body `{ config, clearToken? }`：按 `EDITABLE_CONFIG_SCHEMA` 校验，保留未知字段与既有 token，原子写入（0600）后重新同步 Schedule；校验失败 400 `invalid-config`。
- `JobResult`（job.result / auto_review run/preview/baseline 返回值）：含 `ok, kind, runId, startedAt, finishedAt, dryRun, projects, okProjects, partialProjects, failedProjects, reviewedBranches, mrCount, issueCount, pendingMrs, mrs[], issues[], errors[], reviews[], baseline, planned, logFile`。`planned` 结构：`[{ project, workspaceId, title, path, pathWithNamespace, branches:[{ branch, headSha, baseSha, commits:[{sha,shortSha,subject}] }] }]`。`reviews[]` 含 `reviewSessionId`、MR/Issue 链接、commitSha。

## 4. Agent 工具 `auto_review`

- 通过 `ctx.inject(['tools'], ...)` 注册；parameters：`{ action: 'status'|'preview'|'run'|'baseline'|'sync', projects?: string[] }`，默认 `status`。
- `projects` 匹配工作区项目 id/标题/路径/basename（支持 `*`）。
- 返回值：`status` 为 `{ ok:true, action:'status', ...StatusSnapshot }`；`preview/run/baseline` 为 `{ action, ...JobResult }`；`sync` 为 `{ ok:true, action:'sync', scheduler }`；预期错误以 `{ ok:false, action, error }` 返回。
- output render 输出简洁文本摘要；`isConcurrencySafe()` 返回 false。

## 5. 自动化任务（Schedule）上层维护

- 每可维护工作区项目一条受管任务：标题 `自动代码审查 · <项目标题>`（≤120），prompt 调用 `auto_review {action:"run",projects:["<workspaceId>"]}` 且末尾带标记 `[managed-by:dsh-auto-review:<workspaceId>]`；target `{ kind:'new', create:{ cwd: project.path, agentPreset? } }`；timing `{ kind:'cron', cron:{ expression, time_zone } }`。
- 同步时机：controller start、配置保存、`auto_review sync`、`POST /sync`。项目移除/不可维护时删除受管任务；旧版单任务标记删除；`schedule.enabled=false` 或插件 dispose 时暂停受管任务（不再支持 builtin 回退）。
- 任务 id 映射保存于 `<stateDir>/dsh-schedule-tasks.json`。

## 6. 审查执行与 worktree

- `src/review-session.js`：
  - `openReviewSession`：`ctx.agents.create`（`meta.cwd`=项目目录、preset 通过 `agentPresets.resolve/mount`）→ `workspace.attachSession` → 可选 `sessionTitle.rename`。
  - `prepareReviewWorktree`：优先 `ctx.worktrees.create(agent, { name, from: headSha })`；回退 `git worktree add -b <name> <repo>/.agents/worktrees/<name> <headSha>` + `ctx.workingDirectory.set`。
  - `runReviewTurn`：`ctx.sessionController.prompt({ requestId, sessionId, mode:'queue', content:[{type:'text',text}] })` → 等待 `agent.whenIdle()` 与子代理树 → 监听 `agent/error`/`session/event`；超时 `agent.cancel({kind:'user'})`。
  - `cleanupReviewWorktree`：`ctx.worktrees.exit(agent)`（或恢复工作目录）→ `git worktree remove --force` → `git worktree prune` → `git branch -D <临时分支>`。
- `src/runner.js`：fetch 项目远程仓库 → `scanner.planProject` → 每分支执行上述会话 + worktree 流程 → 读取 `.auto-review/report.json` → 改动/提交/推送/MR/Issue → finally 清理 worktree、本地临时分支并 `flush + handle.dispose()` 审查会话。
- 提示词/报告 schema 由 `src/reviewer.js` 维护；报告路径、diff 截断、额外说明与旧实现一致。

## 7. Client UI

- 不注册 `sidebar.panellist` 与独立 `main` 面板；在 DSH 自动化任务页面（`main` key `schedules`）的状态标签栏注入「自动代码审查」标签，并将标签下方内容区切换为审查标签页；每个可维护工作区项目渲染独立控制卡片（预览/立即运行/建立基线、任务状态、下次运行），跳过项目折叠显示原因。
- 标题区提供刷新与「状态与配置」弹窗；弹窗内复用原「运行状态」「配置」页签的全部功能。卸载或热重载时恢复原自动化任务页面组件并移除订阅。
- 运行状态：摘要卡片（工作区项目数、上次运行、最近统计、待重试 MR）、调度下次运行与受管任务数、当前任务/日志、待重试 MR、工作区项目列表（标题、路径、可维护/跳过原因、监控状态、默认分支、分支数、已审查提交数、受管任务状态、最近错误）、最近运行（MR/Issue/错误链接）、底部配置/状态目录与提示。
- 配置页：按 `CONFIG_SECTIONS`（workspace/gitlab/review/output/runtime/schedule）编辑全部可编辑字段（文本/数字/布尔/下拉/列表/文本域/密码/token 清除），显示调度可用性、受管任务数、下次运行、插件行覆盖提示与调度错误；保存/重置/校验/未保存拦截。
- 样式使用 `ar-` 前缀与 `--dsw-alias-*` 主题 token；中英文跟随 DSH locale/浏览器语言。

## 8. 测试与验收

- `test/reviewer.test.js`：提示词与报告解析。
- `test/workspace.test.js`：remote 解析、工作区项目发现/过滤/跳过原因/重复仓库去重/remote 主机匹配/GitLab 元数据合并。
- `test/config.test.js`：配置加载/校验/token 掩码保存；ScheduleController 创建/更新/删除/暂停/旧任务清理/不可用状态/状态快照。
- `test/plugin.test.js`：baseline/preview/run（修复 MR、无改动、needs_changes Issue、报告缺失、超时取消、worktree 回退、首次自动基线）、tool、routes、plugin apply。
- `test/schedule.test.js`：cron 解析与下次触发计算。
- 验收：安装 bundle 后侧边栏无独立插件入口；自动化任务页面状态标签栏出现「自动代码审查」标签，切到该标签可见每个可维护工作区项目的独立审查控制卡片及状态/配置入口，切回任务标签恢复任务列表；新会话可见 `auto_review` 工具；`preview` 不产生会话/不改 state；实际运行时有权限的会话归属项目、worktree 在结束后删除；`npm test` 与 `npm run check` 全部通过。

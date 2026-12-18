# auto-review

以 DSH **工作区项目**为维护对象，在当前 DSH 实例内自动审查项目远端分支的新提交，必要时在独立临时 worktree 中直接修复，创建指派给本人的 Merge Request（或 Issue），并在完成后删除临时 worktree。

本项目是 DSH Web 插件 bundle `@local/dsh-auto-review`（row id `dsh-auto-review`），不再调用外部 `dsh` 执行文件，也不再从 GitLab events 扫描项目或维护独立 CLI/cron。

## 架构

- **项目来源**：`ctx.workspaceRegistry.list()`。工作区列表中的项目就是需要维护的项目；插件按 `workspace.*` 规则过滤，并跳过非 Git 仓库、缺少 remote、remote 不是 `gitlab.baseUrl` 主机（默认）以及与其它工作区项目指向同一仓库的重复项。
- **自动化执行**：复用 DSH 自动化任务（`@deepseek-ai/dsh-schedule`）。本插件是自动化任务的**上层维护者**：为每个可维护的工作区项目创建/更新/暂停一条受管任务（`自动代码审查 · <项目>`），任务目标为 `new` 会话且 `create.cwd` 指向项目目录，到点后由 Schedule 创建会话并投递指令。
- **审查会话**：触发器会话调用 `auto_review` 工具后，工具通过当前 DSH 的 `ctx.agents` / `ctx.agentPresets` / `ctx.sessionController` 在进程内创建审查会话；会话 `cwd` 为项目目录并加入工作区项目，因此在侧边栏中直接出现在对应项目下。
- **独立 worktree 与清理**：每个分支的审查使用独立临时 worktree。优先复用 `@deepseek-ai/dsh-experimental-worktree` 的 `ctx.worktrees.create(agent, { name, from })`（复用其 worktree 池、sandbox 策略与 checkout 过滤，并把会话工作目录切换进 worktree）；完成后调用 `ctx.worktrees.exit(agent)`，再执行 `git worktree remove --force`、`git worktree prune` 并删除本地临时分支。插件未提供删除接口且其归档清理会保留分支/未提交改动，因此删除由本插件在审查结束后显式完成。若 worktree 插件不可用，回退为普通 `git worktree add` + 会话工作目录切换。
  - 当前实现评估后**没有**复用 worktree 插件的归档清理（无法满足“完成后立即删除”），只复用其创建/进入/退出与 checkout 能力。
- **审查执行**：审查会话在进程内使用 DSH 默认模型与（可配置的）Agent preset，按提示词审查 diff、可选地直接修改 worktree 文件并写出 `.auto-review/report.json`。插件读取报告，以 bot 身份提交、推送 `auto-review/*` 分支并创建指派给本人的 MR；有 findings 但无改动时创建 Issue。失败的分支不推进 `seenRefs`，下次重试。

## 目录

```
index.js                 DSH Host 入口：服务、路由、auto_review 工具、Schedule 控制器
client.js                DSH 浏览器端：在「自动化任务」页新增「自动代码审查」标签页 + 状态/配置弹窗
cordis.patch.yml         bundle patch（row id: dsh-auto-review）
icon.svg / locale/       插件管理器图标与中英文元数据
host/service.js          任务编排、状态快照、配置读写、工作区项目列表
host/schedule-controller.js  按工作区项目同步 DSH Schedule 受管任务
host/tool.js             auto_review 工具（status/preview/run/baseline/sync）
host/routes.js           /auto-review/* HTTP 接口
src/config.js            默认配置、加载、校验、可编辑配置 schema
src/workspace-projects.js 工作区项目发现、过滤、重复仓库去重、GitLab 元数据合并
src/git.js               本地仓库 fetch、远端分支、worktree、提交、推送
src/scanner.js           新提交规划（seenRefs/reviewedCommits/作者与 bot 过滤）
src/reviewer.js          审查提示词与报告解析
src/review-session.js    进程内审查会话、worktree 创建/清理、turn 等待与超时取消
src/runner.js            基线、主流程、pending MR 重试、运行报告
src/mr.js                MR / Issue / 提交信息构建
src/state.js             state.json 读写（以工作区项目 id 为键）
src/gitlab.js            GitLab HTTP 客户端（直连 Agent）与 token 解析
src/logger.js / src/util.js / src/schedule.js
test/                    单测与插件集成测试（本地 git fixture + Mock GitLab + 假 DSH 服务）
```

## 插件能力

- **「自动化任务」页的「自动代码审查」标签页**：插件不再注册独立侧边栏入口；在 DSH「自动化任务」页面的状态标签栏新增「自动代码审查」标签，与任务列表切换显示。标签页内为每个可维护工作区项目提供独立控制卡片（预览 dry-run / 立即运行 / 建立基线内联确认）；跳过项目折叠在「显示已跳过」列表中。卡片展示项目范围、受管自动化任务状态、下次运行与最近错误；标题旁按钮可刷新状态或打开完整「状态与配置」弹窗（含摘要、当前任务、最近运行、待重试 MR、日志，以及按「工作区项目 / GitLab / 审查 / 输出与 Bot / 运行时 / 定时运行」分组编辑 `config.json` 的配置页）。token 掩码保存，保存后自动重新同步 Schedule 受管任务。
- **Agent 工具 `auto_review`**：`action` 支持 `status`（默认）、`preview`、`run`、`baseline`、`sync`；`projects` 可选，匹配工作区项目 id、标题或绝对路径（支持 `*` 通配）。`run` 有外部副作用（推送分支、创建 MR/Issue）；`preview` 无副作用；`baseline` 只记录当前远端分支 tips；`sync` 重新同步受管自动化任务。
- **DSH 自动化任务**：每个可维护项目一条受管任务，标题 `自动代码审查 · <项目标题>`，指令调用 `auto_review {action:"run", projects:["<workspaceId>"]}` 并带标记 `[managed-by:dsh-auto-review:<workspaceId>]`；项目移除/不再可维护时删除任务；关闭 `schedule.enabled` 或插件卸载时暂停任务；插件重载后恢复。任务 id 映射保存在 `<stateDir>/dsh-schedule-tasks.json`，旧版单任务标记 `[managed-by:dsh-auto-review]` 会被清理。
- **HTTP 接口**：`GET /auto-review/status`、`GET /auto-review/config`、`POST /auto-review/config`、`POST /auto-review/run`、`POST /auto-review/baseline`、`POST /auto-review/sync`；JSON envelope、同源校验与 `application/json` 校验。

## 工作流程

1. 插件启动/配置保存/`sync` 时读取工作区项目，按过滤规则确定可维护项目，并为每个项目同步一条 DSH Schedule 任务（目标会话 `cwd` = 项目目录）。
2. Schedule 到点创建触发会话并投递指令；触发会话调用 `auto_review action=run projects=[workspaceId]`。
3. 插件对项目执行 `git fetch --prune origin`，读取 `refs/remotes/origin/*`，根据 `seenRefs`/`reviewedCommits` 规划待审查提交（排除 merge、bot 提交、带 `Auto-Review-Commit:` trailer 的提交、`auto-review/*` 分支；`authorScope=self` 时仅本人）。
4. 每个待审分支：在进程内创建归属该项目的审查会话 → 复用 worktree 插件创建并进入独立临时 worktree → 提交审查提示词 → 等待会话空闲（超时取消会话）→ 读取报告。
5. 有源码改动：bot 身份提交 → 推送 `auto-review/<branch>-<时间>-<随机>` 分支 → 创建 MR（指派/评审本人）；MR 创建失败记入 `pendingMrs` 下次重试。无改动但有 findings：按配置创建 Issue。无论成功失败都退出并删除临时 worktree、删除本地临时分支并销毁审查会话。
6. 更新 `seenRefs`、`reviewedCommits`、运行日志与 `runs/<runId>/` 报告。

### 首次运行

state 无 `lastRunAt` 且 `review.initialLookbackDays=0` 时，`run` 会自动只建立基线（记录当前远端分支 tips，不审查历史提交）。也可手动执行 `baseline`。

## 配置

完整默认值见 `src/config.js` 与 `config.example.json`。路径支持 `~`；插件行 config 的 `configFile` 可指定其它配置文件。插件行 `scheduler.{enabled,cron,timeZone}` 可覆盖 `config.json` 的 `schedule.*`（配置页会显示覆盖提示）。

### workspace

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `includeProjects` | `[]` | 仅处理匹配的工作区项目（id/标题/路径/basename，支持 `*`）；空=全部 |
| `excludeProjects` | `[]` | 排除匹配的工作区项目 |
| `requireGitLabRemote` | `true` | 跳过 git remote 主机不是 `gitlab.baseUrl` 主机的项目；设为 false 时可用项目标题作为 GitLab 路径 |
| `includeArchived` | `false` | 是否处理 GitLab 已归档项目 |
| `remote` | `origin` | fetch/push 使用的 git remote 名称 |

### gitlab

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `baseUrl` | `https://gitlab.next-stage.com.cn` | GitLab 实例地址；API 直连不走代理 |
| `username` | `zhumq` | 展示/辅助，实际用户取自 `/user` |
| `token` / `tokenEnv` / `useGlabConfig` | `''` / `GITLAB_TOKEN` / `true` | token 解析顺序：配置 → 环境变量 → glab 配置 |
| `authorScope` | `all` | `all` 审查新提交全部作者；`self` 仅本人提交 |
| `authorEmails` / `authorNames` | `[]` | `self` 模式补充匹配 |
| `apiTimeoutMs` | `30000` | GitLab API 超时 |

### review

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `agentPreset` | `''` | 审查会话使用的 Agent preset；空=DSH 默认 preset |
| `timeoutMs` | `900000` | 单分支审查会话等待超时，超时取消会话并清理 |
| `reportDir` / `reportFile` | `.auto-review` / `report.json` | worktree 内报告位置（不纳入提交） |
| `initialLookbackDays` | `0` | 首次运行（无 lastRunAt）时的时间窗口；0=只建基线 |
| `timeWindowSlackHours` | `12` | 新项目/force-push 额外回看小时数 |
| `maxCommitsPerReview` | `20` | 单分支每次最多审查的最新提交数 |
| `maxDiffBytes` | `120000` | 提示词中 diff 最大长度 |
| `extraInstructions` | `''` | 追加给审查会话的说明（如报告语言） |

### output / bot / runtime / schedule

- `output`：`branchPrefix`、`skipBranches`、`targetBranch`（`source`|`default`）、`assignToSelf`、`requestSelfReview`、`labels`、`createIssueWhenNoFix`、`issueLabels`。
- `bot`：`name`/`email`，自动修复提交的作者/提交者。
- `runtime`：`stateDir`（state.json/runs/自动化任务映射）、`cacheDir`、`logDir`（默认 `<stateDir>/logs`）、`maxParallel`（当前串行）、`gitTimeoutMs`、`runLogKeep`。
- `schedule`：`enabled`、`cron`（5 字段或 `@daily` 等简写）、`timeZone`（IANA 时区）。由插件同步为 DSH Schedule 任务的 timing。

## 环境与依赖

- DSH Web profile 需启用：`@local/dsh-auto-review`（本插件）及 DSH 基础组件（Schedule、Session、Workspace、Agent、Preset registry 等服务由 web profile 提供）；推荐启用 `@deepseek-ai/dsh-experimental-tool-worktree` 以复用 worktree 插件（缺失时自动回退普通 git worktree）。
- GitLab token（用于解析项目/创建 MR/Issue）；本机 SSH 免密推送。Git 操作直接使用工作区项目本地仓库及其 `origin`，不再克隆 bare 镜像。
- 审查会话使用当前 DSH 实例的默认模型与凭据（`agent-default-model` / LLM 配置），不再读取 headless 的 `OPENCODE_GO_API_KEY` 或代理配置。

安装/重装（web profile 示例）：

```bash
# 通过 DSH 插件管理器：plugin_manager action=install_bundle target=/home/zhumq/projects/tools/auto-review
# 或命令行：
dsh plugin --profile web add link:/home/zhumq/projects/tools/auto-review
```

## 已知边界

- 受管 Schedule 任务到点会新建一个触发会话并调用 `auto_review` 工具（多一次短暂的模型调用）；真正的审查会话由工具在进程内创建，归属对应工作区项目。DSH Host 停机期间不会补跑错过的触发（重开后只补最近一次错过的触发）。
- 审查会话使用 SSH/本地 git remote 与 GitLab API 推送/建 MR；无 remote、非 Git 仓库、非 GitLab remote（默认）或重复仓库会被跳过并在审查控制入口显示原因。
- 一个评审工作区中可能有多个工作区项目指向同一仓库（例如同一仓库的两个工作树）；默认只保留注册顺序中最前的一个，其余标记为 `duplicate`。
- worktree 临时目录位于项目的 `.agents/worktrees/<name>`（复用 worktree 插件约定）；审查结束立即删除 worktree 目录与本地临时分支。若 worktree 插件创建失败则回退普通 `git worktree add`。
- 自动修复由模型生成，MR 必须由本人确认、跑测试后再合并；本插件不会自动合并。
- 单分支单次最多审查 20 个提交 / 120KB diff（可配置）；被截断的旧提交不会补审。
- `reviewedCommits` 保留最近 3000 个；极旧记录被淘汰后若再次出现同 sha 理论上可能重审。

## 测试与开发

```bash
npm test              # reviewer + workspace + schedule + config + plugin 集成测试
npm run test:core     # reviewer + workspace
npm run test:plugin   # schedule + config + plugin
npm run check         # node --check
```

测试使用本地 git fixture（本地 bare origin +工作区仓库）、Mock GitLab HTTP 服务与假 DSH 服务（agents/sessionController/workspaceRegistry/worktrees/schedule），不依赖外网、真实 DSH Host 或模型 API。

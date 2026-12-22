# auto-review

以 DSH **工作区项目**为维护对象，在当前 DSH 实例内自动审查项目远端分支的新提交，必要时在独立临时 worktree 中直接修复，创建指派给本人的 Merge Request（或 Issue），并在完成后删除临时 worktree。

本项目是 DSH Web 插件 bundle `@local/dsh-auto-review`（row id `dsh-auto-review`），不再调用外部 `dsh` 执行文件，也不再从 GitLab events 扫描项目或维护独立 CLI/cron。

## 在 DSH 中使用

1. 打开「自动化任务」页：点击页头「自动代码审查」按钮或状态标签栏的「自动代码审查」进入审查控制台；每条受管任务（`自动代码审查 · <项目>`）行右侧的「审查控制」会切换到审查标签并定位、高亮对应项目卡片。激活审查标签时页头快捷按钮会隐藏，页头与状态标签继续可操作（点击其他状态标签返回任务列表）。
2. 审查控制台顶部摘要显示参与审查项目数、跳过/停用数量、下次运行与受管任务数、上次运行统计和待重试 MR；下方是项目卡片：
   - **参与审查开关**：每张卡片（以及「状态与配置」弹窗的项目列表行）都有开关，可手动控制该项目是否参与审查；关闭后该项目不参与定时或手动 preview/run/baseline，其受管 Schedule 任务会暂停，重新打开后恢复，设置保存在 `state.json` 的 `reviewEnabled` 字段。
   - **预览**：dry-run，不改状态、不推送、不创建 MR。
   - **运行**：先在卡片内确认，再为该项目推送修复分支并创建指派给本人的 MR（无改动但有 findings 时按配置创建 Issue）。
   - **基线**：先在卡片内确认，把当前分支 tips 标为已审查并跳过未审查提交。
   - 卡片主徽章显示审查状态（尚未审查 / 已扫描 / 已审查 N 个提交），受管任务状态与最近扫描时间在次要信息行；跳过项目可展开查看本地化原因（不满足工作区规则、非 Git 仓库、remote 不是 GitLab 主机、重复仓库等）。
3. 页头「状态与配置」弹窗提供「运行状态」和「配置」两页：运行状态页统一展示可维护项目数、上次运行、最近运行统计、待重试 MR、当前任务、工作区项目（含跳过原因与详情、参与审查开关）与最近运行；顶部预览/立即运行/建立基线作用于**全部**参与审查的可维护项目，立即运行与建立基线均需内联确认。配置页按分组编辑 `config.json`（token 掩码保存；保存后自动同步受管任务）。
4. 自动化执行：每个可维护项目对应一条 DSH 自动化任务（`自动代码审查 · <项目>`），到点由 DSH Schedule 创建会话，该会话**本身就是审查会话**：先调用 `auto_review` 的 `prepare`/`report`/`finish` 协议完成审查并上报结果，插件负责扫描、临时 worktree、提交推送/MR/Issue 与清理。也可直接调用 `auto_review`（action: `status` / `preview` / `run` / `baseline` / `sync` / `prepare` / `report` / `finish`）。
5. 关闭 `schedule.enabled` 或卸载插件会暂停全部受管任务；每次审查会创建会话并调用当前 DSH 模型（消耗模型额度）；生成的 MR 不会自动合并，需本人确认与测试后合并。

## 架构

- **项目来源**：`ctx.workspaceRegistry.list()`。工作区列表中的项目就是需要维护的项目；插件按 `workspace.*` 规则过滤，并跳过非 Git 仓库、缺少 remote、remote 不是 `gitlab.baseUrl` 主机（默认）以及与其它工作区项目指向同一仓库的重复项。
- **自动化执行**：复用 DSH 自动化任务（`@deepseek-ai/dsh-schedule`）。本插件是自动化任务的**上层维护者**：为每个可维护的工作区项目创建/更新/暂停一条受管任务（`自动代码审查 · <项目>`），任务目标为 `new` 会话且 `create.cwd` 指向项目目录，到点后由 Schedule 创建会话并投递指令。
- **审查会话**：定时任务会话直接作为审查会话（`ptc` 等 preset 由 DSH profile 决定，模型审查不经过插件再创建的子会话）。插件不再在 `auto_review run` 里同步创建并等待另一个审查会话；定时会话收到提示词后通过 `auto_review action=prepare` 获取本次分支上下文，按返回的 prompt 在 worktree 中审查/修复，再用 `report` 上报进度、`finish` 提交结果。`run` 手动入口同样只打开一个 DSH 审查会话并立即返回，由该会话执行同一协议。
- **独立 worktree 与清理**：`prepare` 为当前待审分支在项目 `.agents/worktrees/<name>` 创建普通 `git worktree add` 临时 worktree，并把路径、本地临时分支返回给审查会话；`finish`（无论成功/失败/非法报告除外）都会 `git worktree remove --force`、`git worktree prune`、删除本地临时分支。
- **审查执行与交付**：审查会话使用 DSH 默认模型与（可配置的）Agent preset，按 prepare 返回的 prompt 审查 diff、可选地修改 worktree 文件；完成后调用 `finish` 上报 `verdict/summary/findings/changed_files/tests_run/notes`。插件校验报告、检查真实改动，以 bot 身份提交、推送 `auto-review/*` 分支并创建指派给本人的 MR；有 findings 但无改动时创建 Issue。失败的分支不推进 `seenRefs`，下次重试。

## 目录

```
index.js                 DSH Host 入口：服务、路由、auto_review 工具、Schedule 控制器
client.js                DSH 浏览器端：在「自动化任务」页新增「自动代码审查」标签页 + 状态/配置弹窗
cordis.patch.yml         bundle patch（row id: dsh-auto-review）
icon.svg / locale/       插件管理器图标与中英文元数据
host/service.js          任务编排、状态快照、配置读写、工作区项目列表
host/schedule-controller.js  按工作区项目同步 DSH Schedule 受管任务
host/tool.js             auto_review 工具（status/preview/run/baseline/sync/prepare/report/finish）
host/routes.js           /auto-review/* HTTP 接口
src/config.js            默认配置、加载、校验、可编辑配置 schema
src/workspace-projects.js 工作区项目发现、过滤、重复仓库去重、GitLab 元数据合并
src/git.js               本地仓库 fetch、远端分支、worktree、提交、推送
src/scanner.js           新提交规划（seenRefs/reviewedCommits/作者与 bot 过滤）
src/reviewer.js          审查提示词与报告解析
src/review-session.js    手动运行入口的 DSH 审查会话创建（不等待 turn）
src/manual-review.js     手动运行：为可维护项目打开审查会话并投递协议提示词
src/runner.js            基线、preview、prepare/report/finish 协议、worktree、pending MR 与运行报告
src/mr.js                MR / Issue / 提交信息构建
src/state.js             state.json 读写（以工作区项目 id 为键）
src/gitlab.js            GitLab HTTP 客户端（直连 Agent）与 token 解析
src/logger.js / src/util.js / src/schedule.js
test/                    单测与插件集成测试（本地 git fixture + Mock GitLab + 假 DSH 服务）
```

## 插件能力

- **「自动化任务」页的「自动代码审查」集成**：插件不再注册独立侧边栏入口，而是在 DSH「自动化任务」页内提供多个交互入口：页头新增「自动代码审查」快捷按钮；状态标签栏新增「自动代码审查」标签；每条受管任务（`自动代码审查 · <项目>`）行右侧新增「审查控制」按钮，点击后直接切到审查标签并定位、高亮对应项目卡片。审查标签页占满标签栏以下的可用高度，顶部摘要条展示可维护项目/跳过数量、下次运行与受管任务数、上次运行统计和待重试 MR；下方项目卡片展示仓库路径、审查状态徽章、自动化任务状态、最近扫描与最近错误，并提供参与审查开关、预览 dry-run / 运行（内联确认）/ 建立基线（内联确认）操作（停用项目禁用这些操作并显示停用提示），跳过项目折叠在「显示已跳过」列表中并显示本地化原因。审查标签激活时页头快捷按钮与任务详情侧栏隐藏（返回任务列表时恢复），原任务列表的搜索与列表区域从键盘焦点和辅助技术中隐藏，但页头与标签栏保持可操作。页头「状态与配置」弹窗复用摘要、当前任务、最近运行、待重试 MR、日志，以及按「工作区项目 / GitLab / 审查 / 输出与 Bot / 运行时 / 定时运行」分组编辑 `config.json` 的配置页；弹窗顶部操作作用于全部可维护项目且立即运行/建立基线均需确认；token 掩码保存，保存后自动重新同步 Schedule 受管任务。
- **Agent 工具 `auto_review`**：`action` 支持 `status`（默认）、`preview`、`run`、`baseline`、`sync`、`prepare`、`report`、`finish`；`projects` 可选，匹配工作区项目 id、标题或绝对路径（支持 `*` 通配）。`prepare` 返回 `runId`、分支/提交、diff、临时 worktree 路径与审查 prompt；`report` 上报阶段心跳；`finish` 上报报告并由插件完成提交/推送/MR/Issue/状态更新/清理；`run` 仅打开展示会话并立即返回；`preview` 无副作用；`baseline` 只记录远端分支 tips；`sync` 重新同步受管自动化任务。
- **DSH 自动化任务**：每个可维护项目一条受管任务，标题 `自动代码审查 · <项目标题>`，指令要求会话通过 `auto_review prepare → report → finish → prepare` 循环完成审查，并带标记 `[managed-by:dsh-auto-review:<workspaceId>]`；项目移除/不再可维护时删除任务；项目被手动停用审查时暂停任务、重新启用后恢复；关闭 `schedule.enabled` 或插件卸载时暂停任务；插件重载后恢复。任务 id 映射保存在 `<stateDir>/dsh-schedule-tasks.json`，旧版单任务标记 `[managed-by:dsh-auto-review]` 会被清理。
- **HTTP 接口**：`GET /auto-review/status`、`GET /auto-review/config`、`POST /auto-review/config`、`POST /auto-review/project`（`{workspaceId, enabled}` 手动启用/停用项目审查）、`POST /auto-review/run`、`POST /auto-review/baseline`、`POST /auto-review/sync`；JSON envelope、同源校验与 `application/json` 校验。

## 工作流程

1. 插件启动/配置保存/`sync` 时读取工作区项目，按过滤规则确定可维护项目，并为每个项目同步一条 DSH Schedule 任务（目标会话 `cwd` = 项目目录）。
2. Schedule 到点创建**审查会话本身**并投递指令；会话调用 `auto_review action=prepare projects=[workspaceId]`。
3. `prepare`：对项目执行 `git fetch --prune origin`，读取 `refs/remotes/origin/*`，根据 `seenRefs`/`reviewedCommits` 规划待审查提交（排除 merge、bot 提交、带 `Auto-Review-Commit:` trailer 的提交、`auto-review/*` 分支；`authorScope=self` 时仅本人）；为第一个待审分支创建临时 worktree，记录 `state.activeReviews[runId]`，返回 `runId`、分支/提交、diff、worktree 路径与审查 prompt。每项目同时只允许一个 active review；并发上限由 `runtime.maxParallel` 控制（0=不限，正数时超限返回 `busy`）。
4. 审查会话按返回的 prompt 在 worktree 中审查 diff、可选修复并测试；可调用 `report` 上报 `reviewing/fixing/testing` 阶段。
5. 会话调用 `auto_review action=finish` 上报报告：插件校验报告、检查真实 worktree 改动，有源码改动则 bot 身份提交 → 推送 `auto-review/<branch>-<时间>-<随机>` 分支 → 创建 MR（指派/评审本人；失败记入 `pendingMrs` 下次重试）；无改动但有 findings 按配置创建 Issue；然后更新 `seenRefs`/`reviewedCommits`/项目状态与 `runs/<runId>/`，并清理临时 worktree 与本地临时分支。
6. 会话再次调用 `prepare`（携带同一 `runId`）获取下一个分支，直到 `done=true`；全部结束时更新项目扫描状态与运行摘要。

### 首次运行

state 无 `lastRunAt` 且 `review.initialLookbackDays=0` 时，`prepare`（或定时会话首次执行）会自动只建立基线（记录当前远端分支 tips，不审查历史提交），并返回 `done=true, baselineOnly=true`。也可手动执行 `baseline`。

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

除上述静态过滤外，审查控制台的项目开关会把单项目 `reviewEnabled` 写入 `state.json`；默认启用，停用项目保留在工作区/项目列表中但不参与调度与运行，可随时重新打开。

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
| `timeoutMs` | `900000` | active review 的租约/心跳超时（`report`/`prepare` 会刷新）；超时后下次 `prepare` 会清理残留 worktree 与锁 |
| `reportDir` / `reportFile` | `.auto-review` / `report.json` | worktree 内报告目录忽略前缀；最终运行报告写入 `runs/<runId>/report.json`，不纳入提交 |
| `initialLookbackDays` | `0` | 首次运行（无 lastRunAt）时的时间窗口；0=只建基线 |
| `timeWindowSlackHours` | `12` | 新项目/force-push 额外回看小时数 |
| `maxCommitsPerReview` | `20` | 单分支每次最多审查的最新提交数 |
| `maxDiffBytes` | `120000` | 提示词中 diff 最大长度 |
| `extraInstructions` | `''` | 追加给审查会话的说明（如报告语言） |

### output / bot / runtime / schedule

- `output`：`branchPrefix`、`skipBranches`、`targetBranch`（`source`|`default`）、`assignToSelf`、`requestSelfReview`、`labels`、`createIssueWhenNoFix`、`issueLabels`。
- `bot`：`name`/`email`，自动修复提交的作者/提交者。
- `runtime`：`stateDir`（state.json/runs/自动化任务映射）、`cacheDir`、`logDir`（默认 `<stateDir>/logs`）、`maxParallel`（最大并发 active review 数，0=不限，默认 0）、`gitTimeoutMs`、`runLogKeep`。
- `schedule`：`enabled`、`cron`（5 字段或 `@daily` 等简写）、`timeZone`（IANA 时区）。由插件同步为 DSH Schedule 任务的 timing。

## 环境与依赖

- DSH Web profile 需启用：`@local/dsh-auto-review`（本插件）及 DSH 基础组件（Schedule、Session、Workspace、Agent、Preset registry 等服务由 web profile 提供）。定时审查不再依赖 worktree 插件；手动 `run` 入口需要 `agents`/`sessionController`/`agentPresets` 等 Session 服务。
- GitLab token（用于解析项目/创建 MR/Issue）；本机 SSH 免密推送。Git 操作直接使用工作区项目本地仓库及其 `origin`，不再克隆 bare 镜像。
- 审查会话使用当前 DSH 实例的默认模型与凭据（`agent-default-model` / LLM 配置），不再读取 headless 的 `OPENCODE_GO_API_KEY` 或代理配置。

安装/重装（web profile 示例）：

```bash
# 通过 DSH 插件管理器：plugin_manager action=install_bundle target=/home/zhumq/projects/tools/auto-review
# 或命令行：
dsh plugin --profile web add link:/home/zhumq/projects/tools/auto-review
```

## 已知边界

- 受管 Schedule 任务到点会新建一个会话，该会话直接执行 review 并通过 `prepare/report/finish` 与插件交互，不再产生额外的触发/审查双会话。DSH Host 停机期间不会补跑错过的触发（重开后只补最近一次错过的触发）。
- 审查会话使用 SSH/本地 git remote 与 GitLab API 推送/建 MR；无 remote、非 Git 仓库、非 GitLab remote（默认）或重复仓库会被跳过并在审查控制入口显示原因。
- 一个评审工作区中可能有多个工作区项目指向同一仓库（例如同一仓库的两个工作树）；默认只保留注册顺序中最前的一个，其余标记为 `duplicate`。
- worktree 临时目录位于项目的 `.agents/worktrees/<name>`；`finish` 后立即删除 worktree 目录与本地临时分支；会话异常失联超过 `review.timeoutMs` 时，下一次 `prepare` 会清理过期锁和残留 worktree。
- 自动修复由模型生成，MR 必须由本人确认、跑测试后再合并；本插件不会自动合并。
- 旧版 `state.json`（按 GitLab 数字项目 id 记录）在读取状态时按 GitLab id/项目路径兼容匹配，并在下次运行或基线时自动迁移到工作区项目 id，保留 `seenRefs` 与 `reviewedCommits` 历史。
- 项目级审查开关保存在 `state.json` 的 `projects[workspaceId].reviewEnabled`（缺省视为 `true`）；删除 `state.json` 会重置为全部参与审查。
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

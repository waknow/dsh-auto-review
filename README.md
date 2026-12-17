# auto-review

夜间自动审查内网 GitLab 上「本人最近贡献过」的项目：对比上次审查后的新提交，clone 到临时工作区，用 DSH headless agent 审查并在需要时直接修复；若有改动则推送 `auto-review/*` 分支并在项目中创建**指派给本人**的 Merge Request。

适用实例：`https://gitlab.next-stage.com.cn`（内网 `192.168.1.200`，需直连）。默认操作用户：`zhumq`。

## 作为 DSH 插件使用（当前部署方式）

本项目根目录同时是一个 DSH Web 插件 bundle：`@local/dsh-auto-review`（row id `dsh-auto-review`），安装到 `web` profile 后提供：

- **侧边栏「自动代码审查」页面**：摘要卡片、监控项目列表、最近运行、待重试 MR、运行日志与进度；按钮：刷新 / 预览（dry-run）/ 立即运行 / 建立基线（内联二次确认）。
- **Agent 工具 `auto_review`**：参数 `action`（`status` | `preview` | `run` | `baseline`，默认 `status`）和可选 `projects`（项目 id 或 `path_with_namespace` 数组）。`run` 会真实审查并推送分支、创建 MR；`baseline` 把当前分支 tips 记为已见，不审查；`preview` 无副作用。
- **内置夜间调度器**：默认按 `config.json` 的 `schedule.cron`（`30 2 * * *`）与 `schedule.timeZone`（`Asia/Shanghai`）每天触发 `run`；只要 DSH Host 在运行即可，不再依赖系统 crontab。页面与 `GET /auto-review/status` 可看到 `scheduler.nextRunAt`。
- **HTTP 接口**：`GET /auto-review/status`、`POST /auto-review/run`、`POST /auto-review/baseline`（JSON envelope，同源校验，供仪表盘使用）。
- **配置**：核心设置仍在本目录 [config.json](/home/zhumq/projects/tools/auto-review/config.json)（插件行 config 的 `configFile` 可指定其他路径）；插件行 config（`cordis.patch.yml` 或插件管理器覆盖）控制 `agentTool` 与 `scheduler.{enabled,cron,timeZone,runOnStart}`；`cron`/`timeZone` 留空时回退 `config.json` 的 `schedule.*`。默认审查分支增量的**全部提交**（`gitlab.authorScope: "all"`）；改为 `"self"` 只审查本人提交。调度配置在插件激活时读取，修改 `scheduler.*` 或 `schedule.cron/timeZone` 后需重载插件（`plugin_manager set_plugin` 或重启 DSH）；其他 `config.json` 字段在每个任务开始时重新读取，无需重载。

安装/重装（当前 profile 为 `web`）：

```bash
# 通过 DSH 插件管理器：plugin_manager action=install_bundle target=/home/zhumq/projects/tools/auto-review
# 或命令行：
dsh plugin --profile web add link:/home/zhumq/projects/tools/auto-review
```

安装后：侧边栏出现「自动代码审查」；新会话中 Agent 可直接调用 `auto_review` 工具；`/auto-review/*` HTTP 接口挂在 DSH Web 上，需通过已登录的 Web 会话访问（未认证请求返回 401）。卸载：`plugin_manager action=remove_bundle target=@local/dsh-auto-review` 或 `dsh plugin --profile web remove @local/dsh-auto-review`。

> 内置调度器与系统 crontab 二选一：启用插件调度器时应执行 `node bin/auto-review.js uninstall-cron`，避免同一时间重复运行。DSH Host 停机期间不会补跑错过的触发（`scheduler.runOnStart=true` 可在插件启动时立即跑一次）。

## 功能一览

- **只看最近贡献的项目**：通过 GitLab 用户 events（push / Merge Request）发现最近 `gitlab.projectLookbackDays` 天内本人有贡献的项目。
- **基线不刷历史**：首次 `baseline` 通过 API 记录所有分支 tips，不 clone、不审查历史提交；之后只处理新增提交。
- **夜间增量审查**：插件内置调度器（或独立 CLI 模式下的系统 cron）默认每天 `02:30` 运行；逐个 fetch bare 镜像（`--filter=blob:none`），对比各分支 `seenRefs`，只审查新提交的 diff。
- **自动修复 + MR**：审查器（DSH headless，`deepseek-v4.1-flash`）发现真实缺陷时直接在工作区做最小修复；runner 以 bot 身份提交、推送 `auto-review/<branch>-<时间>-<随机>` 分支，并创建 MR，默认 target 为被审查分支，assignee 和 reviewer 都是本人。
- **有发现但没修 → Issue**：审查器给出 `needs_changes` 但未改代码时，创建指派给本人的 issue（可配置关闭）。
- **幂等与重试**：`reviewedCommits` + `seenRefs` 保证同一提交只审查一次；审查失败的分支不推进 `seenRefs`，下次重试；MR 创建失败先保存 `pendingMrs`，下次运行先重试创建 MR，不重复审查。
- **安全跳过**：merge 提交、bot 本人的提交、带 `Auto-Review-Commit:` trailer 的提交、`auto-review/*` 分支都不会被再次审查，避免自循环。

## 工作流程

```
GitLab events (最近贡献项目)                    git bare 镜像 (~/.cache/auto-review/repos/<id>.git)
        │                                                   │
        ▼                                                   ▼
  发现项目 ──► 项目详情/权限检查 ──► fetch 镜像 ──► 对比 seenRefs 计算新提交
                                                          │
                                                          ▼
                       临时 worktree（checkout 待审查分支 tip）
                                                          │
                                                          ▼
              DSH headless 审查 + 必要时修改工作区 + 写 .auto-review/report.json
                    │                                   │
          有源码改动 ▼                         无改动但有 findings ▼
    bot 提交 + 推送 auto-review/* 分支        创建 issue（指派本人）
    + 创建 MR（指派/评审本人）
                    │
                    ▼
        更新 seenRefs / reviewedCommits / lastRunAt，写运行报告与日志
```

## 快速开始

### 1. 环境要求

- DSH Web profile（使用插件功能时需要 DSH Host 运行）；独立 CLI 模式只需 Node.js。
- Node.js >= 22（当前 v24），git，OpenSSH 免密访问 GitLab（`ssh -T git@gitlab.next-stage.com.cn` 应返回 Welcome）。
- GitLab token：优先读 `GITLAB_TOKEN` 环境变量，否则读 `~/.config/glab-cli/config.yml` 中对应 host 的 token；也可直接写 `gitlab.token`。
- 审查器：`dsh --profile headless` 可用，且 `OPENCODE_GO_API_KEY` 可读（当前从 `~/.dsh/.credentials.yaml` 的 `refs` 段读取），能通过本机代理访问 `opencode.ai`（默认 `http://127.0.0.1:7890`）。
- 使用插件内置调度器时只需 DSH Host 运行；仅在使用 CLI `install-cron` 时需要 cron 守护进程。

### 2. 配置

```bash
cd /home/zhumq/projects/tools/auto-review
cp config.example.json config.json   # 按需修改；config.json 不入库
node bin/auto-review.js doctor --config config.json
```

`doctor` 会检查 token、API、SSH、DSH、模型凭据、代理、目录权限、cron 等。

### 3. 建立基线（首次必须）

```bash
node bin/auto-review.js baseline --config config.json
```

通过 API 记录每个最近贡献项目所有分支的 tip 到 `~/.local/state/auto-review/state.json`，不 clone、不调用审查器、不创建 MR。之后的新提交才算「从上次 review 算」的增量。

### 4. 试跑（安全预览）

```bash
node bin/auto-review.js run --dry-run --config config.json [--project <id|path>]
```

会 fetch 镜像并打印待审查项目、分支、提交 shortSha，不调用审查器、不推送、不创建 MR、不修改 state。

### 5. 手动运行一次真实审查

```bash
node bin/auto-review.js run --config config.json [--project <id|path>] [--verbose]
```

### 6. 安装夜间定时任务

```bash
node bin/auto-review.js install-cron --config config.json            # 默认 02:30（config.schedule.cron）
node bin/auto-review.js install-cron --config config.json --schedule "15 3 * * *"
node bin/auto-review.js status --config config.json                 # 查看状态与 cron
node bin/auto-review.js uninstall-cron --config config.json
```

`install-cron` 会生成 `~/.local/state/auto-review/run-nightly.sh`（设置 HOME、PATH、`http(s)_proxy`、`NO_PROXY`，清理 `all_proxy`）并在 crontab 中写入带 `# >>> auto-review >>>` 标记的托管块，输出追加到 `~/.local/state/auto-review/logs/cron.log`。重复执行会替换旧块，不会影响其他 crontab 任务。

## 配置说明

完整默认值与结构见 `src/config.js` 与 `config.example.json`；路径支持 `~` 展开。

### gitlab

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `baseUrl` | `https://gitlab.next-stage.com.cn` | GitLab 实例地址，API 直连不走代理 |
| `username` | `zhumq` | 仅展示/辅助，实际用户取自 `/user` |
| `token` / `tokenEnv` / `useGlabConfig` | `''` / `GITLAB_TOKEN` / `true` | token 解析顺序：`token` → 环境变量 → glab 配置 |
| `projectLookbackDays` | `30` | 只看最近 N 天有本人贡献（push/MR）事件的项目 |
| `authorScope` | `all` | `all`=审查新提交全部作者；`self`=仅审查本人提交 |
| `authorEmails` / `authorNames` | `[]` | `self` 模式补充匹配（忽略大小写邮箱 / 精确姓名）；默认含 `/user` 的 email、commit_email、name |
| `includeProjects` / `excludeProjects` | `[]` | 显式处理列表（id 或 `path_with_namespace`，支持 `*` glob）/ 排除列表；`includeProjects` 非空时不再查 events，只处理其中项目 |
| `includeArchived` | `false` | 是否处理归档项目 |
| `maxProjects` | `50` | 单次最多处理项目数 |
| `minAccessLevel` | `30` | 低于 Developer 权限的项目跳过（需 Developer+ 才能推分支/建 MR） |
| `eventsMaxPages` | `30` | events API 最多翻页数 |

### review

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `initialLookbackDays` | `0` | 仅当 state 没有 `lastRunAt` 时生效；0 表示首次运行只建立基线；>0 则回看最近 N 天提交 |
| `timeWindowSlackHours` | `12` | 新项目/重新纳入项目的时间窗口额外回看小时数 |
| `maxCommitsPerReview` | `20` | 单分支每次最多审查的最新提交数（超出截断并记日志） |
| `maxDiffBytes` | `120000` | 提示词里 diff 最大字符数，超出截断并提示用 `git show` 查看 |
| `extraInstructions` | `''` | 追加给审查器的说明（当前本机配置要求中文报告） |
| `reviewer.backend` | `dsh` | `dsh`（DSH headless）或 `custom`（自定义命令，用于测试） |
| `reviewer.command` / `args` | `dsh` / `[]` | 可执行命令；custom 后端的附加参数 |
| `reviewer.profile` / `permissionMode` / `approvalPolicy` | `headless` / `workspace-write` / `never` | dsh 后端参数 |
| `reviewer.apiKeyEnv` / `credentialsFile` | `OPENCODE_GO_API_KEY` / `~/.dsh/.credentials.yaml` | 环境变量缺失时从 refs 段读取 |
| `reviewer.timeoutMs` | `900000` | 单个分支审查超时（15 分钟），超时杀进程树 |
| `reviewer.reportDir` / `reportFile` | `.auto-review` / `report.json` | 审查报告位置（不纳入提交） |

审查器返回报告 schema：`verdict`（`no_changes`/`fixed`/`needs_changes`）、`summary`、`findings[]`（severity/file/line/title/detail/fixed）、`changed_files`、`tests_run`、`notes`。runner 以工作区实际改动为准判断是否提交，避免误信报告。

### output / bot

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `output.branchPrefix` | `auto-review/` | 修复分支前缀 |
| `output.skipBranches` | `["auto-review/*"]` | 不扫描的分支 glob |
| `output.targetBranch` | `source` | MR 目标分支：`source`=被审查分支，`default`=项目默认分支 |
| `output.assignToSelf` / `requestSelfReview` | `true` / `true` | MR assignee / reviewer 设成本人 |
| `output.labels` / `issueLabels` | `[]` | MR / Issue 标签（逗号拼接；标签需项目内已存在） |
| `output.createIssueWhenNoFix` | `true` | 有 findings 但没改代码时创建 issue |
| `bot.name` / `bot.email` | `auto-review` / `auto-review-bot@next-stage.com.cn` | 自动修复提交的作者/提交者，避免被当成本人新贡献 |

### runtime / schedule

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `runtime.stateDir` | `~/.local/state/auto-review` | state.json、运行报告、cron 脚本 |
| `runtime.cacheDir` | `~/.cache/auto-review` | bare 镜像 `repos/<id>.git` 与临时 worktree |
| `runtime.logDir` | `<stateDir>/logs` | `run-*.log`、`cron.log` |
| `runtime.cloneFilter` | `blob:none` | 镜像 clone 过滤；失败自动回退完整 clone，测试可设 `""` |
| `runtime.gitTimeoutMs` | `300000` | git clone/fetch/push 超时 |
| `runtime.keepWorktrees` / `maxParallel` / `runLogKeep` | `false` / `1` / `60` | 调试保留临时 worktree / 当前串行 / 保留最近 N 份运行日志与报告 |
| `schedule.cron` | `30 2 * * *` | 夜间调度 cron 表达式（插件内置调度器与 CLI cron 共用） |
| `schedule.timeZone` | `Asia/Shanghai` | 插件内置调度器使用的 IANA 时区 |
| `schedule.proxy` | `http://127.0.0.1:7890` | 生成的 cron 脚本中给 DSH 访问外网模型用的代理 |
| `schedule.noProxy` | 含 GitLab 与内网地址 | 生成的 cron 脚本中的 NO_PROXY，确保内网 GitLab 直连 |
| `schedule.nodeExtraCaCerts` | `''`（安装时回退 `$NODE_EXTRA_CA_CERTS`） | 若设置且文件存在，写入 cron 脚本的 `NODE_EXTRA_CA_CERTS`；API 客户端本身也会自动加载系统 CA 与 `NODE_EXTRA_CA_CERTS` |

## 审查与 MR 规则

- **新提交判定**：分支 tip 与 `seenRefs[branch]` 对比。正常前进审查 `old..head`；新分支用 `head --not <已见分支 tips>`；被 force-push 重写时按时间窗口（`lastScannedAt - slack`）取未审查提交；新项目/重新纳入项目按 `lastRunAt - slack` 窗口。
- **`authorScope=self`**：仍会对比分支并推进 `seenRefs`，但只把本人提交送审，diff 也只含本人提交。
- **提交数上限**：单分支最多取最新 `maxCommitsPerReview` 个待审提交；被截断的旧提交不会再审查（日志有警告）。
- **有源码改动**：`git add -A`（排除 `.auto-review/`）→ bot 身份 `--no-verify` 提交（message 带 `Auto-Review-Commit: <runId>` trailer）→ `git push <ssh_url> HEAD:refs/heads/<sourceBranch>` → 创建 MR。MR 标题 `fix(auto-review): <summary>`，描述包含项目/分支/提交范围、findings、修改文件、完整提交 sha 列表、`@username`。
- **MR 创建失败**：保存 `state.pendingMrs[projectId]`（含完整 payload），本次视为可恢复成功（退出码不失败）；下次 run 开头先查已有 open MR 再重试创建，成功后清除 pending 与对应 `lastError`，不会重复审查。
- **无源码改动**：若 `verdict != no_changes` 且存在 findings 且开启 `createIssueWhenNoFix`，创建指派给本人的 issue；否则仅记录结果。
- **审查失败/超时/无报告**：该分支失败，不推进 `seenRefs`、不记录 `reviewedCommits`，下次重试；`run` 仅在**所有**被处理项目都失败时退出码为 1（单项目场景即 1），部分失败/待重试 MR 时退出码为 0。
- **不自动合并**：只创建 MR 并指派给本人，合并/测试由人工确认。

## 状态与产物

- `~/.local/state/auto-review/state.json`：全局 `lastRunAt`、`lastBaselineAt`、`lastRunSummary`，按项目 `seenRefs`、`reviewedCommits`（上限 3000）、`lastScannedAt`、`lastReviewedAt`、`inScope`、`lastError`，以及 `pendingMrs`。
- `~/.local/state/auto-review/logs/run-*.log`：每次运行的完整日志；`cron.log`：cron 运行的 stdout/stderr。
- `~/.local/state/auto-review/runs/<runId>/report.json` + `summary.md`：运行摘要（保留最近 60 份）。
- `~/.local/state/auto-review/run-nightly.sh`：cron 使用的运行脚本。
- `~/.cache/auto-review/repos/<projectId>.git`：bare 镜像；`worktrees/`：审查用临时工作区（结束即清理，失败也清理）。

## 定时任务说明

> 插件模式下由 Host 进程内的 `CronScheduler` 负责（见「作为 DSH 插件使用」）；以下 `run-nightly.sh` / crontab 为独立 CLI 与 headless 场景保留。两者请只启用一个。

CLI `install-cron` 生成的 `run-nightly.sh` 大致内容：

```bash
#!/usr/bin/env bash
set -euo pipefail
export HOME="/home/zhumq"
export PATH="/home/zhumq/.nvm/versions/node/v24.14.0/bin:/usr/local/bin:/usr/bin:/bin"
export http_proxy='http://127.0.0.1:7890'
export https_proxy='http://127.0.0.1:7890'
export HTTP_PROXY="$http_proxy" HTTPS_PROXY="$https_proxy"
unset all_proxy ALL_PROXY || true
export NO_PROXY='gitlab.next-stage.com.cn,192.168.1.200,next-stage.com.cn,localhost,127.0.0.1,::1'
export no_proxy="$NO_PROXY"
cd /home/zhumq/projects/tools/auto-review
exec '/home/zhumq/.nvm/versions/node/v24.14.0/bin/node' '/home/zhumq/projects/tools/auto-review/bin/auto-review.js' run --config '/home/zhumq/projects/tools/auto-review/config.json' "$@"
```

- 内网 GitLab 直连：Node API 客户端显式使用 `http/https.Agent`，绕过 `NODE_USE_ENV_PROXY` 环境代理；git 走 SSH 直连。
- 外网 LLM 访问：DSH 子进程继承 `http(s)_proxy`，并清除 `all_proxy`/`ALL_PROXY`。若夜间代理未开启，审查会失败并在下次运行重试。
- 手动验证 cron 环境：`~/.local/state/auto-review/run-nightly.sh --dry-run`。

## 排障

- **`doctor` 报 token 失败**：检查 `GITLAB_TOKEN`，或 `glab auth status --hostname gitlab.next-stage.com.cn`；也可在 `config.json` 写 `gitlab.token`（注意权限）。
- **API TLS 断连**：确认脚本/终端中 `NO_PROXY` 包含 `gitlab.next-stage.com.cn,192.168.1.200`，或确保没有强制代理内网；工具本身已用直连 Agent。
- **DSH 报 `MISSING_CREDENTIAL`**：检查 `~/.dsh/.credentials.yaml` 的 `refs.OPENCODE_GO_API_KEY`，或 export 该变量；确认 `http_proxy` 指向可用代理。
- **git clone/push 失败**：确认 SSH 免密与非交互环境可用（`ssh -o BatchMode=yes -T git@gitlab.next-stage.com.cn`），且本人对项目有 Developer 以上权限。
- **想看会审查什么**：`run --dry-run` 或 `run --dry-run --project <id|path>`；调试时设 `--verbose`、`runtime.keepWorktrees=true`。
- **state 损坏**：`doctor` 会提示；备份后可删除 `state.json` 重新 `baseline`（会丢失 reviewed 记录，只记录当前 tips）。
- **重试 pending MR**：下次 `run` 自动处理；也可手动运行 `run`。
- **只审查自己的提交**：`gitlab.authorScope` 设为 `self`，必要时补 `authorEmails`/`authorNames`。

## 测试与开发

```bash
npm test              # e2e + reviewer + 插件调度器 + 插件 Host/工具测试
npm run test:core     # 核心 CLI：e2e + reviewer
npm run test:plugin   # 插件：schedule + plugin（Mock GitLab + 本地裸仓库 + 假审查器）
```

目录结构：

```
index.js              DSH 插件 Host 入口（apply/inject）
client.js             DSH 插件浏览器端（侧边栏入口 + 仪表盘）
cordis.patch.yml      插件 bundle patch（row id: dsh-auto-review）
icon.svg / locale/    插件管理器图标与 en/zh 元数据
host/                 插件 Host：service / routes / tool / http / scheduler
bin/auto-review.js    CLI 入口
src/cli.js            命令分发（run/baseline/status/doctor/install-cron/uninstall-cron）
src/config.js         默认配置、加载、路径解析
src/gitlab.js         GitLab HTTP 客户端（直连 Agent）与 token 解析
src/discovery.js      最近贡献项目发现与权限过滤
src/git.js            bare 镜像、refs、log、worktree、commit、push
src/scanner.js        新提交规划、作者/bot/merge 过滤
src/reviewer.js       DSH headless/自定义后端、提示词、报告解析
src/mr.js             MR/Issue/提交信息构建
src/runner.js         主流程编排、基线、pending MR 重试、运行报告
src/cron.js           crontab 安装/卸载与运行脚本生成
src/state.js          state.json 读写
src/logger.js         日志
src/util.js           通用工具
docs/spec.md          设计契约与接口
test/                 单测与 e2e
```

## 已知边界与注意事项

- 插件内置调度器只在 DSH Host 进程运行期间触发，不补跑停机期间错过的触发；需要 7×24 独立于 DSH 的调度时使用 CLI + 系统 cron（两者只启用一个）。
- 自动修复由 LLM 生成，MR 必须由本人确认、跑测试后再合并；本工具不会自动合并 MR。
- 单分支单次最多审查 20 个提交 / 120KB diff（可配置）；超出部分不会补审。
- 大仓库首次 `worktree` 检出可能较慢（partial clone 只按需拉取当前分支文件）。
- `reviewedCommits` 保留最近 3000 个；极旧记录被淘汰后若再次出现同 sha 理论上可能重审。
- 审查耗时取决于模型（约 20–60s/分支）；夜间串行处理所有有待审提交的项目。
- `labels`/`issueLabels` 需为项目内已存在的标签，否则 GitLab 可能报错（出错会按失败/待重试处理）。
- 本工具使用个人 token 以本人身份推送分支与创建 MR，但提交作者是 `bot` 身份并带 trailer，避免下次被识别成本人贡献。

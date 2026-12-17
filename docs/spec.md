# auto-review 设计约定（与当前实现一致）

> 面向维护者：模块边界、配置、状态、算法与接口。用户使用说明见 README.md。

## 1. 目标

- 监控 `https://gitlab.next-stage.com.cn` 上本人在最近 `gitlab.projectLookbackDays` 天内贡献过（push 或 MR 事件）的项目。
- `baseline`：通过 GitLab API 记录所有分支 tips，不 clone、不审查历史。
- `run`：fetch bare 镜像 → 对比分支 tip 与 `seenRefs` → 取出新提交（排除 merge、bot、trailer、`auto-review/*` 分支；`authorScope=self` 时仅本人）→ 临时 worktree → 调用审查器（DSH headless）审查并允许直接修复 → 有改动则 bot 提交、推送 `auto-review/<branch>-<yyyymmdd-HHmmss>-<rand>` 并创建指派/评审给本人的 MR（target 默认被审查分支）；有 findings 无改动则创建 issue；失败分支不推进 `seenRefs` 以便重试；MR 创建失败写 `pendingMrs` 下次重试。

## 2. 目录结构

```
bin/auto-review.js        CLI 入口
src/cli.js                参数解析与命令分发
src/config.js             默认配置、加载、路径解析、校验
src/gitlab.js             GitLab HTTP 客户端（显式 Agent 直连）与 token/glab 解析
src/discovery.js          events 发现项目、过滤、权限检查
src/state.js              state.json 读写与结构工具
src/git.js                bare 镜像、refs、log、worktree、status、commit、push
src/scanner.js            依据 seenRefs/reviewedCommits 规划待审提交
src/reviewer.js           提示词、DSH/custom 后端、报告解析
src/mr.js                 MR / Issue / 提交信息（含 sourceBranch 命名）
src/runner.js             基线、主流程、pending MR 重试、运行报告与清理
src/cron.js               crontab 安装/卸载与 run-nightly.sh 生成
src/logger.js             控制台 + 文件日志
src/util.js               路径、JSON、命令执行等工具
test/                     reviewer.test.js、e2e.test.js、helpers、fixtures
config.example.json       配置样例；config.json 为本机实际配置（gitignore）
```

## 3. 配置（默认值见 `src/config.js` 与 `config.example.json`）

- `gitlab`: `baseUrl`（`https://gitlab.next-stage.com.cn`）、`username`（`zhumq`）、`token`（空）、`tokenEnv`（`GITLAB_TOKEN`）、`useGlabConfig`（true）、`projectLookbackDays`（30）、`authorScope`（`all`|`self`，默认 `all`）、`authorEmails`/`authorNames`（补充本人身份）、`includeProjects`/`excludeProjects`（id 或 path，支持 `*` glob；`includeProjects` 非空时不再查 events、直接处理这些项目，忽略 exclude/archived/access 过滤）、`includeArchived`（false）、`maxProjects`（50）、`minAccessLevel`（30）、`eventsMaxPages`（30）、`apiTimeoutMs`（30000，可选）。
- `review`: `initialLookbackDays`（0）、`timeWindowSlackHours`（12）、`maxCommitsPerReview`（20）、`maxDiffBytes`（120000）、`extraInstructions`（空）、`reviewer`（见下）。
- `review.reviewer`: `backend`（`dsh`|`custom`）、`command`（`dsh`）、`args`（[]）、`profile`（`headless`）、`permissionMode`（`workspace-write`）、`approvalPolicy`（`never`）、`apiKeyEnv`（`OPENCODE_GO_API_KEY`）、`credentialsFile`（`~/.dsh/.credentials.yaml`）、`timeoutMs`（900000）、`reportDir`（`.auto-review`）、`reportFile`（`report.json`）、`extraArgs`（[]）。runner 还会合并传入 `extraInstructions`、`maxDiffBytes`、`bot` 给审查器使用。
- `output`: `branchPrefix`（`auto-review/`）、`skipBranches`（`["auto-review/*"]`）、`targetBranch`（`source`|`default`）、`assignToSelf`（true）、`requestSelfReview`（true）、`labels`（[]）、`createIssueWhenNoFix`（true）、`issueLabels`（[]）。
- `bot`: `name`（`auto-review`）、`email`（`auto-review-bot@next-stage.com.cn`）。
- `runtime`: `stateDir`（`~/.local/state/auto-review`）、`cacheDir`（`~/.cache/auto-review`）、`logDir`（`<stateDir>/logs`）、`maxParallel`（1，当前串行实现）、`cloneFilter`（`blob:none`）、`gitTimeoutMs`（300000）、`keepWorktrees`（false）、`runLogKeep`（60）。
- `schedule`: `cron`（`30 2 * * *`）、`timeZone`（`Asia/Shanghai`）、`proxy`（`http://127.0.0.1:7890`）、`noProxy`（含 GitLab 与内网）、`nodeExtraCaCerts`（空；install-cron 时若为空则沿用环境 `NODE_EXTRA_CA_CERTS`）。
- 路径支持 `~`；相对路径相对 config 文件目录。

## 4. 状态（`state.json`）

```json
{
  "version": 1,
  "lastRunAt": "上次 run 结束时间（baseline 也会设置）",
  "lastBaselineAt": "上次基线时间",
  "projects": {
    "145": {
      "id": 145,
      "pathWithNamespace": "rdc/pegasus",
      "defaultBranch": "master",
      "seenRefs": { "master": "sha", "v2": "sha" },
      "reviewedCommits": ["sha"],
      "lastScannedAt": "ISO",
      "lastReviewedAt": "ISO",
      "inScope": true,
      "lastError": null
    }
  },
  "pendingMrs": {
    "145": { "projectId": 145, "pathWithNamespace": "rdc/pegasus", "sourceBranch": "auto-review/...", "targetBranch": "master", "title": "...", "description": "...", "createdAt": "ISO", "payload": { "source_branch": "..." } }
  },
  "lastRunSummary": { "runId": "...", "projects": 1, "reviewedBranches": 1, "mrs": 1, "issues": 0, "pendingMrs": 0, "errors": 0 }
}
```

- `seenRefs` 为上次成功扫描分支 tip；失败分支保持旧值（新失败分支不写入）；已删除分支移除。
- `reviewedCommits` 为已送入审查器并完成处理的提交 sha，上限 3000；跳过（merge/bot/trailer/self 过滤）的提交不写入。
- `inScope` 表示上次 `run` 是否纳入监控；用于判断重新纳入时改用时间窗口而非旧 `seenRefs` 大范围回溯。全量 run 开始时所有项目先置 false，处理到的项目（含失败）置 true。
- `pendingMrs` 在推送成功但 MR 创建失败时写入；下次 run 开头重试（先查 open MR 再创建），成功后清 pending 和对应 `lastError`。

## 5. CLI

`node bin/auto-review.js <command> [options]`

- `run [--config] [--dry-run] [--project <id|path>]... [--verbose]`：主流程。`--dry-run` 只 fetch、扫描并打印计划（含项目路径、分支、8 位 shortSha、subject），不调用审查器、不推送、不建 MR、不改 state。
- `baseline [--config] [--project]...`：发现项目并用 API 记录分支 tips；首次运行无 `lastRunAt` 且 `initialLookbackDays=0` 时也会自动走基线。
- `status [--config] [--json]`：状态、项目、最近运行、cron 安装情况。
- `doctor [--config]`：检查配置、node、git、token、API `/user`、SSH 免密、DSH、模型凭据、代理可达性、数据目录、state、cron 任务与守护进程。
- `install-cron [--config] [--schedule]`：生成 `~/.local/state/auto-review/run-nightly.sh` 并写入/替换 crontab 托管块（`# >>> auto-review >>>`）。
- `uninstall-cron [--config]`：移除托管块与运行脚本。

退出码：配置/参数错误 2；`run` 全部被处理项目失败（或单项目失败）为 1，否则 0；MR 创建失败记为 pending，不使退出码失败；`doctor` 有失败项为 1。

## 6. 项目发现

- `GET /user` 取当前用户。
- 默认（无 `--project` 且 `includeProjects` 为空）：`GET /users/:id/events?after=<now-lookback>&per_page=100&page=N&sort=desc`，保留 `action_name` 以 `pushed` 开头的事件，以及 `target_type=MergeRequest` 且动作为 `opened/accepted/reopened/created` 的事件，收集 `project_id`（按最近事件时间倒序），逐个 `GET /projects/:id`。
- `--project` / `includeProjects`：直接 `GET /projects/:id`（数字 id 或 URL 编码 path），跳过 events 与排除/归档/权限过滤（仍需 `ssh_url_to_repo`）。
- 过滤：归档（除 `includeArchived`）、`excludeProjects`、`accessLevel < minAccessLevel`（`permissions.project_access` 与 `group_access` 取最大；无 permissions 字段时不拦）、缺少 clone URL；按 `last_activity_at` 倒序截断 `maxProjects`。

## 7. 增量规划（`src/scanner.js`）

- 分支取自 bare 镜像 `refs/heads`，排除 `output.skipBranches`，默认分支优先、其余按 committerdate 倒序。
- `git log --no-merges --max-count=500 --format=... [--since-as-filter=...] <head> [--not <shas>...]`。
- 提交过滤：去掉 `reviewedCommits`、本次运行已规划提交（跨分支去重）、bot 作者（name/email 匹配或 body/subject 含 `Auto-Review-Commit:`）；`authorScope=self` 时再按 user.email/commit_email/authorEmails 或 user.name/authorNames 过滤。
- 已纳入项目（`wasActive=true`）：
  - 已有 `seenRefs[branch]` 且不变 → 跳过；
  - `old` 是 `head` 祖先 → 审查 `old..head`（mode=range，baseSha=old）；
  - 非祖先（force-push/rebase）→ 审查 `head --not old` 且 `--since-as-filter=(lastScannedAt - slack)`（mode=rewritten）；
  - 新分支 → 审查 `head --not <所有 seenRefs tips>`（没有 seen tips 时用 lastScannedAt 时间窗）；
- 新项目/重新纳入项目（`wasActive=false`）：时间窗口 `since = (lastRunAt 或 now - initialLookbackDays) - slack`（mode=time-window）；无 `lastRunAt` 且 `initialLookbackDays=0` → 仅基线。
- 每个待审分支取最新 `maxCommitsPerReview` 个提交，其余截断（不补审，seenRefs 仍推进）；baseSha 缺失时取被选中最早提交的父提交。

## 8. 审查与输出（`src/reviewer.js`、`src/runner.js`、`src/mr.js`）

- worktree：`git --git-dir=<mirror> worktree add --detach <cacheDir>/worktrees/... <headSha>`（partial clone 按需拉取文件）。
- diff：对每个待审提交执行 `git show --format=fuller --stat --patch`，拼接后按 `maxDiffBytes` 截断并提示可用 `git show <sha>` 查看完整内容。
- 提示词：包含项目路径（兼容 `pathWithNamespace`/`path_with_namespace`）、分支、base/head、提交列表、diff、worktree、报告路径、审查规则与报告 schema、`extraInstructions`；要求只修真实缺陷、最小改动、禁止 commit/push/改历史、允许跑测试、必须写 `.auto-review/report.json`。
- 后端：
  - `dsh`：`dsh --profile <profile> --permission-mode <mode> --approval-policy <policy> [--add-dir <mirrorDir>] [...extraArgs, '-']`，prompt 经 stdin；cwd=worktree；env 中补 `apiKeyEnv`（来自 credentialsFile refs），删除 `ALL_PROXY/all_proxy`，保留 `http(s)_proxy`。
  - `custom`：`command + args`，prompt 经 stdin，env 追加 `AUTO_REVIEW_REPORT_PATH`（测试用）。
- 超时：SIGTERM 独立进程组，2s 后 SIGKILL；返回 `{ok, report, error, durationMs, command, stdout, stderr, timedOut}`。非零退出、缺失/非法报告均 `ok=false`。
- 报告 schema：`verdict`（no_changes|fixed|needs_changes）、`summary`（必填 string）、`findings[]`（severity critical/high/medium/low/nit、file、line|null、title、detail、fixed）、`changed_files[]`、`tests_run[]`、`notes`。
- runner 以 `git status --porcelain`（排除 `.auto-review/`）判断实际改动：
  - 有改动 → `git add -A -- . ':(exclude).auto-review'` → bot 身份提交（`user.name/email=bot.*`、`--no-verify`、`commit.gpgsign=false`，message body 带 `Auto-Review-Commit: <runId>`）→ `git push <ssh_url> HEAD:refs/heads/<sourceBranch>` → 创建 MR；sourceBranch = `<branchPrefix><清洗分支>-<YYYYMMDD-HHmmss>-<4hex>`。
  - MR payload：`source_branch`、`target_branch`（source 或 default）、`title`（`fix(auto-review): <summary>` 最多 100 字符）、`description`（Markdown：项目/分支/目标/范围/结论、findings、修改文件、完整提交 sha 与标题、@username）、`assignee_ids:[user.id]`、`reviewer_ids:[user.id]`、`labels`（配置非空时逗号拼接）。
  - 无改动且有 findings 且 verdict!=no_changes 且 `createIssueWhenNoFix` → 创建 issue（指派本人，`issueLabels`）；issue 创建失败视为分支失败。
  - 无改动、无 findings → 仅记录，推进 state。
- state 更新：成功的分支推进 `seenRefs[branch]=headSha`、提交加入 `reviewedCommits`；失败分支保留旧 `seenRefs`（不记 reviewed）；`lastError` 记录分支失败或 MR pending 错误。
- 产物：`logs/run-*.log`、`runs/<runId>/report.json` 与 `summary.md`，保留最近 `runLogKeep` 份。

## 9. 定时任务（`src/cron.js`）

- 生成 `run-nightly.sh`：设置 HOME、PATH（node 所在目录）、`http_proxy/https_proxy/HTTP_PROXY/HTTPS_PROXY`、清理 `ALL_PROXY/all_proxy`、设置 `NO_PROXY/no_proxy`、cd 项目根、`exec node bin/auto-review.js run --config <config> "$@"`。
- crontab 托管块：`# >>> auto-review >>>` / `<cron> '<wrapper>' >> '<cronLog>' 2>&1` / `# <<< auto-review <<<`；替换已有块，保留其他行。
- 手动验证 cron 环境：`<wrapper> --dry-run`。

## 10. 环境要点

- 内网 GitLab `192.168.1.200` 必须直连：`src/gitlab.js` 使用显式 `http.Agent/https.Agent`，绕过 `NODE_USE_ENV_PROXY=1` 造成的代理 TLS 断连。
- DSH 调 opencode-go 需要 `OPENCODE_GO_API_KEY` 与 `http(s)_proxy=http://127.0.0.1:7890`（不能有 `all_proxy`）。
- SSH 免密在干净环境（`env -i HOME=... PATH=...`）下已验证可用；clone 用项目 `ssh_url_to_repo`。
- 测试：`npm test` = `node --test test/e2e.test.js test/reviewer.test.js test/schedule.test.js test/plugin.test.js`（e2e/plugin 使用 Mock GitLab + 本地裸仓库 + 假审查器，不依赖外网/真实 GitLab；直接 `node --test` 会把 helpers/fixtures 当测试加载，不推荐）。

## 11. DSH 插件模式（`@local/dsh-auto-review`）

- 包同时是 DSH Web bundle：`package.json` 声明 `dsh.bundle.patch=./cordis.patch.yml` 与 `dsh.client`；row id `dsh-auto-review`；`exports` 提供 `.`（index.js）、`./client`、`./locale/*.json`、`./icon`。
- `index.js`：`export const inject = ['webServer']`；创建 `AutoReviewService`，按 row config（`configFile`、`agentTool`、`scheduler.{enabled,cron,timeZone,runOnStart}`）创建 `CronScheduler`（`cron`/`timeZone` 留空回退 `config.json` 的 `schedule.*`）；在 `ctx.effect` 中注册 `/auto-review` 路由并启动调度器；用 `ctx.inject(['tools'], ...)` 注册 `auto_review` 工具；卸载时清理定时器、路由与工具。
- `host/service.js`：复用 `src/config.js`、`src/gitlab.js`、`src/runner.js`、`src/state.js`；`loadAppConfig()` 每次任务重新读取配置；`status()` 返回插件/配置/状态/项目/pendingMrs/调度器/当前 job/最近 5 次真实运行；`startJob(kind)` 异步启动（忙时返回 `busy`），`runJob(kind)` 等待完成返回 `JobResult`；`runScheduled()` 供调度器触发（忙时跳过）；运行日志通过自定义 logger 捕获到 job.logs 并写 `logs/run-*.log`；`buildReviewerEnvForConfig()` 为 DSH 子进程补齐代理/NO_PROXY/CA。
- `host/routes.js`：`GET /auto-review/status`、`POST /auto-review/run`（`{dryRun?, projects?}`）、`POST /auto-review/baseline`；统一 JSON envelope；同源校验、JSON content-type、busy=409、非法请求 400、未知路径 404。
- `host/tool.js`：`buildAutoReviewTool(service)` 注册 `auto_review` 工具，`action=status|preview|run|baseline` + 可选 `projects`；输出简洁文本渲染 MR/Issue 链接、错误与调度信息。
- `host/scheduler.js`：`CronScheduler` 基于 `src/schedule.js` 的 `nextCronOccurrence()`（5 字段 cron、列表/范围/步长、`@daily` 等别名、IANA 时区、10 年搜索窗口覆盖闰日），支持注入 `now`/`setTimeoutImpl`/`clearTimeoutImpl` 供测试。
- `client.js`：`window.__ModuleLoader__.load({ id: '@local/dsh-auto-review', factory(require){...} })`；注册 `sidebar.panellist`（id `dsh-auto-review`）与 `main`（key `dsh-auto-review`）；仪表盘展示状态、摘要、项目、最近运行、job 日志，操作按钮刷新/预览/立即运行/建立基线；仅用 `--dsw-alias-*` 主题 token 与 `ar-` 前缀样式；轮询与 AbortController 清理；中英文。
- 迁移：插件调度器接管夜间任务后卸载外部 crontab（`uninstall-cron`）；CLI 与 `install-cron` 保留给 headless/无 DSH 场景。插件调度器仅要求 DSH Host 运行，停机期间不补跑。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  createHarness,
  assertAuthenticated,
  listEntriesRecursive,
  findOriginRefsByPrefix,
  DEFAULT_TOKEN,
} from './helpers/harness.js';

const AUTO_REVIEW_BRANCH_RE = /^auto-review\/main-\d{8}-\d{6}-[0-9a-f]{4}$/;
const SELF_AUTHOR = { name: 'Test User', email: 'tester@example.com' };

function cliDiag(result) {
  return [
    `exit=${result.code} signal=${result.signal} duration=${result.durationMs}ms`,
    `cmd: ${result.command?.join(' ')}`,
    '--- stdout ---',
    result.stdout,
    '--- stderr ---',
    result.stderr,
  ].join('\n');
}

function assertCliOk(result, label) {
  assert.equal(result.code, 0, `${label}: expected exit code 0\n${cliDiag(result)}`);
}

function assertIsoString(value, label) {
  assert.equal(typeof value, 'string', `${label} should be an ISO timestamp, got ${JSON.stringify(value)}`);
  assert.ok(!Number.isNaN(Date.parse(value)), `${label} should be parseable date: ${value}`);
}

function projectState(state, id = 145) {
  return state?.projects?.[String(id)];
}

function assertNoPending(state, id = 145) {
  const pending = state.pendingMrs || {};
  assert.ok(!pending[String(id)], `pendingMrs[${id}] should be cleared: ${JSON.stringify(pending)}`);
}

function assertNoAutoReviewBranches(git) {
  assert.deepEqual(findOriginRefsByPrefix(git, 'auto-review/'), [], 'no auto-review/* branch should be pushed');
}

async function setupBaseline(t, options = {}) {
  const h = await createHarness(t, options.harness);
  const repo = h.addProject({
    id: options.id ?? 145,
    pathWithNamespace: options.pathWithNamespace || 'rdc/pegasus',
    defaultBranch: options.defaultBranch || 'main',
    extraBranches: options.extraBranches,
    initialFiles: options.initialFiles,
    events: options.events,
  });
  if (!options.skipBaseline) {
    const res = await h.cli('baseline');
    assertCliOk(res, 'baseline');
  }
  return { h, ...repo };
}

async function waitForPidExit(pid, timeoutMs = 4000) {
  if (!pid) return;
  const deadline = Date.now() + timeoutMs;
  let alive = true;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
      alive = true;
    } catch (err) {
      if (err.code === 'ESRCH') {
        alive = false;
        break;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (alive) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      if (err.code === 'ESRCH') alive = false;
    }
  }
  assert.equal(alive, false, `reviewer process ${pid} should have been killed on timeout`);
}

test('baseline：通过 API 记录分支 tips，不 clone 不审查', async (t) => {
  const h = await createHarness(t);
  const repo = h.addProject({
    id: 145,
    pathWithNamespace: 'rdc/pegasus',
    extraBranches: ['v2'],
  });
  const git = repo.git;
  const mainSha = git.remoteHead('main');
  const v2Sha = git.remoteHead('v2');
  const refsBefore = git.remoteRefs();

  const res = await h.cli('baseline');
  assertCliOk(res, 'baseline');
  assertAuthenticated(h.mock, DEFAULT_TOKEN);

  // 期望的 API 调用集合（只读发现 + 分支列表）
  assert.ok(h.mock.requestsMatching('GET', /^\/api\/v4\/user$/).length >= 1, 'should call GET /user');
  assert.ok(h.mock.requestsMatching('GET', /^\/api\/v4\/users\/42\/events$/).length >= 1, 'should call GET /users/:id/events');
  assert.ok(h.mock.requestsMatching('GET', /^\/api\/v4\/projects\/145$/).length >= 1, 'should call GET /projects/145');
  const branchReqs = h.mock.requestsMatching('GET', /^\/api\/v4\/projects\/145\/repository\/branches$/);
  assert.ok(branchReqs.length >= 1, 'baseline should list branches via API');
  assert.equal(branchReqs[0].query.per_page, '100');
  assert.equal(h.mock.mrCreateAttempts().length, 0, 'baseline must not create MR');
  assert.equal(h.mock.issueCreateAttempts().length, 0, 'baseline must not create issue');

  // baseline 不 clone、不审查
  const cacheEntries = listEntriesRecursive(h.cacheDir);
  assert.ok(
    !cacheEntries.some((entry) => path.basename(entry) === 'objects' || path.basename(entry) === 'HEAD'),
    `baseline must not clone repositories into cacheDir, found: ${cacheEntries.join(', ')}`,
  );
  assert.deepEqual(git.remoteRefs(), refsBefore, 'baseline must not modify origin refs');
  assert.equal(h.reviewerInvocations().length, 0, 'baseline must not call reviewer');

  const state = h.readState();
  assert.equal(state.version, 1);
  assertIsoString(state.lastBaselineAt, 'lastBaselineAt');
  assertIsoString(state.lastRunAt, 'lastRunAt');
  const ps = projectState(state, 145);
  assert.ok(ps, 'state.projects["145"] should exist');
  assert.equal(ps.id, 145);
  assert.equal(ps.pathWithNamespace, 'rdc/pegasus');
  assert.equal(ps.defaultBranch, 'main');
  assert.equal(ps.inScope, true);
  assert.deepEqual(ps.seenRefs, { main: mainSha, v2: v2Sha });
  assert.deepEqual(ps.reviewedCommits, []);
  assertIsoString(ps.lastScannedAt, 'state.projects["145"].lastScannedAt');
  assert.ok(!ps.lastError, `lastError should be empty: ${JSON.stringify(ps.lastError)}`);
});

test('token 可从环境变量 GITLAB_TOKEN（tokenEnv）读取', async (t) => {
  const token = 'env-token-12345';
  const h = await createHarness(t, { token, config: { gitlab: { token: undefined } } });
  const repo = h.addProject({ id: 145, pathWithNamespace: 'rdc/pegasus' });
  const res = await h.cli('baseline', { env: { GITLAB_TOKEN: token } });
  assertCliOk(res, 'baseline with env token');
  assertAuthenticated(h.mock, token);
  const ps = projectState(h.readState(), 145);
  assert.equal(ps.seenRefs.main, repo.git.remoteHead('main'));
});

test('baseline：MR 事件项目也被纳入，并遵循 excludeProjects 过滤', async (t) => {
  const h = await createHarness(t, {
    config: { gitlab: { excludeProjects: ['rdc/excluded'] } },
  });
  const a = h.addProject({ id: 145, pathWithNamespace: 'rdc/pegasus' });
  const b = h.addProject({ id: 146, pathWithNamespace: 'rdc/atlas', events: false });
  h.mock.addMergeRequestEvent(146, { actionName: 'opened', targetTitle: 'feat: atlas change' });
  h.addProject({ id: 147, pathWithNamespace: 'rdc/excluded' });

  const res = await h.cli('baseline');
  assertCliOk(res, 'baseline with MR event and excludeProjects');
  const state = h.readState();
  const ps145 = projectState(state, 145);
  const ps146 = projectState(state, 146);
  assert.ok(ps145, 'push-event project 145 should be tracked');
  assert.equal(ps145.seenRefs.main, a.git.remoteHead('main'));
  assert.ok(ps146, 'MR-event-only project 146 should be tracked');
  assert.equal(ps146.pathWithNamespace, 'rdc/atlas');
  assert.equal(ps146.seenRefs.main, b.git.remoteHead('main'));
  assert.equal(projectState(state, 147), undefined, 'excluded project 147 must not be tracked');
  assert.ok(!Object.keys(state.projects).includes('147'));
});

test('新提交 + fake fix：推送 auto-review 分支、创建 MR 并更新 state', async (t) => {
  const { h, git } = await setupBaseline(t);
  const head = git.pushCommit(
    { 'src/app.js': 'export function add(a, b) { return a + b; } // changed for e2e\n' },
    'feat: add multiply helper\n\nAdds helper for e2e',
    { author: SELF_AUTHOR },
  );
  h.setReviewerMode('fix');

  const res = await h.cli('run');
  assertCliOk(res, 'run with fake fix');
  assertAuthenticated(h.mock, DEFAULT_TOKEN);

  // 审查器调用一次，且拿到正确的 prompt/环境/工作目录
  const invocations = h.reviewerInvocations();
  assert.equal(invocations.length, 1, 'reviewer should be invoked exactly once');
  const invocation = invocations[0];
  assert.equal(invocation.mode, 'fix');
  assert.ok(invocation.cwd.startsWith(h.tmpRoot), `reviewer cwd should be under tmpRoot, got ${invocation.cwd}`);
  assert.notEqual(invocation.cwd, git.workDir);
  assert.notEqual(invocation.cwd, git.originDir);
  assert.ok(
    invocation.envReportPath && invocation.envReportPath.endsWith(path.join('.auto-review', 'report.json')),
    `AUTO_REVIEW_REPORT_PATH should point at .auto-review/report.json, got ${invocation.envReportPath}`,
  );
  assert.ok(invocation.prompt.includes('rdc/pegasus'), 'prompt should include project path');
  assert.ok(invocation.prompt.includes('main'), 'prompt should include branch');
  assert.ok(invocation.prompt.includes(head.slice(0, 8)), 'prompt should include commit short sha');
  assert.ok(invocation.prompt.includes('feat: add multiply helper'), 'prompt should include commit subject');
  assert.ok(invocation.prompt.includes('E2E-EXTRA-INSTRUCTIONS'), 'prompt should include extraInstructions');
  assert.ok(invocation.prompt.includes('src/app.js'), 'prompt should include diff');

  // 推送的新分支与修复提交
  const branches = findOriginRefsByPrefix(git, 'auto-review/');
  assert.equal(branches.length, 1, `expected exactly one auto-review branch, got ${JSON.stringify(branches)}`);
  const branch = branches[0];
  assert.match(branch, AUTO_REVIEW_BRANCH_RE, `unexpected source branch name: ${branch}`);
  assert.equal(git.remoteHead('main'), head, 'reviewed branch must not be modified');
  assert.notEqual(git.remoteHead(branch), head, 'auto-review branch should contain a new fix commit');
  assert.deepEqual(git.remoteRevList(['--count', `${head}..refs/heads/${branch}`]), ['1'], 'fix branch should have exactly one fix commit');
  const fixCommit = git.remoteCommit(branch);
  assert.equal(fixCommit.authorName, 'auto-review');
  assert.equal(fixCommit.authorEmail, 'auto-review-bot@next-stage.com.cn');
  assert.match(fixCommit.body, /Auto-Review-Commit:\s*\S+/, 'fix commit should carry Auto-Review-Commit trailer');
  const changed = git.remoteChangedFiles(branch, head).sort();
  assert.deepEqual(changed, ['src/app.js']);
  assert.ok(git.remoteFile(branch, 'src/app.js').includes('auto-review fix applied'));
  assert.ok(
    !git.remoteFiles(branch).some((file) => file.startsWith('.auto-review')),
    `report directory must not be committed: ${JSON.stringify(git.remoteFiles(branch))}`,
  );

  // MR 创建请求
  const mrAttempts = h.mock.mrCreateAttempts();
  assert.equal(mrAttempts.length, 1, 'should attempt MR creation once');
  assert.equal(h.mock.mergeRequests.length, 1);
  const mrBody = mrAttempts[0].body;
  assert.equal(mrBody.source_branch, branch);
  assert.equal(mrBody.target_branch, 'main', 'targetBranch=source should target reviewed branch');
  assert.ok(mrBody.title.startsWith('fix(auto-review): '), `MR title prefix mismatch: ${mrBody.title}`);
  assert.ok(mrBody.description.includes(head), 'MR description should contain full head sha');
  assert.ok(mrBody.description.includes('feat: add multiply helper'), 'MR description should contain commit subject');
  assert.ok(mrBody.description.includes('Missing null check'), 'MR description should contain finding title');
  assert.ok(mrBody.description.includes('src/app.js'), 'MR description should mention changed file');
  assert.ok(mrBody.description.includes('@tester'), 'MR description should mention @username');
  assert.deepEqual(mrBody.assignee_ids, [42], 'MR should be assigned to self');
  assert.deepEqual(mrBody.reviewer_ids, [42], 'MR should request self review');
  assert.equal(mrBody.labels, undefined, 'labels should be omitted when configured empty');
  assert.equal(h.mock.issues.length, 0);
  assert.equal(h.mock.issueCreateAttempts().length, 0);

  // state 更新
  const state = h.readState();
  const ps = projectState(state, 145);
  assert.equal(ps.seenRefs.main, head);
  assert.ok(ps.reviewedCommits.includes(head), 'reviewedCommits should include reviewed head');
  assert.equal(ps.reviewedCommits.length, 1);
  assertIsoString(ps.lastReviewedAt, 'lastReviewedAt');
  assertIsoString(ps.lastScannedAt, 'lastScannedAt');
  assert.ok(!ps.lastError, `lastError should be empty: ${JSON.stringify(ps.lastError)}`);
  assert.ok(!Object.keys(ps.seenRefs).some((name) => name.startsWith('auto-review/')), 'auto-review branch must not enter seenRefs');
  assertNoPending(state, 145);
});

test('再次 run 无新提交：不再调用审查器、不建 MR', async (t) => {
  const { h, git } = await setupBaseline(t);
  const head = git.pushCommit(
    { 'README.md': '# Pegasus\n\nfirst change\n' },
    'feat: first change',
    { author: SELF_AUTHOR },
  );
  h.setReviewerMode('fix');
  assertCliOk(await h.cli('run'), 'first run');

  const branch = findOriginRefsByPrefix(git, 'auto-review/')[0];
  assert.ok(branch, 'first run should push an auto-review branch');
  const stateAfterFirst = h.readState();
  const reviewedAfterFirst = [...stateAfterFirst.projects['145'].reviewedCommits];
  const mrAttemptsAfterFirst = h.mock.mrCreateAttempts().length;
  const issueAttemptsAfterFirst = h.mock.issueCreateAttempts().length;
  assert.equal(mrAttemptsAfterFirst, 1);
  assert.equal(h.reviewerInvocations().length, 1);

  h.clearReviewerLog();
  const second = await h.cli('run');
  assertCliOk(second, 'second run with no new commits');

  assert.equal(h.reviewerInvocations().length, 0, 'reviewer must not be called on second run');
  assert.equal(h.mock.mrCreateAttempts().length, mrAttemptsAfterFirst, 'no new MR attempts');
  assert.equal(h.mock.issueCreateAttempts().length, issueAttemptsAfterFirst, 'no new issue attempts');
  assert.deepEqual(findOriginRefsByPrefix(git, 'auto-review/'), [branch], 'no new auto-review branch should be pushed');

  const state = h.readState();
  const ps = projectState(state, 145);
  assert.equal(ps.seenRefs.main, head);
  assert.deepEqual(ps.reviewedCommits, reviewedAfterFirst);
  assert.equal(ps.reviewedCommits.length, 1);
  assert.ok(!ps.lastError);
  assertNoPending(state, 145);
});

test('fake clean：不推送不建 MR，但更新 reviewedCommits/seenRefs', async (t) => {
  const { h, git } = await setupBaseline(t);
  const head = git.pushCommit(
    { 'README.md': '# Pegasus\n\nmore docs\n' },
    'docs: clarify readme',
    { author: SELF_AUTHOR },
  );
  h.setReviewerMode('clean');
  const res = await h.cli('run');
  assertCliOk(res, 'run with fake clean');

  const invocations = h.reviewerInvocations();
  assert.equal(invocations.length, 1);
  assert.equal(invocations[0].mode, 'clean');
  assertNoAutoReviewBranches(git);
  assert.equal(git.remoteHead('main'), head);
  assert.equal(h.mock.mrCreateAttempts().length, 0, 'clean verdict must not create MR');
  assert.equal(h.mock.mergeRequests.length, 0);
  assert.equal(h.mock.issueCreateAttempts().length, 0, 'clean verdict must not create issue');
  assert.equal(h.mock.issues.length, 0);

  const state = h.readState();
  const ps = projectState(state, 145);
  assert.equal(ps.seenRefs.main, head);
  assert.deepEqual(ps.reviewedCommits, [head]);
  assertIsoString(ps.lastReviewedAt, 'lastReviewedAt');
  assert.ok(!ps.lastError);
  assertNoPending(state, 145);
});

test('fake findings：不建 MR，创建指派本人的 issue，state 更新', async (t) => {
  const { h, git } = await setupBaseline(t);
  const head = git.pushCommit(
    { 'src/app.js': 'export function add(a, b) { return a - b; }\n' },
    'fix: introduce bug',
    { author: SELF_AUTHOR },
  );
  h.setReviewerMode('findings');
  const res = await h.cli('run');
  assertCliOk(res, 'run with fake findings');

  assert.equal(h.reviewerInvocations().length, 1);
  assertNoAutoReviewBranches(git);
  assert.equal(git.remoteHead('main'), head);
  assert.equal(h.mock.mrCreateAttempts().length, 0, 'unfixed findings must not create MR');
  assert.equal(h.mock.mergeRequests.length, 0);
  assert.equal(h.mock.issueCreateAttempts().length, 1, 'should attempt issue creation once');
  assert.equal(h.mock.issues.length, 1);
  const issueBody = h.mock.issueCreateAttempts()[0].body;
  assert.ok(issueBody.title && issueBody.title.length > 0, 'issue title required');
  assert.ok(issueBody.description.includes('Suspicious logic'), 'issue description should contain finding title');
  assert.ok(issueBody.description.includes('src/app.js'), 'issue description should contain file');
  assert.ok(
    issueBody.description.includes(head) || issueBody.description.includes(head.slice(0, 8)),
    'issue description should reference commit sha',
  );
  const assignees = issueBody.assignee_ids ?? (issueBody.assignee_id != null ? [issueBody.assignee_id] : []);
  assert.ok(assignees.map(Number).includes(42), `issue should be assigned to self (42): ${JSON.stringify(issueBody)}`);
  assert.equal(h.mock.issues[0].assignees[0].id, 42);

  const state = h.readState();
  const ps = projectState(state, 145);
  assert.equal(ps.seenRefs.main, head);
  assert.deepEqual(ps.reviewedCommits, [head]);
  assertIsoString(ps.lastReviewedAt, 'lastReviewedAt');
  assert.ok(!ps.lastError);
  assertNoPending(state, 145);
});

test('dry-run：输出计划、不调用审查器、不推送、不建 MR、state 不更新', async (t) => {
  const { h, git } = await setupBaseline(t);
  const head = git.pushCommit(
    { 'README.md': '# Pegasus\n\ndry run change\n' },
    'feat: dry run change',
    { author: SELF_AUTHOR },
  );
  const stateBefore = h.stateRaw();
  const refsBefore = git.remoteRefs();
  h.setReviewerMode('fix');

  const res = await h.cli('run', { args: ['--dry-run'] });
  assertCliOk(res, 'dry-run');
  const output = `${res.stdout}\n${res.stderr}`;
  assert.ok(output.includes('rdc/pegasus'), `dry-run output should include project path:\n${output}`);
  assert.ok(output.includes('main'), `dry-run output should include branch name:\n${output}`);
  assert.ok(output.includes(head.slice(0, 8)), `dry-run output should include 8-char shortSha ${head.slice(0, 8)}:\n${output}`);
  assert.ok(output.includes('feat: dry run change'), `dry-run output should include commit subject:\n${output}`);

  assert.equal(h.reviewerInvocations().length, 0, 'dry-run must not call reviewer');
  assertNoAutoReviewBranches(git);
  assert.deepEqual(git.remoteRefs(), refsBefore, 'dry-run must not push');
  assert.equal(h.mock.mrCreateAttempts().length, 0, 'dry-run must not create MR');
  assert.equal(h.mock.issueCreateAttempts().length, 0, 'dry-run must not create issue');
  assert.equal(h.stateRaw(), stateBefore, 'dry-run must not modify state.json');
});

test('run --project 跳过 events 直接处理指定项目', async (t) => {
  const { h, git } = await setupBaseline(t);
  h.mock.setEvents([]);
  h.mock.resetRequests();
  const head = git.pushCommit(
    { 'README.md': '# Pegasus\n\ntargeted by --project\n' },
    'feat: targeted project change',
    { author: SELF_AUTHOR },
  );
  h.setReviewerMode('clean');
  const res = await h.cli('run', { args: ['--project', '145'] });
  assertCliOk(res, 'run --project 145');
  assert.equal(
    h.mock.requestsMatching('GET', /^\/api\/v4\/users\/42\/events$/).length,
    0,
    'run --project should not call the events API',
  );
  assert.ok(
    h.mock.requestsMatching('GET', /^\/api\/v4\/projects\/145$/).length >= 1,
    'run --project should fetch the project detail API',
  );
  assert.equal(h.reviewerInvocations().length, 1);
  const ps = projectState(h.readState(), 145);
  assert.equal(ps.seenRefs.main, head);
  assert.deepEqual(ps.reviewedCommits, [head]);
});

test('审查器失败：不推进 seenRefs，下次 run 重试成功', async (t) => {
  const { h, git } = await setupBaseline(t);
  const baselineSha = projectState(h.readState(), 145).seenRefs.main;
  const head = git.pushCommit(
    { 'README.md': '# Pegasus\n\nreviewer fail\n' },
    'feat: reviewer fails',
    { author: SELF_AUTHOR },
  );
  h.setReviewerMode('fail');
  const failed = await h.cli('run');
  assert.equal(failed.code, 1, `reviewer failure in a single-project run should exit 1\n${cliDiag(failed)}`);
  assert.equal(h.reviewerInvocations().length, 1);
  assertNoAutoReviewBranches(git);
  assert.equal(h.mock.mrCreateAttempts().length, 0);
  assert.equal(h.mock.issueCreateAttempts().length, 0);

  let state = h.readState();
  let ps = projectState(state, 145);
  assert.equal(ps.seenRefs.main, baselineSha, 'seenRefs must not advance on reviewer failure');
  assert.deepEqual(ps.reviewedCommits, [], 'reviewedCommits must not advance on reviewer failure');
  assert.ok(ps.lastError, 'lastError should record reviewer failure');
  assertNoPending(state, 145);

  // 下一次 run 重试
  h.setReviewerMode('fix');
  const retry = await h.cli('run');
  assertCliOk(retry, 'retry after reviewer failure');
  assert.equal(h.reviewerInvocations().length, 2, 'retry should invoke reviewer again');
  assert.equal(h.mock.mergeRequests.length, 1, 'retry should create MR');
  assert.equal(findOriginRefsByPrefix(git, 'auto-review/').length, 1);
  state = h.readState();
  ps = projectState(state, 145);
  assert.equal(ps.seenRefs.main, head);
  assert.deepEqual(ps.reviewedCommits, [head]);
  assert.ok(!ps.lastError, 'lastError should be cleared after successful retry');
});

test('审查器超时：子进程被终止、不推进 seenRefs，下次重试成功', async (t) => {
  const { h, git } = await setupBaseline(t, {
    harness: { config: { review: { reviewer: { timeoutMs: 1200 } } } },
  });
  const baselineSha = projectState(h.readState(), 145).seenRefs.main;
  const head = git.pushCommit(
    { 'README.md': '# Pegasus\n\nreviewer hangs\n' },
    'feat: reviewer hangs',
    { author: SELF_AUTHOR },
  );
  h.setReviewerMode('hang');
  const startedAt = Date.now();
  const failed = await h.cli('run', { timeoutMs: 60000 });
  const elapsedMs = Date.now() - startedAt;
  assert.equal(failed.code, 1, `reviewer timeout in a single-project run should exit 1\n${cliDiag(failed)}`);
  assert.ok(elapsedMs < 30000, `run should return soon after reviewer timeout (elapsed ${elapsedMs}ms)`);

  const invocations = h.reviewerInvocations();
  assert.equal(invocations.length, 1);
  await waitForPidExit(invocations[0].pid, 4000);

  let state = h.readState();
  let ps = projectState(state, 145);
  assert.equal(ps.seenRefs.main, baselineSha, 'seenRefs must not advance on reviewer timeout');
  assert.deepEqual(ps.reviewedCommits, [], 'reviewedCommits must not advance on reviewer timeout');
  assert.ok(ps.lastError, 'lastError should record reviewer timeout');
  assertNoAutoReviewBranches(git);
  assert.equal(h.mock.mrCreateAttempts().length, 0);

  h.setReviewerMode('clean');
  const retry = await h.cli('run');
  assertCliOk(retry, 'retry after reviewer timeout');
  assert.equal(h.reviewerInvocations().length, 2);
  state = h.readState();
  ps = projectState(state, 145);
  assert.equal(ps.seenRefs.main, head);
  assert.deepEqual(ps.reviewedCommits, [head]);
  assert.ok(!ps.lastError, 'lastError should be cleared after successful retry');
});

test('跳过 merge 提交、bot 提交与 Auto-Review-Commit trailer 提交', async (t) => {
  const { h, git } = await setupBaseline(t);
  h.setReviewerMode('fix');

  // 1) bot 作者的提交
  const botSha = git.pushCommit(
    { 'README.md': '# Pegasus\n\nbot authored change\n' },
    'chore: bot authored change',
    { author: { name: 'auto-review', email: 'auto-review-bot@next-stage.com.cn' } },
  );
  let res = await h.cli('run');
  assertCliOk(res, 'run with bot-author commit');
  assert.equal(h.reviewerInvocations().length, 0, 'bot-authored commit must be skipped');
  let ps = projectState(h.readState(), 145);
  assert.equal(ps.seenRefs.main, botSha, 'seenRefs should still advance for skipped commits');
  assert.deepEqual(ps.reviewedCommits, [], 'skipped commits must not enter reviewedCommits');

  // 2) 带 Auto-Review-Commit trailer 的提交
  const trailerSha = git.pushCommit(
    { 'README.md': '# Pegasus\n\nbot trailer change\n' },
    'feat: docs tweak\n\nAuto-Review-Commit: deadbeefcafe',
    { author: SELF_AUTHOR },
  );
  res = await h.cli('run');
  assertCliOk(res, 'run with trailer commit');
  assert.equal(h.reviewerInvocations().length, 0, 'Auto-Review-Commit trailer commit must be skipped');
  ps = projectState(h.readState(), 145);
  assert.equal(ps.seenRefs.main, trailerSha);
  assert.deepEqual(ps.reviewedCommits, []);

  // 3) 纯 merge 提交（第二父提交是当前提交的祖先，因此区间内只有 merge 提交）
  const mergeSha = git.createMergeCommit({
    message: 'Merge branch ancestor into main',
    author: SELF_AUTHOR,
  });
  assert.deepEqual(
    git.remoteRevList(['--count', `${trailerSha}..${mergeSha}`]),
    ['1'],
    'fixture sanity: range should contain only the merge commit',
  );
  res = await h.cli('run');
  assertCliOk(res, 'run with merge-only commit');
  assert.equal(h.reviewerInvocations().length, 0, 'merge commit must be skipped');
  ps = projectState(h.readState(), 145);
  assert.equal(ps.seenRefs.main, mergeSha);
  assert.deepEqual(ps.reviewedCommits, []);
  assertNoAutoReviewBranches(git);
  assert.equal(h.mock.mergeRequests.length, 0);
  assert.equal(h.mock.issues.length, 0);

  // 4) 后续正常提交仍会被审查，且 prompt 不含被跳过的提交
  const normalSha = git.pushCommit(
    { 'src/app.js': 'export function add(a, b) { return a + b; } // normal\n' },
    'feat: real change after skipped commits',
    { author: SELF_AUTHOR },
  );
  res = await h.cli('run');
  assertCliOk(res, 'run with normal commit');
  const invocations = h.reviewerInvocations();
  assert.equal(invocations.length, 1, 'normal commit should be reviewed');
  const prompt = invocations[0].prompt;
  assert.ok(prompt.includes('feat: real change after skipped commits'));
  assert.ok(!prompt.includes('chore: bot authored change'), 'prompt must not contain skipped bot commit');
  assert.ok(!prompt.includes('Auto-Review-Commit: deadbeefcafe'), 'prompt must not contain skipped trailer commit');
  assert.ok(!prompt.includes('Merge branch ancestor into main'), 'prompt must not contain skipped merge commit');
  ps = projectState(h.readState(), 145);
  assert.equal(ps.seenRefs.main, normalSha);
  assert.deepEqual(ps.reviewedCommits, [normalSha]);
  assert.equal(h.mock.mergeRequests.length, 1);
  assert.equal(findOriginRefsByPrefix(git, 'auto-review/').length, 1);
});

test('authorScope=self 只审查本人提交（邮箱忽略大小写、姓名精确匹配）', async (t) => {
  const h = await createHarness(t, {
    config: {
      gitlab: {
        authorScope: 'self',
        authorEmails: ['tester@example.com', 'extra@example.com'],
        authorNames: ['Test User'],
      },
    },
  });
  const repo = h.addProject({ id: 145, pathWithNamespace: 'rdc/pegasus' });
  const git = repo.git;
  assertCliOk(await h.cli('baseline'), 'baseline');
  h.setReviewerMode('clean');

  // 他人提交：跳过但 seenRefs 推进
  const otherSha = git.pushCommit(
    { 'README.md': '# Pegasus\n\ncolleague docs\n' },
    'other: change by colleague',
    { author: { name: 'Other Dev', email: 'other@example.com' } },
  );
  let res = await h.cli('run');
  assertCliOk(res, 'run with other-author commit');
  assert.equal(h.reviewerInvocations().length, 0, 'other author commit must be skipped in self scope');
  assertNoAutoReviewBranches(git);
  assert.equal(h.mock.mergeRequests.length, 0);
  let ps = projectState(h.readState(), 145);
  assert.equal(ps.seenRefs.main, otherSha);
  assert.deepEqual(ps.reviewedCommits, []);

  // 本人提交（邮箱大小写不同）
  const selfSha = git.pushCommit(
    { 'src/app.js': 'export function add(a, b) { return a + b; } // self\n' },
    'feat: my own change',
    { author: { name: 'Test User', email: 'TESTER@EXAMPLE.COM' } },
  );
  res = await h.cli('run');
  assertCliOk(res, 'run with self commit');
  let invocations = h.reviewerInvocations();
  assert.equal(invocations.length, 1, 'self commit (email case-insensitive) should be reviewed');
  assert.ok(invocations[0].prompt.includes('feat: my own change'));
  assert.ok(!invocations[0].prompt.includes('other: change by colleague'), 'prompt must not include other-author commit');
  assert.ok(!invocations[0].prompt.includes('colleague docs'), 'self-scope diff must only contain self patch');
  ps = projectState(h.readState(), 145);
  assert.equal(ps.seenRefs.main, selfSha);
  assert.deepEqual(ps.reviewedCommits, [selfSha]);

  // config.gitlab.authorEmails 补充匹配（不同姓名）
  const self2 = git.pushCommit(
    { 'README.md': '# Pegasus\n\nby extra email\n' },
    'docs: by extra configured email',
    { author: { name: 'Someone Else', email: 'extra@example.com' } },
  );
  res = await h.cli('run');
  assertCliOk(res, 'run with configured authorEmails commit');
  invocations = h.reviewerInvocations();
  assert.equal(invocations.length, 2, 'configured authorEmails should match');
  assert.ok(invocations[1].prompt.includes('docs: by extra configured email'));
  ps = projectState(h.readState(), 145);
  assert.equal(ps.seenRefs.main, self2);
  assert.deepEqual(ps.reviewedCommits, [selfSha, self2]);

  // config.gitlab.authorNames 补充匹配（未知邮箱）
  const self3 = git.pushCommit(
    { 'README.md': '# Pegasus\n\nby configured name\n' },
    'docs: by configured author name',
    { author: { name: 'Test User', email: 'unlisted@example.com' } },
  );
  res = await h.cli('run');
  assertCliOk(res, 'run with configured authorNames commit');
  invocations = h.reviewerInvocations();
  assert.equal(invocations.length, 3, 'configured authorNames should match');
  assert.ok(invocations[2].prompt.includes('docs: by configured author name'));
  ps = projectState(h.readState(), 145);
  assert.equal(ps.seenRefs.main, self3);
  assert.deepEqual(ps.reviewedCommits, [selfSha, self2, self3]);
});

test('MR 创建首次失败：分支已推送、pendingMrs 保存，下次 run 重试成功且不重复审查', async (t) => {
  const { h, git } = await setupBaseline(t);
  const head = git.pushCommit(
    { 'src/app.js': 'export function add(a, b) { return a + b; } // pending mr\n' },
    'feat: pending mr change',
    { author: SELF_AUTHOR },
  );
  h.setReviewerMode('fix');
  h.mock.failNext({
    method: 'POST',
    path: /\/projects\/145\/merge_requests$/,
    status: 500,
    body: { message: '500 Internal Server Error (injected)' },
    count: 1,
  });

  const first = await h.cli('run');
  assertCliOk(first, 'run with first MR creation failure (recoverable)');
  assert.equal(h.reviewerInvocations().length, 1);
  assert.equal(h.mock.mrCreateAttempts().length, 1);
  assert.equal(h.mock.mergeRequests.length, 0);
  const branches = findOriginRefsByPrefix(git, 'auto-review/');
  assert.equal(branches.length, 1, 'fix branch should still be pushed');
  const branch = branches[0];
  assert.match(branch, AUTO_REVIEW_BRANCH_RE);
  assert.equal(git.remoteHead('main'), head);

  let state = h.readState();
  let ps = projectState(state, 145);
  assert.equal(ps.seenRefs.main, head, 'seenRefs should advance after successful review+push');
  assert.deepEqual(ps.reviewedCommits, [head]);
  assert.ok(ps.lastError, 'lastError should record MR creation failure');
  const pending = (state.pendingMrs || {})['145'];
  assert.ok(pending, `pendingMrs["145"] should be saved: ${JSON.stringify(state.pendingMrs)}`);
  assert.equal(pending.projectId, 145);
  assert.equal(pending.pathWithNamespace, 'rdc/pegasus');
  assert.equal(pending.sourceBranch, branch);
  assert.equal(pending.targetBranch, 'main');
  assert.ok(pending.title.startsWith('fix(auto-review): '));
  assert.ok(pending.description.includes(head));
  assertIsoString(pending.createdAt, 'pendingMrs.createdAt');
  assert.ok(pending.payload && typeof pending.payload === 'object', 'pendingMrs payload should be stored');
  assert.equal(pending.payload.source_branch, branch);
  assert.deepEqual(pending.payload.assignee_ids, [42]);

  // 第二次 run：开头重试 pending MR，不重复审查
  h.clearReviewerLog();
  const second = await h.cli('run');
  assertCliOk(second, 'retry pending MR');
  assert.equal(h.reviewerInvocations().length, 0, 'pending MR retry must not invoke reviewer again');
  assert.equal(h.mock.mrCreateAttempts().length, 2, 'should retry MR creation once');
  assert.equal(h.mock.mergeRequests.length, 1);
  const existingChecks = h.mock.requestsMatching('GET', /^\/api\/v4\/projects\/145\/merge_requests$/);
  assert.ok(
    existingChecks.some((r) => r.query.state === 'opened' && r.query.source_branch === branch),
    'pending retry should check existing open MRs by source_branch first',
  );
  const retryBody = h.mock.mrCreateAttempts()[1].body;
  assert.equal(retryBody.source_branch, branch);
  assert.equal(retryBody.target_branch, 'main');
  assert.equal(retryBody.title, pending.title);
  assert.equal(retryBody.description, pending.description);
  assert.deepEqual(retryBody.assignee_ids, [42]);
  assert.deepEqual(retryBody.reviewer_ids, [42]);
  assert.deepEqual(findOriginRefsByPrefix(git, 'auto-review/'), [branch], 'retry must reuse the existing branch');

  state = h.readState();
  ps = projectState(state, 145);
  assert.equal(ps.seenRefs.main, head);
  assert.deepEqual(ps.reviewedCommits, [head]);
  assert.ok(!ps.lastError, 'lastError should be cleared after pending MR retry succeeds');
  assertNoPending(state, 145);
});

test('issue 创建失败：视为分支失败，下次 run 重试创建 issue 并重新审查', async (t) => {
  const { h, git } = await setupBaseline(t);
  const baselineSha = projectState(h.readState(), 145).seenRefs.main;
  const head = git.pushCommit(
    { 'README.md': '# Pegasus\n\nissue creation fails\n' },
    'feat: issue creation failure',
    { author: SELF_AUTHOR },
  );
  h.setReviewerMode('findings');
  h.mock.failNext({
    method: 'POST',
    path: /\/projects\/145\/issues$/,
    status: 500,
    body: { message: 'injected issue failure' },
    count: 1,
  });

  const failed = await h.cli('run');
  assert.equal(failed.code, 1, `issue creation failure in a single-project run should exit 1\n${cliDiag(failed)}`);
  assert.equal(h.reviewerInvocations().length, 1);
  assert.equal(h.mock.issueCreateAttempts().length, 1);
  assert.equal(h.mock.issues.length, 0);
  assertNoAutoReviewBranches(git);
  assert.equal(h.mock.mergeRequests.length, 0);
  let state = h.readState();
  let ps = projectState(state, 145);
  assert.equal(ps.seenRefs.main, baselineSha, 'seenRefs must not advance when issue creation fails');
  assert.deepEqual(ps.reviewedCommits, [], 'reviewedCommits must not advance when issue creation fails');
  assert.ok(ps.lastError, 'lastError should record issue creation failure');
  assertNoPending(state, 145);

  const retry = await h.cli('run');
  assertCliOk(retry, 'retry after issue creation failure');
  assert.equal(h.reviewerInvocations().length, 2, 'failed branch should be reviewed again on retry');
  assert.equal(h.mock.issueCreateAttempts().length, 2);
  assert.equal(h.mock.issues.length, 1);
  state = h.readState();
  ps = projectState(state, 145);
  assert.equal(ps.seenRefs.main, head);
  assert.deepEqual(ps.reviewedCommits, [head]);
  assert.ok(!ps.lastError, 'lastError should be cleared after retry succeeds');
});

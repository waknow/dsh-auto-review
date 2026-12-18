import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GitFixture, runGit } from './helpers/git-fixture.js';
import { parseGitRemoteUrl, discoverWorkspaceProjects, eligibleProjects, mergeGitLabProject } from '../src/workspace-projects.js';

function tempDir(t, prefix = 'auto-review-ws-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeConfig(overrides = {}) {
  return {
    workspace: {
      includeProjects: [],
      excludeProjects: [],
      requireGitLabRemote: false,
      includeArchived: false,
      remote: 'origin',
      ...(overrides.workspace || {}),
    },
    gitlab: { baseUrl: 'https://gitlab.example.com', ...(overrides.gitlab || {}) },
  };
}

test('parseGitRemoteUrl handles scp, ssh, https and local remotes', () => {
  assert.deepEqual(parseGitRemoteUrl('git@gitlab.example.com:rdc/pegasus.git'), {
    host: 'gitlab.example.com', pathWithNamespace: 'rdc/pegasus', protocol: 'ssh', rawUrl: 'git@gitlab.example.com:rdc/pegasus.git',
  });
  assert.equal(parseGitRemoteUrl('ssh://git@gitlab.example.com:2222/group/sub/repo.git').pathWithNamespace, 'group/sub/repo');
  assert.equal(parseGitRemoteUrl('https://gitlab.example.com/rdc/pegasus.git').host, 'gitlab.example.com');
  assert.equal(parseGitRemoteUrl('https://gitlab.example.com/rdc/pegasus.git').pathWithNamespace, 'rdc/pegasus');
  assert.equal(parseGitRemoteUrl('/tmp/origin.git'), null);
  assert.equal(parseGitRemoteUrl(''), null);
});

test('discoverWorkspaceProjects finds git projects and reports skip reasons', async (t) => {
  const fixture = new GitFixture();
  t.after(() => fixture.cleanup());
  const nonGit = tempDir(t, 'auto-review-notgit-');
  const registry = {
    list: () => [
      { id: 'ws-1', title: 'rdc/pegasus', path: fixture.workDir },
      { id: 'ws-2', title: 'not-git', path: nonGit },
      { id: 'ws-3', title: 'missing', path: path.join(nonGit, 'missing') },
      { id: 'ws-4', title: 'rdc/ignored', path: fixture.workDir },
    ],
  };
  const projects = await discoverWorkspaceProjects({
    registry,
    config: makeConfig({ workspace: { excludeProjects: ['rdc/ignored'] } }),
  });
  const byId = new Map(projects.map((p) => [p.workspaceId, p]));
  assert.equal(byId.get('ws-1').eligible, true);
  assert.equal(byId.get('ws-1').pathWithNamespace, 'rdc/pegasus');
  assert.equal(byId.get('ws-1').remoteUrl, fixture.originDir);
  assert.equal(byId.get('ws-2').eligible, false);
  assert.equal(byId.get('ws-2').skipReason, 'not-git');
  assert.equal(byId.get('ws-3').eligible, false);
  assert.equal(byId.get('ws-3').skipReason, 'missing-path');
  assert.equal(byId.get('ws-4').eligible, false);
  assert.equal(byId.get('ws-4').skipReason, 'excluded');
  assert.equal(eligibleProjects(projects).length, 1);
});

test('discoverWorkspaceProjects filters with includeProjects globs', async (t) => {
  const fixture = new GitFixture();
  t.after(() => fixture.cleanup());
  const registry = { list: () => [
    { id: 'ws-1', title: 'rdc/pegasus', path: fixture.workDir },
    { id: 'ws-2', title: 'other/project', path: fixture.workDir },
  ] };
  const projects = await discoverWorkspaceProjects({
    registry,
    config: makeConfig({ workspace: { includeProjects: ['rdc/*'] } }),
  });
  assert.equal(projects.find((p) => p.workspaceId === 'ws-1').eligible, true);
  assert.equal(projects.find((p) => p.workspaceId === 'ws-2').skipReason, 'filtered');
});

test('discoverWorkspaceProjects deduplicates workspace worktrees sharing one repository', async (t) => {
  const fixture = new GitFixture();
  t.after(() => fixture.cleanup());
  const cloneDir = path.join(tempDir(t, 'auto-review-clone-'), 'clone');
  runGit(['clone', '-q', fixture.originDir, cloneDir], { env: fixture.env });
  const registry = { list: () => [
    { id: 'ws-1', title: 'rdc/pegasus', path: fixture.workDir },
    { id: 'ws-2', title: 'rdc/pegasus-v2', path: cloneDir },
  ] };
  const projects = await discoverWorkspaceProjects({ registry, config: makeConfig() });
  assert.equal(projects[0].eligible, true);
  assert.equal(projects[1].eligible, false);
  assert.equal(projects[1].skipReason, 'duplicate');
  assert.equal(projects[1].duplicateOf, 'ws-1');
});

test('requireGitLabRemote matches remote host against gitlab.baseUrl', async (t) => {
  const fixture = new GitFixture();
  t.after(() => fixture.cleanup());
  fixture.git(['remote', 'set-url', 'origin', 'git@gitlab.example.com:rdc/pegasus.git']);
  const registry = { list: () => [{ id: 'ws-1', title: 'pegasus', path: fixture.workDir }] };
  const projects = await discoverWorkspaceProjects({
    registry,
    config: makeConfig({ workspace: { requireGitLabRemote: true } }),
  });
  assert.equal(projects[0].eligible, true);
  assert.equal(projects[0].remoteHost, 'gitlab.example.com');
  assert.equal(projects[0].pathWithNamespace, 'rdc/pegasus');

  fixture.git(['remote', 'set-url', 'origin', 'git@github.com:org/repo.git']);
  const skipped = await discoverWorkspaceProjects({
    registry,
    config: makeConfig({ workspace: { requireGitLabRemote: true } }),
  });
  assert.equal(skipped[0].eligible, false);
  assert.equal(skipped[0].skipReason, 'remote-not-gitlab');
});

test('repositories without a remote are skipped', async (t) => {
  const fixture = new GitFixture({ initial: false });
  t.after(() => fixture.cleanup());
  const noRemoteDir = tempDir(t, 'auto-review-noremote-');
  runGit(['init', '-q', '-b', 'main', noRemoteDir], { env: fixture.env });
  const registry = { list: () => [{ id: 'ws-1', title: 'local/repo', path: noRemoteDir }] };
  const projects = await discoverWorkspaceProjects({ registry, config: makeConfig() });
  assert.equal(projects[0].eligible, false);
  assert.equal(projects[0].skipReason, 'no-remote');
});

test('mergeGitLabProject copies GitLab project fields', () => {
  const merged = mergeGitLabProject({ workspaceId: 'ws-1', title: 'pegasus' }, {
    id: 145, path_with_namespace: 'rdc/pegasus', default_branch: 'master',
    web_url: 'https://gitlab/rdc/pegasus', ssh_url_to_repo: 'git@gitlab:rdc/pegasus.git',
  });
  assert.equal(merged.gitlabProjectId, 145);
  assert.equal(merged.pathWithNamespace, 'rdc/pegasus');
  assert.equal(merged.defaultBranch, 'master');
  assert.equal(merged.webUrl, 'https://gitlab/rdc/pegasus');
  assert.equal(merged.sshUrl, 'git@gitlab:rdc/pegasus.git');
});

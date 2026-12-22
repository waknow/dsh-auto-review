import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

let loadCounter = 0;

async function loadClient() {
  let definition = null;
  globalThis.window = {
    __ModuleLoader__: {
      load(entry) { definition = entry; },
    },
  };
  loadCounter += 1;
  const url = pathToFileURL(path.resolve('client.js')).href + '?t=' + loadCounter;
  await import(url);
  assert.ok(definition, 'client module registers a loader definition');
  assert.equal(definition.id, '@local/dsh-auto-review');
  return definition;
}

function createFakeReact() {
  class Component {
    constructor(props) { this.props = props; this.state = {}; }
    setState() {}
  }
  return {
    Component,
    createElement(type, props, ...children) {
      return { type, props: props || {}, children };
    },
    useState(initial) { return [initial, () => {}]; },
    useEffect() {},
    useRef(initial) { return { current: initial }; },
    useCallback(fn) { return fn; },
    useMemo(fn) { return fn(); },
  };
}

function createHookReact() {
  let current = null;
  class Component {
    constructor(props) { this.props = props; this.state = {}; }
    setState() {}
  }
  function useState(initial) {
    const inst = current;
    const index = inst.cursor++;
    if (!(index in inst.hooks)) inst.hooks[index] = typeof initial === 'function' ? initial() : initial;
    const setState = (next) => {
      const value = typeof next === 'function' ? next(inst.hooks[index]) : next;
      if (Object.is(value, inst.hooks[index])) return;
      inst.hooks[index] = value;
      inst.rerender();
    };
    return [inst.hooks[index], setState];
  }
  function useEffect(effect, deps) {
    const inst = current;
    const index = inst.cursor++;
    const prev = inst.hooks[index];
    const changed = !prev || !deps || deps.length !== prev.deps.length || deps.some((dep, i) => !Object.is(dep, prev.deps[i]));
    if (!changed) return;
    inst.pendingEffects.push(() => {
      if (prev && typeof prev.cleanup === 'function') prev.cleanup();
      const cleanup = effect();
      inst.hooks[index] = { deps: deps ? deps.slice() : null, cleanup };
    });
  }
  function useRef(initial) {
    const inst = current;
    const index = inst.cursor++;
    if (!(index in inst.hooks)) inst.hooks[index] = { current: initial };
    return inst.hooks[index];
  }
  function createRenderer() {
    return {
      mount(ComponentType, props) {
        const inst = { hooks: [], cursor: 0, pendingEffects: [], dirty: false, unmounted: false, tree: null };
        const render = () => {
          if (inst.unmounted) return;
          inst.cursor = 0;
          inst.dirty = false;
          current = inst;
          try { inst.tree = ComponentType(props || {}); } finally { current = null; }
          const effects = inst.pendingEffects;
          inst.pendingEffects = [];
          for (const runEffect of effects) runEffect();
        };
        inst.rerender = () => {
          if (inst.unmounted || inst.dirty) return;
          inst.dirty = true;
          queueMicrotask(() => { if (!inst.unmounted && inst.dirty) render(); });
        };
        render();
        return {
          get tree() { return inst.tree; },
          unmount() {
            inst.unmounted = true;
            for (const hook of inst.hooks) {
              if (hook && typeof hook.cleanup === 'function') {
                try { hook.cleanup(); } catch (_) { /* ignore */ }
              }
            }
          },
          async flush() {
            for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
          },
        };
      },
    };
  }
  return {
    Component,
    createElement(type, props, ...children) { return { type, props: props || {}, children }; },
    useState,
    useEffect,
    useRef,
    useCallback(fn) { return fn; },
    useMemo(fn) { return fn(); },
    createRenderer,
  };
}

function walkElements(node, visit) {
  if (!node) return;
  if (Array.isArray(node)) { for (const item of node) walkElements(item, visit); return; }
  if (typeof node !== 'object') return;
  visit(node);
  if (Array.isArray(node.children)) walkElements(node.children, visit);
}

function findElement(tree, predicate) {
  let found = null;
  walkElements(tree, (node) => { if (found === null && predicate(node)) found = node; });
  return found;
}

function hasSpinner(tree) {
  return findElement(tree, (node) => node.props && typeof node.props.className === 'string' && node.props.className.indexOf('ar-spinner') >= 0) !== null;
}

function createFallbackEnv() {
  const registered = [];
  const cleanups = [];
  const slots = {
    entries() { return []; },
    subscribe() { return () => {}; },
    register(options, component) { registered.push({ options, component }); return () => {}; },
  };
  const ctx = {
    slots,
    effect(fn) { const cleanup = fn(); if (typeof cleanup === 'function') cleanups.push(cleanup); return () => {}; },
  };
  return { ctx, registered, dispose() { while (cleanups.length > 0) cleanups.pop()(); } };
}

function makeStatusSnapshot(title) {
  return {
    plugin: { name: '@local/dsh-auto-review', version: '0.3.0' },
    config: {
      configPath: '/tmp/config.json',
      configExists: true,
      workspace: {},
      gitlab: { baseUrl: 'http://gitlab.example', authorScope: 'all' },
      review: {},
      output: {},
      stateDir: '',
      logDir: '',
    },
    state: { totalProjects: 1, inScopeProjects: 1, lastRunAt: null },
    projects: [{ workspaceId: 'p1', id: 'p1', title, path: '/tmp/p1', eligible: true, inScope: true }],
    pendingMrs: [],
    scheduler: { available: true, enabled: true, tasks: [], cron: '30 2 * * *', timeZone: 'Asia/Shanghai', nextRunAt: null },
    job: { status: 'idle', kind: null, startedAt: null, finishedAt: null, error: null, result: null, logs: [] },
    recent: [],
    recentLimit: 5,
  };
}

function createClientEnv() {
  const scheduleComponent = function SchedulePage() { return null; };
  const entry = { options: { name: 'main', key: 'schedules', priority: 0 }, component: scheduleComponent };
  const mainEntries = [];
  const subscribers = new Set();
  const cleanups = [];
  const registered = [];
  const slots = {
    entries(name) { return name === 'main' ? mainEntries : []; },
    subscribe(name, listener) {
      if (name !== 'main') return () => {};
      subscribers.add(listener);
      return () => subscribers.delete(listener);
    },
    register(options, component) {
      registered.push({ options, component });
      if (options.name === 'main' && options.key === 'schedules' && (options.priority ?? 0) !== 0) {
        return () => {};
      }
      throw new Error('unexpected slot registration: ' + options.name);
    },
    inject() { throw new Error('the plugin must not register its own sidebar/main panel'); },
  };
  const ctx = {
    slots,
    locale: { register() { return () => {}; } },
    effect(fn) { const cleanup = fn(); if (typeof cleanup === 'function') cleanups.push(cleanup); return () => {}; },
  };
  return {
    ctx,
    entry,
    scheduleComponent,
    mainEntries,
    subscribers,
    cleanups,
    registered,
    notify() { for (const listener of [...subscribers]) listener(); },
    dispose() { while (cleanups.length > 0) cleanups.pop()(); },
  };
}

test('client mounts the review entry inside the Automation tasks page', async () => {
  const definition = await loadClient();
  const mod = definition.factory((name) => {
    if (name === 'react') return createFakeReact();
    throw new Error('unexpected require: ' + name);
  });
  const env = createClientEnv();
  env.mainEntries.push(env.entry);
  mod.apply(env.ctx);

  assert.notEqual(env.entry.component, env.scheduleComponent, 'schedule component is wrapped');
  assert.equal(env.entry.component.__arWrappedSchedule, true);
  const tree = env.entry.component({ marker: 1 });
  assert.equal(tree.type.name, 'AutomationPageHost');
  assert.equal(tree.props.original, env.scheduleComponent, 'original Automation page is passed to the tab host');
  assert.deepEqual(tree.props.scheduleProps, { marker: 1 });
  assert.equal(env.registered.some((item) => item.options.name === 'sidebar.panellist'), false);
  assert.equal(env.registered.some((item) => item.options.name === 'main' && item.options.key === 'dsh-auto-review'), false);

  env.dispose();
  assert.equal(env.entry.component, env.scheduleComponent, 'dispose restores the original page');
  assert.equal(env.subscribers.size, 0, 'dispose removes the main-slot subscription');
});

test('client wraps a schedule page registered after the plugin loads', async () => {
  const definition = await loadClient();
  const mod = definition.factory((name) => {
    if (name === 'react') return createFakeReact();
    throw new Error('unexpected require: ' + name);
  });
  const env = createClientEnv();
  mod.apply(env.ctx);
  assert.equal(env.subscribers.size, 1);

  env.mainEntries.push(env.entry);
  env.notify();
  assert.notEqual(env.entry.component, env.scheduleComponent);
  assert.equal(env.entry.component.__arWrappedSchedule, true);

  const wrapped = env.entry.component;
  env.notify();
  assert.equal(env.entry.component, wrapped, 'repeated notifications do not wrap twice');

  const replacementComponent = function Replacement() { return null; };
  const replacement = { options: { name: 'main', key: 'schedules', priority: 0 }, component: replacementComponent };
  env.mainEntries.length = 0;
  env.mainEntries.push(replacement);
  env.notify();
  assert.equal(env.entry.component, env.scheduleComponent, 'superseded entry is restored');
  assert.notEqual(replacement.component, replacementComponent);
  assert.equal(replacement.component.__arWrappedSchedule, true);

  env.dispose();
  assert.equal(replacement.component, replacementComponent);
});

test('DashboardView renders the cached snapshot on re-entry and refreshes in the background', async () => {
  const definition = await loadClient();
  const react = createHookReact();
  const mod = definition.factory((name) => {
    if (name === 'react') return react;
    throw new Error('unexpected require: ' + name);
  });
  const env = createFallbackEnv();
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, delay, ...args) => {
    if (delay === 1500) { fn(...args); return 0; }
    return realSetTimeout(fn, delay, ...args);
  };
  try { mod.apply(env.ctx); } finally { globalThis.setTimeout = realSetTimeout; }
  const mainRegistration = env.registered.find((item) => item.options.name === 'main' && item.options.key === 'dsh-auto-review');
  assert.ok(mainRegistration, 'fallback dashboard page is registered');
  const renderer = react.createRenderer();
  const pageMount = renderer.mount(mainRegistration.component, { initialTab: 'dashboard' });
  const dashboardElement = findElement(pageMount.tree, (node) => typeof node.type === 'function' && node.type.name === 'DashboardView');
  assert.ok(dashboardElement, 'DashboardView is rendered inside the dashboard page');
  const DashboardView = dashboardElement.type;

  const snapshotA = makeStatusSnapshot('proj-alpha');
  const snapshotB = makeStatusSnapshot('proj-beta');
  const realFetch = globalThis.fetch;
  const fetchCalls = [];
  const pendingResponses = [];
  globalThis.fetch = (url) => {
    fetchCalls.push(url);
    const deferred = {};
    deferred.promise = new Promise((resolve) => { deferred.resolve = resolve; });
    pendingResponses.push(deferred);
    return deferred.promise.then((value) => ({ status: 200, json: async () => ({ ok: true, value }) }));
  };
  try {
    const firstMount = renderer.mount(DashboardView, { tab: 'dashboard', setTab() {} });
    try {
      assert.equal(hasSpinner(firstMount.tree), true, 'first ever load shows the loading spinner');
      assert.equal(pendingResponses.length, 1);
      pendingResponses[0].resolve(snapshotA);
      await firstMount.flush();
      assert.equal(hasSpinner(firstMount.tree), false, 'spinner disappears once the first snapshot arrives');
      assert.ok(JSON.stringify(firstMount.tree).includes('proj-alpha'), 'first snapshot is rendered');
    } finally {
      firstMount.unmount();
      pageMount.unmount();
    }

    const secondMount = renderer.mount(DashboardView, { tab: 'dashboard', setTab() {} });
    try {
      await Promise.resolve();
      assert.equal(hasSpinner(secondMount.tree), false, 're-entry renders cached data without a spinner');
      assert.ok(JSON.stringify(secondMount.tree).includes('proj-alpha'), 'cached snapshot is shown immediately');
      assert.equal(pendingResponses.length, 2, 'a background status refresh is still requested');
      pendingResponses[1].resolve(snapshotB);
      await secondMount.flush();
      assert.ok(JSON.stringify(secondMount.tree).includes('proj-beta'), 'background refresh updates the rendered snapshot');
      const refreshButton = findElement(secondMount.tree, (node) => node.type === 'button'
        && node.props && typeof node.props.title === 'string'
        && /latest plugin status|重新获取插件状态/.test(node.props.title));
      assert.ok(refreshButton, 'manual refresh button is rendered');
      const callsBeforeRefresh = fetchCalls.length;
      refreshButton.props.onClick();
      await secondMount.flush();
      assert.ok(fetchCalls.length > callsBeforeRefresh, 'manual refresh still triggers a status request');
      assert.equal(pendingResponses.length, 3);
      pendingResponses[2].resolve(snapshotB);
      await secondMount.flush();
    } finally {
      secondMount.unmount();
    }
  } finally {
    globalThis.fetch = realFetch;
    env.dispose();
  }
});

test('DashboardView toggles project review participation through the project route', async () => {
  const definition = await loadClient();
  const react = createHookReact();
  const mod = definition.factory((name) => {
    if (name === 'react') return react;
    throw new Error('unexpected require: ' + name);
  });
  const env = createFallbackEnv();
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, delay, ...args) => {
    if (delay === 1500) { fn(...args); return 0; }
    return realSetTimeout(fn, delay, ...args);
  };
  try { mod.apply(env.ctx); } finally { globalThis.setTimeout = realSetTimeout; }
  const mainRegistration = env.registered.find((item) => item.options.name === 'main' && item.options.key === 'dsh-auto-review');
  assert.ok(mainRegistration, 'fallback dashboard page is registered');
  const renderer = react.createRenderer();
  const pageMount = renderer.mount(mainRegistration.component, { initialTab: 'dashboard' });
  const dashboardElement = findElement(pageMount.tree, (node) => typeof node.type === 'function' && node.type.name === 'DashboardView');
  assert.ok(dashboardElement, 'DashboardView is rendered inside the dashboard page');
  const DashboardView = dashboardElement.type;
  pageMount.unmount();

  const snapshot = makeStatusSnapshot('proj-alpha');
  snapshot.projects[0].reviewEnabled = true;
  snapshot.projects.push({ workspaceId: 'p0', id: 'p0', title: 'proj-aaa', path: '/tmp/p0', eligible: true, inScope: true, reviewEnabled: false });
  const fetchCalls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    fetchCalls.push({ url: String(url), init: init || {} });
    if (String(url).includes('auto-review/project')) {
      const body = JSON.parse(init.body);
      const target = snapshot.projects.find((project) => project.workspaceId === body.workspaceId);
      if (target) target.reviewEnabled = body.enabled;
      return Promise.resolve({
        status: 200,
        json: async () => ({
          ok: true,
          value: {
            project: { workspaceId: body.workspaceId, reviewEnabled: body.enabled },
            scheduler: snapshot.scheduler,
          },
        }),
      });
    }
    return Promise.resolve({ status: 200, json: async () => ({ ok: true, value: snapshot }) });
  };
  const mount = renderer.mount(DashboardView, { tab: 'dashboard', setTab() {} });
  try {
    await mount.flush();
    const findProjectsSection = () => {
      const section = findElement(mount.tree, (node) => typeof node.type === 'function' && node.type.name === 'ProjectsSection');
      assert.ok(section, 'projects section is rendered');
      return section;
    };
    const findProjectsTree = () => findProjectsSection().type(findProjectsSection().props);
    assert.deepEqual(findProjectsSection().props.projects.map((project) => project.workspaceId), ['p1', 'p0'], 'enabled projects sort first');
    const switchButton = findElement(findProjectsTree(), (node) => node.type === 'button' && node.props && node.props.role === 'switch' && String(node.props['aria-label'] || '').includes('proj-alpha'));
    assert.ok(switchButton, 'project row renders a review switch');
    assert.equal(switchButton.props['aria-checked'], 'true');
    switchButton.props.onClick();
    await mount.flush();
    const post = fetchCalls.find((call) => call.url.includes('auto-review/project'));
    assert.ok(post, 'switch posts to the project route');
    assert.equal(post.init.method, 'POST');
    assert.deepEqual(JSON.parse(post.init.body), { workspaceId: 'p1', enabled: false });
    assert.deepEqual(findProjectsSection().props.projects.map((project) => project.workspaceId), ['p0', 'p1'], 'disabling a project moves it after enabled ones');
    const updated = findElement(findProjectsTree(), (node) => node.type === 'button' && node.props && node.props.role === 'switch' && String(node.props['aria-label'] || '').includes('proj-alpha'));
    assert.ok(updated);
    assert.equal(updated.props['aria-checked'], 'false');
  } finally {
    mount.unmount();
    globalThis.fetch = realFetch;
    env.dispose();
  }
});

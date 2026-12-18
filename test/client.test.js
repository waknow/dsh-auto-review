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

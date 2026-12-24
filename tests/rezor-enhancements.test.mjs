import test from 'node:test';
import assert from 'node:assert/strict';
import { SourceMap } from 'node:module';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  createEffect, createGlobalContext, createRoot, createSignal, defineComponent, definePage,
  flush, getOwner, onAddToFavorites, onAttached, onCleanup, onDetached, onError, onHide, onLoad,
  onMove, onPageScroll, onPullDownRefresh, onReachBottom, onReady, onResize, onRouteDone,
  onSaveExitState, onShareAppMessage, onShareTimeline, onShow, onTabItemTap, onUnload,
  runWithOwner, useGlobalContext, useHostContext, useInstance, visibleRange,
} from '../dist/index.js';
import { mountComponent, mountPage, projectColumns, template } from '../dist/renderer.js';
import { createBridge } from '../dist/bridge.js';
import { buildApp, buildComponent, buildPage } from '../compiler/index.mjs';
import { loadConfig } from '../compiler/config.mjs';
import { collectRuntimeUsageFromCode } from '../compiler/bundler.mjs';
import { appGuest } from './helpers/app-guest.mjs';
import { tsxGuest } from './helpers/tsx-guest.mjs';

const isDev = process.execArgv.includes('--conditions=development');
const temporary = await mkdtemp(path.join(tmpdir(), 'solid-mini-rezor-'));
test.after(() => rm(temporary, { recursive: true, force: true }));

let pageDefinition;
let componentDefinition;
globalThis.Page = options => { pageDefinition = options; };
globalThis.Component = options => { componentDefinition = options; };

function mockHost(extra = {}) {
  const patches = [];
  const instance = {
    data: {},
    setData(patch, done) {
      patches.push(JSON.parse(JSON.stringify(patch)));
      done?.();
    },
    groupSetData(cb) { cb(); },
    ...extra,
  };
  return { instance, patches };
}

function captureWarnings(fn) {
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    return { result: fn(), warnings };
  } finally {
    console.warn = original;
  }
}

test('page lifecycle hooks fire in order unowned and honor PageConfig gating and dev warnings', () => {
  const order = [];
  definePage(() => {
    onPullDownRefresh(() => { assert.equal(getOwner(), null); order.push('pullDownRefresh'); });
    onReachBottom(() => { order.push('reachBottom'); });
    onResize(opt => { order.push(['resize', opt.size.windowWidth]); });
    onTabItemTap(opt => { order.push(['tab', opt.index]); });
    onRouteDone(() => { order.push('routeDone'); });
  });
  const defaultNative = pageDefinition;
  assert.equal('onPageScroll' in defaultNative, false);
  assert.equal('onShareAppMessage' in defaultNative, false);
  assert.equal('onShareTimeline' in defaultNative, false);
  assert.equal('onPullDownRefresh' in defaultNative, true);
  assert.equal('onReachBottom' in defaultNative, true);
  assert.equal('onAddToFavorites' in defaultNative, true);
  assert.equal('onResize' in defaultNative, true);
  assert.equal('onTabItemTap' in defaultNative, true);
  assert.equal('onSaveExitState' in defaultNative, true);
  assert.equal('onRouteDone' in defaultNative, true);

  const p1 = mockHost();
  defaultNative.onLoad.call(p1.instance, {});
  defaultNative.onPullDownRefresh.call(p1.instance);
  defaultNative.onReachBottom.call(p1.instance);
  defaultNative.onResize.call(p1.instance, { size: { windowWidth: 375, windowHeight: 667 } });
  defaultNative.onTabItemTap.call(p1.instance, { index: '1', pagePath: 'pages/home/index', text: 'Home' });
  defaultNative.onRouteDone.call(p1.instance);
  assert.deepEqual(order, ['pullDownRefresh', 'reachBottom', ['resize', 375], ['tab', '1'], 'routeDone']);
  // Default return values when return-value hooks are unregistered
  assert.deepEqual(defaultNative.onAddToFavorites.call(p1.instance, { webviewUrl: '' }), {});
  assert.deepEqual(defaultNative.onSaveExitState.call(p1.instance), { data: undefined });
  defaultNative.onUnload.call(p1.instance);

  // Registering gated hooks without PageConfig switches warns in development mode
  const gatedWarn = captureWarnings(() => {
    definePage(() => {
      onPageScroll(() => {});
      onShareAppMessage(() => ({ title: 'nope' }));
      onShareTimeline(() => ({ title: 'nope' }));
    });
    const p2 = mockHost();
    pageDefinition.onLoad.call(p2.instance, {});
    pageDefinition.onUnload.call(p2.instance);
  });
  if (isDev) {
    assert.equal(gatedWarn.warnings.length, 3);
    assert.match(gatedWarn.warnings[0], /listenPageScroll/);
    assert.match(gatedWarn.warnings[1], /canShareToOthers/);
    assert.match(gatedWarn.warnings[2], /canShareToTimeline/);
  } else {
    assert.equal(gatedWarn.warnings.length, 0);
  }
});

test('gated page hooks mount when enabled, return first callback result, and warn on duplicate registration in dev', () => {
  const scrolls = [];
  let secondCalled = 0;
  const { warnings } = captureWarnings(() => {
    definePage(() => {
      onPageScroll(opt => scrolls.push(opt.scrollTop));
      onShareAppMessage(opt => ({ title: `share:${opt.from}`, path: '/pages/home/index' }));
      onShareAppMessage(() => { secondCalled++; return { title: 'second' }; });
      onShareTimeline(() => ({ title: 'timeline-1' }));
      onShareTimeline(() => { secondCalled++; return { title: 'timeline-2' }; });
      onAddToFavorites(opt => ({ title: `fav:${opt.webviewUrl ?? ''}` }));
      onAddToFavorites(() => { secondCalled++; return { title: 'fav-2' }; });
      onSaveExitState(() => ({ data: { step: 3 }, expireTimeStamp: 12345 }));
      onSaveExitState(() => { secondCalled++; return { data: { step: 99 } }; });
    }, { listenPageScroll: true, canShareToOthers: true, canShareToTimeline: true });

    const native = pageDefinition;
    assert.equal('onPageScroll' in native, true);
    assert.equal('onShareAppMessage' in native, true);
    assert.equal('onShareTimeline' in native, true);

    const h = mockHost();
    native.onLoad.call(h.instance, {});
    native.onPageScroll.call(h.instance, { scrollTop: 120 });
    assert.deepEqual(scrolls, [120]);
    assert.deepEqual(native.onShareAppMessage.call(h.instance, { from: 'button' }), {
      title: 'share:button',
      path: '/pages/home/index',
    });
    assert.deepEqual(native.onShareTimeline.call(h.instance), { title: 'timeline-1' });
    assert.deepEqual(native.onAddToFavorites.call(h.instance, { webviewUrl: 'https://example.com' }), {
      title: 'fav:https://example.com',
    });
    assert.deepEqual(native.onSaveExitState.call(h.instance), { data: { step: 3 }, expireTimeStamp: 12345 });
    assert.equal(secondCalled, 0);
    native.onUnload.call(h.instance);
  });

  if (isDev) {
    assert.equal(warnings.length, 4);
    assert.match(warnings[0], /onShareAppMessage/);
    assert.match(warnings[1], /onShareTimeline/);
    assert.match(warnings[2], /onAddToFavorites/);
    assert.match(warnings[3], /onSaveExitState/);
  } else {
    assert.equal(warnings.length, 0);
  }

  // Enabled gated share hooks with no registered callback return default {}
  definePage(() => {}, { canShareToOthers: true, canShareToTimeline: true });
  const emptyHost = mockHost();
  pageDefinition.onLoad.call(emptyHost.instance, {});
  assert.deepEqual(pageDefinition.onShareAppMessage.call(emptyHost.instance, { from: 'menu' }), {});
  assert.deepEqual(pageDefinition.onShareTimeline.call(emptyHost.instance), {});
  pageDefinition.onUnload.call(emptyHost.instance);
});

test('component lifecycle hooks cover moved, error, resize and routeDone with strict scope checks', () => {
  const events = [];
  const err = new Error('boom');
  defineComponent({
    setup() {
      onAttached(() => events.push('attached'));
      onReady(() => events.push('ready'));
      onMove(() => events.push('moved'));
      onShow(() => events.push('show'));
      onResize(opt => events.push(['resize', opt.size.windowHeight]));
      onRouteDone(() => events.push('routeDone'));
      onError(e => events.push(['error', e]));
      onHide(() => events.push('hide'));
      onDetached(() => events.push('detached'));
    },
  });
  const native = componentDefinition;
  const h = mockHost({ properties: {} });
  native.lifetimes.attached.call(h.instance);
  native.lifetimes.ready.call(h.instance);
  native.lifetimes.moved.call(h.instance);
  native.pageLifetimes.show.call(h.instance);
  native.pageLifetimes.resize.call(h.instance, { size: { windowWidth: 400, windowHeight: 800 } });
  native.pageLifetimes.routeDone.call(h.instance);
  native.lifetimes.error.call(h.instance, err);
  native.pageLifetimes.hide.call(h.instance);
  native.lifetimes.detached.call(h.instance);
  assert.deepEqual(events, [
    'attached', 'ready', 'moved', 'show', ['resize', 800], 'routeDone', ['error', err], 'hide', 'detached',
  ]);

  // Scope enforcement: component-only hooks reject in page, page-only hooks reject in component
  definePage(() => { onMove(() => {}); });
  assert.throws(() => pageDefinition.onLoad.call(mockHost().instance, {}), /onMove must be registered synchronously in component setup/);
  definePage(() => { onError(() => {}); });
  assert.throws(() => pageDefinition.onLoad.call(mockHost().instance, {}), /onError must be registered synchronously in component setup/);
  defineComponent({ setup() { onPullDownRefresh(() => {}); } });
  assert.throws(() => componentDefinition.lifetimes.attached.call(mockHost({ properties: {} }).instance), /onPullDownRefresh must be registered synchronously in page setup/);
});

test('mountPage forwards PageConfig switches and mountComponent forwards behaviors/externalClasses/relations', () => {
  mountPage(() => template('p', {}, {}, {}), {
    listenPageScroll: true,
    canShareToOthers: true,
  });
  assert.equal('onPageScroll' in pageDefinition, true);
  assert.equal('onShareAppMessage' in pageDefinition, true);
  assert.equal('onShareTimeline' in pageDefinition, false);

  mountComponent(() => template('c', {}, {}, {}), {
    behaviors: ['wx://form-field'],
    externalClasses: ['custom-class', 'title-class'],
    relations: { '../parent/index': { type: 'parent' } },
  });
  assert.deepEqual(componentDefinition.behaviors, ['wx://form-field']);
  assert.deepEqual(componentDefinition.externalClasses, ['custom-class', 'title-class']);
  assert.deepEqual(componentDefinition.relations, { '../parent/index': { type: 'parent' } });

  mountComponent(() => template('c', {}, {}, {}));
  assert.equal('behaviors' in componentDefinition, false);
  assert.equal('externalClasses' in componentDefinition, false);
  assert.equal('relations' in componentDefinition, false);
});

test('useHostContext binds safe native methods to host and excludes setData and groupSetData', () => {
  assert.throws(() => useHostContext(), /useHostContext must be called synchronously in setup/);

  const calls = [];
  let ctx;
  let rawInstance;
  defineComponent({
    setup() {
      rawInstance = useInstance();
      ctx = useHostContext();
      assert.equal(ctx, useHostContext());
    },
  });
  const h = mockHost({
    properties: {},
    triggerEvent(name, detail) { calls.push(['triggerEvent', this, name, detail]); },
    createSelectorQuery() { calls.push(['createSelectorQuery', this]); return 'query'; },
    createIntersectionObserver(opts) { calls.push(['createIntersectionObserver', this, opts]); return 'io'; },
    createMediaQueryObserver() { calls.push(['createMediaQueryObserver', this]); return 'mq'; },
    selectComponent(sel) { calls.push(['selectComponent', this, sel]); return 'comp'; },
    selectAllComponents(sel) { calls.push(['selectAllComponents', this, sel]); return ['a']; },
    selectOwnerComponent() { calls.push(['selectOwnerComponent', this]); return 'owner'; },
    getRelationNodes(key) { calls.push(['getRelationNodes', this, key]); return ['node']; },
    getTabBar() { calls.push(['getTabBar', this]); return 'tab'; },
    getPageId() { calls.push(['getPageId', this]); return 'page-42'; },
    animate(sel, frames, dur) { calls.push(['animate', this, sel, frames.length, dur]); },
    clearAnimation(sel) { calls.push(['clearAnimation', this, sel]); },
    getOpenerEventChannel() { calls.push(['getOpenerEventChannel', this]); return 'chan'; },
  });
  componentDefinition.lifetimes.attached.call(h.instance);

  // useInstance still exposes full host including setData/groupSetData
  assert.equal(rawInstance, h.instance);
  assert.equal(typeof rawInstance.setData, 'function');
  assert.equal(typeof rawInstance.groupSetData, 'function');

  // useHostContext strictly excludes setData and groupSetData
  assert.equal('setData' in ctx, false);
  assert.equal('groupSetData' in ctx, false);
  assert.equal(ctx.setData, undefined);
  assert.equal(ctx.groupSetData, undefined);
  assert.equal(Object.isFrozen(ctx), true);

  // Destructured methods keep `this` bound to the host
  const {
    triggerEvent, createSelectorQuery, createIntersectionObserver, createMediaQueryObserver,
    selectComponent, selectAllComponents, selectOwnerComponent, getRelationNodes,
    getTabBar, getPageId, animate, clearAnimation, getOpenerEventChannel,
  } = ctx;
  triggerEvent('change', { value: 1 });
  assert.equal(createSelectorQuery(), 'query');
  assert.equal(createIntersectionObserver({ thresholds: [0] }), 'io');
  assert.equal(createMediaQueryObserver(), 'mq');
  assert.equal(selectComponent('#a'), 'comp');
  assert.deepEqual(selectAllComponents('.item'), ['a']);
  assert.equal(selectOwnerComponent(), 'owner');
  assert.deepEqual(getRelationNodes('../group'), ['node']);
  assert.equal(getTabBar(), 'tab');
  assert.equal(getPageId(), 'page-42');
  animate('.box', [{ opacity: 0 }, { opacity: 1 }], 300);
  clearAnimation('.box');
  assert.equal(getOpenerEventChannel(), 'chan');

  assert.equal(calls.length, 13);
  for (const entry of calls) assert.equal(entry[1], h.instance);

  componentDefinition.lifetimes.detached.call(h.instance);
  // Calling bound methods after host disposal safely no-ops without invoking the detached instance
  assert.equal(triggerEvent('after-detach', { value: 2 }), undefined);
  assert.equal(getPageId(), undefined);
  assert.equal(calls.length, 13);

  // Missing optional methods are omitted rather than undefined placeholders
  let minimalCtx;
  definePage(() => { minimalCtx = useHostContext(); });
  const minimal = mockHost();
  pageDefinition.onLoad.call(minimal.instance, {});
  assert.deepEqual(Object.keys(minimalCtx), []);
  assert.equal('setData' in minimalCtx, false);
  pageDefinition.onUnload.call(minimal.instance);
});

test('createGlobalContext and useGlobalContext propagate across isolated roots, revert on cleanup, and warn on provider conflict', () => {
  const Theme = createGlobalContext('light');
  assert.equal(Theme.defaultValue, 'light');
  assert.throws(() => useGlobalContext({}), TypeError);
  assert.throws(() => useGlobalContext(Theme, 'dark'), /reactive owner/);

  // Consumer reads default before any provider mounts
  const observed = [];
  let consumerSetupRuns = 0;
  defineComponent({
    setup() {
      consumerSetupRuns++;
      const theme = useGlobalContext(Theme);
      createEffect(() => theme(), value => { observed.push(value); });
    },
  });
  const compDef = componentDefinition;
  const compHost = mockHost({ properties: {} });
  compDef.lifetimes.attached.call(compHost.instance);
  flush();
  assert.deepEqual(observed, ['light']);

  // Page mounts as reactive provider
  let setTheme;
  definePage(() => {
    const [theme, write] = createSignal('dark');
    setTheme = write;
    useGlobalContext(Theme, theme);
  });
  const pageDef = pageDefinition;
  const pageHost = mockHost();
  pageDef.onLoad.call(pageHost.instance, {});
  flush();
  assert.deepEqual(observed, ['light', 'dark']);
  assert.equal(consumerSetupRuns, 1);

  // Fine-grained signal update propagates without re-running consumer setup
  setTheme('solarized');
  flush();
  assert.deepEqual(observed, ['light', 'dark', 'solarized']);
  assert.equal(consumerSetupRuns, 1);

  // Second concurrent provider warns in dev and its writes (initial and later) are ignored
  let setConflict;
  const conflict = captureWarnings(() => {
    const disposeConflict = createRoot(dispose => {
      const [other, write] = createSignal('conflict-1');
      setConflict = write;
      useGlobalContext(Theme, other);
      return dispose;
    });
    flush();
    assert.equal(useGlobalContext(Theme)(), 'solarized');
    setConflict('conflict-2');
    flush();
    assert.equal(useGlobalContext(Theme)(), 'solarized');
    disposeConflict();
    flush();
    assert.equal(useGlobalContext(Theme)(), 'solarized');
  });
  if (isDev) {
    assert.equal(conflict.warnings.length, 1);
    assert.match(conflict.warnings[0], /Multiple active providers/);
  } else {
    assert.equal(conflict.warnings.length, 0);
  }

  // Unloading active provider releases identity and reverts to defaultValue
  pageDef.onUnload.call(pageHost.instance);
  flush();
  assert.deepEqual(observed, ['light', 'dark', 'solarized', 'light']);
  assert.equal(useGlobalContext(Theme)(), 'light');

  // After cleanup, a new static-value provider can mount cleanly with no warning
  const staticMount = captureWarnings(() => {
    const disposeStatic = createRoot(dispose => {
      useGlobalContext(Theme, 'high-contrast');
      return dispose;
    });
    flush();
    assert.equal(useGlobalContext(Theme)(), 'high-contrast');
    disposeStatic();
    flush();
    assert.equal(useGlobalContext(Theme)(), 'light');
  });
  assert.equal(staticMount.warnings.length, 0);

  compDef.lifetimes.detached.call(compHost.instance);
});

test('compiler & config end-to-end: PageConfig switches, component native options, useHostContext, and GlobalContext', async () => {
  const project = path.join(temporary, 'app');
  await mkdir(path.join(project, 'src'), { recursive: true });
  await writeFile(path.join(project, 'src/context.ts'), `
    import { createGlobalContext } from '@solid-mini/solid-mini';
    export const ThemeContext = createGlobalContext('light', 'e2e:theme');
  `);
  await writeFile(path.join(project, 'src/home.tsx'), `
    import { createSignal } from 'solid-js';
    import { onPageScroll, onShareAppMessage, onShareTimeline, useGlobalContext } from '@solid-mini/solid-mini';
    import { ThemeContext } from './context.js';
    export default function Home() {
      const [scroll, setScroll] = createSignal(0);
      const [theme, setTheme] = createSignal('dark');
      useGlobalContext(ThemeContext, theme);
      onPageScroll(opt => setScroll(opt.scrollTop));
      onShareAppMessage(opt => ({ title: 'home-' + opt.from, path: '/pages/home/index' }));
      onShareTimeline(() => ({ title: 'home-timeline' }));
      return <view>
        <text id="scroll">{scroll()}</text>
        <button id="toggle" onTap={() => setTheme(t => (t === 'dark' ? 'warm' : 'dark'))}>toggle</button>
      </view>;
    }
  `);
  await writeFile(path.join(project, 'src/plain.tsx'), `
    export default function Plain() { return <text>plain</text>; }
  `);
  await writeFile(path.join(project, 'src/badge.tsx'), `
    import { onMove, onError, onResize, onRouteDone, useGlobalContext, useHostContext } from '@solid-mini/solid-mini';
    import { ThemeContext } from './context.js';
    export default function Badge(props: { label: string }) {
      const host = useHostContext();
      const theme = useGlobalContext(ThemeContext);
      onMove(() => host.triggerEvent?.('moved', { label: props.label }));
      onError(err => host.triggerEvent?.('errored', { message: String(err) }));
      onResize(opt => host.triggerEvent?.('resized', { width: opt.size.windowWidth }));
      onRouteDone(() => host.triggerEvent?.('routed', { ok: true }));
      return <view class="custom-class">
        <text id="badge-theme">{theme()}</text>
        <button id="emit" onTap={() => host.triggerEvent?.('ping', { safe: !('setData' in host) && !('groupSetData' in host) })}>emit</button>
      </view>;
    }
  `);
  const configPath = path.join(project, 'solid-mini.config.mjs');
  await writeFile(configPath, `export default {
    outdir: 'miniprogram',
    pages: {
      'pages/home/index': {
        entry: 'src/home.tsx',
        listenPageScroll: true,
        canShareToOthers: true,
        canShareToTimeline: true,
        config: {
          navigationBarTitleText: 'Home',
          usingComponents: { 'x-badge': '/components/badge/index' },
        },
      },
      'pages/plain/index': {
        entry: 'src/plain.tsx',
      },
    },
    components: {
      'components/badge/index': {
        entry: 'src/badge.tsx',
        properties: { label: String },
        options: { styleIsolation: 'apply-shared' },
        behaviors: ['wx://form-field'],
        externalClasses: ['custom-class', 'label-class'],
        relations: { '../group/index': { type: 'parent' } },
      },
    },
  };
`);

  const loaded = await loadConfig(configPath);
  const built = await buildApp({ ...loaded, development: isDev });

  // Page JSON must stay clean WeChat JSON without leaking non-WeChat switch flags
  const homeJson = JSON.parse(await readFile(path.join(built.outdir, 'pages/home/index.json'), 'utf8'));
  assert.equal(homeJson.navigationBarTitleText, 'Home');
  assert.equal('listenPageScroll' in homeJson, false);
  assert.equal('canShareToOthers' in homeJson, false);
  assert.equal('canShareToTimeline' in homeJson, false);

  const g = appGuest(built);
  g.load(built.entries['pages/home/index'].javascript);
  g.load(built.entries['pages/plain/index'].javascript);
  g.load(built.entries['components/badge/index'].javascript);

  const [homePage, plainPage] = g.pages;
  const [badgeComp] = g.components;

  // Verify PageConfig switches
  assert.equal('onPageScroll' in homePage, true);
  assert.equal('onShareAppMessage' in homePage, true);
  assert.equal('onShareTimeline' in homePage, true);
  assert.equal('onPageScroll' in plainPage, false);
  assert.equal('onShareAppMessage' in plainPage, false);
  assert.equal('onShareTimeline' in plainPage, false);

  const plain = value => JSON.parse(JSON.stringify(value));
  // Verify native component options passthrough
  assert.deepEqual(plain(badgeComp.behaviors), ['wx://form-field']);
  assert.deepEqual(plain(badgeComp.externalClasses), ['custom-class', 'label-class']);
  assert.deepEqual(plain(badgeComp.relations), { '../group/index': { type: 'parent' } });

  // Mount page + independent native component and verify GlobalContext + hooks + useHostContext
  const pHost = g.host();
  const cHost = g.host({ label: 'v1' });
  homePage.onLoad.call(pHost.target, {});
  badgeComp.lifetimes.attached.call(cHost.target);
  g.runtime.flush();

  assert.equal(JSON.stringify(cHost.target.data.__sm).includes('"dark"'), true);
  homePage.onPageScroll.call(pHost.target, { scrollTop: 88 });
  g.runtime.flush();
  assert.equal(JSON.stringify(pHost.target.data.__sm).includes('88'), true);
  assert.deepEqual(plain(homePage.onShareAppMessage.call(pHost.target, { from: 'menu' })), {
    title: 'home-menu',
    path: '/pages/home/index',
  });
  assert.deepEqual(plain(homePage.onShareTimeline.call(pHost.target)), { title: 'home-timeline' });

  // Component new lifetimes + pageLifetimes fire via useHostContext().triggerEvent
  badgeComp.lifetimes.moved.call(cHost.target);
  badgeComp.lifetimes.error.call(cHost.target, 'err-1');
  badgeComp.pageLifetimes.resize.call(cHost.target, { size: { windowWidth: 390, windowHeight: 844 } });
  badgeComp.pageLifetimes.routeDone.call(cHost.target);
  assert.deepEqual(cHost.events, [
    { name: 'moved', detail: { label: 'v1' } },
    { name: 'errored', detail: { message: 'err-1' } },
    { name: 'resized', detail: { width: 390 } },
    { name: 'routed', detail: { ok: true } },
  ]);

  // Toggle theme via page button -> component updates reactively across native root
  const pageButton = pHost.target.data.__sm;
  const tapId = pageButton.e0 ?? 'e0';
  pHost.target.__sm_event({ type: 'tap', currentTarget: { dataset: { smTap: tapId } }, detail: {} });
  g.runtime.flush();
  assert.equal(JSON.stringify(cHost.target.data.__sm).includes('"warm"'), true);

  // Component button verifies useHostContext excludes setData/groupSetData
  const badgeWxml = await readFile(built.entries['components/badge/index'].wxml, 'utf8');
  const fixedTap = badgeWxml.match(/id="emit"[^>]*data-sm-tap="([^"{]+)"/)?.[1]
    ?? badgeWxml.match(/data-sm-tap="([^"{]+)"[^>]*id="emit"/)?.[1];
  const compTapId = fixedTap ?? cHost.target.data.__sm.e0;
  cHost.target.__sm_event({ type: 'tap', currentTarget: { dataset: { smTap: compTapId } }, detail: {} });
  assert.deepEqual(cHost.events.at(-1), { name: 'ping', detail: { safe: true } });

  // Unload page -> component reverts to defaultValue 'light'
  homePage.onUnload.call(pHost.target);
  g.runtime.flush();
  assert.equal(JSON.stringify(cHost.target.data.__sm).includes('"light"'), true);
  badgeComp.lifetimes.detached.call(cHost.target);
  assert.deepEqual(g.errors, []);
});

test('config layer rejects invalid behaviors, externalClasses, relations and PageConfig switch types', async () => {
  const dir = path.join(temporary, 'invalid-config');
  await mkdir(dir, { recursive: true });
  const compEntry = path.join(dir, 'comp.tsx');
  const pageEntry = path.join(dir, 'page.tsx');
  await writeFile(compEntry, 'export default () => <view/>;');
  await writeFile(pageEntry, 'export default () => <view/>;');

  const invalidCases = [
    { name: 'behaviors-not-array', body: "export default { components: { 'components/a/index': { entry: 'comp.tsx', behaviors: 'wx://form-field' } } };", match: /behaviors must be an array of strings/ },
    { name: 'behaviors-non-string', body: "export default { components: { 'components/a/index': { entry: 'comp.tsx', behaviors: [123] } } };", match: /behaviors must be an array of strings/ },
    { name: 'behaviors-fn', body: "export default { components: { 'components/a/index': { entry: 'comp.tsx', behaviors: [() => {}] } } };", match: /behaviors must be an array of strings/ },
    { name: 'externalClasses-bad', body: "export default { components: { 'components/a/index': { entry: 'comp.tsx', externalClasses: 'foo' } } };", match: /externalClasses must be an array of strings/ },
    { name: 'externalClasses-non-str', body: "export default { components: { 'components/a/index': { entry: 'comp.tsx', externalClasses: [null] } } };", match: /externalClasses must be an array of strings/ },
    { name: 'relations-array', body: "export default { components: { 'components/a/index': { entry: 'comp.tsx', relations: [] } } };", match: /relations must be a plain object/ },
    { name: 'relations-entry-bad', body: "export default { components: { 'components/a/index': { entry: 'comp.tsx', relations: { '../b': 'parent' } } } };", match: /relations\["\.\.\/b"\] must be a plain object/ },
    { name: 'relations-fn', body: "export default { components: { 'components/a/index': { entry: 'comp.tsx', relations: { '../b': { type: 'parent', linked() {} } } } } };", match: /plain JSON values/ },
    { name: 'page-switch-non-bool', body: "export default { pages: { 'pages/a/index': { entry: 'page.tsx', listenPageScroll: 'yes' } } };", match: /listenPageScroll must be a boolean/ },
  ];

  for (const item of invalidCases) {
    const file = path.join(dir, `${item.name}.mjs`);
    await writeFile(file, item.body);
    await assert.rejects(loadConfig(file), item.match, item.name);
  }

  // Programmatic buildApp / buildComponent / buildPage also reject invalid types
  await assert.rejects(
    buildComponent({ entry: compEntry, outdir: path.join(dir, 'out-b'), behaviors: [42] }),
    /behaviors must be an array of strings/,
  );
  await assert.rejects(
    buildComponent({ entry: compEntry, outdir: path.join(dir, 'out-e'), externalClasses: 'cls' }),
    /externalClasses must be an array of strings/,
  );
  await assert.rejects(
    buildComponent({ entry: compEntry, outdir: path.join(dir, 'out-r'), relations: { '../p': { linked() {} } } }),
    /plain JSON values/,
  );
  await assert.rejects(
    buildPage({ entry: pageEntry, outdir: path.join(dir, 'out-p'), canShareToOthers: 1 }),
    /canShareToOthers must be a boolean/,
  );
  await assert.rejects(
    buildApp({
      root: dir,
      outdir: 'out-app',
      pages: { 'pages/a/index': { entry: 'page.tsx' } },
      components: { 'components/a/index': { entry: 'comp.tsx', relations: null } },
    }),
    /relations must be a plain object/,
  );

  // Prototype-pollution keys in relations are rejected at both config and runtime layers
  await assert.rejects(
    buildComponent({ entry: compEntry, outdir: path.join(dir, 'out-proto'), relations: JSON.parse('{"__proto__":{"type":"parent"}}') }),
    /Unsafe relation key/,
  );
  await assert.rejects(
    buildComponent({ entry: compEntry, outdir: path.join(dir, 'out-proto2'), relations: { '../p': JSON.parse('{"constructor":"bad"}') } }),
    /Unsafe config key/,
  );
  assert.throws(() => defineComponent({ behaviors: 'bad', setup() {} }), /behaviors must be an array of strings/);
  assert.throws(() => defineComponent({ externalClasses: [1], setup() {} }), /externalClasses must be an array of strings/);
  assert.throws(() => defineComponent({ relations: JSON.parse('{"__proto__":{}}'), setup() {} }), /Unsafe component relation key/);
  const srcBehaviors = ['wx://form-field'];
  const srcRelations = { '../p': { type: 'parent' } };
  defineComponent({ behaviors: srcBehaviors, relations: srcRelations, setup() {} });
  srcBehaviors.push('mutated');
  srcRelations['../p'].type = 'child';
  assert.deepEqual(componentDefinition.behaviors, ['wx://form-field']);
  assert.deepEqual(componentDefinition.relations, { '../p': { type: 'parent' } });
});

test('review regressions: GlobalContext first-frame sync, key defaultValue mismatch warning, and unowned hook registration', () => {
  // P2-5: Same-page provider value is visible on synchronous first frame without flashing defaultValue
  const FirstFrame = createGlobalContext('light');
  mountPage(() => {
    useGlobalContext(FirstFrame, 'dark');
    const theme = useGlobalContext(FirstFrame);
    return template('page', { theme }, {}, {});
  });
  const h = mockHost();
  pageDefinition.onLoad.call(h.instance, {});
  assert.equal(h.patches.length, 1);
  assert.equal(h.patches[0].__sm.theme, 'dark');
  flush();
  assert.equal(h.patches.length, 1, 'No redundant second setData after settle');
  pageDefinition.onUnload.call(h.instance);

  // Unsynced provider disposed before flush reverts consumer cleanly
  const Ephemeral = createGlobalContext('base');
  const seen = [];
  const stopConsumer = createRoot(dispose => {
    const read = useGlobalContext(Ephemeral);
    createEffect(() => read(), value => { seen.push(value); });
    return dispose;
  });
  const stopProvider = createRoot(dispose => {
    useGlobalContext(Ephemeral, 'temp');
    return dispose;
  });
  assert.equal(useGlobalContext(Ephemeral)(), 'temp');
  stopProvider();
  flush();
  assert.equal(useGlobalContext(Ephemeral)(), 'base');
  assert.equal(seen.at(-1), 'base');
  stopConsumer();

  // P2-6: Key reuse with different defaultValue warns in dev mode
  const key = 'rezor:dup-default-test';
  const c1 = createGlobalContext('a', key);
  const dup = captureWarnings(() => createGlobalContext('b', key));
  assert.equal(dup.result, c1);
  if (isDev) {
    assert.equal(dup.warnings.length, 1);
    assert.match(dup.warnings[0], /different defaultValue/);
  } else {
    assert.equal(dup.warnings.length, 0);
  }

  // P2-7: Hook registered inside runWithOwner(null, ...) during setup does not fail on onCleanup
  let shown = 0;
  definePage(() => {
    runWithOwner(null, () => { onShow(() => { shown++; }); });
  });
  const p = mockHost();
  pageDefinition.onLoad.call(p.instance, {});
  pageDefinition.onShow.call(p.instance);
  assert.equal(shown, 1);
  pageDefinition.onUnload.call(p.instance);
});

test('review regressions: tuple snapshot isolation, VirtualFor source map lines, >31 column textMask, NaN scrollTop, empty pageId', async () => {
  // P1-2: acceptTuple snapshots object cells and normalizes undefined -> null
  const mutable = { a: 1, b: undefined };
  let capturedPatch;
  mountPage(() => template('p', { v0: () => [['k1', mutable]] }, {}, {}, {}, {}, {}, {}, {}, {}, { v0: true }));
  const h = mockHost({
    setData(patch, done) {
      capturedPatch = patch;
      done?.();
    },
  });
  pageDefinition.onLoad.call(h.instance, {});
  flush();
  mutable.a = 999;
  assert.deepEqual(capturedPatch.__sm.v0[0][1], { a: 1, b: null });
  pageDefinition.onUnload.call(h.instance);

  // P1-3: VirtualFor source map keeps exact original line numbers
  const vfDir = path.join(temporary, 'vf-map');
  await mkdir(vfDir, { recursive: true });
  const vfEntry = path.join(vfDir, 'vf.tsx');
  const vfSource = [
    "import { createList, VirtualFor } from '@solid-mini/solid-mini';",
    'export default function Page() {',
    "  const rows = createList([{ id: 1, name: 'one' }], { key: 'id' });",
    "  const markerValue = 'exact-line-check';",
    '  return <view><text>{markerValue}</text><VirtualFor each={rows.rows()} itemHeight={40} height={200}>{row =>',
    '    <text data-id={row.id}>{row.name}</text>}</VirtualFor></view>;',
    '}',
    '',
  ].join('\n');
  await writeFile(vfEntry, vfSource);
  const vfBuilt = await buildPage({ entry: vfEntry, outdir: path.join(vfDir, 'out'), development: isDev });
  const vfCode = await readFile(vfBuilt.javascript, 'utf8');
  const vfMap = new SourceMap(JSON.parse(await readFile(vfBuilt.javascript + '.map', 'utf8')));
  const vfLines = vfCode.split('\n');
  const genLine = vfLines.findIndex(line => line.includes('exact-line-check'));
  const mapped = vfMap.findEntry(genLine, vfLines[genLine].indexOf('exact-line-check'));
  assert.equal(mapped.originalLine, 3);

  // P1-4: Columnar For with 33 columns blanks text column 31 and preserves boolean attr column 32
  const wideEntry = path.join(vfDir, 'wide.tsx');
  const fields = Array.from({ length: 33 }, (_, i) => `f${i}`);
  const rowObj = `{ id: 1, ${fields.map((name, i) => `${name}: ${i === 31 || i === 32 ? 'false' : i}`).join(', ')} }`;
  const cellsJsx = fields.map((name, i) => (
    i === 32
      ? `<view data-last={row.${name}} />`
      : `<text>{row.${name}}</text>`
  )).join('');
  await writeFile(wideEntry, `import { For } from 'solid-js';
import { createList } from '@solid-mini/solid-mini';
export default function Wide() {
  const list = createList([${rowObj}], { key: 'id' });
  return <view><For each={list.rows()}>{row => <view>${cellsJsx}</view>}</For></view>;
}
`);
  const wideBuilt = await buildPage({ entry: wideEntry, outdir: path.join(vfDir, 'wide-out'), development: isDev });
  const g = tsxGuest(wideBuilt);
  g.flush();
  // Column 0 is id (text/attr), column 31 is text (blanked to ''), column 32 is data-last attr (stays false)
  const wideData = g.host.data.__sm;
  const colValues = Array.from({ length: 33 }, (_, i) => wideData[`v${i}`][0]);
  assert.equal(colValues[31], '');
  assert.equal(colValues[32], false);
  g.unload();

  // Direct projectColumns numeric textMask cannot address column 32: it throws instead of wrapping
  const wideRow = () => {
    const out = new Array(33).fill(0);
    out[0] = false;
    out[32] = false;
    return out;
  };
  assert.throws(
    () => projectColumns([], null, [{ a: false, b: false }], wideRow, 33, 1),
    /at most 31 columns/,
  );
  const proj = projectColumns([], null, [{ a: false, b: false }], wideRow, 33, [1]);
  assert.equal(proj.columns[0][0], '');
  assert.equal(proj.columns[32][0], false);

  // P3-3: visibleRange guards NaN scrollTop
  const range = visibleRange(100, NaN, 40, 200, 2);
  assert.equal(range.start, 0);
  assert.equal(range.padTop, 0);
  assert.equal(Number.isFinite(range.padBottom), true);

  // P3-2: Empty string getPageId() does not group unrelated hosts together
  let grouped = 0;
  const mkEmptyPageHost = () => ({
    data: {},
    getPageId: () => '',
    groupSetData(cb) { grouped++; cb(); },
    setData(_patch, done) { done?.(); },
  });
  const b1 = createBridge(mkEmptyPageHost(), () => {});
  const b2 = createBridge(mkEmptyPageHost(), () => {});
  const ch = { prepare: () => ({ patch: { a: 1 }, acknowledge() {}, failed() {} }) };
  b1.submit(ch);
  b2.submit(ch);
  flush();
  assert.equal(grouped, 0);
  b1.stop();
  b2.stop();
});

test('tuple object cells keep their snapshot so a full recompute sends no duplicate patch', () => {
  const nested = { a: 1 };
  const [tick, setTick] = createSignal(0);
  mountPage(() => template('p', {
    v0: () => [['k1', nested, tick() * 0]],
    label: () => `t${tick()}`,
  }, {}, {}, {}, {}, {}, {}, {}, {}, { v0: true }));
  const h = mockHost();
  pageDefinition.onLoad.call(h.instance, {});
  flush();
  const first = h.patches.length;
  setTick(1);
  flush();
  assert.equal(h.patches.length, first + 1);
  const patch = h.patches.at(-1);
  assert.deepEqual(patch, { '__sm.label': 't1' });
  // A changed nested object is not served from the old snapshot.
  nested.a = 2;
  setTick(2);
  flush();
  const changed = h.patches.at(-1);
  assert.equal(Object.keys(changed).some(key => key.startsWith('__sm.v0')), true);
  assert.equal(JSON.stringify(changed).includes('"a":2'), true);
  pageDefinition.onUnload.call(h.instance);
});

test('unsafe config keys are rejected outside relations, and relations copy deeply with the same key guard', async () => {
  const dir = await mkdtemp(path.join(temporary, 'config-safe-'));
  const entryFile = path.join(dir, 'page.tsx');
  await writeFile(entryFile, 'export default () => <view/>;');
  const configFile = path.join(dir, 'config.mjs');
  await writeFile(configFile, `export default {
  pages: { 'pages/home/index': { entry: ${JSON.stringify(entryFile)}, config: JSON.parse('{"__proto__":{"tabBar":1}}') } },
};
`);
  await assert.rejects(loadConfig(configFile), /Unsafe config key/);
  const plainFile = path.join(dir, 'plain.mjs');
  await writeFile(plainFile, `export default {
  pages: { 'pages/home/index': { entry: ${JSON.stringify(entryFile)} } },
  extra: JSON.parse('{"__proto__":{"polluted":1}}'),
};
`);
  await assert.rejects(loadConfig(plainFile), /Unsafe config key/);
  await assert.rejects(
    buildApp({
      root: dir,
      outdir: path.join(dir, 'out'),
      pages: { 'pages/home/index': { entry: entryFile } },
      app: { usingComponents: JSON.parse('{"__proto__":"/x"}') },
    }),
    /Unsafe config key/,
  );
  await assert.rejects(
    buildPage({ entry: entryFile, outdir: path.join(dir, 'out-page'), config: JSON.parse('{"__proto__":{"tabBar":1}}') }),
    /Unsafe config key/,
  );
  await assert.rejects(
    buildComponent({ entry: entryFile, outdir: path.join(dir, 'out-comp'), properties: JSON.parse('{"__proto__":{"type":"Object"}}') }),
    /Unsafe config key/,
  );
  await assert.rejects(
    buildComponent({ entry: entryFile, outdir: path.join(dir, 'out-comp2'), options: JSON.parse('{"__proto__":{"multipleSlots":true}}') }),
    /Unsafe config key/,
  );

  // Runtime relation options copy nested objects and reject nested unsafe keys
  const body = { type: 'parent', nested: { keep: 1 }, linked() {} };
  const source = { '../p': body };
  defineComponent({ relations: source, setup() {} });
  body.nested.keep = 2;
  assert.deepEqual(componentDefinition.relations, { '../p': { type: 'parent', nested: { keep: 1 }, linked: body.linked } });
  assert.equal(typeof componentDefinition.relations['../p'].linked, 'function');
  assert.throws(
    () => defineComponent({ relations: { '../p': { type: 'parent', nested: JSON.parse('{"constructor":1}') } }, setup() {} }),
    /Unsafe component option key/,
  );
});

test('second review regressions: unsynced defaultValue revert, packed.dirty snapshot preservation, wide default textMask, defineComponent options guard', () => {
  // P1: Unsynced provider reverts back to defaultValue before first flush still notifies consumer
  const RevertCtx = createGlobalContext('light');
  const [theme, setTheme] = createSignal('dark');
  mountPage(() => {
    useGlobalContext(RevertCtx, theme);
    const current = useGlobalContext(RevertCtx);
    return template('page', { theme: current }, {}, {});
  });
  const gh = mockHost();
  pageDefinition.onLoad.call(gh.instance, {});
  assert.equal(gh.patches.length, 1);
  assert.equal(gh.patches[0].__sm.theme, 'dark');
  setTheme('light');
  flush();
  assert.equal(gh.patches.length, 2);
  assert.equal(gh.patches[1]['__sm.theme'], 'light');
  pageDefinition.onUnload.call(gh.instance);

  // P1: packed.dirty incremental tuple update preserves clean row snapshots and ignores out-of-range dirty indices
  const raw0 = { a: 1, b: undefined };
  const [packed, setPacked] = createSignal({
    rows: [['k0', raw0], ['k1', { a: 1 }]],
    dirty: null,
  });
  mountPage(() => template('p', { v0: packed }, {}, {}, {}, {}, {}, {}, {}, {}, { v0: true }));
  const th = mockHost();
  pageDefinition.onLoad.call(th.instance, {});
  flush();
  assert.deepEqual(th.patches[0].__sm.v0[0][1], { a: 1, b: null });
  raw0.a = 999;
  setPacked({ rows: [['k0', raw0], ['k1', { a: 2 }]], dirty: [1] });
  flush();
  assert.deepEqual(th.patches.at(-1), { '__sm.v0[1]': ['k1', { a: 2 }] });
  const beforeNoop = th.patches.length;
  // Clean index 0 must still match its initial { a: 1, b: null } snapshot, not mutated raw0
  setPacked([['k0', { a: 1, b: undefined }], ['k1', { a: 2 }]]);
  flush();
  assert.equal(th.patches.length, beforeNoop);
  // Out-of-range dirty indices are safely ignored
  setPacked({ rows: [['k0', { a: 1, b: undefined }], ['k1', { a: 2 }]], dirty: [99] });
  flush();
  assert.equal(th.patches.length, beforeNoop);
  pageDefinition.onUnload.call(th.instance);

  // P2: projectColumns with default/zero numeric textMask supports >31 columns without throwing
  const wideRow = () => {
    const out = new Array(33).fill(0);
    out[0] = false;
    out[32] = false;
    return out;
  };
  const projDefault = projectColumns([], null, [{ a: false }], wideRow, 33);
  assert.equal(projDefault.columns[0][0], false);
  assert.equal(projDefault.columns[32][0], false);
  const projZero = projectColumns([], null, [{ a: false }], wideRow, 33, 0);
  assert.equal(projZero.columns[0][0], false);
  assert.equal(projZero.columns[32][0], false);

  // P3: defineComponent validates and deep-copies options.options against unsafe keys and caller mutation
  assert.throws(() => defineComponent({ options: null, setup() {} }), /Component options must be a plain object/);
  assert.throws(() => defineComponent({ options: [], setup() {} }), /Component options must be a plain object/);
  assert.throws(
    () => defineComponent({ options: JSON.parse('{"__proto__":{"multipleSlots":true}}'), setup() {} }),
    /Unsafe component option key/,
  );
  assert.throws(
    () => defineComponent({ options: { nested: JSON.parse('{"constructor":1}') }, setup() {} }),
    /Unsafe component option key/,
  );
  const rawOptions = { multipleSlots: true, nested: { mode: 'isolated' } };
  defineComponent({ options: rawOptions, setup() {} });
  rawOptions.multipleSlots = false;
  rawOptions.nested.mode = 'mutated';
  assert.deepEqual(componentDefinition.options, { multipleSlots: true, nested: { mode: 'isolated' } });
});

test('third review regressions: boundary columnar For, dynamic listSource, projectColumns reuse/laziness, compiler leaks, runtime/usage guards', async () => {
  const dir = await mkdtemp(path.join(temporary, 'review3-'));
  const fire = (guest, type, id) => {
    const key = `sm${type[0].toUpperCase()}${type.slice(1)}`;
    guest.host.__sm_event({ type, detail: {}, currentTarget: { dataset: { [key]: id } } });
  };

  // P1-2: Columnar <For each={list.rows()}> inside <Errored> delivers subsequent list.update() patches
  const errForEntry = path.join(dir, 'err-for.tsx');
  await writeFile(errForEntry, `import { For } from 'solid-js';
import { createList, Errored } from '@solid-mini/solid-mini';
export default function Page() {
  const list = createList([{ id: 1, label: 'A' }, { id: 2, label: 'B' }], { key: 'id' });
  return (
    <Errored fallback={() => <text>err</text>}>
      <view>
        <For each={list.rows()}>{row => <view><text>{row.id}</text><text>{row.label}</text></view>}</For>
        <button onTap={() => list.update(1, { label: 'A2' })}>go</button>
      </view>
    </Errored>
  );
}
`);
  const errForBuilt = await buildPage({ entry: errForEntry, outdir: path.join(dir, 'out-err-for'), development: isDev });
  const errGuest = tsxGuest(errForBuilt);
  errGuest.flush();
  assert.deepEqual(errGuest.host.data.__sm.v1, ['A', 'B']);
  fire(errGuest, 'tap', errGuest.host.data.__sm.e0);
  errGuest.flush();
  assert.deepEqual(errGuest.host.data.__sm.v1, ['A2', 'B']);
  errGuest.unload();

  // P1-2b: Packed { rows, dirty } tuple list works inside <Errored> boundary without throwing
  const packedErrEntry = path.join(dir, 'packed-err.tsx');
  await writeFile(packedErrEntry, `import { createSignal, Errored } from '@solid-mini/solid-mini';
import { template } from '@solid-mini/solid-mini/renderer';
export default function Page() {
  const [packedVal, setPackedVal] = createSignal<any>({ rows: [['k0', 'one']], dirty: null });
  return (
    <Errored fallback={() => <text>err</text>}>
      <view>
        {template('sm_packed', { v0: packedVal }, {}, {}, {}, {}, {}, {}, {}, {}, { v0: true })}
        <button onTap={() => setPackedVal({ rows: [['k0', 'two']], dirty: [0] })}>go</button>
      </view>
    </Errored>
  );
}
`);
  const packedErrBuilt = await buildPage({ entry: packedErrEntry, outdir: path.join(dir, 'out-packed-err'), development: isDev });
  const peGuest = tsxGuest(packedErrBuilt);
  peGuest.flush();
  assert.deepEqual(peGuest.host.data.__sm.c0.v0, [['k0', 'one']]);
  fire(peGuest, 'tap', peGuest.host.data.__sm.e0);
  peGuest.flush();
  assert.deepEqual(peGuest.host.data.__sm.c0.v0, [['k0', 'two']]);
  peGuest.unload();

  // P1-3: Dynamic listSource switching works in both columnar <For> and <VirtualFor>
  const dynForEntry = path.join(dir, 'dyn-for.tsx');
  await writeFile(dynForEntry, `import { For } from 'solid-js';
import { createList, createSignal } from '@solid-mini/solid-mini';
export default function Page() {
  const a = createList([{ id: 1, label: 'A1' }], { key: 'id' });
  const b = createList([{ id: 2, label: 'B1' }], { key: 'id' });
  const [cur, setCur] = createSignal(a);
  return (
    <view>
      <For each={cur().rows()}>{row => <view><text>{row.id}</text><text>{row.label}</text></view>}</For>
      <button onTap={() => setCur(b)}>switch</button>
      <button onLongPress={() => b.update(2, { label: 'B2' })}>editB</button>
    </view>
  );
}
`);
  const dynForBuilt = await buildPage({ entry: dynForEntry, outdir: path.join(dir, 'out-dyn-for'), development: isDev });
  const dfGuest = tsxGuest(dynForBuilt);
  dfGuest.flush();
  assert.deepEqual(dfGuest.host.data.__sm.v1, ['A1']);
  fire(dfGuest, 'tap', dfGuest.host.data.__sm.e0);
  dfGuest.flush();
  assert.deepEqual(dfGuest.host.data.__sm.v1, ['B1']);
  fire(dfGuest, 'longpress', dfGuest.host.data.__sm.e1);
  dfGuest.flush();
  assert.deepEqual(dfGuest.host.data.__sm.v1, ['B2']);
  dfGuest.unload();

  const dynVForEntry = path.join(dir, 'dyn-vfor.tsx');
  await writeFile(dynVForEntry, `import { createList, createSignal, VirtualFor } from '@solid-mini/solid-mini';
export default function Page() {
  const a = createList([{ id: 1, label: 'A1' }], { key: 'id' });
  const b = createList([{ id: 2, label: 'B1' }], { key: 'id' });
  const [cur, setCur] = createSignal(a);
  return (
    <view>
      <VirtualFor each={cur().rows()} itemHeight={40} height={200}>{row => <view><text>{row.id}</text><text>{row.label}</text></view>}</VirtualFor>
      <button onTap={() => setCur(b)}>switch</button>
      <button onLongPress={() => b.update(2, { label: 'B2' })}>editB</button>
    </view>
  );
}
`);
  const dynVForBuilt = await buildPage({ entry: dynVForEntry, outdir: path.join(dir, 'out-dyn-vfor'), development: isDev });
  const dvGuest = tsxGuest(dynVForBuilt);
  dvGuest.flush();
  assert.deepEqual(dvGuest.host.data.__sm.v0, [[1, 1, 'A1']]);
  fire(dvGuest, 'tap', dvGuest.host.data.__sm.e1);
  dvGuest.flush();
  assert.deepEqual(dvGuest.host.data.__sm.v0, [[2, 2, 'B1']]);
  fire(dvGuest, 'longpress', dvGuest.host.data.__sm.e2);
  dvGuest.flush();
  assert.deepEqual(dvGuest.host.data.__sm.v0, [[2, 2, 'B2']]);
  dvGuest.unload();

  // P2-4: projectColumns reuses unchanged object snapshots on full rebuild and skips row 0 on incremental edits
  let row0Calls = 0;
  const rowsInput = [{ id: 1, meta: { x: 1 }, label: 'A' }, { id: 2, meta: { x: 2 }, label: 'B' }];
  const firstProj = projectColumns([], null, rowsInput, (r, i) => {
    if (i === 0) row0Calls++;
    return [r.id, r.meta, r.label];
  }, 3, 0);
  assert.equal(row0Calls, 1);
  // Incremental edit on row 1 (or empty dirty) must not re-project row 0
  projectColumns(firstProj.columns, [1], rowsInput, (r, i) => {
    if (i === 0) row0Calls++;
    return [r.id, r.meta, r.label];
  }, 3, 0);
  assert.equal(row0Calls, 1);
  // Full rebuild with same length reuses unchanged object cell snapshot identity
  const fullRebuild = projectColumns(firstProj.columns, null, [{ id: 1, meta: { x: 1 }, label: 'A2' }, rowsInput[1]], r => [r.id, r.meta, r.label], 3, 0);
  assert.equal(fullRebuild.columns[1][0], firstProj.columns[1][0]);
  assert.equal(fullRebuild.columns[1][1], firstProj.columns[1][1]);

  // End-to-end: columnar For with external signal does not resend unchanged object attribute cells
  const extObjEntry = path.join(dir, 'ext-obj.tsx');
  await writeFile(extObjEntry, `import { For } from 'solid-js';
import { createList, createSignal } from '@solid-mini/solid-mini';
export default function Page() {
  const list = createList([
    { id: 1, meta: { x: 1 }, label: 'A' },
    { id: 2, meta: { x: 2 }, label: 'B' },
  ], { key: 'id' });
  const [prefix, setPrefix] = createSignal('p0');
  return (
    <view>
      <For each={list.rows()}>{row => <view data-meta={row.meta}><text>{row.id}</text><text>{prefix() + ':' + row.label}</text></view>}</For>
      <button onTap={() => setPrefix('p1')}>bump</button>
    </view>
  );
}
`);
  const extBuilt = await buildPage({ entry: extObjEntry, outdir: path.join(dir, 'out-ext'), development: isDev });
  const extGuest = tsxGuest(extBuilt);
  extGuest.flush();
  const patchStart = extGuest.patches.length;
  fire(extGuest, 'tap', extGuest.host.data.__sm.e0);
  extGuest.flush();
  assert.deepEqual(extGuest.patches.slice(patchStart), [{ '__sm.v2[0]': 'p1:A', '__sm.v2[1]': 'p1:B' }]);
  extGuest.unload();

  // P2-5: wxmlExpression failure does not leak unused __sm_s0 native state
  const leakEntry = path.join(dir, 'leak-state.tsx');
  await writeFile(leakEntry, `import { createSignal } from '@solid-mini/solid-mini';
const fmt = (n: number) => String(n);
export default function Comp() {
  const [count, setCount] = createSignal(0);
  return <view data-x={count() + fmt(1)} onTap={() => setCount(c => c + 1)} />;
}
`);
  const leakBuilt = await buildPage({ entry: leakEntry, outdir: path.join(dir, 'out-leak'), kind: 'component', development: isDev });
  assert.equal((await readFile(leakBuilt.javascript, 'utf8')).includes('__sm_s0'), false);
  assert.equal((await readFile(leakBuilt.wxml, 'utf8')).includes('__sm_s0'), false);

  // P2-7: tupleFor fallback does not leave orphaned JSX templates from event handlers
  const fallbackEntry = path.join(dir, 'tuple-fallback.tsx');
  await writeFile(fallbackEntry, `import { For, Show } from 'solid-js';
import { createSignal } from '@solid-mini/solid-mini';
export default function Page() {
  const [modal, setModal] = createSignal<any>(null);
  const rows = [{ id: 1, label: 'A', active: true }];
  return (
    <view>
      <For each={rows}>{row => (
        <view onTap={() => setModal(<view><text>popup</text></view>)}>
          <Show when={row.active}><text>{row.label}</text></Show>
        </view>
      )}</For>
      {modal()}
    </view>
  );
}
`);
  const fbBuilt = await buildPage({ entry: fallbackEntry, outdir: path.join(dir, 'out-fb'), development: isDev });
  const fbWxml = await readFile(fbBuilt.wxml, 'utf8');
  const popupMatches = fbWxml.match(/popup/g) ?? [];
  assert.equal(popupMatches.length, 1, 'JSX inside failed tupleFor event handler must only be emitted once');

  // P3-8: Cyclic native component properties do not overflow copyData/sameData, and definePage snapshots PageConfig
  const cyclic = { name: 'a' };
  cyclic.self = cyclic;
  let propRead = 0;
  defineComponent({
    properties: { payload: Object },
    setup(props) {
      createEffect(() => props.payload, () => { propRead++; });
    },
  });
  const ch = mockHost({ properties: { payload: cyclic } });
  componentDefinition.lifetimes.attached.call(ch.instance);
  flush();
  assert.equal(propRead, 1);
  componentDefinition.observers['payload.**'].call(ch.instance);
  flush();
  assert.equal(propRead, 2);
  componentDefinition.lifetimes.detached.call(ch.instance);

  const mutablePageCfg = { listenPageScroll: false };
  definePage(() => { onPageScroll(() => {}); }, mutablePageCfg);
  mutablePageCfg.listenPageScroll = true;
  assert.equal('onPageScroll' in pageDefinition, false);
  const ph = mockHost();
  const cfgWarn = captureWarnings(() => pageDefinition.onLoad.call(ph.instance, {}));
  if (isDev) assert.equal(cfgWarn.warnings.length, 1);
  pageDefinition.onUnload.call(ph.instance);

  // P3-9: dispatch and __sm_relay safely ignore malformed events
  mountPage(() => template('p', {}, {}, {}));
  const dh = mockHost();
  pageDefinition.onLoad.call(dh.instance, {});
  assert.doesNotThrow(() => dh.instance.__sm_event(null));
  assert.doesNotThrow(() => dh.instance.__sm_event({ type: '', detail: {}, currentTarget: null }));
  assert.doesNotThrow(() => dh.instance.__sm_relay({ type: 'smrelay', detail: null, currentTarget: { dataset: {} } }));
  pageDefinition.onUnload.call(dh.instance);

  // P3-10: collectRuntimeUsageFromCode escapes helper(require(...)) and keeps tree-shaking when minified alias matches object key
  const toEsmHeader = 'var __toESM = (mod, isNodeMode) => (mod && mod.__esModule ? mod : Object.defineProperty({}, "default", { value: mod }));';
  assert.equal(
    collectRuntimeUsageFromCode("const x = helper(other, require('./vendor.js')); console.log(x.createSignal);\n", './vendor.js'),
    undefined,
  );
  assert.deepEqual(
    collectRuntimeUsageFromCode(toEsmHeader + "var e = __toESM(require('./vendor.js')); var obj = { e: 1 }; e.createSignal(obj.e);\n", './vendor.js', { hasRolldownRuntime: true }),
    ['createSignal', 'flush'],
  );

  // P3-11: optionsSource and config-worker reject circular references and non-finite numbers
  const simpleEntry = path.join(dir, 'simple.tsx');
  await writeFile(simpleEntry, 'export default () => <view/>;');
  const cycOpt = {};
  cycOpt.self = cycOpt;
  await assert.rejects(
    buildComponent({ entry: simpleEntry, outdir: path.join(dir, 'out-cyc'), options: cycOpt }),
    /circular references/,
  );
  await assert.rejects(
    buildComponent({ entry: simpleEntry, outdir: path.join(dir, 'out-nan'), options: { count: Number.NaN } }),
    /finite JSON numbers/,
  );
  const cycConfigFile = path.join(dir, 'cyc-config.mjs');
  await writeFile(cycConfigFile, 'const c = { pages: {} }; c.self = c; export default c;\n');
  await assert.rejects(loadConfig(cycConfigFile), /circular references/);
  const nanConfigFile = path.join(dir, 'nan-config.mjs');
  await writeFile(nanConfigFile, 'export default { pages: {}, extra: Number.NaN };\n');
  await assert.rejects(loadConfig(nanConfigFile), /finite JSON numbers/);
});

test('Solid 2.0.5 alignment: solid-mini For/Show fast paths, @solidjs/signals exports, catch* events, expanded tags, observe attribution, no internal root leaks', async () => {
  const dir = await mkdtemp(path.join(temporary, 'solid205-'));
  const fire = (guest, type, id, elemId) => {
    const key = `sm${type[0].toUpperCase()}${type.slice(1)}`;
    guest.host.__sm_event({ type, detail: {}, currentTarget: { id: elemId, dataset: { [key]: id } } });
  };

  // P0-2: For and Show imported from '@solid-mini/solid-mini' still take compiler fast paths (columnar wx:for & static wx:if)
  const fastEntry = path.join(dir, 'fast.tsx');
  await writeFile(fastEntry, `import { createList, createSignal, For, Show } from '@solid-mini/solid-mini';
export default function Page() {
  const list = createList([{ id: 1, name: 'A' }, { id: 2, name: 'B' }], { key: 'id' });
  const [ok, setOk] = createSignal(true);
  return (
    <view>
      <Show when={ok()} fallback={<text>off</text>}><text>on</text></Show>
      <For each={list.rows()}>{row => <view><text>{row.id}</text><text>{row.name}</text></view>}</For>
      <button onTap={() => setOk(v => !v)}>toggle</button>
    </view>
  );
}
`);
  const fastBuilt = await buildPage({ entry: fastEntry, outdir: path.join(dir, 'out-fast'), development: isDev });
  const fastWxml = await readFile(fastBuilt.wxml, 'utf8');
  assert.match(fastWxml, /wx:if="/, 'Show imported from solid-mini must lower to static wx:if');
  assert.match(fastWxml, /wx:for="/, 'For imported from solid-mini must lower to columnar wx:for');
  assert.equal(fastWxml.includes('sm_list'), false, 'Columnar For from solid-mini must not fall back to sm_list');

  // P0-3: @solidjs/signals unique public exports work in TSX entries via shared vendor; solid-js/internal is rejected
  const sigEntry = path.join(dir, 'signals-exports.tsx');
  await writeFile(sigEntry, `import { ContextNotFoundError, NoOwnerError, getContext, setContext, storePath } from '@solidjs/signals';
import { createContext, useContext } from 'solid-js';
const Required = createContext<string>();
export default function Page() {
  let caught = false;
  try { useContext(Required); } catch (err) { caught = err instanceof ContextNotFoundError; }
  return <text>{caught && typeof NoOwnerError === 'function' && typeof getContext === 'function' && typeof setContext === 'function' && typeof storePath === 'function' ? 'ok' : 'bad'}</text>;
}
`);
  const sigBuilt = await buildPage({ entry: sigEntry, outdir: path.join(dir, 'out-sig'), development: isDev });
  const sigGuest = tsxGuest(sigBuilt);
  sigGuest.flush();
  assert.equal(sigGuest.render(), '<text>ok</text>');
  assert.equal(sigGuest.host.data.__sm.v0, 'ok');
  sigGuest.unload();

  const internalEntry = path.join(dir, 'bad-internal.tsx');
  await writeFile(internalEntry, `import { createErrorBoundary } from 'solid-js/internal';
export default () => <text>{String(!!createErrorBoundary)}</text>;
`);
  await assert.rejects(
    buildPage({ entry: internalEntry, outdir: path.join(dir, 'out-internal'), development: isDev }),
    /solid-js\/internal/,
  );

  // P1-4 & P1-5: catch* stop-propagation events (including delegated For rows & custom components) and expanded WeChat tags
  const eventsEntry = path.join(dir, 'events-tags.tsx');
  await writeFile(eventsEntry, `import { createList, createSignal, For } from '@solid-mini/solid-mini';
export default function Page() {
  const [hits, setHits] = createSignal<string[]>([]);
  const list = createList([{ id: 1, label: 'R1' }], { key: 'id' });
  return (
    <form onSubmit={() => setHits(h => [...h, 'submit'])}>
      <textarea placeholder="bio" />
      <picker mode="selector" onCancel={() => {}} />
      <swiper><swiper-item><switch checked /></swiper-item></swiper>
      <button id="stop" catchTap={() => setHits(h => [...h, 'catch'])}>stop</button>
      <For each={list.rows()}>{row => (
        <view catchTap={() => setHits(h => [...h, row.label])}><text>{row.id}</text><text>{row.label}</text></view>
      )}</For>
      <text>{hits().join(',')}</text>
    </form>
  );
}
`);
  const evBuilt = await buildPage({ entry: eventsEntry, outdir: path.join(dir, 'out-ev'), development: isDev });
  const evWxml = await readFile(evBuilt.wxml, 'utf8');
  assert.match(evWxml, /<form[^>]*bindsubmit="__sm_event"/);
  assert.match(evWxml, /<button[^>]*catchtap="__sm_event"/);
  assert.match(evWxml, /<view[^>]*data-sm-idx="\{\{index\}\}"[^>]*catchtap="__sm_event"/);
  assert.match(evWxml, /<textarea/);
  assert.match(evWxml, /<swiper><swiper-item><switch/);
  const evGuest = tsxGuest(evBuilt);
  evGuest.flush();
  fire(evGuest, 'tap', evGuest.host.data.__sm.e2, 'stop');
  evGuest.flush();
  assert.equal(evGuest.host.data.__sm.c0.v, 'catch');
  evGuest.unload();

  // Duplicate onTap + catchTap on same element or raw lowercase catchtap are rejected
  const dupEvEntry = path.join(dir, 'dup-ev.tsx');
  await writeFile(dupEvEntry, `export default () => <button onTap={() => {}} catchTap={() => {}}>x</button>;`);
  await assert.rejects(buildPage({ entry: dupEvEntry, outdir: path.join(dir, 'out-dup-ev') }), /Duplicate event handler for tap/);
  const rawCatchEntry = path.join(dir, 'raw-catch.tsx');
  await writeFile(rawCatchEntry, `export default () => <button catchtap={() => {}}>x</button>;`);
  await assert.rejects(buildPage({ entry: rawCatchEntry, outdir: path.join(dir, 'out-raw-catch') }), /native directives/);

  // P1-6: observe build injects component name/loc and wraps event dispatch in OBSERVE.attribution.withInteraction
  const obsEntry = path.join(dir, 'obs.tsx');
  await writeFile(obsEntry, `import { createSignal } from 'solid-js';
import { attribution, feedback } from 'solid-js/attribution';
attribution.enable();
function Counter(props: { value: number }) { return <text>{props.value}</text>; }
export default function Page() {
  const [n, setN] = createSignal(0);
  (globalThis as any).__test.obsFeedback = () => feedback();
  return <view><Counter value={n()} /><button id="inc" onTap={() => setN(v => v + 1)}>+</button></view>;
}
`);
  const obsBuilt = await buildPage({ entry: obsEntry, outdir: path.join(dir, 'out-obs'), observe: true });
  const obsJs = await readFile(obsBuilt.javascript, 'utf8');
  assert.match(obsJs, /"Counter",\s*"obs\.tsx:/, 'observe build must inject component name and source location');
  const obsGuest = tsxGuest(obsBuilt);
  obsGuest.flush();
  fire(obsGuest, 'tap', obsGuest.host.data.__sm.e0, 'inc');
  obsGuest.flush();
  const report = obsGuest.state.obsFeedback();
  assert.ok(report.interactions.length > 0, 'tap event under observe build must record interaction attribution');
  assert.equal(report.interactions[0].interaction, 'tap on #inc');
  obsGuest.unload();

  const prodObsBuilt = await buildPage({ entry: obsEntry, outdir: path.join(dir, 'out-prod-obs'), development: false, observe: false });
  const prodObsJs = await readFile(prodObsBuilt.javascript, 'utf8');
  assert.doesNotMatch(prodObsJs, /"Counter",\s*"obs\.tsx:/, 'production build must omit component loc metadata');

  // P2-7: internal helpers captureHostScope / onNativeProps are no longer leaked from package root
  const rootModule = await import('../dist/index.js');
  assert.equal('captureHostScope' in rootModule, false);
  assert.equal('onNativeProps' in rootModule, false);
});

test('review b1d76ab regressions: nativeRowKey catch*, spread on*/catch*, lexical scoping, fast-path directives, internal subpaths, hyphen events, OBSERVE DCE, signals nativeState', async () => {
  const dir = await mkdtemp(path.join(temporary, 'review-b1d76ab-'));
  const fire = (guest, type, id, elemId) => {
    const key = `sm${type[0].toUpperCase()}${type.slice(1).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())}`;
    guest.host.__sm_event({ type, detail: { ok: true }, currentTarget: { id: elemId, dataset: { [key]: id } } });
  };

  // P1-1: keyed For with single catchTap={row()} attribute must NOT take stateless nativeRowKey fast path
  const p11Entry = path.join(dir, 'p11.tsx');
  await writeFile(p11Entry, `import { createSignal, For } from 'solid-js';
export default function Page() {
  const [hits, setHits] = createSignal(0);
  const fn = () => setHits(n => n + 1);
  const items = [Object.assign(() => fn(), { id: 1 })];
  return <view><For each={items} keyed={row => row.id}>{row => <view catchTap={row()} />}</For><text>{hits()}</text></view>;
}
`);
  const p11Built = await buildPage({ entry: p11Entry, outdir: path.join(dir, 'out-p11'), development: isDev });
  const p11Wxml = await readFile(p11Built.wxml, 'utf8');
  assert.equal(p11Wxml.includes('wx:for="{{v0}}" wx:key="id"><view data-sm-tap="{{e0}}"'), false,
    'catchTap single-attr row must not inline dangling {{e0}} into keyed wx:for');
  const p11Guest = tsxGuest(p11Built);
  p11Guest.flush();
  const firstItem = p11Guest.host.data.__sm.c0.items[0];
  const rowEventId = firstItem.e0 ?? firstItem.node?.e0;
  assert.equal(typeof rowEventId, 'string', 'row catchTap event must be registered');
  fire(p11Guest, 'tap', rowEventId);
  p11Guest.flush();
  assert.equal(p11Guest.host.data.__sm.c1.v, 1);
  p11Guest.unload();

  // P1-2: native spread allows later explicit catchTap to override earlier spread onTap; rejects un-narrowed onTap+catchTap pair
  const p12Override = path.join(dir, 'p12-override.tsx');
  await writeFile(p12Override, `import { createSignal } from 'solid-js';
import type { ComponentProps, MiniEvent } from '@solid-mini/solid-mini';
type BaseBtn = Pick<ComponentProps<'button'>, 'disabled' | 'onTap'>;
export default function Page() {
  const [log, setLog] = createSignal('');
  const props: BaseBtn = { disabled: false, onTap: () => setLog('bind') };
  const narrowed: Pick<ComponentProps<'button'>, 'disabled' | 'catchTap'> = {
    disabled: false,
    catchTap: (_e: MiniEvent) => setLog('picked'),
  };
  return (
    <view>
      <button {...props} catchTap={() => setLog('override')}>a</button>
      <button {...narrowed}>b</button>
      <text>{log()}</text>
    </view>
  );
}
`);
  const p12Built = await buildPage({ entry: p12Override, outdir: path.join(dir, 'out-p12'), development: isDev });
  const p12Wxml = await readFile(p12Built.wxml, 'utf8');
  assert.match(p12Wxml, /<button[^>]*catchtap="__sm_event">a<\/button>/);
  assert.doesNotMatch(p12Wxml, /bindtap="__sm_event">a<\/button>/);
  const p12Guest = tsxGuest(p12Built);
  p12Guest.flush();
  fire(p12Guest, 'tap', p12Guest.host.data.__sm.e0);
  p12Guest.flush();
  assert.equal(p12Guest.host.data.__sm.c0.v, 'override');
  fire(p12Guest, 'tap', p12Guest.host.data.__sm.e1);
  p12Guest.flush();
  assert.equal(p12Guest.host.data.__sm.c0.v, 'picked');
  p12Guest.unload();

  const p12Conflict = path.join(dir, 'p12-conflict.tsx');
  await writeFile(p12Conflict, `import type { MiniEvent } from '@solid-mini/solid-mini';
type Both = { onTap?: (e: MiniEvent) => void; catchTap?: (e: MiniEvent) => void };
export default function Page() {
  const p: Both = { onTap: () => {} };
  return <button {...p}>bad</button>;
}
`);
  await assert.rejects(
    buildPage({ entry: p12Conflict, outdir: path.join(dir, 'out-p12-conflict') }),
    /Duplicate event handler for tap.*Pick<ComponentProps<'button'>/,
  );

  const p12BothExplicit = path.join(dir, 'p12-explicit.tsx');
  await writeFile(p12BothExplicit, `type Base = { disabled?: boolean };
export default function Page() {
  const p: Base = { disabled: false };
  return <button onTap={() => {}} {...p} catchTap={() => {}}>bad</button>;
}
`);
  await assert.rejects(
    buildPage({ entry: p12BothExplicit, outdir: path.join(dir, 'out-p12-explicit') }),
    /Duplicate event handler for tap/,
  );

  // P1-3 & P2-5: lexical scoping ignores TS type parameters and sibling function locals, supports namespace imports, and respects FunctionExpression/ClassExpression/EnumDeclaration shadowing
  const p13Entry = path.join(dir, 'p13-lexical.tsx');
  await writeFile(p13Entry, `import { createList, VirtualFor } from '@solid-mini/solid-mini';
import * as SM from '@solid-mini/solid-mini';
type IgnoreParam = (VirtualFor: string, For: number, Show: boolean) => void;
interface IgnoreIface { render(VirtualFor: number): void }
function siblingHelper(VirtualFor: any, For: any) { return [VirtualFor, For]; }
export default function Page() {
  const list = createList([{ id: 1, name: 'v1' }], { key: 'id' });
  const _use: IgnoreParam = () => {};
  const _iface: IgnoreIface = { render() {} };
  void siblingHelper(_use, _iface);
  return (
    <view>
      <VirtualFor each={list.rows()} itemHeight={40} height={120}>{row => <text>{row.name}</text>}</VirtualFor>
      <SM.VirtualFor each={list.rows()} itemHeight={40} height={120}>{row => <text>{row.name}</text>}</SM.VirtualFor>
      <SM.Show when={true} fallback={<text>no</text>}><text>yes</text></SM.Show>
    </view>
  );
}
`);
  const p13Built = await buildPage({ entry: p13Entry, outdir: path.join(dir, 'out-p13'), development: isDev });
  const p13Wxml = await readFile(p13Built.wxml, 'utf8');
  assert.equal((p13Wxml.match(/<scroll-view scroll-y="true"/g) ?? []).length, 2, 'Both direct and namespace VirtualFor must lower to scroll-view');
  assert.match(p13Wxml, /wx:if="/, 'Namespace SM.Show must lower to static wx:if');
  const p13Guest = tsxGuest(p13Built);
  p13Guest.flush();
  assert.equal(p13Guest.host.data.__sm.v0[0][1], 'v1');
  assert.equal(p13Guest.host.data.__sm.v3[0][1], 'v1');
  assert.deepEqual(p13Guest.errors, []);
  p13Guest.unload();

  const p25Entry = path.join(dir, 'p25-shadow.tsx');
  await writeFile(p25Entry, `import { For, Show } from 'solid-js';
const rec = function For(props: { each: { name: string }[]; children?: any }) {
  return props.each.length
    ? <view><For each={props.each.slice(1)}>{r => <text>{r.name}</text>}</For></view>
    : <text>done</text>;
};
const C = class Show {
  render() { return <view><Show when={true}><text>cls</text></Show></view>; }
};
function withEnum() {
  enum Show { A = 1 }
  return <view><Show when={true}><text>{Show.A}</text></Show></view>;
}
export default function Page() {
  void C; void withEnum;
  return <view>{rec({ each: [] })}<Show when={true}><text>real</text></Show></view>;
}
`);
  const p25Built = await buildPage({ entry: p25Entry, outdir: path.join(dir, 'out-p25'), development: isDev });
  const p25Wxml = await readFile(p25Built.wxml, 'utf8');
  assert.equal(p25Wxml.includes('wx:for="{{v'), false, 'Named FunctionExpression For must not be mis-lowered to wx:for');
  assert.equal((p25Wxml.match(/wx:if="/g) ?? []).length, 1, 'Only top-level Show lowers; ClassExpression and EnumDeclaration Show stay unlowered');

  // P2-1: textColumn and staticShow/staticMarkup reject raw bind*/catch*/data-sm-* attributes
  for (const [label, src] of [
    ['textColumn-catchtap', `import { For } from 'solid-js'; export default () => <view><For each={[{ a: 1 }]}>{r => <text catchtap="raw">{r.a}</text>}</For></view>;`],
    ['textColumn-data-sm', `import { For } from 'solid-js'; export default () => <view><For each={[{ a: 1 }]}>{r => <text data-sm-tap="bad">{r.a}</text>}</For></view>;`],
    ['staticShow-bindtap', `import { Show } from 'solid-js'; export default () => <view><Show when={true}><button bindtap="raw">x</button></Show></view>;`],
    ['staticShow-data-sm', `import { Show } from 'solid-js'; export default () => <view><Show when={true}><button data-sm-tap="bad">x</button></Show></view>;`],
  ]) {
    const file = path.join(dir, `p21-${label}.tsx`);
    await writeFile(file, src);
    await assert.rejects(
      buildPage({ entry: file, outdir: path.join(dir, `out-p21-${label}`) }),
      /native directives\/internal datasets are reserved/,
      label,
    );
  }

  // P2-3: solid-js/internal subpaths (like container-trace) are rejected in both buildPage and buildApp
  const p23Page = path.join(dir, 'p23-subpath.tsx');
  await writeFile(p23Page, `import { materializeContainerTrace } from 'solid-js/internal/container-trace';
export default () => <text>{String(!!materializeContainerTrace)}</text>;
`);
  await assert.rejects(
    buildPage({ entry: p23Page, outdir: path.join(dir, 'out-p23-page') }),
    /solid-js\/internal/,
  );
  const p23AppEntry = path.join(dir, 'p23-app.ts');
  const p23OkPage = path.join(dir, 'p23-ok.tsx');
  await writeFile(p23OkPage, 'export default () => <view />;');
  await writeFile(p23AppEntry, `import { materializeContainerTrace } from 'solid-js/internal/container-trace';
App({ x: !!materializeContainerTrace });
`);
  await assert.rejects(
    buildApp({ root: dir, outdir: 'out-p23-app', appEntry: 'p23-app.ts', pages: { 'pages/a/index': { entry: 'p23-ok.tsx' } } }),
    /solid-js\/internal/,
  );

  // P2-6: custom component hyphenated events compile and dispatch via camelCased dataset key
  const p26Entry = path.join(dir, 'p26-hyphen.tsx');
  await writeFile(p26Entry, `import { createSignal } from 'solid-js';
export default function Page() {
  const [hits, setHits] = createSignal<string[]>([]);
  return (
    <view>
      <custom-item onItem-select={() => setHits(h => [...h, 'bind'])} />
      <custom-item catchItem-select={() => setHits(h => [...h, 'catch'])} />
      <text>{hits().join(',')}</text>
    </view>
  );
}
`);
  const p26Built = await buildPage({
    entry: p26Entry,
    outdir: path.join(dir, 'out-p26'),
    config: { usingComponents: { 'custom-item': '/components/custom-item/index' } },
    development: isDev,
  });
  const p26Wxml = await readFile(p26Built.wxml, 'utf8');
  assert.match(p26Wxml, /data-sm-item-select="\{\{e0\}\}" binditem-select="__sm_event"/);
  assert.match(p26Wxml, /data-sm-item-select="\{\{e1\}\}" catchitem-select="__sm_event"/);
  const p26Guest = tsxGuest(p26Built);
  p26Guest.flush();
  // Use literal WeChat dataset key `smItemSelect` directly (avoid mirroring renderer regex in helper)
  p26Guest.host.__sm_event({ type: 'item-select', detail: { ok: true }, currentTarget: { dataset: { smItemSelect: p26Guest.host.data.__sm.e0 } } });
  p26Guest.host.__sm_event({ type: 'item-select', detail: { ok: true }, currentTarget: { dataset: { smItemSelect: p26Guest.host.data.__sm.e1 } } });
  p26Guest.flush();
  assert.equal(p26Guest.host.data.__sm.c0.v, 'bind,catch');
  p26Guest.unload();

  // P3-2: production minified build dead-code-eliminates OBSERVE.attribution.withInteraction from vendor
  const p32Entry = path.join(dir, 'p32-dce.tsx');
  await writeFile(p32Entry, `import { createSignal } from 'solid-js';
export default function Page() {
  const [n, setN] = createSignal(0);
  return <button id="inc" onTap={() => setN(v => v + 1)}>{n()}</button>;
}
`);
  for (const minify of [false, true]) {
    const p32Built = await buildPage({ entry: p32Entry, outdir: path.join(dir, `out-p32-${minify}`), minify, development: false, observe: false });
    const p32Vendor = await readFile(p32Built.runtime, 'utf8');
    assert.equal(p32Vendor.includes('withInteraction'), false, `Production vendor (minify=${minify}) must eliminate OBSERVE.attribution.withInteraction dead code`);
  }

  // P3-3: createSignal imported from '@solidjs/signals' (named and namespace) lowers to eager nativeState
  for (const [label, src] of [
    ['named', `import { createSignal } from '@solidjs/signals';
export default function C() { const [on] = createSignal(false); return <view class={on() ? 'a' : 'b'} />; }
`],
    ['namespace', `import * as Sig from '@solidjs/signals';
export default function C() { const [on] = Sig.createSignal(false); return <view class={on() ? 'a' : 'b'} />; }
`],
  ]) {
    const file = path.join(dir, `p33-${label}.tsx`);
    await writeFile(file, src);
    const built = await buildComponent({ entry: file, outdir: path.join(dir, `out-p33-${label}`) });
    const js = await readFile(built.javascript, 'utf8');
    assert.match(js, /"eager": true/, `@solidjs/signals ${label} createSignal must lower to eager nativeState`);
  }

  // d5fb4fd review regressions: namespace var isolation, CaseBlock/static{} shadowing, type-only namespace merging,
  // parameter default var separation, spread non-expression event validation, and fast-path reserved/duplicate guards
  const nsVarEntry = path.join(dir, 'ns-var-isolation.tsx');
  await writeFile(nsVarEntry, `import { createList, Show, VirtualFor } from '@solid-mini/solid-mini';
namespace Helper { export var VirtualFor = 1; export var Show = 2; }
namespace VirtualFor { export type HelperType = number; }
namespace Show { export interface Meta { id: string } }
namespace LocalShadow {
  if (true) { var Show = (_p: any) => <text>ns-local</text>; }
  export const el = <view><Show when={true}><text>ns-inner</text></Show></view>;
}
export function defaultParam(el = <VirtualFor each={[{ id: 1, name: 'dp' }]} itemHeight={40} height={120}>{r => <text>{r.name}</text>}</VirtualFor>) {
  var VirtualFor = 1;
  void VirtualFor;
  return el;
}
export default function Page() {
  const list = createList([{ id: 1, name: 'ok' }], { key: 'id' });
  const _t: VirtualFor.HelperType = Helper.VirtualFor + Helper.Show;
  const _m: Show.Meta = { id: String(_t) };
  void _m; void LocalShadow.el;
  return (
    <view>
      <VirtualFor each={list.rows()} itemHeight={40} height={120}>{r => <text>{r.name}</text>}</VirtualFor>
      <Show when={true}><text>real</text></Show>
    </view>
  );
}
`);
  const nsVarBuilt = await buildPage({ entry: nsVarEntry, outdir: path.join(dir, 'out-ns-var'), development: isDev });
  const nsVarWxml = await readFile(nsVarBuilt.wxml, 'utf8');
  assert.equal((nsVarWxml.match(/<scroll-view scroll-y="true"/g) ?? []).length, 2,
    'Unrelated namespace var, type-only namespace merge, and function-body var must not break VirtualFor lowering');
  assert.equal((nsVarWxml.match(/wx:if="/g) ?? []).length, 1,
    'Top-level Show lowers despite unrelated namespace var & type-only merge; namespace-internal var Show stays shadowed');
  const nsVarGuest = tsxGuest(nsVarBuilt);
  nsVarGuest.flush();
  assert.equal(nsVarGuest.host.data.__sm.v0[0][1], 'ok');
  assert.deepEqual(nsVarGuest.errors, []);
  nsVarGuest.unload();

  const scopeEntry = path.join(dir, 'case-static-shadow.tsx');
  await writeFile(scopeEntry, `import { Show, VirtualFor } from '@solid-mini/solid-mini';
class Holder {
  static el: any;
  static {
    if (true) { var Show = (_p: any) => <text>static-local</text>; }
    Holder.el = <view><Show when={true}><text>inside-static</text></Show></view>;
  }
}
export default function Page() {
  void Holder.el;
  switch (1) {
    case 1:
      const VirtualFor = (_p: any) => <text>case-vf</text>;
      const Show = (_p: any) => <text>case-show</text>;
    case 2:
      return (
        <view>
          <VirtualFor each={[{ id: 1, name: 'a' }]} itemHeight={40} height={120}>{r => <text>{r.name}</text>}</VirtualFor>
          <Show when={true}><text>case-inner</text></Show>
        </view>
      );
  }
  return <view />;
}
`);
  const scopeBuilt = await buildPage({ entry: scopeEntry, outdir: path.join(dir, 'out-case-static'), development: isDev });
  const scopeWxml = await readFile(scopeBuilt.wxml, 'utf8');
  assert.equal(scopeWxml.includes('<scroll-view'), false, 'CaseBlock fallthrough const VirtualFor must shadow VirtualFor');
  assert.equal(scopeWxml.includes('wx:if='), false, 'CaseBlock const Show and static{} var Show must shadow Show');

  // Spread explicit non-expression event handlers are rejected at compile time
  for (const [label, code] of [
    ['string', `import type { ComponentProps } from '@solid-mini/solid-mini'; export default () => { const p: Pick<ComponentProps<'button'>, 'disabled'> = { disabled: false }; return <button {...p} catchTap="bad" />; };`],
    ['bool', `import type { ComponentProps } from '@solid-mini/solid-mini'; export default () => { const p: Pick<ComponentProps<'button'>, 'disabled'> = { disabled: false }; return <button {...p} catchTap />; };`],
  ]) {
    const file = path.join(dir, `spread-ev-${label}.tsx`);
    await writeFile(file, code);
    await assert.rejects(
      buildPage({ entry: file, outdir: path.join(dir, `out-spread-ev-${label}`) }),
      /An event requires a function expression/,
      label,
    );
  }

  // Fast paths reject reserved ref/key/children attributes and duplicate attributes/props
  for (const [label, src, match] of [
    ['textColumn-key', `import { For } from 'solid-js'; export default () => <view><For each={[{ a: 1 }]}>{r => <text key="k">{r.a}</text>}</For></view>;`, /Unsupported attribute: key/],
    ['textColumn-dup-attr', `import { For } from 'solid-js'; export default () => <view><For each={[{ a: 1 }]}>{r => <text class="a" class="b">{r.a}</text>}</For></view>;`, /Duplicate attribute: class/],
    ['textColumn-dup-prop', `import { For } from 'solid-js'; export default () => <view><For each={[{ a: 1 }]} each={[{ a: 2 }]}>{r => <text>{r.a}</text>}</For></view>;`, /Duplicate prop: each/],
    ['staticShow-ref', `import { Show } from 'solid-js'; export default () => <view><Show when={true}><view ref="r">hi</view></Show></view>;`, /Unsupported attribute: ref/],
    ['staticShow-dup-attr', `import { Show } from 'solid-js'; export default () => <view><Show when={true}><view class="a" class="b">hi</view></Show></view>;`, /Duplicate attribute: class/],
    ['staticShow-dup-prop', `import { Show } from 'solid-js'; export default () => <view><Show when={false} when={true}><text>hi</text></Show></view>;`, /Duplicate prop: when/],
    ['tupleFor-children', `import { For } from 'solid-js'; export default () => <view><For each={[{ id: 1, a: 'x' }]}>{r => <view children="c">{r.a}</view>}</For></view>;`, /Unsupported attribute: children/],
    ['tupleFor-dup-attr', `import { For } from 'solid-js'; export default () => <view><For each={[{ id: 1, a: 'x' }]}>{r => <view class="a" class="b">{r.a}</view>}</For></view>;`, /Duplicate attribute: class/],
    ['virtualFor-key', `import { VirtualFor } from '@solid-mini/solid-mini'; export default () => <VirtualFor each={[{ id: 1, a: 'x' }]} itemHeight={40} height={120}>{r => <view key={r.id}>{r.a}</view>}</VirtualFor>;`, /Unsupported attribute: key/],
    ['virtualFor-dup-attr', `import { VirtualFor } from '@solid-mini/solid-mini'; export default () => <VirtualFor each={[{ id: 1, a: 'x' }]} itemHeight={40} height={120}>{r => <view class="a" class="b">{r.a}</view>}</VirtualFor>;`, /Duplicate attribute: class/],
    ['virtualFor-dup-prop', `import { VirtualFor } from '@solid-mini/solid-mini'; export default () => <VirtualFor each={[{ id: 1, a: 'x' }]} each={[{ id: 2, a: 'y' }]} itemHeight={40} height={120}>{r => <view>{r.a}</view>}</VirtualFor>;`, /Duplicate prop: each/],
  ]) {
    const file = path.join(dir, `fp-${label}.tsx`);
    await writeFile(file, src);
    await assert.rejects(
      buildPage({ entry: file, outdir: path.join(dir, `out-fp-${label}`) }),
      match,
      label,
    );
  }

  // 3a5b195 review regressions: ImportEqualsDeclaration in namespaces, non-ambient declare inside namespace, and merged namespace exports
  const nsEdgeEntry = path.join(dir, 'ns-import-equals.tsx');
  await writeFile(nsEdgeEntry, `import { Show, VirtualFor } from '@solid-mini/solid-mini';
namespace Other {
  export type MyType = number;
  export const MyShow = (_p: { when: boolean; children?: any }) => <text>from-other</text>;
  export const MyList = (_p: { items: string[] }) => <text>custom-list</text>;
}
namespace VirtualFor {
  import Alias = Other.MyType;
  export type T = Alias;
}
namespace NS {
  import Show = Other.MyShow;
  import VirtualFor = Other.MyList;
  export const el = <view><Show when={true}><text>wrong</text></Show><VirtualFor items={['a']} /></view>;
}
namespace Merged { export const Show = (_p: { when: boolean; children?: any }) => <text>from-merged</text>; }
namespace Merged { export const el = <view><Show when={true}><text>wrong-merged</text></Show></view>; }
namespace Outer {
  namespace Show { declare const x: number; }
  void Show;
  export const el = <view><Show when={true}><text>wrong-declare</text></Show></view>;
}
export default function Page() {
  const _t: VirtualFor.T = 1; void _t; void Outer.el;
  return (
    <view>
      {NS.el}
      {Merged.el}
      <VirtualFor each={[{ id: 1, name: 'ok' }]} itemHeight={40} height={120}>{r => <text>{r.name}</text>}</VirtualFor>
      <Show when={true}><text>real-show</text></Show>
    </view>
  );
}
`);
  const nsEdgeBuilt = await buildPage({ entry: nsEdgeEntry, outdir: path.join(dir, 'out-ns-edge'), development: isDev });
  const nsEdgeWxml = await readFile(nsEdgeBuilt.wxml, 'utf8');
  assert.equal((nsEdgeWxml.match(/<scroll-view scroll-y="true"/g) ?? []).length, 1,
    'Non-exported ImportEqualsDeclaration inside merged namespace must not block VirtualFor lowering');
  assert.equal((nsEdgeWxml.match(/wx:if="/g) ?? []).length, 1,
    'Only top-level Show lowers; ImportEquals, merged namespace export, and non-ambient declare namespace all shadow Show');
  const nsEdgeGuest = tsxGuest(nsEdgeBuilt);
  nsEdgeGuest.flush();
  assert.equal(nsEdgeGuest.host.data.__sm.v0[0][1], 'ok');
  assert.deepEqual(nsEdgeGuest.errors, []);
  nsEdgeGuest.unload();
});

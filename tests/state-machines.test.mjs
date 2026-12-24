import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, writeFile, readFile, symlink, rm, stat } from 'node:fs/promises';
import { createSignal, createRoot, createEffect, onCleanup, runWithOwner, flush } from '@solidjs/signals';
import { createBridge } from '../dist/bridge.js';
import { createList } from '../dist/list.js';
import { observeBinding } from '../dist/binding.js';
import { createGlobalContext, useGlobalContext } from '../dist/global-context.js';
import {
  definePage,
  defineComponent,
  onShareAppMessage,
  onNativeProps,
  captureHostScope,
  onShow,
} from '../dist/runtime.js';
import { mountPage, template } from '../dist/renderer.js';
import { bindVirtualWindow } from '../dist/window.js';
import { snapshot } from '../dist/json.js';
import { buildApp, watchApp } from '../compiler/app.mjs';
import { buildPage } from '../compiler/index.mjs';
import { tsxGuest } from './helpers/tsx-guest.mjs';

function withGlobals(fn) {
  const prevPage = globalThis.Page;
  const prevComp = globalThis.Component;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      globalThis.Page = prevPage;
      globalThis.Component = prevComp;
    });
}

test('SM-1 HostBridge: mid-pump stop() does not crash pump() or brick sibling bridges', () => {
  let b2;
  let b3;
  let b3Sent = 0;
  let b2RunCalled = 0;
  const h1 = {
    getPageId() { b2.stop(); return 'p1'; },
    groupSetData(fn) { fn(); },
    setData(_p, cb) { cb?.(); },
  };
  const h2 = {
    getPageId() { return 'p2'; },
    groupSetData(fn) { fn(); },
    setData(_p, cb) { b2RunCalled++; cb?.(); },
  };
  const h3 = {
    getPageId() { return 'p3'; },
    groupSetData(fn) { fn(); },
    setData(_p, cb) { b3Sent++; cb?.(); },
  };
  const b1 = createBridge(h1, () => {});
  b2 = createBridge(h2, () => {});
  b3 = createBridge(h3, () => {});
  const mkCh = () => {
    let dirty = true;
    return {
      prepare() {
        if (!dirty) return;
        dirty = false;
        return { patch: { x: 1 }, acknowledge() {}, failed() { dirty = true; } };
      },
    };
  };
  b1.submit(mkCh());
  b2.submit(mkCh());
  b3.submit(mkCh());
  assert.doesNotThrow(() => flush());
  assert.equal(b2RunCalled, 0);
  assert.equal(b3Sent, 1);

  // Also verify stopping group[0] of a later page group during an earlier group's setData
  let g2a;
  let g2bSent = 0;
  const g1Host = {
    getPageId() { return 'g1'; },
    groupSetData(fn) { fn(); },
    setData(_p, cb) { g2a.stop(); cb?.(); },
  };
  const g2HostA = { getPageId() { return 'g2'; }, groupSetData(fn) { fn(); }, setData(_p, cb) { cb?.(); } };
  const g2HostB = { getPageId() { return 'g2'; }, groupSetData(fn) { fn(); }, setData(_p, cb) { g2bSent++; cb?.(); } };
  const g1 = createBridge(g1Host, () => {});
  g2a = createBridge(g2HostA, () => {});
  const g2b = createBridge(g2HostB, () => {});
  g1.submit(mkCh());
  g2a.submit(mkCh());
  g2b.submit(mkCh());
  assert.doesNotThrow(() => flush());
  assert.equal(g2bSent, 1);
});

test('SM-2 RendererDirtyTree: unrelated scalar update does not spuriously prune unlinked sentLists entry', async () => {
  await withGlobals(() => {
    let pageDef;
    globalThis.Page = def => { pageDef = def; };
    const patches = [];
    const host = {
      setData(p, cb) {
        patches.push(Object.keys(p));
        cb?.();
      },
    };
    let setCount;
    let setItems;
    let setShow;
    mountPage(() => {
      const [count, _setCount] = createSignal(0);
      const [items, _setItems] = createSignal([{ id: 'a', text: 'A' }]);
      const [show, _setShow] = createSignal(false);
      setCount = _setCount;
      setItems = _setItems;
      setShow = _setShow;
      const rows = new Map();
      const rowOf = item => {
        if (!rows.has(item.id)) rows.set(item.id, template('t_row', { v0: () => item.text }, {}, {}));
        return rows.get(item.id);
      };
      return template('t_root', { v0: count }, {}, {
        c0: () => () => (show() ? items().map(rowOf) : null),
      });
    }, { onError() {} });

    pageDef.onLoad.call(host, {});
    flush();
    // Mount list dynamically via c0 (marks __sm.c0 dirty, linking __sm.c0.items in sentLists)
    setShow(true);
    flush();
    // Unrelated scalar update at __sm.v0 must NOT delete sentLists['__sm.c0.items']
    setCount(1);
    flush();
    // Append row -> must send incremental __sm.c0.items[1], NOT full __sm.c0.items!
    setItems(prev => [...prev, { id: 'b', text: 'B' }]);
    flush();

    const appendKeys = patches[patches.length - 1];
    assert.ok(appendKeys.includes('__sm.c0.items[1]'), `Expected incremental tail append, got ${JSON.stringify(appendKeys)}`);
    assert.ok(!appendKeys.includes('__sm.c0.items'), `Must not resend full list, got ${JSON.stringify(appendKeys)}`);
    pageDef.onUnload.call(host);
  });
});

test('SM-3 DualViewList: remove() and replace() suppress phantom signal updates on deleted rows', () => {
  const observed = [];
  let list;
  let dispose;
  createRoot(d => {
    dispose = d;
    list = createList([{ id: 1, name: 'a' }, { id: 2, name: 'b' }], { key: 'id' });
    const row0 = list.rows()[0];
    const row1 = list.rows()[1];
    createEffect(() => row0.name, v => { observed.push(`r0:${v}`); });
    createEffect(() => row1.name, v => { observed.push(`r1:${v}`); });
  });
  flush();
  observed.length = 0;

  list.update(1, { name: 'PHANTOM_REMOVE' });
  list.remove(1);
  list.update(2, { name: 'PHANTOM_REPLACE' });
  list.replace([]);
  flush();

  assert.deepEqual(observed, []);
  dispose();
});

test('SM-4 GlobalContextSync: unsynced consumer reverts to defaultValue when provider source throws on first flush', () => {
  const Ctx = createGlobalContext('default');
  const seen = [];
  const [shouldThrow, setShouldThrow] = createSignal(false);
  const [srcVal] = createSignal('optimistic');
  let disposeP;
  let disposeC;
  createRoot(d => {
    disposeP = d;
    useGlobalContext(Ctx, () => {
      if (shouldThrow()) throw new Error('provider boom');
      return srcVal();
    });
  });
  createRoot(d => {
    disposeC = d;
    const readCtx = useGlobalContext(Ctx);
    createEffect(() => readCtx(), v => { seen.push(v); });
  });
  // Before flush, consumer observed unsynced 'optimistic'. Now provider throws on flush:
  setShouldThrow(true);
  const origConsoleError = console.error;
  console.error = () => {};
  try {
    flush();
  } catch {
    // Solid scheduler may propagate or log the re-thrown provider error
  } finally {
    console.error = origConsoleError;
  }
  assert.equal(seen[seen.length - 1], 'default');
  disposeP();
  disposeC();
});

test('SM-5 ObserveBinding: re-entrant sync write() does not clobber previous with stale initial value', () => {
  const [sig, setSig] = createSignal(0);
  const writes = [];
  let dispose;
  createRoot(d => {
    dispose = d;
    observeBinding(sig, v => {
      writes.push(v);
      if (v === 0 && writes.length === 1) {
        runWithOwner(null, () => {
          setSig(1);
          flush();
        });
      }
    }, () => {}, true);
  });
  flush();
  setSig(0);
  flush();
  assert.deepEqual(writes, [0, 1, 0]);
  dispose();
});

test('SM-6 HostLifecycle: emitFirst, updateProps, hook, and onNativeProps no-op on disposed scope', async () => {
  await withGlobals(() => {
    let pageDef;
    globalThis.Page = def => { pageDef = def; };
    let shareRan = false;
    let showRan = false;
    let capturedRun;
    definePage(() => {
      capturedRun = captureHostScope();
      onShareAppMessage(() => { shareRan = true; return { title: 'disposed' }; });
      onCleanup(() => {
        const res = pageDef.onShareAppMessage.call(pageInst, {});
        assert.deepEqual(res, {});
        capturedRun(() => {
          onShow(() => { showRan = true; });
        });
      });
    }, { canShareToOthers: true });
    const pageInst = { setData() {} };
    pageDef.onLoad.call(pageInst, {});
    pageDef.onUnload.call(pageInst);
    assert.equal(shareRan, false);
    assert.equal(showRan, false);

    let compDef;
    globalThis.Component = def => { compDef = def; };
    let propListenerRan = false;
    let effectCount = 0;
    defineComponent({
      properties: { count: Number },
      setup(props) {
        createEffect(() => props.count, () => { effectCount++; });
        onNativeProps(() => { propListenerRan = true; });
        onCleanup(() => {
          compInst.properties.count = 99;
          compDef.observers.count.call(compInst);
        });
      },
    });
    const compInst = { properties: { count: 1 }, setData() {} };
    compDef.lifetimes.attached.call(compInst);
    flush();
    propListenerRan = false;
    const beforeDisposeEffects = effectCount;
    compDef.lifetimes.detached.call(compInst);
    flush();
    assert.equal(propListenerRan, false);
    assert.equal(effectCount, beforeDisposeEffects);
  });
});

test('SM-8B OutdirCommit: rejects symlinks & untracked empty dirs while allowing owned dir->file transitions', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'sm-tla-outdir-'));
  try {
    const root = path.join(tmp, 'proj');
    const outdir = path.join(root, 'dist');
    await mkdir(path.join(root, 'pages/home'), { recursive: true });
    await mkdir(path.join(root, 'assets'), { recursive: true });
    await writeFile(path.join(root, 'pages/home/index.tsx'), 'export default function Home() { return <view>hi</view>; }\n');
    await writeFile(path.join(root, 'assets/slot'), 'hello');
    const cfg = { root, outdir, pages: { 'pages/home/index': { entry: 'pages/home/index.tsx' } }, assets: ['assets'] };

    // 1. Initial clean build
    await buildApp(cfg);

    // 2. Replacing owned output file with symlink to external identical content must be rejected
    const extFile = path.join(tmp, 'external.txt');
    await writeFile(extFile, 'hello');
    await rm(path.join(outdir, 'assets/slot'));
    await symlink(extFile, path.join(outdir, 'assets/slot'));
    await assert.rejects(() => buildApp(cfg), /Output was modified outside the builder/);

    // 3. Untracked empty directory at target path must be rejected (and NOT deleted)
    await rm(outdir, { recursive: true, force: true });
    await mkdir(path.join(outdir, 'assets/slot'), { recursive: true });
    await assert.rejects(() => buildApp(cfg), /Output was modified outside the builder/);
    assert.equal((await stat(path.join(outdir, 'assets/slot'))).isDirectory(), true);

    // 4. Legitimate owned dir -> file transition must succeed cleanly
    await rm(outdir, { recursive: true, force: true });
    await rm(path.join(root, 'assets/slot'));
    await mkdir(path.join(root, 'assets/slot'), { recursive: true });
    await writeFile(path.join(root, 'assets/slot/inner.txt'), 'v1');
    await buildApp(cfg);
    // Now transition assets/slot from owned directory to regular file
    await rm(path.join(root, 'assets/slot'), { recursive: true, force: true });
    await writeFile(path.join(root, 'assets/slot'), 'v2');
    await buildApp(cfg);
    assert.equal(await readFile(path.join(outdir, 'assets/slot'), 'utf8'), 'v2');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('SM-8A WatchApp: mid-build edit to newly discovered extra input on build #1 triggers rebuild', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'sm-tla-watch-'));
  try {
    const root = path.join(tmp, 'proj');
    const outdir = path.join(root, 'dist');
    const extDir = path.join(tmp, 'shared');
    const extFile = path.join(extDir, 'msg.js');
    await mkdir(path.join(root, 'pages/home'), { recursive: true });
    await mkdir(extDir, { recursive: true });
    await writeFile(extFile, 'export const MSG = "v1";\n');
    await writeFile(
      path.join(root, 'pages/home/index.tsx'),
      `import { MSG } from ${JSON.stringify(extFile)};\nexport default function Home() { return <view>{MSG}</view>; }\n`,
    );

    let editedMidBuild = false;
    const builds = [];
    const midBuildPlugin = {
      name: 'mid-build-edit-once',
      async transformJs(code) {
        if (!editedMidBuild) {
          editedMidBuild = true;
          await new Promise(r => setTimeout(r, 15));
          await writeFile(extFile, 'export const MSG = "v2";\n');
        }
        return code;
      },
    };

    const watcher = await watchApp(
      {
        root,
        outdir,
        pages: { 'pages/home/index': { entry: 'pages/home/index.tsx' } },
        plugins: [midBuildPlugin],
      },
      {
        interval: 40,
        onBuild(built) { builds.push(built); },
        onError(err) { throw err; },
      },
    );

    try {
      const deadline = Date.now() + 5000;
      let pageJs = '';
      while (Date.now() < deadline) {
        pageJs = await readFile(path.join(outdir, 'pages/home/index.js'), 'utf8').catch(() => '');
        if (builds.length >= 2 && pageJs.includes('v2')) break;
        await new Promise(r => setTimeout(r, 40));
      }
      assert.ok(builds.length >= 2, `Expected follow-up rebuild, got ${builds.length} build(s)`);
      assert.ok(pageJs.includes('v2'), 'Output must reflect mid-build edit to newly discovered extra input');
    } finally {
      await watcher.close();
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('Pass-2 VirtualWindow: fractional itemHeight and dynamic slot growth stay reactive under outer owner', () => {
  const [scroll, setScroll] = createSignal(0);
  const [mult, setMult] = createSignal(1);
  const initial = Array.from({ length: 40 }, (_, i) => ({ id: i + 1, v: i }));
  let list;
  let win;
  let dispose;
  createRoot(d => {
    dispose = d;
    list = createList(initial, { key: 'id' });
    win = bindVirtualWindow(
      list.committedRows,
      list.takeChanges,
      scroll,
      { itemHeight: 0.5, viewport: 10, overscan: 2 },
      row => [row.id, row.v * mult()],
    );
  });
  flush();
  assert.equal(win.rows().length, 24);
  assert.deepEqual(win.rows()[20], [21, 20]);

  setMult(2);
  flush();
  assert.deepEqual(win.rows()[20], [21, 40]);

  setScroll(5);
  flush();
  setMult(3);
  flush();
  assert.deepEqual(win.rows()[20], [29, 84]);
  dispose();
});

test('Pass-2 Renderer: empty array [] stays sm_list instead of collapsing into sm_text', async () => {
  await withGlobals(() => {
    let pageDef;
    globalThis.Page = def => { pageDef = def; };
    const [items, setItems] = createSignal([{ id: 1, text: 'a' }]);
    const patches = [];
    mountPage(() => template('t_root', {}, {}, {
      c0: () => () => items().map(r => template('t_row', { v0: () => r.text }, {}, {})),
    }), { onError(e) { throw e; } });
    const host = { setData(p, cb) { patches.push(p); cb?.(); } };
    pageDef.onLoad.call(host, {});
    flush();
    assert.equal(patches[0].__sm.c0.t, 'sm_list');

    setItems([]);
    flush();
    const last = patches[patches.length - 1];
    assert.ok('__sm.c0.items' in last, `Expected __sm.c0.items patch, got ${JSON.stringify(Object.keys(last))}`);
    assert.deepEqual(last['__sm.c0.items'], []);
    assert.ok(!('__sm.c0' in last), 'Empty list must not tear down sm_list into sm_text');
    pageDef.onUnload.call(host);
  });
});

test('Pass-2 OutdirCommit: rejects malformed non-plain-object (array) build manifest', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'sm-tla-manifest-'));
  try {
    const root = path.join(tmp, 'proj');
    const outdir = path.join(root, 'dist');
    await mkdir(path.join(root, 'pages/home'), { recursive: true });
    await mkdir(outdir, { recursive: true });
    await writeFile(path.join(root, 'pages/home/index.tsx'), 'export default function Home() { return <view>hi</view>; }\n');
    await writeFile(path.join(outdir, '.solid-mini-build.json'), JSON.stringify({ files: [] }));
    await assert.rejects(
      () => buildApp({ root, outdir, pages: { 'pages/home/index': { entry: 'pages/home/index.tsx' } } }),
      /Invalid build manifest/,
    );
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('Full-Fuzz JSON: snapshot canonicalizes -0 to +0 even when prev holds -0', () => {
  assert.ok(Object.is(snapshot(-0), 0));
  assert.ok(Object.is(snapshot(0, undefined, -0), 0));
  assert.ok(Object.is(snapshot(-0, undefined, -0), 0));
  const nested = snapshot({ a: -0, b: [-0, { c: -0 }] }, undefined, { a: -0, b: [-0, { c: -0 }] });
  assert.ok(Object.is(nested.a, 0));
  assert.ok(Object.is(nested.b[0], 0));
  assert.ok(Object.is(nested.b[1].c, 0));
});

test('Full-Fuzz VirtualFor: external-signal row template reacts to createList update and updateAll', async () => {
  // 1. Direct bindVirtualWindow with external: true
  const [scroll] = createSignal(0);
  const [tag, setTag] = createSignal('T0');
  let list;
  let win;
  let dispose;
  createRoot(d => {
    dispose = d;
    list = createList([{ id: 1, name: 'a' }, { id: 2, name: 'b' }], { key: 'id' });
    win = bindVirtualWindow(
      list.committedRows,
      list.subscribeChanges(),
      scroll,
      { itemHeight: 20, viewport: 100, overscan: 1, external: true },
      row => [row.id, `${row.name}:${tag()}`],
    );
  });
  flush();
  assert.deepEqual(win.rows(), [[1, 'a:T0'], [2, 'b:T0']]);
  list.update(1, { name: 'a2' });
  flush();
  assert.deepEqual(win.rows(), [[1, 'a2:T0'], [2, 'b:T0']]);
  list.updateAll(r => ({ name: `${r.name}!` }));
  flush();
  assert.deepEqual(win.rows(), [[1, 'a2!:T0'], [2, 'b!:T0']]);
  setTag('T1');
  flush();
  assert.deepEqual(win.rows(), [[1, 'a2!:T1'], [2, 'b!:T1']]);
  dispose();

  // 2. Compiled <VirtualFor> TSX page with external signal + list.update + list.updateAll
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'sm-fuzz-vfor-ext-'));
  try {
    const entry = path.join(tmp, 'page.tsx');
    await writeFile(entry, `
import { createSignal } from 'solid-js';
import { createList, VirtualFor } from '@solid-mini/solid-mini';
export default function Page() {
  const [tag, setTag] = createSignal('T0');
  const list = createList([{ id: 1, name: 'a' }, { id: 2, name: 'b' }], { key: 'id' });
  (globalThis as any).__test = {
    setTag,
    upd: (id: number, name: string) => list.update(id, { name }),
    updAll: (s: string) => list.updateAll(r => ({ name: r.name + s })),
  };
  return (
    <VirtualFor each={list.rows()} itemHeight={20} height={100} overscan={1}>
      {row => <text>{\`\${row.id}:\${row.name}:\${tag()}\`}</text>}
    </VirtualFor>
  );
}
`);
    const built = await buildPage({ entry, outdir: path.join(tmp, 'out'), minify: true, development: false });
    const g = tsxGuest(built);
    g.flush();
    assert.ok(g.render().includes('1:a:T0') && g.render().includes('2:b:T0'));
    g.call('upd', 1, 'a2');
    g.flush();
    assert.ok(g.render().includes('1:a2:T0'), `Expected 1:a2:T0 after list.update, got: ${g.render()}`);
    g.call('updAll', '!');
    g.flush();
    assert.ok(g.render().includes('1:a2!:T0') && g.render().includes('2:b!:T0'), `Expected ! suffix after list.updateAll, got: ${g.render()}`);
    g.call('setTag', 'T1');
    g.flush();
    assert.ok(g.render().includes('1:a2!:T1') && g.render().includes('2:b!:T1'));
    g.unload();
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});



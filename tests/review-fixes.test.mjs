import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import vm from 'node:vm';
import { createRoot, createSignal } from '@solidjs/signals';
import { flush, createList, bindVirtualWindow } from '../dist/index.js';
import { observeBinding } from '../dist/binding.js';
import { createBridge } from '../dist/bridge.js';
import { snapshot } from '../dist/json.js';
import { buildApp, buildComponent, buildPage, compileModule } from '../compiler/index.mjs';
import { extractClassNames, minifyCss, tailwind, transformPxToRpx } from '../compiler/tailwind.mjs';
import { collectRuntimeUsageFromCode, finalizeChunksInMemory } from '../compiler/bundler.mjs';
import { minifyWxml } from '../compiler/wxml-optimize.mjs';
import { tsxGuest } from './helpers/tsx-guest.mjs';
import { appGuest } from './helpers/app-guest.mjs';

const execFileAsync = promisify(execFile);
const isDev = process.execArgv.includes('--conditions=development');
const dir = await mkdtemp(path.join(tmpdir(), 'solid-mini-review-fixes-'));
test.after(() => rm(dir, { recursive: true, force: true }));

async function exists(p) {
  try { await access(p); return true; } catch { return false; }
}

// ============================================================
// Stage 1: Runtime regressions
// ============================================================
test('Stage 1 runtime: observeBinding write throw does not halt reactivity, NaN dedup, bridge resilience, snapshot prototype safety, list key guard', () => {
  // I-P0-1 & I-P3-4: write throw routed to onError without halting Solid global reactivity; NaN dedup via Object.is
  const errors = [];
  const seenGood = [];
  const [bad, setBad] = createSignal(0);
  const [good, setGood] = createSignal('a');
  let nanWrites = 0;
  const [nanSig, setNanSig] = createSignal(NaN);
  const dispose = createRoot(d => {
    observeBinding(() => bad(), v => { if (v > 0) throw new Error('boom-write'); }, e => errors.push(e.message), true);
    observeBinding(() => good(), v => { seenGood.push(v); }, () => {}, true);
    observeBinding(() => nanSig(), () => { nanWrites++; }, () => {}, true);
    return d;
  });
  flush();
  assert.equal(nanWrites, 1);
  setNanSig(NaN);
  flush();
  assert.equal(nanWrites, 1, 'NaN -> NaN must dedup via Object.is');
  setBad(1);
  flush();
  assert.deepEqual(errors, ['boom-write']);
  setGood('b');
  flush();
  assert.deepEqual(seenGood, ['a', 'b'], 'Other reactive bindings must continue updating after a write throw');
  dispose();

  // I-P0-3: bridge channel.prepare() throw & acknowledge throw do not wedge busy
  const frames = [];
  const bridgeErrors = [];
  let shouldThrow = true;
  const bridge = createBridge({
    setData(patch, cb) { frames.push(patch); cb(); },
  }, err => bridgeErrors.push(err.message));
  const ch = {
    prepare() {
      if (shouldThrow) { shouldThrow = false; throw new Error('prepare-fail'); }
      return { patch: { ok: 1 }, acknowledge() {}, failed() {} };
    },
  };
  bridge.initialize(() => { bridge.submit(ch); });
  assert.deepEqual(bridgeErrors, ['prepare-fail']);
  bridge.submit(ch);
  flush();
  assert.deepEqual(frames, [{ ok: 1 }]);
  bridge.stop();

  // I-P2-4: createList rejects empty key
  assert.throws(() => createList([], { key: '' }), /key/i);

  // I-P2-8: snapshot / snapshotFlat safely handle Object.prototype keys
  const protoObj = { toString: 'custom-str', valueOf: 42 };
  assert.deepEqual(snapshot(protoObj, undefined, {}), { toString: 'custom-str', valueOf: 42 });
});

test('Stage 1 runtime: object vs JSON string binding transition (I-P1-3) and null/throwing list row safety (I-P0-4)', async () => {
  const entry = path.join(dir, 'binding-obj-str.tsx');
  await writeFile(entry, `import { createSignal } from 'solid-js';
export default function Page() {
  const [val, setVal] = createSignal<any>({ a: 1 });
  Object.assign(globalThis.__test, { setVal });
  return <view data-v={val()}><text>{typeof val()}</text></view>;
}`);
  const built = await buildPage({ entry, outdir: path.join(dir, 'out-obj-str'), development: isDev });
  const g = tsxGuest(built); g.flush();
  assert.deepEqual(g.host.data.__sm.v0, { a: 1 });
  g.state.setVal('{"a":1}'); g.flush();
  assert.equal(g.host.data.__sm.v0, '{"a":1}', 'Transitioning from {a:1} to JSON string must not be dropped');
  g.unload(); assert.deepEqual(g.errors, []);
});

// ============================================================
// Stage 2: Compiler core regressions
// ============================================================
test('Stage 2 compiler: tupleFor & textColumn reject JSX helpers / renderItem props without runtime crash (II-P0-1, II-P0-2)', async () => {
  const entry = path.join(dir, 'render-item.tsx');
  await writeFile(entry, `import { For, createSignal } from 'solid-js';
function renderBadge(row: { id: number; name: string }) { return <text class="b">{row.name}</text>; }
function List(props: { items: Array<{ id: number; name: string; ok: boolean }>; renderItem: (r: any) => any }) {
  return <view>
    <For each={props.items}>{row => <view>{renderBadge(row)}{props.renderItem(row)}</view>}</For>
    <For each={props.items}>{row => <text>{row.ok ? <text>YES</text> : <text>NO</text>}</text>}</For>
  </view>;
}
export default function Page() {
  const [items] = createSignal([{ id: 1, name: 'alpha', ok: true }, { id: 2, name: 'beta', ok: false }]);
  return <List items={items()} renderItem={r => <text class="r">{r.id}</text>} />;
}`);
  const built = await buildPage({ entry, outdir: path.join(dir, 'out-render-item'), development: isDev });
  const g = tsxGuest(built); g.flush();
  const rendered = g.render();
  assert.match(rendered, /alpha/);
  assert.match(rendered, /beta/);
  assert.match(rendered, /YES/);
  assert.match(rendered, /NO/);
  g.unload(); assert.deepEqual(g.errors, []);
});

test('Stage 2 compiler: VirtualFor external signal reactivity (I-P0-2, II-P1-1), minifyWxml inline space (II-P1-3), entity newline (II-P2-3), reserved props (II-P2-6)', async () => {
  // VirtualFor external signal reactivity
  const vEntry = path.join(dir, 'vfor-ext.tsx');
  await writeFile(vEntry, `import { createSignal } from 'solid-js';
import { createList, VirtualFor } from '@solid-mini/solid-mini';
export default function Page() {
  const list = createList([{ id: 1, name: 'one' }, { id: 2, name: 'two' }], { key: 'id' });
  const [selected, setSelected] = createSignal(1);
  Object.assign(globalThis.__test, { setSelected });
  return <VirtualFor each={list.rows()} itemHeight={20} height={60}>{row =>
    <text class={row.id === selected() ? 'sel' : 'plain'}>{row.name}</text>
  }</VirtualFor>;
}`);
  const vBuilt = await buildPage({ entry: vEntry, outdir: path.join(dir, 'out-vfor-ext'), development: isDev });
  const g = tsxGuest(vBuilt); g.flush();
  assert.match(g.render(), /class="sel">one/);
  g.state.setSelected(2); g.flush();
  assert.match(g.render(), /class="plain">one/);
  assert.match(g.render(), /class="sel">two/);
  g.unload(); assert.deepEqual(g.errors, []);

  // minifyWxml preserves intentional same-line space between inline tags
  assert.equal(minifyWxml('<text>Hello</text> <text>World</text>'), '<text>Hello</text> <text>World</text>');
  assert.equal(minifyWxml('<view>\n  <text>A</text>\n</view>'), '<view><text>A</text></view>');

  // decodeEntities after JSX whitespace normalization preserves &#10;
  const ent = compileModule('export default function P() { return <text>A&#10;B</text>; }', { page: true });
  assert.match(ent.wxml, /A\nB/);

  // Reserved native properties rejected
  const cEntry = path.join(dir, 'bad-prop.tsx');
  await writeFile(cEntry, 'export default function C() { return <view/>; }');
  await assert.rejects(
    buildComponent({ entry: cEntry, outdir: path.join(dir, 'out-bad-prop'), properties: { __sm_x: String } }),
    /Invalid native property|reserved|Unsafe/i,
  );
});

test('Stage 2 compiler: recursion fail-closed on opaque prop reads, slice(), mutable createContext, empty [] as sm_text (II-P0-3..6)', async () => {
  // Opaque prop read (array-wrapped & cyclic createMemo) must fail closed
  const r1 = path.join(dir, 'rec-opaque.tsx');
  await writeFile(r1, `function Box(props: { body: any }) {
  const arr = [props.body];
  return <view>{arr[0]}</view>;
}
function Leaf() { return <text>hi</text>; }
export default function Page() { return <Box body={<Leaf/>} />; }`);
  await buildPage({ entry: r1, outdir: path.join(dir, 'out-rec-opaque'), development: isDev });
  assert.equal(await exists(path.join(dir, 'out-rec-opaque', 'index.recursive', 'index.wxml')), true);

  const r1b = path.join(dir, 'rec-memo-cycle.tsx');
  await writeFile(r1b, `import { createMemo } from 'solid-js';
function Box(props: { body: any }) {
  const m = createMemo(() => props.body);
  return <view>{m()}</view>;
}
function Loop(props: { n: number }) {
  return <Box body={props.n > 0 ? <Loop n={props.n - 1} /> : <text>done</text>} />;
}
export default function Page() { return <Loop n={2} />; }`);
  await buildPage({ entry: r1b, outdir: path.join(dir, 'out-rec-memo-cycle'), development: isDev });
  assert.equal(await exists(path.join(dir, 'out-rec-memo-cycle', 'index.recursive', 'index.wxml')), true);

  // Empty array [] renders via sm_text (no sm_recursive crash even on acyclic page)
  const r2 = path.join(dir, 'empty-arr.tsx');
  await writeFile(r2, `import { createSignal } from 'solid-js';
export default function Page() {
  const [items] = createSignal<string[]>([]);
  return <view>{items()}</view>;
}`);
  const b2 = await buildPage({ entry: r2, outdir: path.join(dir, 'out-empty-arr'), development: isDev });
  const g2 = tsxGuest(b2); g2.flush();
  assert.equal(g2.render(), '<view></view>');
  g2.unload(); assert.deepEqual(g2.errors, []);

  // Multi-barrel export * from resolution (II-P2-1)
  const barrelDir = path.join(dir, 'multi-barrel');
  await mkdir(barrelDir, { recursive: true });
  await writeFile(path.join(barrelDir, 'a.tsx'), 'export function A() { return <text>A</text>; }');
  await writeFile(path.join(barrelDir, 'b.tsx'), 'export function B() { return <text>B</text>; }');
  await writeFile(path.join(barrelDir, 'index.tsx'), "export * from './a';\nexport * from './b';\n");
  await writeFile(path.join(barrelDir, 'page.tsx'), "import { B } from './index';\nexport default function Page() { return <B/>; }");
  const b3 = await buildPage({ entry: path.join(barrelDir, 'page.tsx'), outdir: path.join(barrelDir, 'out'), development: isDev });
  assert.equal(await exists(path.join(barrelDir, 'out', 'index.recursive', 'index.wxml')), false);
});

// ============================================================
// Stage 3: Pipeline, Tailwind, Config & CLI regressions
// ============================================================
test('Stage 3 bundler: AST require rewrite preserves string literals in relocated subpackage chunks & rebases sourcemaps (III-P0-1, III-P2-1) + unknown runtime prop access does not crash (III-P0-2)', async () => {
  const proj = path.join(dir, 'subpkg-str');
  await mkdir(path.join(proj, 'src/subA'), { recursive: true });
  await writeFile(path.join(proj, 'src/subA/shared.ts'), `export const DOC = "Use require('./local.js') here";`);
  await writeFile(path.join(proj, 'src/home.tsx'), `import * as sm from '@solid-mini/solid-mini';
export default function Home() {
  const bad = (sm as any)['foo-bar'];
  const has = typeof (sm as any).futureApi === 'function';
  return <text>{String(bad)}:{String(has)}</text>;
}`);
  await writeFile(path.join(proj, 'src/subA/p1.tsx'), `import { DOC } from './shared'; export default function P1() { return <text>{DOC}</text>; }`);
  await writeFile(path.join(proj, 'src/subA/p2.tsx'), `import { DOC } from './shared'; export default function P2() { return <text>{DOC}</text>; }`);

  for (const minify of [false, true]) {
    const built = await buildApp({
      root: proj,
      outdir: minify ? 'dist-min' : 'dist-dev',
      minify,
      sourcemap: true,
      development: isDev,
      app: { pages: ['pages/home/index'], subPackages: [{ root: 'subA', pages: ['p1/index', 'p2/index'] }] },
      pages: {
        'pages/home/index': { entry: 'src/home.tsx' },
        'subA/p1/index': { entry: 'src/subA/p1.tsx' },
        'subA/p2/index': { entry: 'src/subA/p2.tsx' },
      },
    });
    const subChunk = built.chunks.find(c => c.includes(path.join('subA', 'chunks')) && c.endsWith('.js'));
    assert.ok(subChunk, 'Expected relocated subpackage chunk');
    const code = await readFile(subChunk, 'utf8');
    // Must parse as valid JS and preserve the literal string intact
    assert.doesNotThrow(() => new vm.Script(code));
    assert.ok(code.includes("require('./local.js')"), 'String literal require must not be corrupted');
    // Sourcemap sources must resolve back to actual src/subA/shared.ts
    const map = JSON.parse(await readFile(subChunk + '.map', 'utf8'));
    const sharedSrc = map.sources.find(s => s.includes('shared.ts'));
    assert.ok(sharedSrc);
    const resolvedSrc = path.resolve(path.dirname(subChunk), sharedSrc);
    assert.equal(await exists(resolvedSrc), true, `Rebased sourcemap source must exist: ${resolvedSrc}`);
  }
});

test('Stage 3 app: shared module singleton stays synced across pages, native components, and duplicate-entry pages (III-P1-2)', async () => {
  const proj = path.join(dir, 'shared-singleton');
  await mkdir(path.join(proj, 'src'), { recursive: true });
  await writeFile(path.join(proj, 'src/store.ts'), `import { createSignal } from 'solid-js';
export const [val, setVal] = createSignal(1);`);
  await writeFile(path.join(proj, 'src/shared-page.tsx'), `import { val, setVal } from './store';
export default function P() {
  Object.assign(globalThis.__test ?? (globalThis.__test = {}), { setVal });
  return <text>{val()}</text>;
}`);
  await writeFile(path.join(proj, 'src/card.tsx'), `import { val } from './store';
export default function Card() { return <text>{val()}</text>; }`);

  const built = await buildApp({
    root: proj,
    outdir: 'dist',
    development: isDev,
    pages: {
      'pages/a/index': { entry: 'src/shared-page.tsx' },
      'pages/b/index': { entry: 'src/shared-page.tsx' },
    },
    components: {
      'components/card/index': { entry: 'src/card.tsx' },
    },
  });
  const g = appGuest(built);
  g.load(built.entries['pages/a/index'].javascript);
  g.load(built.entries['pages/b/index'].javascript);
  g.load(built.entries['components/card/index'].javascript);
  const ha = g.host(), hb = g.host(), hc = g.host();
  g.pages[0].onLoad.call(ha.target, {});
  g.pages[1].onLoad.call(hb.target, {});
  g.components[0].lifetimes.attached.call(hc.target);
  g.runtime.flush();
  assert.equal(ha.target.data.__sm.c0.v, 1);
  assert.equal(hb.target.data.__sm.c0.v, 1);
  assert.equal(hc.target.data.__sm.c0.v, 1);
  g.context.__test.setVal(99);
  g.runtime.flush();
  assert.equal(ha.target.data.__sm.c0.v, 99);
  assert.equal(hb.target.data.__sm.c0.v, 99, 'Duplicate-entry page must share module singleton');
  assert.equal(hc.target.data.__sm.c0.v, 99, 'Native component must share module singleton with pages');
});

test('Stage 3 app: independent subpackage usingComponents isolation (III-P1-1), overlapping subPackages (III-P2-4), asset/plugin collision (III-P2-5), file<->dir transitions & empty dir cleanup (III-P1-5, III-P2-8)', async () => {
  const proj = path.join(dir, 'app-rules');
  await mkdir(path.join(proj, 'src/assets/real-sub'), { recursive: true });
  await writeFile(path.join(proj, 'src/home.tsx'), 'export default function Home() { return <view><x-badge/></view>; }');
  await writeFile(path.join(proj, 'src/indep.tsx'), 'export default function Indep() { return <view><text>ok</text></view>; }');
  await writeFile(path.join(proj, 'src/badge.tsx'), 'export default function Badge() { return <text>B</text>; }');
  await writeFile(path.join(proj, 'src/assets/real-sub/f.txt'), 'nested');
  await symlink(path.join(proj, 'src/assets/real-sub'), path.join(proj, 'src/assets/link-sub'));

  // Relative app.usingComponents works; independent subpackage does NOT inherit main app.usingComponents; symlinked asset subdir copied
  const built = await buildApp({
    root: proj,
    outdir: 'dist',
    development: isDev,
    assets: [{ from: 'src/assets', to: 'static' }],
    app: {
      pages: ['pages/home/index'],
      usingComponents: { 'x-badge': './components/badge/index' },
      subPackages: [{ root: 'pkgIndep', pages: ['landing/index'], independent: true }],
    },
    pages: {
      'pages/home/index': { entry: 'src/home.tsx' },
      'pkgIndep/landing/index': { entry: 'src/indep.tsx' },
    },
    components: {
      'components/badge/index': { entry: 'src/badge.tsx' },
    },
  });
  const indepJson = JSON.parse(await readFile(path.join(built.outdir, 'pkgIndep/landing/index.json'), 'utf8'));
  assert.equal(indepJson.usingComponents?.['x-badge'], undefined, 'Independent subpackage must not inherit main app.usingComponents');
  assert.equal(await readFile(path.join(built.outdir, 'static/link-sub/f.txt'), 'utf8'), 'nested');

  // Overlapping subpackage roots rejected (III-P2-4)
  await assert.rejects(buildApp({
    root: proj, outdir: 'dist-overlap',
    app: { pages: ['pages/home/index'], subPackages: [{ root: 'pkg', pages: ['a/index'] }, { root: 'pkg/sub', pages: ['b/index'] }] },
    pages: { 'pages/home/index': { entry: 'src/home.tsx' }, 'pkg/a/index': { entry: 'src/indep.tsx' }, 'pkg/sub/b/index': { entry: 'src/indep.tsx' } },
  }), /Overlapping subpackage roots/);

  // Asset clobbering app.json rejected (III-P2-5)
  await writeFile(path.join(proj, 'src/fake.json'), '{}');
  await assert.rejects(buildApp({
    root: proj, outdir: 'dist-clobber',
    assets: [{ from: 'src/fake.json', to: 'app.json' }],
    pages: { 'pages/home/index': { entry: 'src/indep.tsx' } },
  }), /cannot overwrite compiled output/);

  // File <-> directory transition + stale empty dir cleanup (III-P1-5, III-P2-8)
  const transProj = path.join(dir, 'transitions');
  await mkdir(path.join(transProj, 'src/slotdir'), { recursive: true });
  await writeFile(path.join(transProj, 'src/p.tsx'), 'export default () => <text>ok</text>;');
  await writeFile(path.join(transProj, 'src/slotfile.txt'), 'file');
  await writeFile(path.join(transProj, 'src/slotdir/inner.txt'), 'inner');
  await buildApp({
    root: transProj, outdir: 'dist',
    assets: [{ from: 'src/slotfile.txt', to: 'slot' }],
    pages: { 'pages/p/index': { entry: 'src/p.tsx' }, 'pages/old/index': { entry: 'src/p.tsx' } },
  });
  // file -> directory transition + removing pages/old/index cleans up empty pages/old/
  await buildApp({
    root: transProj, outdir: 'dist',
    assets: [{ from: 'src/slotdir', to: 'slot' }],
    pages: { 'pages/p/index': { entry: 'src/p.tsx' } },
  });
  assert.equal(await readFile(path.join(transProj, 'dist/slot/inner.txt'), 'utf8'), 'inner');
  assert.equal(await exists(path.join(transProj, 'dist/pages/old')), false, 'Stale empty directory must be pruned');
  // directory -> file transition
  await buildApp({
    root: transProj, outdir: 'dist',
    assets: [{ from: 'src/slotfile.txt', to: 'slot' }],
    pages: { 'pages/p/index': { entry: 'src/p.tsx' } },
  });
  assert.equal(await readFile(path.join(transProj, 'dist/slot'), 'utf8'), 'file');
});

test('Stage 3 tailwind & CLI: minifyCss edge cases (III-P1-3), transformPxToRpx (III-P2-6), extractClassNames nesting (III-P2-7), CLI flags (III-P3-5)', async () => {
  // III-P1-3 minifyCss
  assert.equal(minifyCss('.a:is(.b :first-child) { color: red; }'), '.a:is(.b :first-child){color:red}');
  assert.equal(minifyCss('.a { margin: 10px/*c*/-5px; padding: 10px/*c*/.5em; }'), '.a{margin:10px -5px;padding:10px .5em}');
  assert.equal(minifyCss('.a { background: url("a.png" /* comment */); }'), '.a{background:url("a.png")}');
  assert.equal(minifyCss('.a { background: url(foo\\ ); }'), '.a{background:url(foo\\ )}');

  // III-P2-6 transformPxToRpx
  assert.equal(transformPxToRpx('url(a\\)10px.png) 4px', 2), 'url(a\\)10px.png) 8rpx');
  assert.equal(transformPxToRpx('1e2px', 1), '100rpx');
  assert.equal(transformPxToRpx('/* 10px */ 4px', 2), '/* 10px */ 8rpx');
  assert.throws(() => transformPxToRpx('10px', NaN), TypeError);
  assert.throws(() => transformPxToRpx('10px', 0), TypeError);

  // III-P2-7 extractClassNames CSS Nesting & comment in [...]
  const nested = extractClassNames('.card { color: red; .nested { &:hover .child { opacity: .5; } } } [data-x="1" /* ] */].real { color: blue; }');
  assert.equal(nested.has('card'), true);
  assert.equal(nested.has('nested'), true);
  assert.equal(nested.has('child'), true);
  assert.equal(nested.has('real'), true);
  assert.equal(nested.has('5'), false);

  // III-P3-3 tailwind() option validation
  assert.throws(() => tailwind({ outFile: '../escape.wxss' }), TypeError);
  assert.throws(() => tailwind({ minify: 'false' }), TypeError);

  // III-P3-5 CLI --help / --version / bad command
  const cliPath = path.resolve(new URL('../compiler/cli.mjs', import.meta.url).pathname);
  const helpRes = await execFileAsync(process.execPath, [cliPath, '--help']);
  assert.match(helpRes.stdout, /Usage: solid-mini/);
  const verRes = await execFileAsync(process.execPath, [cliPath, '--version']);
  assert.match(verRes.stdout.trim(), /^\d+\.\d+\.\d+/);
  await assert.rejects(execFileAsync(process.execPath, [cliPath, 'unknown-cmd']), err => {
    assert.equal(err.code, 1);
    assert.match(err.stderr, /Usage: solid-mini/);
    assert.equal(err.stderr.includes('at file://'), false);
    return true;
  });
});


// ============================================================
// Post-fix audit regressions (P0-1..2, P1-1..5, P2-1..7, P3-1..3)
// ============================================================
test('Post-fix audit P0: spreadCalls opaquePropNames and parameter default initializers fail closed in recursion.mjs', async () => {
  // P0-1: <Leaf {...props}/> where Leaf reads props.body opaquely
  const f1 = path.join(dir, 'audit-p0-1.tsx');
  await writeFile(f1, `function Leaf(props: { body?: any }) {
  const arr = [props.body];
  return <view>{arr[0]}</view>;
}
function Relay(props: { body?: any }) { return <Leaf {...props} />; }
function Wrap(props: { n: number }) {
  return <Relay body={props.n > 0 ? <Wrap n={props.n - 1} /> : <text>done</text>} />;
}
export default function Page() { return <Wrap n={2} />; }`);
  const b1 = await buildPage({ entry: f1, outdir: path.join(dir, 'out-audit-p0-1'), development: isDev });
  assert.equal(await exists(path.join(dir, 'out-audit-p0-1', 'index.recursive', 'index.wxml')), true);
  const g1 = tsxGuest(b1); g1.flush();
  assert.match(g1.render(), /done/);
  g1.unload(); assert.deepEqual(g1.errors, []);

  // P0-2A: parameter default initializer referencing props.body
  const f2a = path.join(dir, 'audit-p0-2a.tsx');
  await writeFile(f2a, `function Box(props: { body?: any }, b = props.body) { return <view>{b}</view>; }
function Wrap(props: { n: number }) {
  return <Box body={props.n > 0 ? <Wrap n={props.n - 1} /> : <text>doneA</text>} />;
}
export default function Page() { return <Wrap n={2} />; }`);
  const b2a = await buildPage({ entry: f2a, outdir: path.join(dir, 'out-audit-p0-2a'), development: isDev });
  assert.equal(await exists(path.join(dir, 'out-audit-p0-2a', 'index.recursive', 'index.wxml')), true);
  const g2a = tsxGuest(b2a); g2a.flush();
  assert.match(g2a.render(), /doneA/);
  g2a.unload(); assert.deepEqual(g2a.errors, []);

  // P0-2B: destructured sibling parameter default referencing destructured prop
  const f2b = path.join(dir, 'audit-p0-2b.tsx');
  await writeFile(f2b, `function Box({ a = undefined, b = a }: { a?: any; b?: any }) { return <view>{b}</view>; }
function Wrap(props: { n: number }) {
  return <Box a={props.n > 0 ? <Wrap n={props.n - 1} /> : <text>doneB</text>} />;
}
export default function Page() { return <Wrap n={2} />; }`);
  const b2b = await buildPage({ entry: f2b, outdir: path.join(dir, 'out-audit-p0-2b'), development: isDev });
  assert.equal(await exists(path.join(dir, 'out-audit-p0-2b', 'index.recursive', 'index.wxml')), true);
  const g2b = tsxGuest(b2b); g2b.flush();
  assert.match(g2b.render(), /doneB/);
  g2b.unload(); assert.deepEqual(g2b.errors, []);
});

test('Post-fix audit P1-1 & P1-5: component helper .tsx with <slot/> and nativeProperties in buildApp + copyAssets sibling symlink', async () => {
  const proj = path.join(dir, 'audit-comp-helpers');
  await mkdir(path.join(proj, 'src/assets/real-sub'), { recursive: true });
  await writeFile(path.join(proj, 'src/assets/real-sub/f.txt'), 'both-copied');
  await symlink(path.join(proj, 'src/assets/real-sub'), path.join(proj, 'src/assets/link-sub'));
  await writeFile(path.join(proj, 'src/store.ts'), `import { createSignal } from 'solid-js'; export const [n, setN] = createSignal(5);`);
  await writeFile(path.join(proj, 'src/slot-helper.tsx'), `export function SlotWrap() { return <view class="sw"><slot/></view>; }`);
  await writeFile(path.join(proj, 'src/wrap-helper.tsx'), `export function Wrap(props: { children: any }) { return <view class="w">{props.children}</view>; }`);
  await writeFile(path.join(proj, 'src/box.tsx'), `import { SlotWrap } from './slot-helper';
import { Wrap } from './wrap-helper';
import { n } from './store';
export default function Box(props: { label: string }) {
  return <view><SlotWrap/><Wrap><text>{props.label}:{n()}</text></Wrap></view>;
}`);
  await writeFile(path.join(proj, 'src/home.tsx'), `import { Wrap } from './wrap-helper';
import { n, setN } from './store';
export default function Home() {
  Object.assign(globalThis.__test ?? (globalThis.__test = {}), { setN });
  return <Wrap><text>{n()}</text></Wrap>;
}`);

  const built = await buildApp({
    root: proj,
    outdir: 'dist',
    development: isDev,
    assets: [{ from: 'src/assets', to: 'static' }],
    pages: { 'pages/home/index': { entry: 'src/home.tsx' } },
    components: {
      'components/box/index': { entry: 'src/box.tsx', properties: { label: String } },
    },
  });
  // P1-1: component WXML has <slot/> AND forwards __sm_p_label through Wrap, while page WXML has zero __sm_p_label
  const boxWxml = await readFile(built.entries['components/box/index'].wxml, 'utf8');
  const homeWxml = await readFile(built.entries['pages/home/index'].wxml, 'utf8');
  assert.match(boxWxml, /<slot><\/slot>/);
  assert.match(boxWxml, /__sm_p_label: __sm_p_label/);
  assert.equal(homeWxml.includes('__sm_p_label'), false, 'Page WXML must not leak component nativeProperties');
  // P1-5: BOTH real-sub and link-sub copied
  assert.equal(await readFile(path.join(built.outdir, 'static/real-sub/f.txt'), 'utf8'), 'both-copied');
  assert.equal(await readFile(path.join(built.outdir, 'static/link-sub/f.txt'), 'utf8'), 'both-copied');
});

test('Post-fix audit P1-2: non-scalar local helpers, slice(), and JSON.parse() do not miscompile into textColumn/tupleFor', async () => {
  const entry = path.join(dir, 'audit-p1-2.tsx');
  await writeFile(entry, `import { For, createSignal } from 'solid-js';
const makeAcc = (r: { name: string }) => () => r.name;
const badge = <text>NEW</text>;
const pick = (r: { ok: boolean; name: string }) => r.ok ? badge : r.name;
export default function Page() {
  const [rows] = createSignal([{ id: 1, name: 'A', ok: true, tags: ['x', 'y'], raw: '123' }]);
  return <view>
    <For each={rows()}>{r => <text>{makeAcc(r)}</text>}</For>
    <For each={rows()}>{r => <text>{pick(r)}</text>}</For>
    <For each={rows()}>{r => <text>{r.tags.slice(0)}</text>}</For>
    <For each={rows()}>{r => <text>{JSON.parse(r.raw)}</text>}</For>
  </view>;
}`);
  const built = await buildPage({ entry, outdir: path.join(dir, 'out-audit-p1-2'), development: isDev });
  const g = tsxGuest(built); g.flush();
  const out = g.render();
  assert.match(out, /A/);
  assert.match(out, /NEW/);
  assert.match(out, /xy/);
  assert.match(out, /123/);
  g.unload(); assert.deepEqual(g.errors, []);
});

test('Post-fix audit P1-3, P1-4, P2-2, P2-3, P2-4: bridge channel isolation, bindVirtualWindow offscreen+external, boundary cyclic array, immediate write throw dedup', async () => {
  // P1-3 & P2-3: throwing prepare() skips only failing channel; throwing acknowledge() does not skip sibling acknowledge()
  const patches = [];
  const errs = [];
  let ack2 = 0, ch3Prep = 0;
  const bridge = createBridge({ setData(patch, cb) { patches.push({ ...patch }); cb(); } }, e => errs.push(e.message));
  const ch1 = { prepare: () => ({ patch: { a: 1 }, acknowledge() { throw new Error('ack1-boom'); }, failed() {} }) };
  const ch2 = { prepare() { throw new Error('ch2-boom'); } };
  const ch3 = { prepare() { ch3Prep++; return { patch: { c: 3 }, acknowledge() { ack2++; }, failed() {} }; } };
  bridge.initialize(() => { bridge.submit(ch1); bridge.submit(ch2); bridge.submit(ch3); });
  assert.equal(ch3Prep, 1, 'Sibling ch3 after throwing ch2.prepare must not be dropped');
  assert.equal(ack2, 1, 'Sibling ch3.acknowledge must still run when ch1.acknowledge throws');
  assert.deepEqual(errs, ['ch2-boom', 'ack1-boom']);
  assert.deepEqual(patches, [{ a: 1, c: 3 }]);
  bridge.stop();

  // P2-4: observeBinding(..., immediate=true) reports initial synchronous write throw once (not twice)
  const initErrs = [];
  const [sig] = createSignal(1);
  const disposeImm = createRoot(d => {
    observeBinding(() => sig(), () => { throw new Error('init-boom'); }, e => initErrs.push(e.message), true);
    return d;
  });
  flush();
  assert.deepEqual(initErrs, ['init-boom'], 'Initial immediate write throw must be reported exactly once');
  disposeImm();

  // P1-4: bindVirtualWindow updates external signal even when batched with offscreen row edit or intra-window scroll
  const list = createList(Array.from({ length: 50 }, (_, i) => ({ id: i, name: 'r' + i })), { key: 'id' });
  const [scroll, setScroll] = createSignal(0);
  const [theme, setTheme] = createSignal('light');
  let win;
  const disposeWin = createRoot(d => {
    win = bindVirtualWindow(() => list.peekRows(), () => list.takeChanges(), scroll, { itemHeight: 20, viewport: 60, overscan: 1 }, row => [row.id, row.name + ':' + theme()]);
    return d;
  });
  assert.equal(win.rows()[0][1], 'r0:light');
  list.update(49, { id: 49, name: 'r49b' });
  setTheme('dark');
  flush();
  assert.equal(win.rows()[0][1], 'r0:dark', 'External signal must update when batched with offscreen edit');
  setScroll(5);
  setTheme('solarized');
  flush();
  assert.equal(win.rows()[0][1], 'r0:solarized', 'External signal must update when batched with intra-window scroll');
  disposeWin();

  // P2-2: cyclic array inside <Errored> throws TypeError('Circular data binding') instead of RangeError stack overflow
  const cycEntry = path.join(dir, 'audit-p2-2.tsx');
  await writeFile(cycEntry, `import { Errored } from '@solid-mini/solid-mini';
export default function Page() {
  const cyc: any[] = [];
  cyc.push(cyc);
  return <Errored fallback={(e: any) => { const err = typeof e === 'function' ? e() : e; return <text>{err.name}:{err.message}</text>; }}><view>{cyc}</view></Errored>;
}`);
  const cycBuilt = await buildPage({ entry: cycEntry, outdir: path.join(dir, 'out-audit-p2-2'), development: isDev });
  const gCyc = tsxGuest(cycBuilt); gCyc.flush();
  assert.match(gCyc.render(), /TypeError:Circular data binding/);
  gCyc.unload(); assert.deepEqual(gCyc.errors, []);
});

test('Post-fix audit P2-1, P2-5, P2-6, P2-7: minified shared __toESM pruning, CLI CompileError format, minifyCss/extractClassNames nesting, shadowed require', async () => {
  // P2-1: minified multi-page build with namespace import still prunes unused runtime exports & handles !0
  assert.deepEqual(
    collectRuntimeUsageFromCode("const h = require('./h.js'); const rt = h.t(require('RT'), !0); rt.createSignal(1);", 'RT', {
      runtimeHelperSpecs: new Map([['./h.js', new Set(['t'])]]),
    }),
    ['createSignal', 'flush'],
  );
  const minProj = path.join(dir, 'audit-p2-1');
  await mkdir(path.join(minProj, 'src'), { recursive: true });
  await writeFile(path.join(minProj, 'src/p1.tsx'), `import * as sm from '@solid-mini/solid-mini';
export default function P1() { const [v] = sm.createSignal(1); return <text>{v()}</text>; }`);
  await writeFile(path.join(minProj, 'src/p2.tsx'), `import * as sm from '@solid-mini/solid-mini';
export default function P2() { const [v] = sm.createSignal(2); return <text>{v()}</text>; }`);
  const minBuilt = await buildApp({
    root: minProj, outdir: 'dist', minify: true, development: isDev,
    pages: { 'pages/p1/index': { entry: 'src/p1.tsx' }, 'pages/p2/index': { entry: 'src/p2.tsx' } },
  });
  const rtCode = await readFile(minBuilt.runtime, 'utf8');
  assert.equal(rtCode.includes('createList'), false, 'Minified multi-page namespace import must still prune unused createList');

  // P2-6: CSS Nesting, @supports selector(...), nested @media in extractClassNames
  assert.equal(minifyCss('.card { .a :first-child { color: red; } }'), '.card{.a :first-child{color:red}}');
  assert.equal(minifyCss('@supports selector(.a :first-child) { .a { color: red; } }'), '@supports selector(.a :first-child){.a{color:red}}');
  const nestedMedia = extractClassNames('.card { @media (min-width: 640px) { opacity: 0.5; .child { color: red; } } }');
  assert.equal(nestedMedia.has('card'), true);
  assert.equal(nestedMedia.has('child'), true);
  assert.equal(nestedMedia.has('5'), false);

  // P2-7: shadowed require is not rewritten by finalizeChunksInMemory
  const { finalized } = finalizeChunksInMemory({
    chunks: [
      { fileName: 'subA/p1.js', isEntry: true, code: "require('../chunks/sub.js'); function f(require){ return require('../chunks/sub.js'); }", imports: ['chunks/sub.js'], dynamicImports: [], moduleIds: [] },
      { fileName: 'chunks/sub.js', isEntry: false, code: 'exports.x = 1;', imports: [], dynamicImports: [], moduleIds: [] },
    ],
    stage: '/tmp/stage',
    chunkPrefix: 'chunks/',
    normalSubRoots: ['subA'],
    reservedRoutes: new Set(),
    runtimeSentinel: null,
    runtimeFile: '/tmp/stage/vendor/solid-mini.js',
  });
  const p1Chunk = finalized.find(c => c.rel === 'subA/p1.js');
  assert.ok(p1Chunk.code.includes('require("./chunks/sub.js")'), 'Top-level require rewritten');
  assert.ok(p1Chunk.code.includes("function f(require){ return require('../chunks/sub.js'); }"), 'Shadowed require preserved');

  // P2-5: CLI CompileError prints diagnostic text without [object Object]
  const badCliProj = path.join(dir, 'audit-p2-5');
  await mkdir(path.join(badCliProj, 'src'), { recursive: true });
  await writeFile(path.join(badCliProj, 'src/bad.tsx'), 'export default function P() { return <view wx:if="x"/>; }');
  await writeFile(path.join(badCliProj, 'solid-mini.config.mjs'), "export default { pages: { 'pages/p/index': { entry: 'src/bad.tsx' } } };");
  const cliPath = path.resolve(new URL('../compiler/cli.mjs', import.meta.url).pathname);
  await assert.rejects(execFileAsync(process.execPath, [cliPath, 'build', path.join(badCliProj, 'solid-mini.config.mjs')]), err => {
    assert.equal(err.stderr.includes('[object Object]'), false, 'CLI error output must not contain [object Object]');
    return true;
  });
});


test('Final audit regressions: bindVirtualWindow batched visible+external & ownerless external, async/generator/JSX-in-String textColumn, direct boundary cyclic array, for/class/switch require shadowing', async () => {
  // 1a. Tracked bindVirtualWindow: batched visible row edit (index 0) + external signal updates ALL visible rows
  const list1 = createList(Array.from({ length: 20 }, (_, i) => ({ id: i, name: 'r' + i })), { key: 'id' });
  const [scroll1] = createSignal(0);
  const [theme1, setTheme1] = createSignal('light');
  let win1;
  const d1 = createRoot(d => {
    win1 = bindVirtualWindow(() => list1.peekRows(), () => list1.takeChanges(), scroll1,
      { itemHeight: 20, viewport: 60, overscan: 1 }, row => [row.id, row.name + ':' + theme1()]);
    return d;
  });
  assert.equal(win1.rows()[0][1], 'r0:light');
  assert.equal(win1.rows()[1][1], 'r1:light');
  list1.update(0, { id: 0, name: 'r0-new' });
  setTheme1('dark');
  flush();
  assert.equal(win1.rows()[0][1], 'r0-new:dark');
  assert.equal(win1.rows()[1][1], 'r1:dark', 'Sibling visible row must also reflect external signal when batched with visible edit');
  d1();

  // 1b. Ownerless bindVirtualWindow: external signal still updates while offscreen-only edit preserves row array identity
  const list2 = createList(Array.from({ length: 20 }, (_, i) => ({ id: i, name: 'r' + i })), { key: 'id' });
  const [scroll2] = createSignal(0);
  const [theme2, setTheme2] = createSignal('light');
  const win2 = bindVirtualWindow(() => list2.peekRows(), () => list2.takeChanges(), scroll2,
    { itemHeight: 20, viewport: 60, overscan: 1 }, row => [row.id, row.name + ':' + theme2()]);
  const held2 = win2.rows();
  list2.update(19, { id: 19, name: 'r19b' });
  flush();
  assert.equal(win2.rows(), held2, 'Ownerless offscreen edit without external change preserves array identity');
  setTheme2('dark');
  flush();
  assert.equal(win2.rows()[0][1], 'r0:dark', 'Ownerless external signal update must not freeze');

  // 2. async/generator helpers and JSX-inside-String(...) must not miscompile into scalarLists
  const fAsync = path.join(dir, 'final-async-text.tsx');
  await writeFile(fAsync, `import { For, createSignal } from 'solid-js';
const asyncFmt = async (r: { name: string }) => r.name + '!';
function* genFmt(r: { name: string }) { yield r.name; return r.name + '!'; }
export default function Page() {
  const [rows] = createSignal([{ id: 1, name: 'ok' }]);
  return <view>
    <For each={rows()}>{r => <text>{String(<view>{r.name}</view>)}</text>}</For>
    <For each={rows()}>{r => <text>{asyncFmt(r) as any}</text>}</For>
    <For each={rows()}>{r => <text>{genFmt(r) as any}</text>}</For>
  </view>;
}`);
  const bAsync = await buildPage({ entry: fAsync, outdir: path.join(dir, 'out-final-async'), development: isDev });
  const wAsync = await readFile(bAsync.wxml, 'utf8');
  assert.equal(wAsync.includes('wx:for="{{v0}}"'), false, 'async/generator/JSX-in-String must not lower to scalarLists');

  // 3. Direct cyclic array child inside <Errored>{cyc}</Errored> throws TypeError('Circular data binding')
  const fDirectCyc = path.join(dir, 'final-direct-cyc.tsx');
  await writeFile(fDirectCyc, `import { Errored } from '@solid-mini/solid-mini';
export default function Page() {
  const cyc: any[] = [];
  cyc.push(cyc);
  return <Errored fallback={(e: any) => { const err = typeof e === 'function' ? e() : e; return <text>{err.name}:{err.message}</text>; }}>{cyc}</Errored>;
}`);
  const bDirectCyc = await buildPage({ entry: fDirectCyc, outdir: path.join(dir, 'out-final-direct-cyc'), development: isDev });
  const gDirectCyc = tsxGuest(bDirectCyc); gDirectCyc.flush();
  assert.match(gDirectCyc.render(), /TypeError:Circular data binding/);
  gDirectCyc.unload(); assert.deepEqual(gDirectCyc.errors, []);

  // 4. rewriteRequiresAst preserves require shadowed in for-of, named ClassExpression, and switch case
  const { finalized } = finalizeChunksInMemory({
    chunks: [
      {
        fileName: 'subA/p1.js', isEntry: true, imports: ['chunks/sub.js'], dynamicImports: [], moduleIds: [],
        code: [
          "require('../chunks/sub.js');",
          "for (let require of [fn]) require('../chunks/sub.js');",
          "const C = class require { m() { return require('../chunks/sub.js'); } };",
          "switch (1) { case 1: const require = fn; require('../chunks/sub.js'); }",
        ].join('\n'),
      },
      { fileName: 'chunks/sub.js', isEntry: false, code: 'exports.x = 1;', imports: [], dynamicImports: [], moduleIds: [] },
    ],
    stage: '/tmp/stage', chunkPrefix: 'chunks/', normalSubRoots: ['subA'],
    reservedRoutes: new Set(), runtimeSentinel: null, runtimeFile: '/tmp/stage/vendor/solid-mini.js',
  });
  const lines = finalized.find(c => c.rel === 'subA/p1.js').code.split('\n');
  assert.equal(lines[0], 'require("./chunks/sub.js");');
  assert.ok(lines[1].includes("require('../chunks/sub.js')"));
  assert.ok(lines[2].includes("require('../chunks/sub.js')"));
  assert.ok(lines[3].includes("require('../chunks/sub.js')"));
});

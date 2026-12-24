import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildComponent, buildPage } from '../compiler/index.mjs';
import { appGuest } from './helpers/app-guest.mjs';
import { tsxGuest } from './helpers/tsx-guest.mjs';

const development = process.execArgv.includes('--conditions=development');
const temporary = await mkdtemp(path.join(tmpdir(), 'solid-mini-solid2-surface-'));
const output = await buildPage({ entry: fileURLToPath(new URL('./fixtures/tsx/solid2-surface.tsx', import.meta.url)),
  outdir: temporary, development });
test.after(() => rm(temporary, { recursive: true, force: true }));
const settle = async g => { await new Promise(resolve => setImmediate(resolve)); g.flush(); };
const plain = value => JSON.parse(JSON.stringify(value));
// The keyed list binding inside the element with this id.
function rowsOf(g, id) {
  const find = value => {
    if (!value || typeof value !== 'object') return;
    const slot = typeof value.t === 'string'
      && g.template(value.t)?.match(new RegExp(`id="${id}"><block wx:for="\\{\\{(v\\d+)\\}\\}"`))?.[1];
    if (slot) return value[slot];
    for (const item of Object.values(value)) { const found = find(item); if (found !== undefined) return found; }
  };
  return find(g.host.data.__sm);
}

// Native components: fixed roots, lowered state and lazy properties under Solid 2 primitives.
const cardEntry = path.join(temporary, 'card.tsx'), plainEntry = path.join(temporary, 'plain.tsx');
await writeFile(cardEntry, `import { action, createEffect, createMemo, createOptimistic, createSignal, Loading, onCleanup, Show } from 'solid-js';
import { onAttached, onDetached, useInstance } from '@solid-mini/solid-mini';
export default function Card(props: { info: any; label: string }) {
  const host = useInstance() as any;
  const log: string[] = host.log = [];
  const [selected, setSelected] = createSignal(false);
  const [shown, setShown] = createOptimistic(() => selected());
  const doubled = createMemo(() => props.info.count * 2);
  createEffect(() => props.label, value => { log.push('label:' + value); });
  let resolve = (_value: string) => {};
  const remote = createMemo(() => new Promise<string>(done => { resolve = done; }));
  const save = action(function* () {
    setShown(true);
    yield new Promise<void>(done => { host.finish = done; });
    setSelected(true);
  });
  onAttached(() => { log.push('attached'); }); onDetached(() => { log.push('detached'); }); onCleanup(() => { log.push('cleanup'); });
  Object.assign(host, { setSelected, save, resolve: (value: string) => resolve(value), readCount: () => props.info.count });
  return <view class={selected() ? 'on' : 'off'} onTap={() => setSelected(value => !value)}>
    <text>{props.info.title}</text>
    <text id="doubled">{doubled()}</text>
    <Show when={shown()}><text id="shown">shown</text></Show>
    <Loading fallback={<text id="pending">pending</text>}><text id="remote">{remote()}</text></Loading>
  </view>;
}`);
await writeFile(plainEntry, `import { createEffect, createRoot, createSignal } from 'solid-js';
import { useInstance } from '@solid-mini/solid-mini';
export default function Plain(props: { info: any }) {
  const host = useInstance() as any;
  const [selected, setSelected] = createSignal(false);
  host.setSelected = setSelected;
  host.read = () => props.info.count;
  host.watch = () => { host.seen = []; createRoot(() => createEffect(() => props.info.count, value => { host.seen.push(value); })); };
  return <view class={selected() ? 'on' : 'off'}>{props.info.title}</view>;
}`);
const card = await buildComponent({ entry: cardEntry, outdir: path.join(temporary, 'card'),
  properties: { info: Object, label: String }, development });
const plainComponent = await buildComponent({ entry: plainEntry, outdir: path.join(temporary, 'plain'),
  properties: { info: Object }, development });
for (const name of ['card', 'plain']) await writeFile(path.join(temporary, name, 'app.js'), 'App({});');
for (const built of [card, plainComponent]) built.source = await readFile(built.wxml, 'utf8');
function nativeGuest(built, properties) {
  const g = appGuest({ outdir: path.dirname(built.javascript), runtime: built.runtime }); g.load(built.javascript);
  const definition = g.components[0], host = g.host(properties);
  definition.lifetimes.attached.call(host.target); g.runtime.flush();
  const set = next => {
    Object.assign(host.target.properties, g.host(next).target.properties);
    Object.values(definition.observers)[0].call(host.target); g.runtime.flush();
  };
  // Text slots and the ids of every rendered template.
  const templates = new Map([...built.source.matchAll(/<template name="([^"]+)">([\s\S]*?)<\/template>/g)].map(([, name, body]) => [name, body]));
  const rootMarkup = built.source.replace(/<template\b[^>]*>[\s\S]*?<\/template>/g, '');
  const readData = pathName => pathName.split('.').reduce((value, key) => value?.[key], host.target.data);
  // Static Show is native wx:if. Include its ids only while that condition is true.
  const visibleIds = markup => {
    const ids = [];
    const token = /<block wx:if="\{\{([^}]+)\}\}">|<block wx:else>|<\/block>|\sid="([^"]+)"/g;
    const stack = [true];
    const branches = [];
    let match;
    while ((match = token.exec(markup))) {
      if (match[0].startsWith('<block wx:if')) {
        const parent = stack[stack.length - 1];
        const on = parent && !!readData(match[1].trim());
        branches.push({ parent, on });
        stack.push(on);
      } else if (match[0].startsWith('<block wx:else')) {
        const branch = branches.pop();
        stack.push(!!branch && branch.parent && !branch.on);
      } else if (match[0] === '</block>') stack.pop();
      else if (match[2] && stack[stack.length - 1]) ids.push('#' + match[2]);
    }
    return ids;
  };
  const texts = () => { const found = visibleIds(rootMarkup); (function walk(value) {
    if (!value || typeof value !== 'object') return;
    if (value.t === 'sm_text') found.push(String(value.v));
    else if (templates.has(value.t)) found.push(...[...templates.get(value.t).matchAll(/id="([^"]+)"/g)].map(match => '#' + match[1]));
    Object.values(value).forEach(walk);
  })(host.target.data.__sm); return found; };
  return { ...g, ...host, definition, set, texts, detach: () => definition.lifetimes.detached.call(host.target) };
}


test('owners, effects, reactions and untrack from the shared engine drive a page', () => {
  const g = tsxGuest(output); g.flush();
  const log = g.state.log;
  assert.equal(g.state.observerOutside, true);
  assert.deepEqual(plain(log).sort(), ['effect:1', 'render:1', 'tracked:1']);
  g.call('setCount', 2); g.flush();
  assert.equal(g.text('count'), '2'); assert.equal(g.text('frozen'), '1', 'untrack does not subscribe');
  assert.deepEqual(plain(log).slice(3).sort(), ['effect:2', 'reaction', 'render:2', 'tracked:2']);
  g.call('setCount', 3); g.flush();
  assert.equal(log.filter(entry => entry === 'reaction').length, 1, 'A reaction fires once per tracking');
  g.call('rearm'); g.call('setCount', 4); g.flush();
  assert.equal(log.filter(entry => entry === 'reaction').length, 2);
  assert.equal(g.call('sameOwner'), true);
  assert.equal(g.call('disposeRoot'), true); assert(log.includes('root-cleanup'));
  assert.equal(g.call('disposeOwner'), true); assert(log.includes('owner-cleanup'));
  assert.deepEqual(plain(g.call('flat')), ['x', 'y', 'z']);
  g.unload(); assert.deepEqual(g.errors, []);
  const length = log.length; g.call('setCount', 5); g.flush();
  assert.equal(log.length, length, 'Unload disposes every effect');
});

test('mapArray, store drafts, reconcile, snapshot and projections feed keyed native rows', () => {
  const g = tsxGuest(output); g.flush();
  assert.equal(g.text('mapped'), 'A,B');
  g.call('setItems', ['b', 'c']); g.flush(); assert.equal(g.text('mapped'), 'B,C');
  assert.deepEqual(rowsOf(g, 'store'), [{ id: 1, n: 1 }, { id: 2, n: 2 }]);
  assert.deepEqual(rowsOf(g, 'projection'), [{ id: 1, n: 2 }, { id: 2, n: 4 }]);
  const before = g.patches.length;
  g.call('draft', 2, 5); g.flush();
  assert.deepEqual(Object.keys(g.patches.at(-1)).sort(), ['__sm.v0[1]', '__sm.v1[1]'], 'Only row 2 of each list is sent');
  assert.equal(g.patches.length, before + 1);
  assert.deepEqual(rowsOf(g, 'store'), [{ id: 1, n: 1 }, { id: 2, n: 5 }]);
  assert.deepEqual(rowsOf(g, 'projection'), [{ id: 1, n: 2 }, { id: 2, n: 10 }]);
  g.call('push', { id: 3, n: 3 }); g.flush();
  assert.deepEqual(rowsOf(g, 'store').map(row => row.id), [1, 2, 3]);
  g.call('reconcile', [{ id: 3, n: 30 }, { id: 1, n: 1 }]); g.flush();
  assert.deepEqual(rowsOf(g, 'store'), [{ id: 3, n: 30 }, { id: 1, n: 1 }]);
  assert.deepEqual(rowsOf(g, 'projection'), [{ id: 3, n: 60 }, { id: 1, n: 2 }]);
  const [wrappable, equal, json] = plain(g.call('plain'));
  assert.equal(wrappable, true); assert.equal(equal, true);
  assert.deepEqual(JSON.parse(json), { rows: [{ id: 3, n: 30 }, { id: 1, n: 1 }] });
  g.unload(); assert.deepEqual(g.errors, []);
});

test('keyed native rows suspend under Loading and reach Errored, then recover', async () => {
  const g = tsxGuest(output); g.flush();
  assert.equal(g.text('rows-pending'), 'pending'); assert.equal(rowsOf(g, 'remote'), undefined);
  g.call('resolveRows', [{ id: 1, n: 1 }]); await settle(g);
  assert.equal(g.text('rows-pending'), undefined); assert.deepEqual(rowsOf(g, 'remote'), [{ id: 1, n: 1 }]);
  g.call('setVersion', 1); g.flush();
  assert.deepEqual(rowsOf(g, 'remote'), [{ id: 1, n: 1 }], 'A later request keeps the shown rows');
  g.call('resolveRows', [{ id: 1, n: 1 }, { id: 2, n: 2 }]); await settle(g);
  assert.deepEqual(rowsOf(g, 'remote'), [{ id: 1, n: 1 }, { id: 2, n: 2 }]);
  assert.deepEqual(rowsOf(g, 'faulty'), [{ id: 1 }]);
  for (const bad of [[{ id: 1 }, { id: 1 }], [{ name: 'no key' }], 7]) {
    g.call('setFaulty', bad); g.flush();
    assert.match(g.text('rows-error') ?? '', /TypeError/, JSON.stringify(bad));
    g.call('setFaulty', [{ id: 2 }]); g.flush();
    assert.equal(g.text('rows-error'), undefined); assert.deepEqual(rowsOf(g, 'faulty'), [{ id: 2 }]);
  }
  g.unload(); assert.deepEqual(g.errors, []);
});

test('a native component keeps memo, effect, optimistic action and Loading over lazy properties', async () => {
  const g = nativeGuest(card, { info: { count: 1, title: 'a' }, label: 'x' }), host = g.target;
  assert.deepEqual(plain(host.log), ['attached', 'label:x']);
  assert(g.texts().includes('2') && g.texts().includes('#pending'), JSON.stringify(host.data));
  g.set({ info: { count: 3, title: 'b' } });
  assert(g.texts().includes('6'), 'A tracked property read follows native updates');
  assert.equal(host.readCount(), 3);
  g.set({ info: { count: 3, title: 'b' } });
  g.set({ label: 'y' }); g.set({ label: 'y' });
  assert.deepEqual(plain(host.log), ['attached', 'label:x', 'label:y'], 'Equal property data is not a change');
  host.resolve('ready'); await new Promise(resolve => setImmediate(resolve)); g.runtime.flush();
  assert(g.texts().includes('ready') && !g.texts().includes('#pending'), JSON.stringify(host.data));
  assert.equal(host.data.__sm_s0 ?? false, false);
  const saving = host.save(); g.runtime.flush();
  assert(g.texts().includes('#shown'), 'The optimistic value shows at once');
  assert.equal(host.data.__sm_s0 ?? false, false, 'The canonical signal waits for the action');
  host.finish(); await saving; g.runtime.flush();
  assert.equal(host.data.__sm_s0, true);
  const sent = g.patches.length;
  g.detach(); host.setSelected?.(false); g.runtime.flush();
  assert.equal(g.patches.length, sent);
  assert.deepEqual(plain(host.log).slice(-2).sort(), ['cleanup', 'detached']);
  assert.deepEqual(g.errors, []);
});

test('a WXML-drawn native component starts tracking properties on the first tracked read', () => {
  const g = nativeGuest(plainComponent, { info: { count: 1, title: 'a' } }), host = g.target;
  assert.equal(g.patches.length, 0, 'WXML draws the first frame');
  g.set({ info: { count: 2, title: 'a' } });
  assert.equal(host.read(), 2);
  host.watch(); g.runtime.flush();
  g.set({ info: { count: 3, title: 'a' } }); g.set({ info: { count: 3, title: 'a' } });
  assert.deepEqual(plain(host.seen), [2, 3]);
  host.setSelected(true); g.runtime.flush();
  assert.deepEqual(g.patches, [{ __sm_s0: true }]);
  g.detach(); assert.deepEqual(g.errors, []);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPage } from '../compiler/index.mjs';
import { tsxGuest } from './helpers/tsx-guest.mjs';

const temporary = await mkdtemp(path.join(tmpdir(), 'solid-mini-tsx-list-'));
const output = await buildPage({ entry: fileURLToPath(new URL('./fixtures/tsx/list.tsx', import.meta.url)),
  outdir: temporary, development: process.execArgv.includes('--conditions=development') });
test.after(() => rm(temporary, { recursive: true, force: true }));
const plain = value => JSON.parse(JSON.stringify(value));

test('real Solid For preserves row state, Context, index and events across createList replacement and reorder', () => {
  const g = tsxGuest(output); g.flush();
  g.tap('inc-a');
  const staleB = g.event('inc-b');
  const mounted = plain(g.state.mounts);
  g.call('tasks.replace', [{ id: 'c', title: 'C2' }, { id: 'a', title: 'A2' }, { id: 'b', title: 'B2' }]);
  g.flush();
  assert.equal(g.text('index-a'), '1');
  assert.equal(g.text('title-a'), 'A2');
  assert.equal(g.text('local-a'), '1');
  assert.equal(g.text('theme-a'), 'forest');
  assert.deepEqual(plain(g.state.mounts), mounted);
  g.dispatch(staleB); assert.equal(g.text('local-b'), '1');
  g.tap('inc-a'); assert.equal(g.text('nested-a1'), '3');
  assert.equal(g.text('local-c'), '0');
  g.unload();
  assert.deepEqual(plain(g.state.cleanups).sort(), mounted.sort());
  assert.deepEqual(g.errors, []);
});

test('immutable keyed For updates item accessors without remounting local state', () => {
  const g = tsxGuest(output); g.flush();
  g.tap('inc-x');
  const event = g.event('inc-x');
  g.call('setImmutable', [{ id: 'y', title: 'new Y' }, { id: 'x', title: 'new X' }]); g.flush();
  assert.equal(g.text('title-x'), 'new X');
  assert.equal(g.text('index-x'), '1');
  assert.equal(g.text('local-x'), '1');
  assert.equal(g.state.mounts.filter(id => id === 'x').length, 1);
  g.dispatch(event); assert.equal(g.text('local-x'), '2');
  g.unload(); assert.deepEqual(g.errors, []);
});

test('TSX updates only changed row leaves; input updates share a single host request', () => {
  const g = tsxGuest(output); g.flush();
  assert.equal(g.patches.length, 1, 'Initial parent tree must acknowledge its rows without resending the full list');
  const start = g.patches.length;
  g.call('tasks.update', 'b', { title: 'changed' }); g.flush();
  assert.equal(g.patches.length, start + 1);
  assert.equal(g.text('title-b'), 'changed');
  const paths = Object.keys(g.patches.at(-1));
  assert.equal(paths.length, 1);
  assert.match(paths[0], /\.items\[1\]\.node\..*\.v$/);
  assert.equal(g.patches.at(-1)[paths[0]], 'changed');
  g.input('draft', '中文输入'); assert.equal(g.text('draft-value'), '中文输入');
  g.unload(); assert.deepEqual(g.errors, []);
});

test('removal, empty fallback and Show release row events, subscriptions and platform hooks', () => {
  const g = tsxGuest(output); g.flush();
  const stale = g.event('inc-a'), oldWrite = g.state.writes.a;
  g.call('tasks.remove', 'a'); g.flush();
  assert.equal(g.text('local-a'), undefined);
  const before = g.patches.length;
  oldWrite(99); g.dispatch(stale);
  assert.equal(g.patches.length, before);
  g.show(); assert(!g.state.shows.includes('a'));
  g.call('tasks.replace', []); g.flush(); assert.equal(g.text('empty'), 'Empty');
  g.call('tasks.append', { id: 'a', title: 'again' }); g.flush();
  assert.equal(g.text('local-a'), '0');
  assert.notDeepEqual(g.event('inc-a'), stale);
  g.call('setVisible', false); g.flush();
  g.call('tasks.update', 'a', { title: 'hidden' }); g.flush();
  g.call('setVisible', true); g.flush(); assert.equal(g.text('title-a'), 'hidden');
  g.unload();
  assert.equal(g.state.mounts.length, g.state.cleanups.length);
  assert.deepEqual(g.errors, []);
});

test('delayed, duplicate callbacks and failure retain latest reordered list and ignore removed events', () => {
  const g = tsxGuest(output, { automatic: false }); g.flush();
  const first = g.callbacks[0], stale = g.event('inc-a');
  g.call('tasks.update', 'b', { title: 'pending' }); g.flush();
  g.call('tasks.remove', 'a'); g.flush();
  g.call('tasks.replace', [{ id: 'c', title: 'C3' }, { id: 'b', title: 'B3' }]); g.flush();
  assert.equal(g.patches.length, 1);
  first(); g.flush();
  assert.equal(g.patches.length, 2);
  assert.equal(g.text('title-b'), 'B3'); assert.equal(g.text('index-b'), '1');
  assert.equal(g.text('title-a'), undefined);
  first(); g.dispatch(stale); assert.equal(g.patches.length, 2);
  const second = g.callbacks[1];
  second(); g.flush();
  g.failNext(); g.call('tasks.update', 'b', { title: 'fails' }); g.flush();
  assert.equal(g.errors.length, 1);
  assert.equal(g.patches.length, 2);
  g.call('tasks.update', 'c', { title: 'retry' }); g.flush();
  assert.equal(g.text('title-b'), 'fails'); assert.equal(g.text('title-c'), 'retry');
  g.unload();
  const total = g.patches.length;
  for (const done of g.callbacks) done();
  assert.equal(g.patches.length, total);
});

test('generated list WXML uses stable wrapper keys and the shared client runtime', async () => {
  const wxml = await readFile(output.wxml, 'utf8');
  assert.match(wxml, /wx:for="\{\{items\}\}" wx:key="k"/);
  assert.match(wxml, /item\.node\.t/);
  assert(output.runtimeInputs.some(file => file.endsWith('src/list.ts')));
  assert(output.runtimeInputs.some(file => /solid-js\/dist\/solid(?:\.dev)?\.js$/.test(file)));
});

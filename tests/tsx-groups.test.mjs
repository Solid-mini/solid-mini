import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPage } from '../compiler/index.mjs';
import { tsxGuest } from './helpers/tsx-guest.mjs';

const temporary = await mkdtemp(path.join(tmpdir(), 'solid-mini-tsx-groups-'));
const output = await buildPage({ entry: fileURLToPath(new URL('./fixtures/tsx/groups.tsx', import.meta.url)),
  outdir: temporary, development: process.execArgv.includes('--conditions=development') });
test.after(() => rm(temporary, { recursive: true, force: true }));
const plain = value => JSON.parse(JSON.stringify(value));
const rows = g => g.host.data.__sm.c1.items;
function flatProjection(value) {
  if (!value || typeof value !== 'object') return;
  if (value.t === 'sm_list') {
    assert(value.items.every(row => row.node.t !== 'sm_list'), 'Adjacent groups must not recursively invoke sm_list');
    assert.equal(new Set(value.items.map(row => row.k)).size, value.items.length);
  }
  for (const child of Object.values(value)) flatProjection(child);
}

test('dynamic adjacent arrays and nested For project flat native rows while retaining keyed owners', () => {
  const g = tsxGuest(output); g.flush(); flatProjection(g.host.data);
  assert.match(g.render(), /id="accessors">A1BC</);
  const initial = plain(rows(g)); const stale = g.event('tap-a');
  g.dispatch(stale); assert.equal(g.text('value-a'), 'a:1');
  g.call('setGroups', [{ id: 'new', rows: ['c', 'a', 'b'] }]); g.flush();
  // Replacing group identity disposes that group's For and its row roots.
  assert.equal(g.text('value-a'), 'a:0');
  assert.equal(g.state.cleanups.length, 3);
  assert.equal(g.state.mounts.length, 6);
  assert.notEqual(rows(g)[1].k, initial[0].k);
  g.dispatch(stale); assert.equal(g.text('value-a'), 'a:0');
  g.call('setAmount', 9); g.flush();
  assert.match(g.render(), /id="accessors">A9BC</);
  flatProjection(g.host.data); g.unload();
  assert.equal(g.state.cleanups.length, g.state.mounts.length);
  assert.deepEqual(g.errors, []);
});

test('group reorder updates flattened leaf paths and keeps events, local state and platform hook ownership', () => {
  const g = tsxGuest(output); g.flush();
  const stale = g.event('tap-a'), staleC = g.event('tap-c'), before = plain(rows(g));
  g.dispatch(stale);
  g.state.setGroups(s => [s[1], s[0]]); g.flush();
  assert.deepEqual(plain(rows(g)).map(row => row.k), [before[2].k, before[0].k, before[1].k]);
  assert.equal(g.text('value-a'), 'a:1');
  g.state.writes.b(7); g.flush();
  assert.equal(g.text('value-b'), 'b:7');
  assert(Object.keys(g.patches.at(-1)).some(key => /\.items\[2\]\.node\./.test(key)));
  g.state.setGroups(s => [s[0]]); g.flush();
  g.state.writes.a(99); g.dispatch(stale);
  assert.equal(g.text('value-a'), undefined);
  g.show(); assert.deepEqual(plain(g.state.shows), ['c']);
  g.call('setVisible', false); g.flush(); g.show();
  assert.equal(g.state.cleanups.length, 3);
  assert.match(g.render(), /id="accessors">A1B</);
  g.call('setVisible', true); g.flush();
  assert.notDeepEqual(g.event('tap-c'), staleC);
  assert.equal(g.text('value-c'), 'c:0');
  flatProjection(g.host.data); g.unload();
  assert.equal(g.state.cleanups.length, 4);
  assert.deepEqual(g.errors, []);
});

test('a failed dynamic group retains its last content while siblings update and can recover', () => {
  const g = tsxGuest(output); g.flush();
  g.call('setFault', true); g.flush(); assert.equal(g.errors.length, 1);
  g.call('setVisible', false); g.flush();
  assert.match(g.render(), /id="accessors">A1B</);
  g.call('setAmount', 5); g.flush();
  assert.match(g.render(), /id="accessors">A1B</);
  g.call('setFault', false); g.flush();
  assert.match(g.render(), /id="accessors">A5B</);
  flatProjection(g.host.data); g.unload();
});

test('adjacent accessors change between scalars, empty groups and nested groups without stale indices', () => {
  const g = tsxGuest(output); g.flush();
  for (const [value, expected] of [[['x', ['y']], 'xy'], ['z', 'z'], [[], ''],
    [[1, { invalid: true }, 2], '12'], [['back'], 'back'], [null, '']]) {
    g.call('setExtra', value); g.flush(); flatProjection(g.host.data);
    assert(g.render().includes(`<view id="extra">${expected}</view>`));
  }
  assert.equal(g.errors.length, 1); g.unload();
});

test('flattened groups keep the latest moved leaves through delayed callbacks, native failure and removal', () => {
  const g = tsxGuest(output, { automatic: false }); g.flush();
  g.state.setGroups(s => [s[1], s[0]]); g.state.writes.b(7); g.call('setAmount', 8); g.flush();
  assert.equal(g.patches.length, 1);
  g.callbacks[0](); g.flush(); flatProjection(g.host.data);
  assert.equal(g.text('value-b'), 'b:7'); assert.match(g.render(), /id="accessors">A8BC</);
  assert.deepEqual(plain(rows(g)).map(row => row.node.v0), ['c', 'a', 'b']);
  g.callbacks[1](); g.flush();
  g.failNext(); g.state.writes.b(9); g.flush(); assert.equal(g.errors.length, 1);
  g.state.setGroups(s => [s[0]]); g.flush(); flatProjection(g.host.data);
  assert.equal(g.text('value-b'), undefined); assert.equal(g.text('value-c'), 'c:0');
  g.unload(); const count = g.patches.length;
  for (const done of g.callbacks) done();
  assert.equal(g.patches.length, count); assert.equal(g.state.cleanups.length, 3);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPage } from '../compiler/index.mjs';
import { tsxGuest } from './helpers/tsx-guest.mjs';

const temporary = await mkdtemp(path.join(tmpdir(), 'solid-mini-tsx-keyed-rows-'));
const output = await buildPage({ entry: fileURLToPath(new URL('./fixtures/tsx/keyed-rows.tsx', import.meta.url)),
  outdir: temporary, development: process.execArgv.includes('--conditions=development') });
test.after(() => rm(temporary, { recursive: true, force: true }));
function step(g, fn) {
  const start = g.patches.length;
  fn(); g.flush();
  assert.equal(g.patches.length, start + 1, 'One native request per update');
  return Object.keys(g.patches.at(-1)).sort();
}
const rows = g => g.host.data.__sm.v0;

test('a keyed single-attribute native row compiles to a list binding keyed by its own field', async () => {
  const wxml = await readFile(output.wxml, 'utf8');
  assert.match(wxml, /<block wx:for="\{\{v0\}\}" wx:key="id"><view info="\{\{item\}\}"><\/view><\/block>/);
  // A second attribute needs a row record: that list keeps its Solid rows.
  assert.match(wxml, /<block wx:for="\{\{c0\.items\}\}" wx:key="k"><view info="\{\{item\.v0\}\}" class="two"><\/view><\/block>/);
  // A text child is not the stateless attribute shape, so it keeps a Solid row.
  assert.match(wxml, /<view><template is="\{\{c0\.t\}\}" data="\{\{\.\.\.c0\}\}"\/><\/view>/);
  assert.doesNotMatch(wxml, /wx:for="\{\{v\d+\}\}" wx:key="id"><view>\{\{item/);
  const g = tsxGuest(output); g.flush();
  assert.deepEqual(rows(g), [{ id: 1, label: 'a' }]);
  assert.deepEqual(g.errors, []);
});

test('only rows whose content changed are sent, by index while kept rows stay in place', () => {
  const g = tsxGuest(output); g.flush();
  const a = { id: 1, label: 'a' }, b = { id: 2, label: 'b' }, c = { id: 3, label: 'c' };
  assert.deepEqual(step(g, () => g.call('set', [a, b, c])), ['__sm.v0[1]', '__sm.v0[2]']);
  assert.deepEqual(step(g, () => g.call('set', [a, { id: 2, label: 'B' }, c])), ['__sm.v0[1]']);
  assert.deepEqual(g.patches.at(-1)['__sm.v0[1]'], { id: 2, label: 'B' });
  // New objects with the same content are not a change.
  const before = g.patches.length;
  g.call('set', [{ ...a }, { id: 2, label: 'B' }, { ...c }]); g.flush();
  assert.equal(g.patches.length, before);
  assert.deepEqual(step(g, () => g.call('set', [a, { id: 2, label: 'b2' }, c, { id: 4, label: 'd' }])), ['__sm.v0[1]', '__sm.v0[3]']);
  assert.deepEqual(rows(g), [a, { id: 2, label: 'b2' }, c, { id: 4, label: 'd' }]);
  assert.deepEqual(g.errors, []);
});

test('reorder, removal, a full change and an empty source replace the whole list', () => {
  const g = tsxGuest(output); g.flush();
  const a = { id: 1, label: 'a' }, b = { id: 2, label: 'b' }, c = { id: 3, label: 'c' };
  g.call('set', [a, b, c]); g.flush();
  assert.deepEqual(step(g, () => g.call('set', [b, c])), ['__sm.v0'], 'Removal cannot be sent by index');
  assert.deepEqual(step(g, () => g.call('set', [c, b])), ['__sm.v0'], 'Every index changed');
  assert.deepEqual(step(g, () => g.call('set', [{ id: 3, label: 'C' }, { id: 2, label: 'B' }])), ['__sm.v0']);
  assert.deepEqual(step(g, () => g.call('set', null)), ['__sm.v0']);
  assert.deepEqual(rows(g), []);
  // Another empty source is not a change.
  const before = g.patches.length;
  g.call('set', []); g.flush();
  assert.equal(g.patches.length, before);
  assert.deepEqual(step(g, () => g.call('set', [a])), ['__sm.v0']);
  assert.deepEqual(rows(g), [a]);
  assert.deepEqual(g.errors, []);
});

test('invalid rows are reported and the host keeps the last valid list', () => {
  const g = tsxGuest(output); g.flush();
  const a = { id: 1, label: 'a' };
  const before = g.patches.length;
  for (const bad of [[a, { id: 1, label: 'again' }], [a, { label: 'no key' }], [a, null], [a, { id: {} }], 5]) {
    const reported = g.errors.length;
    g.call('set', bad); g.flush();
    assert.equal(g.errors.length, reported + 1, JSON.stringify(bad));
  }
  assert.equal(g.patches.length, before);
  assert.deepEqual(rows(g), [a]);
  assert.deepEqual(step(g, () => g.call('set', [a, { id: 2, label: 'b' }])), ['__sm.v0[1]']);
});

test('a store field edit sends that row, not the rest of the list', () => {
  const g = tsxGuest(output); g.flush();
  const keys = step(g, () => g.call('bump'));
  assert.equal(keys.length, 1);
  assert.match(keys[0], /\[\d+\]$/);
  assert.equal(g.patches.at(-1)[keys[0]].label, 'b');
  assert.deepEqual(g.errors, []);
});

test('a failed request resends its rows and unload stops updates', () => {
  const g = tsxGuest(output); g.flush();
  const a = { id: 1, label: 'a' }, b = { id: 2, label: 'b' };
  g.failNext(); g.call('set', [a, b]); g.flush();
  assert.equal(g.errors.length, 1);
  assert.deepEqual(step(g, () => g.call('set', [a, b, { id: 3, label: 'c' }])), ['__sm.v0[1]', '__sm.v0[2]']);
  assert.deepEqual(rows(g), [a, b, { id: 3, label: 'c' }]);
  g.unload();
  const before = g.patches.length;
  g.call('set', [a]); g.flush();
  assert.equal(g.patches.length, before);
});

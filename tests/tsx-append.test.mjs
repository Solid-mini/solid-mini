import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPage } from '../compiler/index.mjs';
import { tsxGuest } from './helpers/tsx-guest.mjs';

const temporary = await mkdtemp(path.join(tmpdir(), 'solid-mini-tsx-append-'));
const output = await buildPage({ entry: fileURLToPath(new URL('./fixtures/tsx/append.tsx', import.meta.url)),
  outdir: temporary, development: process.execArgv.includes('--conditions=development') });
test.after(() => rm(temporary, { recursive: true, force: true }));
const words = g => g.render().replace(/<[^>]*>/g, ' ').trim().split(/\s+/);
function step(g, fn) {
  const start = g.patches.length;
  fn(); g.flush();
  assert.equal(g.patches.length, start + 1, 'One native request per update');
  return Object.keys(g.patches.at(-1)).sort();
}

test('list growth sends only the new tail and keeps leaves of acknowledged rows', () => {
  const g = tsxGuest(output); g.flush();
  // The first list-owned send records what native holds; the root frame does not.
  assert.deepEqual(step(g, () => g.call('append', 'b')), ['__sm.c0.items']);
  assert.deepEqual(step(g, () => g.call('append', 'c', 'd')), ['__sm.c0.items[2]', '__sm.c0.items[3]']);
  assert.deepEqual(step(g, () => { g.call('append', 'e'); g.call('label', 'a', 'A2'); }),
    ['__sm.c0.items[0].node.c0.v', '__sm.c0.items[4]']);
  assert.deepEqual(words(g), ['A2', 'b', 'c', 'd', 'e']);
  assert.deepEqual(g.errors, []);
});

test('replaced row nodes, reorder and ancestor sends fall back to the whole list', () => {
  const g = tsxGuest(output); g.flush();
  g.call('append', 'b'); g.flush();
  // The projected wrapper stays the same object while its node changes.
  assert.deepEqual(step(g, () => { g.call('badge', 'b', true); g.call('append', 'c'); }), ['__sm.c0.items']);
  assert.deepEqual(words(g), ['a', 'b!', 'c']);
  g.call('tags', 'a', ['x']); g.flush();
  assert.deepEqual(step(g, () => g.call('tags', 'a', ['x', 'y'])), ['__sm.c0.items[0].node.c1.node.items[1]']);
  assert.deepEqual(step(g, () => g.call('setIds', ['c', 'b', 'a'])), ['__sm.c0.items']);
  // The nested list moved with its row; its old path record must not be reused.
  assert.deepEqual(step(g, () => g.call('tags', 'a', ['x', 'y', 'z'])), ['__sm.c0.items[2].node.c1.node.items']);
  assert.deepEqual(words(g), ['c', 'b!', 'a', 'x', 'y', 'z']);
  assert.deepEqual(step(g, () => g.call('setIds', ['c', 'b'])), ['__sm.c0.items'], 'Shrinking cannot be sent by index');
  assert.deepEqual(step(g, () => g.call('setIds', ['c', 'b', 'a'])), ['__sm.c0.items[2]']);
  assert.deepEqual(words(g), ['c', 'b!', 'a']);
  g.unload(); assert.deepEqual(g.errors, []);
});

test('a failed tail request resends the whole list before indexed growth resumes', () => {
  const g = tsxGuest(output); g.flush();
  g.call('append', 'b'); g.flush();
  g.failNext(); g.call('append', 'c'); g.flush();
  assert.equal(g.errors.length, 1);
  assert.deepEqual(step(g, () => g.call('append', 'd')), ['__sm.c0.items']);
  assert.deepEqual(step(g, () => g.call('append', 'e')), ['__sm.c0.items[4]']);
  assert.deepEqual(words(g), ['a', 'b', 'c', 'd', 'e']);
});

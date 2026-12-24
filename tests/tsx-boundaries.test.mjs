import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPage } from '../compiler/index.mjs';
import { tsxGuest } from './helpers/tsx-guest.mjs';

const temporary = await mkdtemp(path.join(tmpdir(), 'solid-mini-tsx-boundaries-'));
const output = await buildPage({ entry: fileURLToPath(new URL('./fixtures/tsx/boundaries.tsx', import.meta.url)),
  outdir: temporary, development: process.execArgv.includes('--conditions=development') });
test.after(() => rm(temporary, { recursive: true, force: true }));

test('native components without properties omit the invalid empty WXML object expression', async () => {
  const built = await buildPage({ entry: fileURLToPath(new URL('./fixtures/tsx/boundaries.tsx', import.meta.url)),
    kind: 'component', outdir: path.join(temporary, 'empty-native') });
  for (const file of [built.wxml, path.join(temporary, 'empty-native/index.recursive/index.wxml')]) {
    const text = await readFile(file, 'utf8');
    assert(!text.includes('native="{{ {} }}"'));
    assert.match(text, /<sm-internal-node node="\{\{node\}\}" bindsmrelay=/);
  }
});

// These check logical ownership; the native engine probe is a separate gate.
test('recursive logical components preserve descendant state across ancestor reorder and removal', () => {
  const g = tsxGuest(output); g.flush();
  assert.equal(g.text('value-b'), 'b:0');
  const stale = g.event('tap-b'); g.dispatch(stale);
  g.state.setNodes(s => [s[1], s[0]]); g.flush();
  assert.equal(g.text('value-b'), 'b:1');
  g.state.writes.b(7); g.flush(); assert.equal(g.text('value-b'), 'b:7');
  assert.deepEqual(g.state.mounts, ['a', 'b', 'c']);
  g.state.setNodes(s => [s[0]]); g.flush();
  g.state.writes.b(99); g.dispatch(stale);
  assert.equal(g.text('value-b'), undefined);
  assert.deepEqual([...g.state.cleanups].sort(), ['a', 'b']);
  assert.equal(g.text('value-c'), 'c:0');
  g.unload(); assert.equal(g.state.cleanups.length, 3); assert.deepEqual(g.errors, []);
});

test('recursive logical owners remount and ignore retired events and callbacks after disposal', () => {
  const g = tsxGuest(output, { automatic: false }); g.flush();
  const stale = g.event('tap-b');
  g.call('setVisible', false); g.flush();
  assert.equal(g.state.cleanups.length, 3);
  g.callbacks[0](); g.flush();
  assert.equal(g.text('value-b'), undefined);
  g.callbacks[1](); g.flush();
  g.call('setVisible', true); g.flush();
  g.dispatch(stale); assert.equal(g.text('value-b'), 'b:0');
  assert.notDeepEqual(g.event('tap-b'), stale);
  g.unload(); const count = g.patches.length;
  for (const callback of g.callbacks) callback();
  assert.equal(g.patches.length, count);
  assert.equal(g.state.cleanups.length, 6); assert.deepEqual(g.errors, []);
});

test('template re-entry transports through a native boundary and keeps sparse descendant paths', () => {
  const g = tsxGuest(output); g.flush();
  const boundaries = [];
  const visit = node => {
    if (!node || typeof node !== 'object') return;
    if (node.t === 'sm_recursive') boundaries.push(node);
    for (const value of Object.values(node)) visit(value);
  };
  visit(g.host.data.__sm);
  assert(boundaries.length > 0, 'Recursive WXML must cross a native component boundary');
  assert(boundaries.every(node => node.node && node.node.t !== 'sm_recursive'));
  g.state.setNodes(s => [s[1], s[0]]); g.flush();
  g.state.writes.b(8); g.flush();
  assert.equal(g.text('value-b'), 'b:8');
  const paths = Object.keys(g.patches.at(-1));
  assert.equal(paths.length, 1); assert(paths[0].endsWith('.v'));
  assert(paths[0].includes('.node.items['), 'Leaf paths must include the transport boundary');
  g.unload(); assert.deepEqual(g.errors, []);
});

test('generated native event relays preserve the original event across multiple boundaries', async () => {
  let helper;
  vm.runInNewContext(await readFile(path.join(temporary, 'index.recursive/index.js'), 'utf8'),
    { Component: definition => { helper = definition; } });
  const g = tsxGuest(output); g.flush();
  const original = g.event('tap-b');
  const relay = g.host.__sm_relay.bind(g.host);
  const parent = { triggerEvent(name, detail) {
    assert.equal(name, 'smrelay'); assert.strictEqual(detail, original);
    relay({ type: name, detail, currentTarget: { dataset: {} } });
  } };
  helper.methods.__sm_event.call({ triggerEvent(name, detail) {
    helper.methods.__sm_relay.call(parent, { type: name, detail });
  } }, original);
  g.flush(); assert.equal(g.text('value-b'), 'b:1');
  // A business event named smrelay is dispatched normally, never unwrapped.
  g.dispatch({ type: 'smrelay', detail: { value: 1 },
    currentTarget: { dataset: { smSmrelay: original.currentTarget.dataset.smTap } } });
  assert.equal(g.text('value-b'), 'b:2');
  g.unload(); const count = g.patches.length;
  helper.methods.__sm_event.call(parent, original); g.flush();
  assert.equal(g.patches.length, count); assert.deepEqual(g.errors, []);
});

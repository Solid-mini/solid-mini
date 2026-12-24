import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPage } from '../compiler/index.mjs';
import { tsxGuest } from './helpers/tsx-guest.mjs';
import { createComponent } from 'solid-js';
import { createRoot, flush } from '../dist/index.js';
import { Errored, Loading, activeBoundaryCount, createErrorBoundary, readsBoundary } from '../dist/solid.js';

const temporary = await mkdtemp(path.join(tmpdir(), 'solid-mini-solid2-'));
const output = await buildPage({ entry: fileURLToPath(new URL('./fixtures/tsx/solid2.tsx', import.meta.url)),
  outdir: temporary, development: process.execArgv.includes('--conditions=development') });
const stateOutput = await buildPage({ entry: fileURLToPath(new URL('./fixtures/tsx/solid2-state.tsx', import.meta.url)),
  outdir: path.join(temporary, 'state'), development: process.execArgv.includes('--conditions=development') });
test.after(() => rm(temporary, { recursive: true, force: true }));
const settle = async g => { await new Promise(resolve => setImmediate(resolve)); g.flush(); };

test('Solid component children, fragments, member expressions, spread and Switch/Repeat remain reactive', () => {
  const g = tsxGuest(output); g.flush();
  assert.equal(g.text('spread'), 'first:mini');
  assert.equal(g.text('fragment'), 'first');
  assert.equal(g.call('childCount'), 2);
  assert.equal(g.text('switch'), 'none');
  g.tap('dynamic-event'); assert.equal(g.state.clicked, 'first');
  g.tap('native-spread'); assert.equal(g.state.clicked, 'first');
  const event = g.event('dynamic-event');
  const nativeEvent = g.event('native-spread');
  const retiredDispatch = g.host.__sm_event;
  g.call('setMode', 1); g.call('setValue', 'second'); g.flush();
  assert.equal(g.text('spread'), 'second:mini'); assert.equal(g.text('switch'), 'one');
  assert.equal(g.text('fragment'), 'second');
  g.state.clicked = null; g.dispatch(event); assert.equal(g.state.clicked, null);
  g.dispatch(nativeEvent); assert.equal(g.state.clicked, null);
  g.call('setMode', 2); g.call('setCount', 0); g.flush();
  assert.equal(g.text('switch'), 'two'); assert.equal(g.text('repeat-empty'), 'empty');
  g.dispatch(nativeEvent); assert.equal(g.state.clicked, 'second');
  g.unload(); assert.deepEqual(g.errors, []);
  g.state.clicked = null; retiredDispatch.call(g.host, nativeEvent); g.flush(); assert.equal(g.state.clicked, null);
});

for (const [mode, message] of [[1, 'TSX children'], [2, 'JSON values'], [3, 'event handlers'], [4, 'undeclared property: extra']]) {
  test(`Errored catches invalid native slot/spread ${mode} before committing and recovers`, () => {
    const g = tsxGuest(output); g.flush(); g.call('setInvalid', mode); g.flush();
    assert(g.text('invalid-error')?.includes(message), JSON.stringify({ view: g.render(), errors: g.errors }));
    g.call('setInvalid', 0); g.flush(); assert.equal(g.text('invalid-error'), undefined);
    g.unload(); assert.deepEqual(g.errors, []);
  });
}

test('Errored catches a native descendant read and recovers when its source becomes valid', () => {
  const g = tsxGuest(output); g.flush();
  assert.equal(g.text('health'), 'healthy');
  g.call('setFault', true); g.flush();
  assert.equal(g.text('error'), 'Error: broken');
  assert.equal(g.text('outer-error'), 'Error: fallback failed');
  g.call('setFault', false); g.call('reset'); g.flush();
  assert.equal(g.text('error'), undefined); assert.equal(g.text('health'), 'healthy');
  g.unload(); assert.deepEqual(g.errors, []);
});

test('Loading and lazy show fallbacks, resolve nested native slots and rearm on change', async () => {
  const g = tsxGuest(output); g.flush();
  assert.equal(g.text('lazy-fallback'), 'lazy pending');
  assert.equal(g.text('refresh-fallback'), 'refresh pending');
  assert.equal(g.text('low-pending'), 'pending low');
  assert.equal(typeof (await g.call('preload')).Named, 'function');
  g.call('load'); g.call('resolveRefresh', 'ready'); await settle(g);
  assert.equal(g.text('lazy'), 'loaded'); assert.equal(g.text('refreshed'), 'ready');
  assert.equal(g.text('low'), 'ready');
  assert.equal(g.text('named-lazy'), 'first');
  g.call('setValue', 'changed'); g.flush(); assert.equal(g.text('named-lazy'), 'changed');
  g.call('setVersion', 1); g.flush();
  assert.equal(g.text('refresh-fallback'), 'refresh pending');
  g.call('resolveRefresh', 'again'); await settle(g);
  assert.equal(g.text('refreshed'), 'again');
  g.unload(); assert.equal(g.state.namedCleaned, true); assert.deepEqual(g.errors, []);
});

for (const order of ['natural', 'together', 'sequential']) {
  test(`Reveal ${order} coordinates independent nested Loading slots`, async () => {
    const g = tsxGuest(output); g.call('setOrder', order); g.flush();
    assert.equal(g.text('fallbackA'), 'pending A'); assert.equal(g.text('fallbackB'), 'pending B');
    g.call('resolveB', 'B ready'); await settle(g);
    assert.equal(g.text('B'), order === 'natural' ? 'B ready' : undefined);
    assert.equal(g.state.writes.B, order === 'natural' ? 'B ready' : undefined);
    g.call('resolveA', 'A ready'); await settle(g);
    assert.equal(g.text('A'), 'A ready'); assert.equal(g.text('B'), 'B ready');
    assert.equal(g.state.writes.A, 'A ready'); assert.equal(g.state.writes.B, 'B ready');
    g.show(); assert(g.state.shows.includes('A')); assert(g.state.shows.includes('B'));
    g.unload(); assert.deepEqual(g.errors, []);
  });
}

test('Reveal collapsed hides tail fallbacks and drops pending owners on unload', () => {
  const g = tsxGuest(output); g.call('setCollapsed', true); g.flush();
  assert.equal(g.text('fallbackA'), 'pending A'); assert.equal(g.text('fallbackB'), undefined);
  g.unload(); assert(g.state.cleanups.includes('A')); assert(g.state.cleanups.includes('B')); assert.deepEqual(g.errors, []);
});

test('backpressure across boundary swaps publishes only the latest view after the old callback', async () => {
  const g = tsxGuest(output, { automatic: false }); g.flush();
  assert.equal(g.patches.length, 1);
  g.call('resolveRefresh', 'ready'); await settle(g);
  g.call('setFault', true); g.flush(); g.call('setVersion', 1); g.flush();
  g.call('resolveRefresh', 'latest'); await settle(g);
  assert.equal(g.patches.length, 1);
  g.callbacks[0](); g.flush();
  assert.equal(g.text('refreshed'), 'latest'); assert.equal(g.text('error'), 'Error: broken');
  g.unload(); const count = g.patches.length; g.callbacks.at(-1)(); g.flush();
  assert.equal(g.patches.length, count); assert.deepEqual(g.errors, []);
});

test('Loading retains ready content and ignores a stale asynchronous completion', async () => {
  const g = tsxGuest(stateOutput); g.flush();
  g.call('resolve', 1); await settle(g); assert.equal(g.text('resource'), '1');
  const oldResolve = g.state.resolve;
  g.call('setRequest', 1); g.flush();
  assert.equal(g.text('resource'), '1'); assert.equal(g.text('is-pending'), 'true');
  const replaced = g.state.resolve;
  g.call('setRequest', 2); g.flush(); replaced(99); oldResolve(88); await settle(g);
  assert.equal(g.text('resource'), '1');
  g.call('resolve', 2); await settle(g); assert.equal(g.text('resource'), '2');
  assert.equal(g.text('is-pending'), 'false'); g.unload(); assert.deepEqual(g.errors, []);
});

test('async rejection reaches Errored and late resolution after unmount cannot write host data', async () => {
  const g = tsxGuest(output); g.flush();
  g.call('rejectC', 'rejected'); await settle(g);
  assert.equal(g.text('async-error'), 'rejected', JSON.stringify({ view: g.render(), errors: g.errors }));
  g.call('setVisible', false); g.flush();
  const before = g.patches.length; g.unload();
  g.call('resolveA', 'late'); g.call('resolveB', 'late'); g.call('resolveRefresh', 'late'); await settle(g);
  assert.equal(g.patches.length, before); assert.deepEqual(g.errors, []);
});

test('derived writable state, store projections, merge/omit and nonkeyed For reach native bindings', () => {
  const g = tsxGuest(stateOutput); g.flush();
  assert.deepEqual(g.errors.map(args => args.map(String)), [], JSON.stringify(g.host.data));
  assert.equal(g.text('derived'), '4'); assert.equal(g.text('derived-store'), '4'); assert.equal(g.text('projection'), '2');
  assert.equal(g.text('merge'), 'v2:ok');
  assert.equal(g.text('index-0'), '1');
  g.call('setDerived', 99); g.flush(); assert.equal(g.text('derived'), '99');
  g.call('setSource', 3); g.call('setAmount', 5); g.call('setList', [{ id: 'z', value: 7 }]); g.flush();
  assert.equal(g.text('derived'), '6'); assert.equal(g.text('derived-store'), '10'); assert.equal(g.text('projection'), '5');
  assert.equal(g.text('merge'), 'v3:ok'); assert.equal(g.text('index-0'), '7'); assert.equal(g.text('index-1'), undefined);
  assert.equal(g.state.settled, 1); g.unload(); assert.equal(g.state.settledCleanup, true); assert.deepEqual(g.errors, []);
});

for (const fail of [false, true]) {
  test(`optimistic signal/store display immediately and ${fail ? 'roll back rejected' : 'commit successful'} actions`, async () => {
    const g = tsxGuest(stateOutput); g.flush();
    const pending = g.call('save', fail);
    // Attach rejection handling before allowing the VM promise to reject.
    const result = pending.then(() => null, error => error.message);
    await settle(g);
    assert.equal(g.text('optimistic'), '90'); assert.equal(g.text('optimistic-store'), '90');
    g.call('finish'); assert.equal(await result, fail ? 'save failed' : null); await settle(g);
    assert.equal(g.text('optimistic'), fail ? '2' : '10');
    assert.equal(g.text('optimistic-store'), fail ? '2' : '10');
    g.unload(); assert.deepEqual(g.errors, []);
  });
}

test('async iterables, refresh/until, pending probes and component settle cleanup use the shared engine', async () => {
  const g = tsxGuest(stateOutput); g.flush();
  assert.equal(g.text('probe-loading'), 'loading'); assert.equal(g.text('stream-pending'), 'pending stream');
  const waited = g.call('wait');
  g.call('resolve', 7); g.call('next', 1); await settle(g);
  assert.equal(await waited, 7); assert.equal(g.text('resource'), '7'); assert.equal(g.text('stream'), '1');
  assert.equal(g.text('is-pending'), 'false');
  g.call('next', 2); await settle(g); assert.equal(g.text('stream'), '2');
  g.call('refresh'); g.flush(); assert.equal(g.text('resource'), '7');
  g.call('resolve', 8); await settle(g); assert.equal(g.text('resource'), '8');
  const uid = g.state.uid; g.unload(); const second = tsxGuest(stateOutput); second.flush();
  assert.notEqual(second.state.uid, undefined); assert.equal(typeof uid, 'string');
  second.unload(); assert.deepEqual(g.errors, []);
});

test('boundary reference counting returns to zero after unmount and later boundaries still catch errors', () => {
  assert.equal(activeBoundaryCount(), 0);
  assert.equal(readsBoundary(), false);
  let captured;
  for (const Component of [Errored, Loading]) {
    const dispose = createRoot(dispose => {
      const output = createComponent(Component, { fallback: () => 'fallback', get children() { return 'content'; } });
      if (typeof output === 'function') output();
      return dispose;
    });
    flush();
    assert.ok(activeBoundaryCount() > 0);
    dispose(); flush();
    assert.equal(activeBoundaryCount(), 0);
  }
  const dispose = createRoot(dispose => {
    const output = createErrorBoundary(() => {
      assert.equal(readsBoundary(), true);
      throw new Error('later boundary fault');
    }, error => {
      captured = String(error());
      return 'fallback';
    });
    assert.equal(typeof output, 'function');
    return dispose;
  });
  flush();
  assert.equal(captured, 'Error: later boundary fault');
  assert.ok(activeBoundaryCount() > 0);
  dispose(); flush();
  assert.equal(activeBoundaryCount(), 0);
  assert.equal(readsBoundary(), false);
  const g = tsxGuest(output); g.flush();
  g.call('setFault', true); g.flush();
  assert.equal(g.text('error'), 'Error: broken');
  g.unload(); assert.deepEqual(g.errors, []);
});

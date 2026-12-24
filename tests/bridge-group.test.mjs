import test from 'node:test';
import assert from 'node:assert/strict';
import { flush } from '../dist/index.js';
import { createBridge } from '../dist/bridge.js';

function fixture() {
  const events = [], errors = [];
  let depth = 0, failGroup = false;
  const make = (name, page = 'page', supported = true) => {
    const callbacks = [], acknowledgements = [];
    let value = 0;
    const host = {
      getPageId: () => page,
      setData(patch, callback) {
        events.push({ name, patch: JSON.parse(JSON.stringify(patch)), depth }); callbacks.push(callback);
      },
      ...(supported && { groupSetData(callback) {
        events.push({ group: name, page });
        if (failGroup) throw Error('group unavailable');
        depth++;
        try { callback(); } finally { depth--; }
      } }),
    };
    const bridge = createBridge(host, error => errors.push(error));
    const channel = { prepare() {
      const sent = value;
      return { patch: { value: sent }, acknowledge() { acknowledgements.push(sent); }, failed() {} };
    } };
    return { host, callbacks, acknowledgements, bridge, channel,
      update(next) { value = next; bridge.submit(channel); } };
  };
  return { make, events, errors, failGroups() { failGroup = true; }, recover() { failGroup = false; } };
}

test('settled component writes share one page drawing boundary and retain independent backpressure', () => {
  const f = fixture(), a = f.make('a'), b = f.make('b');
  a.bridge.initialize(() => a.update(0)); b.bridge.initialize(() => b.update(0));
  assert.deepEqual(f.events.map(e => e.depth), [0, 0]);
  a.callbacks.shift()(); b.callbacks.shift()();
  f.events.length = 0;
  a.update(1); b.update(2);
  assert.equal(f.events.length, 0);
  flush();
  assert.deepEqual(f.events, [{ group: 'a', page: 'page' },
    { name: 'a', patch: { value: 1 }, depth: 1 }, { name: 'b', patch: { value: 2 }, depth: 1 }]);
  a.update(3); b.update(4); flush();
  assert.equal(f.events.filter(e => e.name).length, 2);
  const oldA = a.callbacks.shift(); oldA();
  assert.deepEqual(a.acknowledgements, [0, 1]); assert.deepEqual(b.acknowledgements, [0]);
  assert.deepEqual(f.events.at(-1), { name: 'a', patch: { value: 3 }, depth: 0 });
  oldA(); assert.equal(a.callbacks.length, 1);
  b.bridge.stop(); b.callbacks.shift()();
  assert.deepEqual(b.acknowledgements, [0]);
  a.callbacks.shift()(); a.bridge.stop();
});

test('different pages and hosts without the native grouping API keep separate commits', () => {
  const f = fixture(), a = f.make('a', 'one'), b = f.make('b', 'two'), c = f.make('c', 'one', false);
  for (const [i, item] of [a, b, c].entries()) item.update(i);
  flush();
  assert.equal(f.events.filter(e => e.group).length, 0);
  assert.equal(f.events.filter(e => e.name).length, 3);
  assert(f.events.every(e => e.depth === 0));
  for (const item of [a, b, c]) { item.callbacks.shift()(); item.bridge.stop(); }
});

test('a stopped queued host is removed before selecting the native group receiver', () => {
  const f = fixture(), a = f.make('a'), b = f.make('b'), c = f.make('c');
  a.update(1); b.update(2); c.update(3); a.bridge.stop();
  flush();
  assert.equal(f.events[0].group, 'b');
  assert.deepEqual(f.events.filter(e => e.name).map(e => e.name), ['b', 'c']);
  b.bridge.stop(); c.bridge.stop();
});

test('native group failure before the callback reports each pending bridge and permits a later retry', () => {
  const f = fixture(), a = f.make('a'), b = f.make('b');
  f.failGroups(); a.update(1); b.update(2); flush();
  assert.equal(f.errors.length, 2); assert.equal(f.events.filter(e => e.name).length, 0);
  f.recover(); a.update(3); b.update(4); flush();
  assert.deepEqual(f.events.filter(e => e.name).map(e => e.patch), [{ value: 3 }, { value: 4 }]);
  a.callbacks.shift()(); b.callbacks.shift()();
  assert.deepEqual(a.acknowledgements, [3]); assert.deepEqual(b.acknowledgements, [4]);
  a.bridge.stop(); b.bridge.stop();
});

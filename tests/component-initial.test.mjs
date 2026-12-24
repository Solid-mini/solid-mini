import { notifyObservers } from './native-observers.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { action } from '@solidjs/signals';
import {
  createSignal, createMemo, createEffect, createRoot, flush,
  onAttached, onCleanup, useInstance,
} from '../dist/index.js';
import { mountComponent, mountPage, template } from '../dist/renderer.js';

let componentDefinition, pageDefinition;
globalThis.Component = definition => { componentDefinition = definition; };
globalThis.Page = definition => { pageDefinition = definition; };
const clone = value => JSON.parse(JSON.stringify(value));

function applyData(data, patch) {
  const copy = clone(patch);
  for (const [key, value] of Object.entries(copy)) {
    const parts = key.replace(/\[(\d+)\]/g, '.$1').split('.');
    let target = data;
    for (const part of parts.slice(0, -1)) target = target[part] ??= {};
    target[parts.at(-1)] = value;
  }
}
function host(properties = {}, { automatic = true } = {}) {
  const patches = [], callbacks = [];
  const instance = { properties, data: {}, setData(patch, done) {
    patches.push(clone(patch));
    applyData(this.data, patch);
    callbacks.push(done);
    if (automatic) done?.();
  } };
  return { instance, patches, callbacks };
}
function mountComponentHost(component, options = {}, properties = {}, hostOptions) {
  mountComponent(component, options);
  const definition = componentDefinition;
  const h = host(properties, hostOptions);
  definition.lifetimes.attached.call(h.instance);
  return { ...h, definition };
}

test('component mounts one local frame after attached without flushing other owners or pages', () => {
  let effects = 0, cleanup = 0, setTitle;
  const dispose = createRoot(dispose => { createEffect(() => 1, () => { effects++; }); return dispose; });
  mountPage(() => template('page', { pending: () => true }, {}, {}));
  const p = host();
  pageDefinition.onLoad.call(p.instance, {});
  const Comp = () => {
    const [title, write] = createSignal('before'); setTitle = write;
    onCleanup(() => { cleanup++; });
    onAttached(() => { setTitle('attached'); });
    return template('card', { title }, {}, {});
  };
  const c = mountComponentHost(Comp);
  assert.deepEqual(c.patches, [{ __sm: { t: 'card', title: 'before' } }]);
  assert.equal(effects, 0);
  flush();
  assert.equal(effects, 1);
  assert.equal(p.instance.data.__sm.pending, true);
  assert.deepEqual(c.instance.data.__sm, { t: 'card', title: 'attached' });
  c.definition.lifetimes.detached.call(c.instance); pageDefinition.onUnload.call(p.instance); dispose();
  assert.equal(cleanup, 1);
});

test('component initialization inside an action does not need global flush', async () => {
  const c = mountComponentHost(() => template('card', { value: () => 7 }, {}, {}));
  assert.deepEqual(c.patches, [{ __sm: { t: 'card', value: 7 } }]);
  assert.deepEqual(c.instance.data.__sm, { t: 'card', value: 7 });
  c.definition.lifetimes.detached.call(c.instance);
});

test('upstream memo errors preserve identity in onError and recover on the normal effect queue', () => {
  const original = new Error('source failed'), errors = [];
  let setFailed;
  const c = mountComponentHost(() => {
    const [failed, write] = createSignal(true); setFailed = write;
    const value = createMemo(() => { if (failed()) throw original; return 9; });
    return template('card', { value }, {}, {});
  }, { onError: error => errors.push(error) });
  flush();
  assert.equal(errors.length, 1); assert.equal(errors[0], original);
  setFailed(false); flush();
  assert.equal(c.instance.data.__sm.value, 9);
  assert.equal(errors.length, 1);
  c.definition.lifetimes.detached.call(c.instance);
});

test('synchronous native props notification is retained and duplicate callbacks cannot release newer frames', () => {
  const c = mountComponentHost(props => template('card', { value: () => props.amount }, {}, {}),
    { properties: { amount: Number } }, { amount: 1 });
  assert.equal(c.instance.data.__sm.value, 1);
  const send = c.instance.setData;
  c.instance.setData = function (patch, done) {
    send.call(this, patch, done);
    if (c.patches.length === 1) {
      this.properties.amount = 2;
      notifyObservers(c.definition, this, ['amount']);
    }
  };
  // Update after the first frame with the synchronous observer already installed.
  c.instance.properties.amount = 2; notifyObservers(c.definition, c.instance, ['amount']);
  flush();
  c.callbacks.shift()?.();
  flush();
  assert.equal(c.instance.data.__sm.value, 2);
  c.instance.properties.amount = 3; notifyObservers(c.definition, c.instance, ['amount']); flush();
  assert.equal(c.instance.data.__sm.value, 3);
  c.definition.lifetimes.detached.call(c.instance);
  flush();
});

test('throwing attached hook disposes without submitting a frame', () => {
  let cleaned = 0;
  mountComponent(() => {
    onCleanup(() => { cleaned++; });
    onAttached(() => { throw new Error('hook'); });
    return template('card', { value: () => 1 }, {}, {});
  });
  const definition = componentDefinition, h = host();
  assert.throws(() => definition.lifetimes.attached.call(h.instance), /hook/);
  assert.equal(h.patches.length, 0); assert.equal(cleaned, 1);
  assert.equal('__sm_event' in h.instance, false);
});

test('failed initial native frame retries all channels on a later update and ignores its late callback', () => {
  let setCount;
  const errors = [];
  mountComponent(props => {
    const [count, write] = createSignal(0); setCount = write;
    return template('card', { count, title: () => 'retained' }, {}, {});
  }, { onError: error => errors.push(error) });
  const definition = componentDefinition, h = host({}, { automatic: false });
  const send = h.instance.setData;
  h.instance.setData = function (patch, done) {
    send.call(this, patch, done);
    if (h.patches.length === 1) throw new Error('native failure');
  };
  definition.lifetimes.attached.call(h.instance); flush();
  assert.equal(errors.length, 1); assert.equal(h.patches.length, 1);
  setCount(1); flush();
  assert.equal(h.patches.length, 2);
  assert.deepEqual(h.instance.data.__sm, { t: 'card', count: 1, title: 'retained' });
  const failed = h.callbacks.shift(); failed?.();
  setCount(2); flush(); assert.equal(h.patches.length, 2, 'the in-flight retry holds the next update');
  h.callbacks.shift()?.(); flush(); assert.equal(h.patches.length, 3);
  assert.equal(h.instance.data.__sm.count, 2);
  definition.lifetimes.detached.call(h.instance);
});

test('props signals stay reactive without rerunning setup and own state does not reread them', () => {
  let setupCount = 0, reads = 0, setTick;
  const c = mountComponentHost(props => {
    setupCount++;
    const [tick, write] = createSignal(0); setTick = write;
    return template('card', {
      doubled: () => { reads++; return props.value * 2; },
      tick,
    }, {}, {});
  }, { properties: { value: Number } }, { value: 2 });
  assert.equal(setupCount, 1); assert.equal(reads, 1);
  assert.equal(c.instance.data.__sm.doubled, 4);
  c.instance.properties.value = 3; notifyObservers(c.definition, c.instance, ['value']); flush();
  assert.equal(setupCount, 1);
  assert.equal(c.instance.data.__sm.doubled, 6);
  const before = reads;
  setTick(1); flush();
  assert.equal(c.instance.data.__sm.tick, 1);
  assert.equal(reads, before, 'Own state updates do not reread unrelated property bindings');
  c.definition.lifetimes.detached.call(c.instance);
});

test('component observers watch scalars at the top level and containers deeply', () => {
  let reads = 0, updates = 0;
  mountComponent(props => template('card', { value: () => {
    reads++;
    return [props.count, props.label, props.info.amount, props.entries[0], props.any];
  } }, {}, {}), { properties: {
    count: Number,
    label: { type: String, optionalTypes: [Number] },
    info: { type: Object, optionalTypes: [String] },
    entries: Array,
    any: { type: null },
  } });
  const definition = componentDefinition;
  assert.deepEqual(Object.keys(definition.observers).sort(), ['any.**', 'count', 'entries.**', 'info.**', 'label']);
  const h = host({ count: 1, label: 2, info: { amount: 3 }, entries: [4], any: 5 });
  const originalSetData = h.instance.setData;
  h.instance.setData = function (...args) { updates++; return originalSetData.apply(this, args); };
  notifyObservers(definition, h.instance, ['count']); // Native notifications can precede attached.
  definition.lifetimes.attached.call(h.instance); flush();
  assert.deepEqual(h.instance.data.__sm.value, [1, 2, 3, 4, 5]);
  const baseline = reads;
  h.instance.properties.count = 10;
  notifyObservers(definition, h.instance, ['count']); flush();
  assert.equal(h.instance.data.__sm.value[0], 10);
  assert.equal(reads, baseline + 1);
  h.instance.properties.info.amount = 30;
  h.instance.properties.entries[0] = 40;
  notifyObservers(definition, h.instance, ['info.amount', 'entries[0]']); flush();
  assert.equal(h.instance.data.__sm.value[2], 30);
  assert.equal(h.instance.data.__sm.value[3], 40);
  h.instance.properties.item = undefined;
  h.instance.properties.label = 20;
  notifyObservers(definition, h.instance, ['label']); flush();
  assert.equal(h.instance.data.__sm.value[1], 20);
  definition.lifetimes.detached.call(h.instance);
  const count = updates;
  h.instance.properties.info.amount = 50;
  notifyObservers(definition, h.instance, ['info.amount']); flush();
  assert.equal(updates, count);
});

test('property observers retain nested object and array writes even with identical references', () => {
  let reads = 0;
  const c = mountComponentHost(props => template('card', { value: () => {
    reads++; return [props.item.amount, props.rows[0], props.flag];
  } }, {}, {}), { properties: { item: Object, rows: Array, flag: Boolean } },
  { item: { amount: 1 }, rows: [2], flag: false });
  notifyObservers(c.definition, c.instance, ['item']);
  flush();
  c.instance.properties.item.amount = 3;
  c.instance.properties.rows[0] = 4;
  notifyObservers(c.definition, c.instance, ['item.amount', 'rows[0]']); flush();
  assert.deepEqual(c.instance.data.__sm.value, [3, 4, false]);
  c.instance.properties.flag = true;
  notifyObservers(c.definition, c.instance, ['flag']); flush();
  assert.deepEqual(c.instance.data.__sm.value, [3, 4, true]);
  assert.equal(reads, 3);
  c.definition.lifetimes.detached.call(c.instance);
  const before = reads;
  c.instance.properties.item.amount = 5;
  notifyObservers(c.definition, c.instance, ['item.amount']); flush();
  assert.equal(reads, before);
});

test('components without properties do not subscribe to native data notifications', () => {
  let reads = 0;
  const c = mountComponentHost(() => template('card', { value: () => ++reads }, {}, {}));
  assert.deepEqual(Object.keys(c.definition.observers), []);
  notifyObservers(c.definition, c.instance, ['value']); flush();
  assert.equal(reads, 1);
  c.definition.lifetimes.detached.call(c.instance);
});

test('invalid native values report errors and recover without poisoning the queue', () => {
  const errors = [];
  let setValue;
  const c = mountComponentHost(() => {
    const [value, write] = createSignal(NaN); setValue = write;
    return template('card', { value }, {}, {});
  }, { onError: error => errors.push(error) });
  flush();
  assert.equal(errors.length, 1);
  setValue('ok'); flush();
  assert.equal(c.instance.data.__sm.value, 'ok');
  setValue(NaN); flush();
  assert.equal(errors.length, 2);
  setValue('next'); flush();
  assert.equal(c.instance.data.__sm.value, 'next');
  c.definition.lifetimes.detached.call(c.instance);
});

test('settled component writes share one page drawing boundary through the TSX renderer', () => {
  const events = [], callbacks = [];
  let depth = 0, setA, setB;
  const makeHost = name => ({ data: {}, properties: {},
    getPageId: () => 'page',
    groupSetData(callback) { events.push({ group: name }); depth++; try { callback(); } finally { depth--; } },
    setData(patch, done) { events.push({ name, patch: clone(patch), depth }); callbacks.push(done); done?.(); } });
  mountComponent(() => { const [value, write] = createSignal(0); setA = write; return template('card', { value }, {}, {}); });
  const defA = componentDefinition, a = makeHost('a');
  mountComponent(() => { const [value, write] = createSignal(0); setB = write; return template('card', { value }, {}, {}); });
  const defB = componentDefinition, b = makeHost('b');
  defA.lifetimes.attached.call(a); defB.lifetimes.attached.call(b);
  flush(); events.length = 0; callbacks.length = 0;
  setA(1); setB(2); flush();
  assert.equal(events.filter(event => event.group).length, 1);
  assert.equal(events.filter(event => event.name).length, 2);
  assert.deepEqual(events.filter(event => event.name).map(event => event.depth), [1, 1]);
  defA.lifetimes.detached.call(a); defB.lifetimes.detached.call(b);
});

test('mountPage renders independently per host and exposes event relays only while mounted', () => {
  const writers = [];
  mountPage(() => {
    const [count, write] = createSignal(0); writers.push(write);
    return template('page', { count }, {}, {});
  });
  const a = host(), b = host();
  pageDefinition.onLoad.call(a.instance, {}); pageDefinition.onLoad.call(b.instance, {}); flush();
  const relay = a.instance.__sm_event;
  assert.equal(typeof relay, 'function');
  writers[0](1); flush();
  assert.equal(a.instance.data.__sm.count, 1);
  assert.equal(b.instance.data.__sm.count, 0);
  pageDefinition.onUnload.call(a.instance);
  assert.equal(a.instance.__sm_event, undefined);
  relay({ type: 'tap', currentTarget: { dataset: {} } });
  writers[1](2); flush();
  assert.equal(b.instance.data.__sm.count, 2);
  pageDefinition.onUnload.call(b.instance);
});

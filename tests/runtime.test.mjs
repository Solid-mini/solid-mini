import test from 'node:test';
import assert from 'node:assert/strict';
import {
  definePage, defineComponent, createSignal, createRoot,
  onCleanup, onLoad, onReady, onShow, onHide, onUnload, onAttached, onDetached,
  useInstance, flush, getOwner, runWithOwner,
} from '../dist/index.js';

let pageDefinition;
let componentDefinition;
globalThis.Page = options => { pageDefinition = options; };
globalThis.Component = options => { componentDefinition = options; };

function host({ properties } = {}) {
  const patches = [];
  const callbacks = [];
  const instance = {
    data: {},
    ...(properties ? { properties } : {}),
    setData(patch, done) {
      patches.push(JSON.parse(JSON.stringify(patch)));
      if (typeof done === 'function') callbacks.push(done);
      done?.();
    },
  };
  return { instance, patches, callbacks };
}
function page(setup) {
  definePage(setup);
  const native = pageDefinition;
  const mock = host();
  return { ...mock, native, load: (query = {}) => native.onLoad.call(mock.instance, query),
    unload: () => native.onUnload.call(mock.instance) };
}

test('deferred child hooks inherit their owner host even during another page setup', () => {
  let owner, disposeChild;
  const shown = [];
  const first = page(() => { owner = getOwner(); });
  first.load();
  const second = page(() => {
    assert.equal(useInstance(), second.instance);
    runWithOwner(owner, () => createRoot(dispose => {
      disposeChild = dispose;
      assert.equal(useInstance(), first.instance);
      onShow(() => shown.push('first'));
    }));
    onShow(() => shown.push('second'));
  });
  second.load();
  first.native.onShow.call(first.instance);
  assert.deepEqual(shown, ['first']);
  second.native.onShow.call(second.instance);
  assert.deepEqual(shown, ['first', 'second']);
  disposeChild();
  first.native.onShow.call(first.instance);
  assert.deepEqual(shown, ['first', 'second']);
  second.unload(); first.unload();
});

test('methods mount on the host, run unowned and disappear after unload', () => {
  let read, cleanup = 0;
  const p = page(() => {
    const [value, write] = createSignal(0); read = value;
    onCleanup(() => { cleanup++; });
    return { methods: {
      increment() {
        assert.equal(this, p.instance);
        assert.equal(getOwner(), null);
        write(n => n + 1);
      },
    } };
  });
  p.load();
  const saved = p.instance.increment;
  saved(); flush();
  assert.equal(read(), 1);
  p.unload();
  assert.equal(cleanup, 1);
  assert.equal('increment' in p.instance, false);
  saved();
  p.unload();
  assert.equal(cleanup, 1);
});

test('page hooks run in order unowned, and throwing unload still releases resources', () => {
  const order = [];
  const p = page(query => {
    assert.equal(useInstance(), p.instance);
    onLoad(q => { assert.equal(q, query); assert.equal(getOwner(), null); order.push('load'); });
    onReady(() => { order.push('ready'); }); onShow(() => { order.push('show'); });
    onHide(() => { order.push('hide'); });
    onUnload(() => { order.push('unload'); throw new Error('hook failure'); });
    onCleanup(() => { order.push('cleanup'); });
  });
  p.load();
  p.native.onShow.call(p.instance); p.native.onReady.call(p.instance);
  p.native.onHide.call(p.instance);
  assert.throws(p.unload, /hook failure/);
  assert.deepEqual(order, ['load', 'show', 'ready', 'hide', 'unload', 'cleanup']);
  p.unload();
});

test('failed setup and load hook clean roots and installed methods', () => {
  let cleaned = 0;
  const p = page(() => { onCleanup(() => { cleaned++; }); throw new Error('setup'); });
  assert.throws(p.load, /setup/); assert.equal(cleaned, 1);
  const q = page(() => {
    onCleanup(() => { cleaned++; }); onLoad(() => { throw new Error('load'); });
    return { methods: { tap() {} } };
  });
  assert.throws(q.load, /load/); assert.equal(cleaned, 2);
  assert.equal('tap' in q.instance, false);
});

test('throwing attached hook disposes component roots and installed methods', () => {
  let cleaned = 0, attached = 0;
  defineComponent({ setup() {
    onCleanup(() => { cleaned++; });
    onAttached(() => { attached++; throw new Error('hook'); });
    return { methods: { change() {} } };
  } });
  const native = componentDefinition;
  const c = host();
  assert.throws(() => native.lifetimes.attached.call(c.instance), /hook/);
  assert.equal(cleaned, 1); assert.equal(attached, 1);
  assert.equal('change' in c.instance, false);
  native.lifetimes.detached.call(c.instance);
  assert.equal(cleaned, 1);
});

test('methods reject reserved native members, unsafe keys and non-functions', () => {
  for (const bindings of [
    { methods: { setData() {} } },
    { methods: { tap: 1 } },
    { methods: JSON.parse('{"__proto__":null}') },
  ]) {
    const p = page(() => bindings);
    assert.throws(p.load, TypeError);
  }
  assert.throws(() => onShow(() => {}), /synchronously/);
  assert.throws(useInstance, /synchronously/);
  const p = page(() => { onAttached(() => {}); });
  assert.throws(p.load, /synchronously/);
});

test('instance root outlives owner that synchronously mounted it', () => {
  let cleanup = 0;
  const p = page(() => { onCleanup(() => { cleanup++; }); });
  const disposeOuter = createRoot(dispose => { p.load(); return dispose; });
  disposeOuter(); flush();
  assert.equal(cleanup, 0);
  p.unload(); assert.equal(cleanup, 1);
});

test('unowned method wrapper allows setters even when called by another owner', () => {
  let read;
  const p = page(() => {
    const [value, set] = createSignal(0); read = value;
    return { methods: { tap: () => { set(1); } } };
  });
  p.load();
  const dispose = createRoot(d => { p.instance.tap(); return d; });
  dispose(); flush(); assert.equal(read(), 1); p.unload();
});

test('component lifecycle hooks run in order and cleanup runs on detach', () => {
  let setupCount = 0, cleaned = 0;
  const events = [];
  defineComponent({ setup() {
    setupCount++;
    onAttached(() => events.push('attached')); onReady(() => events.push('ready'));
    onShow(() => events.push('show')); onHide(() => events.push('hide'));
    onDetached(() => events.push('detached')); onCleanup(() => { cleaned++; });
  } });
  const native = componentDefinition;
  const { instance } = host({ properties: {} });
  native.lifetimes.attached.call(instance); flush();
  native.lifetimes.ready.call(instance); native.pageLifetimes.show.call(instance);
  native.pageLifetimes.hide.call(instance); native.lifetimes.detached.call(instance);
  assert.equal(setupCount, 1); assert.equal(cleaned, 1);
  assert.deepEqual(events, ['attached', 'ready', 'show', 'hide', 'detached']);
});

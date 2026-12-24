import test from 'node:test';
import assert from 'node:assert/strict';
import { createSignal, onCleanup, flush } from '../dist/index.js';
import { mountComponent, mountPage, template } from '../dist/renderer.js';

let pageDefinition, componentDefinition;
globalThis.Page = definition => { pageDefinition = definition; };
globalThis.Component = definition => { componentDefinition = definition; };

// Keep old source setters, callbacks and methods alive deliberately: disposal must
// stop subscription work, not merely make the native method unreachable.
for (const kind of ['page', 'component']) {
  test(`${kind}: 30 mount/unmount cycles release subscriptions and restore host methods`, () => {
    const metrics = { reads: 0, cleanups: 0 };
    const sources = [];
    const callbacks = [];
    let calls = 0;
    const setup = () => {
      onCleanup(() => { metrics.cleanups++; });
      const values = Array.from({ length: 20 }, (_, id) => {
        const [value, write] = createSignal(id);
        sources.push(write);
        return value;
      });
      return template('probe', { value: () => {
        metrics.reads += values.length;
        return values.map(value => value());
      } }, {}, {});
    };
    if (kind === 'page') mountPage(setup);
    else mountComponent(setup);

    const mount = kind === 'page' ? pageDefinition.onLoad : componentDefinition.lifetimes.attached;
    const unload = kind === 'page' ? pageDefinition.onUnload : componentDefinition.lifetimes.detached;
    const savedMethods = [];
    for (let cycle = 0; cycle < 30; cycle++) {
      const host = { data: {}, properties: {}, setData(_patch, callback) { calls++; callbacks.push(callback); } };
      mount.call(host, {}); flush();
      assert.equal(metrics.reads, (cycle + 1) * 20);
      savedMethods.push(host.__sm_event);
      unload.call(host); unload.call(host);
      assert.equal(host.__sm_event, undefined);
      const readsBefore = metrics.reads;
      for (const set of sources) set(200 + cycle);
      for (const saved of savedMethods) saved({ type: 'tap', currentTarget: { dataset: {} } });
      for (const callback of callbacks) { callback(); callback(); }
      flush();
      assert.equal(metrics.reads, readsBefore, 'Disposed subscriptions perform no reads');
      assert.equal(calls, cycle + 1, 'Old callbacks and methods submit no work');
      assert.equal(metrics.cleanups, cycle + 1);
    }
  });
}

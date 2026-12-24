import assert from 'node:assert/strict';
import vm from 'node:vm';
import path from 'node:path';
import { readFileSync } from 'node:fs';

export function appGuest(output) {
  const pages = [], components = [], errors = [], cache = new Map();
  let app;
  const context = vm.createContext({
    Page: value => pages.push(value), Component: value => components.push(value),
    App: value => { app = value; }, getApp: () => app,
    console: { log() {}, warn() {}, error: (...args) => errors.push(args) },
  });
  function load(filename) {
    filename = path.resolve(filename);
    if (cache.has(filename)) return cache.get(filename).exports;
    const module = { exports: {} }; cache.set(filename, module);
    const run = vm.runInContext(`(function(require,module,exports){${readFileSync(filename, 'utf8')}\n})`, context, { filename });
    run(specifier => {
      assert(specifier.startsWith('.'), `Unexpected external ${specifier}`);
      return load(path.resolve(path.dirname(filename), specifier));
    }, module, module.exports);
    return module.exports;
  }
  load(path.join(output.outdir, 'app.js'));
  const runtime = load(output.runtime);
  function host(properties = {}, automatic = true) {
    const patches = [], callbacks = [], events = [];
    const target = { properties: vm.runInContext(`JSON.parse(${JSON.stringify(JSON.stringify(properties))})`, context),
      data: {}, setData(patch, done) {
        const value = JSON.parse(JSON.stringify(patch)); patches.push(value);
        for (const [key, item] of Object.entries(value)) {
          const parts = key.replace(/\[(\d+)\]/g, '.$1').split('.');
          let data = this.data;
          for (const part of parts.slice(0, -1)) data = data[part] ??= {};
          data[parts.at(-1)] = item;
        }
        callbacks.push(done); if (automatic) done();
      }, triggerEvent(name, detail) { events.push({ name, detail: JSON.parse(JSON.stringify(detail)) }); } };
    return { target, patches, callbacks, events };
  }
  return { pages, components, load, runtime, host, errors, cache, context, get app() { return app; } };
}

import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

const [directoryText, mode, countText, expectation] = process.argv.slice(2), count = Number(countText);
const directory = path.resolve(directoryText);
const results = [];
for (let sample = -4; sample < 16; sample++) {
  let definition, bytes = 0, calls = 0;
  const controls = { count }, errors = [], patches = [], cache = new Map();
  const context = vm.createContext({ __bench: controls, Page: value => { definition = value; },
    console: { error: (...args) => errors.push(args), warn() {} } });
  function load(filename) {
    filename = path.resolve(filename); if (cache.has(filename)) return cache.get(filename).exports;
    const module = { exports: {} }; cache.set(filename, module);
    const fn = vm.runInContext(`(function(require,module,exports){${readFileSync(filename, 'utf8')}\n})`, context);
    fn(specifier => { assert(specifier.startsWith('.')); return load(path.resolve(path.dirname(filename), specifier)); }, module, module.exports);
    return module.exports;
  }
  const host = { data: {}, setData(patch, done) {
    const encoded = JSON.stringify(patch); bytes += Buffer.byteLength(encoded); calls++;
    const value = JSON.parse(encoded); patches.push(Object.keys(value));
    for (const [key, item] of Object.entries(value)) {
      const parts = key.replace(/\[(\d+)\]/g, '.$1').split('.'); let cursor = this.data;
      for (const part of parts.slice(0, -1)) cursor = cursor[part] ??= {};
      cursor[parts.at(-1)] = item;
    }
    done?.();
  } };
  const start = performance.now();
  load(path.join(directory, mode, 'index.js'));
  const runtime = cache.get(path.join(directory, 'vendor/solid-mini.js'))?.exports;
  const evaluated = performance.now();
  definition.onLoad.call(host, {}); runtime?.flush();
  const installed = performance.now(), initialBytes = bytes, initialCalls = calls;
  assert.equal(initialCalls, 1, 'The complete initial list must be submitted once');
  let list;
  function find(value) {
    if (!value || typeof value !== 'object') return;
    if (value.t === 'sm_list') { list = value; return; }
    for (const child of Object.values(value)) find(child);
  }
  const readValues = () => {
    if (mode !== 'tsx') return host.data.rows.map(row => row.value);
    const root = host.data.__sm;
    const tuples = root?.v0;
    if (Array.isArray(tuples) && Array.isArray(tuples[0])) return tuples.map(item => item[item.length - 1]);
    if (root && Array.isArray(tuples)) {
      let values = tuples;
      for (const key of Object.keys(root)) {
        if (!/^v\d+$/.test(key) || !Array.isArray(root[key]) || Array.isArray(root[key][0])) continue;
        values = root[key];
      }
      return values;
    }
    find(host.data.__sm); return list.items.map(item => item.node.c0.v);
  };
  assert.deepEqual(readValues(), Array.from({ length: count }, (_, id) => id));
  const durations = [];
  for (let i = 0; i < 30; i++) {
    const before = calls, start = performance.now();
    controls.update(10000 + i); runtime?.flush();
    durations.push(performance.now() - start);
    assert.equal(calls, before + 1, 'One single-row update must make one submission');
    const values = readValues(); assert.equal(values[Math.floor(count / 2)], 10000 + i);
    assert.equal(values[0], 0); assert.equal(values.at(-1), count - 1);
    const paths = patches.at(-1);
    assert(paths.length > 0 && paths.length <= (mode === 'tsx' ? 2 : 1), 'Update must remain sparse');
    if (mode === 'tsx' && expectation === 'leaves') {
      assert(paths.every(key => /\.node\.(v1|c0\.v)$/.test(key) || /^__sm\.v\d+\[\d+\]$/.test(key)), 'TSX must send changed leaves or one tuple row');
    }
  }
  definition.onUnload?.call(host);
  assert.deepEqual(errors, []);
  if (sample >= 0) results.push({ evaluateMs: evaluated - start, installMs: installed - evaluated,
    firstFrameMs: installed - start, initialBytes, initialCalls, updateMs: durations,
    updateBytes: (bytes - initialBytes) / 30, updateCalls: calls - initialCalls, lastPaths: patches.at(-1) });
}
process.stdout.write(JSON.stringify({ mode, count, samples: results }));

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { collectRuntimeUsageFromCode } from '../compiler/bundler.mjs';
import { buildApp, buildRuntime } from '../compiler/index.mjs';
import { appGuest } from './helpers/app-guest.mjs';
import ts from 'typescript-compiler';
import vm from 'node:vm';

const directory = await mkdtemp(path.join(tmpdir(), 'solid-mini-runtime-usage-'));
test.after(() => rm(directory, { recursive: true, force: true }));

test('runtime usage follows resolved symbols and keeps an escaping or computed namespace intact', () => {
  const toEsmDef = 'var __toESM = (mod, isNodeMode) => (mod && mod.__esModule ? mod : Object.defineProperty({}, "default", { value: mod }));';
  const read = (code, opts) => collectRuntimeUsageFromCode(code, './vendor.js', opts);
  assert.deepEqual(read('var s = require("./vendor.js"); s.createSignal(); function f(s) { return s.unrelated; }'), ['createSignal', 'flush']);
  assert.deepEqual(read(toEsmDef + 'var s = __toESM(require("./vendor.js")); s["Show"];', { hasRolldownRuntime: true }), ['Show', 'flush']);
  assert.deepEqual(read(toEsmDef + 'var s = __toESM(require("./vendor.js"), 1); s["Show"];', { hasRolldownRuntime: true }), ['Show', 'flush']);
  assert.equal(read('var s = helper(require("./vendor.js")); s["Show"];'), undefined);
  assert.equal(read(toEsmDef + 'var s = __toESM(require("./vendor.js")); consume(s);', { hasRolldownRuntime: true }), undefined);
  assert.equal(read('var s = require("./vendor.js"); s[key];'), undefined);
  assert.deepEqual(read('var s = require("./vendor.js"); s.createSignal(); function inner() { function s() { return s.nope(); } return s; }'), ['createSignal', 'flush']);
  assert.deepEqual(read('var s = require("./vendor.js"); s.createSignal(); { class s { method() { return s.nope; } } }'), ['createSignal', 'flush']);
  assert.deepEqual(read('var s = require("./vendor.js"); s.createSignal(); for (const s of []) s.nope();'), ['createSignal', 'flush']);
  assert.deepEqual(read('var s = require("./vendor.js"); s.createSignal(); for (const { s } of []) s.nope();'), ['createSignal', 'flush']);
});

test('subPackages keep the main page in app.pages and the rest under the package root', async () => {
  const root = path.join(directory, 'packages');
  await mkdir(root);
  await writeFile(path.join(root, 'home.tsx'), `import { createSignal } from 'solid-js';
    export default function Home() { const [value] = createSignal(1); return <text>{value()}</text>; }`);
  await writeFile(path.join(root, 'extra.tsx'), `export default function Extra() { return <text>extra</text>; }`);
  const output = await buildApp({ root, outdir: 'build', pages: {
    'pages/home/index': { entry: 'home.tsx' },
    'pkg/pages/extra/index': { entry: 'extra.tsx' },
  }, app: { pages: ['pages/home/index'], subPackages: [{ root: 'pkg', pages: ['pages/extra/index'] }] } });
  const app = JSON.parse(await readFile(path.join(output.outdir, 'app.json'), 'utf8'));
  assert.deepEqual(app.pages, ['pages/home/index']);
  assert.deepEqual(app.subPackages, [{ root: 'pkg', pages: ['pages/extra/index'] }]);
  assert.equal(typeof output.entries['pkg/pages/extra/index'].javascript, 'string');
});

test('application runtime keeps imports from app and pages, prunes unused APIs, and executes when minified', async () => {
  await writeFile(path.join(directory, 'home.tsx'), `import { createSignal, Errored } from 'solid-js';
    export default function Home() { const [value] = createSignal(7); return <text>{value()}</text>; }`);
  await writeFile(path.join(directory, 'app.ts'), `import { createMemo } from '@solid-mini/solid-mini'; App({ createMemo });`);
  const output = await buildApp({ root: directory, outdir: 'build', minify: true,
    pages: { 'pages/home/index': { entry: 'home.tsx' } }, appEntry: 'app.ts' });
  const g = appGuest(output); g.load(output.entries['pages/home/index'].javascript);
  const host = g.host(); g.pages[0].onLoad.call(host.target, {}); g.runtime.flush();
  assert.equal(typeof g.app.createMemo, 'function');
  assert.equal(typeof g.runtime.createSignal, 'function');
  assert.equal(g.runtime.Errored, undefined);
  assert.equal(g.runtime.mountComponent, undefined);
  assert.equal(host.target.data.__sm.c0.v, 7);
  assert.deepEqual(g.errors, []);
  assert((await readFile(output.runtime)).length > 0);
});

test('all pinned public non-hydration Solid values are exported by the mini runtime and root entry', async () => {
  const source = path.resolve('node_modules/solid-js/types/index.d.ts');
  const program = ts.createProgram([source, path.resolve('src/index.ts')], {
    module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, skipLibCheck: true,
  });
  const checker = program.getTypeChecker();
  const exportsOf = filename => checker.getExportsOfModule(checker.getSymbolAtLocation(program.getSourceFile(filename)));
  const excluded = new Set(['Hydration', 'NoHydration', 'enableHydration', 'isHydratable', 'isHydrating', 'onHydrationEnd']);
  const names = exportsOf(source).filter(symbol => {
    const target = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
    return target.flags & ts.SymbolFlags.Value && !excluded.has(symbol.name);
  }).map(symbol => symbol.name).sort();
  assert(names.length >= 60, `Unexpected upstream API set: ${names}`);
  const root = new Set(exportsOf(path.resolve('src/index.ts')).map(symbol => symbol.name));
  const result = await buildRuntime({ outfile: path.join(directory, 'all.cjs'),
    development: process.execArgv.includes('--conditions=development') });
  const runtime = { exports: {} };
  vm.runInNewContext(await readFile(result.file, 'utf8'), { module: runtime, exports: runtime.exports, console });
  for (const name of names) {
    assert(root.has(name), `Missing root declaration: ${name}`);
    assert(Object.hasOwn(runtime.exports, name), `Missing shared export: ${name}`);
  }
  assert(!result.inputs.some(input => /(?:server|solid-js\/web|@solidjs\/web)/.test(input)), result.inputs.join('\n'));
  assert.equal(result.inputs.filter(input => /@solidjs\/signals\/dist\/(?:dev\.js|prod\/index\.js)$/.test(input)).length, 1);
});

test('attribution and refresh subpaths share the engine without pulling unused tooling into ordinary pages', async () => {
  const development = process.execArgv.includes('--conditions=development');
  await writeFile(path.join(directory, 'tools.tsx'), `
    import { createSignal, getOwner } from 'solid-js';
    import { getOwner as signalOwner } from '@solidjs/signals';
    import { attribution as a } from 'solid-js/attribution';
    import { attribution as b } from '@solidjs/signals/attribution';
    import { configureRefresh } from 'solid-js/refresh';
    export default function Tools() {
      App({ same: a === b && getOwner() === signalOwner(), configureRefresh });
      const [value] = createSignal(1); return <text>{value()}</text>;
    }`);
  await writeFile(path.join(directory, 'tools-app.ts'), `
    import { attribution } from 'solid-js/attribution';
    import { attribution as other } from '@solidjs/signals/attribution';
    import { configureRefresh } from 'solid-js/refresh';
    App({ same: attribution === other, configureRefresh });`);
  const output = await buildApp({ root: directory, outdir: 'tools-build', development,
    pages: { 'pages/tools/index': { entry: 'tools.tsx' } }, appEntry: 'tools-app.ts' });
  const g = appGuest(output);
  assert.equal(g.app.same, true); assert.equal(typeof g.app.configureRefresh, 'function');
  assert.equal(g.cache.size, 2, 'App subpath imports must use the shared vendor');
  g.load(output.entries['pages/tools/index'].javascript);
  const host = g.host(); g.pages[0].onLoad.call(host.target, {}); g.runtime.flush();
  assert.equal(g.app.same, true); assert.equal(typeof g.app.configureRefresh, 'function'); assert.deepEqual(g.errors, []);
  await writeFile(path.join(directory, 'plain.tsx'), 'export default () => <text>plain</text>;');
  const plain = await buildApp({ root: directory, outdir: 'plain-build', development,
    pages: { 'pages/plain/index': { entry: 'plain.tsx' } } });
  const code = await readFile(plain.runtime, 'utf8');
  assert(!code.includes('configureRefresh')); assert(!code.includes('function attribution'));
});

test('observe configuration selects one observable client engine across App, page and renderer', async () => {
  await writeFile(path.join(directory, 'observe-app.ts'), `import { OBSERVE } from 'solid-js'; App({ observe: OBSERVE });`);
  await writeFile(path.join(directory, 'observe.tsx'), `
    import { OBSERVE, createSignal, Loading, createMemo } from 'solid-js';
    import { getOwner } from '@solidjs/signals';
    import { attribution } from 'solid-js/attribution';
    export default function Page() {
      const [value] = createSignal(1); const ready = createMemo(async () => value());
      return <Loading fallback={<text>pending</text>}><text>{ready()}</text></Loading>;
    }`);
  const output = await buildApp({ root: directory, outdir: 'observe-build', observe: true,
    appEntry: 'observe-app.ts', pages: { 'pages/observe/index': { entry: 'observe.tsx' } } });
  const g = appGuest(output); assert(g.app.observe);
  g.load(output.entries['pages/observe/index'].javascript);
  const host = g.host(); g.pages[0].onLoad.call(host.target, {}); g.runtime.flush();
  await new Promise(resolve => setImmediate(resolve)); g.runtime.flush();
  assert(host.patches.length > 0); g.pages[0].onUnload.call(host.target); assert.deepEqual(g.errors, []);
  const inputs = output.entries['pages/observe/index'].runtimeInputs;
  assert.equal(inputs.filter(input => /@solidjs\/signals\/dist\/observe\/index\.js$/.test(input)).length, 1);
  assert(!inputs.some(input => /@solidjs\/signals\/dist\/(?:dev\.js|prod\/)/.test(input)));
  await assert.rejects(buildRuntime({ outfile: path.join(directory, 'invalid.cjs'), development: true, observe: true }), /not both/);
});

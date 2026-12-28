import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { buildComponent } from '../compiler/index.mjs';

const require = createRequire(import.meta.url);
const root = new URL('../', import.meta.url);
const read = relative => readFileSync(new URL(relative, root), 'utf8');
const pkg = JSON.parse(read('package.json'));

const exact = value => typeof value === 'string' && !/[\^~*x<> ]|\b(latest|next)\b/.test(value);

test('runtime pins and package boundaries stay exact', () => {
  assert.equal(pkg.private, undefined);
  assert.equal(pkg.engines.node, '>=22.12.0');
  for (const [name, version] of Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })) {
    assert.equal(exact(version), true, `${name}@${version}`);
  }
  assert.equal(pkg.dependencies['solid-js'], '2.0.5');
  assert.equal(pkg.dependencies['@solidjs/signals'], '2.0.5');
  assert.equal(pkg.devDependencies.typescript, '7.0.2');
  assert.equal(pkg.dependencies['typescript-compiler'], 'npm:typescript@6.0.3');
  assert.equal(pkg.dependencies.rolldown, '1.5.1');
  for (const name of Object.keys(pkg.dependencies)) {
    assert.equal(/dom|react|vue/i.test(name), false, name);
  }
  assert.deepEqual(pkg.files, ['dist', 'src', 'compiler', 'skills', 'README.md', 'docs']);
  assert.deepEqual(pkg.exports['./compiler'], { types: './compiler/index.d.ts', import: './compiler/index.mjs' });
  assert.deepEqual(pkg.exports['./tailwind'], { types: './compiler/tailwind.d.ts', import: './compiler/tailwind.mjs' });
  for (const optionalPkg of ['@tailwindcss/postcss', 'tailwindcss', 'postcss', 'autoprefixer', 'weapp-tailwindcss']) {
    assert.equal(pkg.dependencies[optionalPkg], undefined, optionalPkg);
    assert.equal(pkg.peerDependenciesMeta?.[optionalPkg]?.optional, true, optionalPkg);
  }
  assert.equal(JSON.stringify(pkg.exports).includes('benchmarks'), false);
  assert.equal(pkg.scripts['build:example'], undefined);
  assert.equal(pkg.scripts['benchmark:list'], undefined);
  assert.equal(pkg.scripts['benchmark:scaling'], undefined);
});

test('the test script checks both runtime conditions', () => {
  assert.match(pkg.scripts.test, /npm run build && node --conditions=development --test tests\/\*\.test\.mjs && node --test tests\/\*\.test\.mjs/);
});

test('the public entry stays TSX-only and does not export experimental list prototypes', () => {
  const entry = read('src/index.ts');
  for (const name of ['createBatchList', 'column-list', 'window-list', 'batch-list', 'bindList', 'createWindowList', 'ListBinding', 'WindowDeclaration']) {
    assert.equal(entry.includes(name), false, name);
  }
  const runtime = read('src/runtime.ts');
  for (const name of ['DataSources', 'BindingValue', 'diffInto', 'readValue', 'isPlainObject', 'connectBindings']) {
    assert.equal(runtime.includes(name), false, name);
  }
});

test('the compiler parses with the TypeScript 6 alias, not the typecheck package', () => {
  for (const file of ['compiler/index.mjs', 'compiler/recursion.mjs']) {
    assert.match(read(file), /from 'typescript-compiler'/);
    assert.equal(read(file).includes("from 'typescript'"), false, file);
  }
  const compilerPkg = JSON.parse(readFileSync(require.resolve('typescript-compiler/package.json'), 'utf8'));
  assert.equal(compilerPkg.version, '6.0.3');
});

test('deep walks go through trackDeep, and the vendor defines performance.now', () => {
  const binding = read('src/binding.ts');
  assert.match(binding, /export function trackDeep<T>\(value: T\): T \{\s*return value === undefined \? value : deep\(value\);\s*\}/);
  for (const file of ['src/runtime.ts', 'src/list.ts', 'src/renderer.ts', 'src/bridge.ts', 'src/json.ts', 'src/solid.ts']) {
    const calls = read(file).split('\n').filter(line => {
      const code = line.replace(/\/\/.*$/, '').trim();
      return code.includes('deep(');
    });
    assert.deepEqual(calls, [], file);
  }
  assert.match(read('compiler/index.mjs'), /typeof performance === "undefined" \? \{ now: function\(\) \{ return Date\.now\(\); \} \}/);
});

test('a fixed native root with a literal signal paints before JavaScript', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'solid-mini-eager-'));
  try {
    const entry = path.join(directory, 'entry.tsx');
    await writeFile(entry, `import { createSignal } from 'solid-js';
export default function Native() {
  const [selected] = createSignal(false);
  return <view class={selected() ? 'selected' : ''} />;
}
`);
    const built = await buildComponent({ entry, outdir: path.join(directory, 'out') });
    const js = await readFile(built.javascript, 'utf8');
    const wxml = await readFile(built.wxml, 'utf8');
    assert.match(js, /"eager": true/);
    const rootLine = wxml.trim().split('\n').at(-1);
    assert.equal(rootLine.includes('__sm.r'), false);
    assert.equal(rootLine.startsWith('<view '), true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

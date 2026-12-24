import test from 'node:test';
import assert from 'node:assert/strict';
import { SourceMap } from 'node:module';
import { cp, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildApp, compileModule, watchApp } from '../compiler/index.mjs';
import config from '../examples/tsx-app/solid-mini.config.mjs';
import { appGuest } from './helpers/app-guest.mjs';
import { loadConfig } from '../compiler/config.mjs';

const temporary = await mkdtemp(path.join(tmpdir(), 'solid-mini-app-'));
const example = fileURLToPath(new URL('../examples/tsx-app/', import.meta.url));
const options = { ...config, root: example, outdir: path.join(temporary, 'build'),
  development: process.execArgv.includes('--conditions=development') };
const output = await buildApp(options);
test.after(() => rm(temporary, { recursive: true, force: true }));
const plain = value => JSON.parse(JSON.stringify(value));
function record(value, id, wxml) {
  const root = wxml.trim().split('\n').at(-1);
  const templates = new Map([...wxml.matchAll(/<template name="([^"]+)">([\s\S]*?)<\/template>/g)]
    .map(([, name, body]) => [name, body]));
  function find(node) {
    if (!node || typeof node !== 'object') return;
    // A fixed native root carries a ready marker instead of its template name.
    if (node === value && node.r === 1 && root.startsWith('<block wx:if="{{__sm.r}}">')
      && root.includes(`id="${id}"`)) return node;
    if (templates.get(node.t)?.includes(`id="${id}"`)) return node;
    for (const item of Object.values(node)) { const result = find(item); if (result) return result; }
  }
  return find(value);
}
const wxml = await readFile(output.entries['components/counter/index'].wxml, 'utf8');

test('application entries use one client engine, native configuration, and original TSX source maps', async () => {
  assert.deepEqual(Object.keys(output.entries).sort(), ['components/counter/index', 'pages/about/index', 'pages/home/index']);
  assert.equal(Object.keys(output.files).filter(file => file.endsWith('solid-mini.js')).length, 1);
  const json = JSON.parse(await readFile(path.join(output.outdir, 'components/counter/index.json')));
  assert.equal(json.component, true);
  assert.match(wxml, /<slot name="heading">/); assert.match(wxml, /<slot>/);
  const g = appGuest(output);
  for (const entry of Object.values(output.entries)) g.load(entry.javascript);
  assert.equal(g.components.length, 1, 'Imported logical components must not register native components');
  assert.equal(g.pages.length, 2);
  assert.equal(g.cache.size, 5, 'App, two pages, component, and one shared runtime');
  assert.equal(g.components[0].properties.value.name, 'Number');
  assert.equal(g.components[0].options.styleIsolation, 'isolated');
  assert.equal(g.components[0].options.multipleSlots, true);
  const entry = output.entries['components/counter/index'].javascript;
  const code = await readFile(entry, 'utf8');
  const payload = JSON.parse(await readFile(entry + '.map'));
  const map = new SourceMap(payload);
  const lines = code.split('\n');
  const line = lines.findIndex(line => line.includes('host.triggerEvent'));
  const original = map.findEntry(line, lines[line].indexOf('host.triggerEvent'));
  const source = await readFile(path.join(example, 'src/counter.tsx'), 'utf8');
  assert.match(original.originalSource, /counter\.tsx$/);
  assert.equal(original.originalLine, source.split('\n').findIndex(line => line.includes('host.triggerEvent')));
  assert(payload.sourcesContent.includes(source));
  const bindingLine = lines.findIndex(line => line.includes('v0: () => props.value'));
  const binding = map.findEntry(bindingLine, lines[bindingLine].indexOf('props.value'));
  assert.match(binding.originalSource, /CounterLabel\.tsx$/);
  const label = await readFile(path.join(example, 'src/CounterLabel.tsx'), 'utf8');
  assert.equal(binding.originalLine, label.split('\n').findIndex(line => line.includes('data-value={props.value}')));
});

test('native TSX first frame follows attached hooks; props, events, instances and disposal stay isolated', () => {
  const g = appGuest(output); g.load(output.entries['components/counter/index'].javascript);
  const definition = g.components[0], a = g.host({ value: 4, settings: { step: 2 } }, false);
  const send = a.target.setData;
  a.target.setData = function (...args) {
    assert.deepEqual(plain(g.app.events), ['attached'], 'No renderer write before user attached hooks');
    this.setData = send; return send.apply(this, args);
  };
  definition.lifetimes.attached.call(a.target);
  assert.equal(a.patches.length, 1, 'First frame is local and synchronous');
  const label = record(a.target.data.__sm, 'native-local', wxml);
  assert(label, 'Missing logical child');
  assert.match(JSON.stringify(label), /sm_/);
  assert.deepEqual(plain(g.app.events), ['attached'], 'User attached hooks precede the first native write');
  assert(JSON.stringify(a.patches[0]).includes('"v":0'), 'Solid stages attached writes until settlement');
  const b = g.host({ value: 100, settings: { step: 10 } }); definition.lifetimes.attached.call(b.target);
  g.runtime.flush();
  const button = record(a.target.data.__sm, 'native-increment', wxml);
  // A fixed root names its event slots in WXML instead of sending handler ids.
  const fixed = wxml.trim().split('\n').at(-1).match(/<[^>]*id="native-increment"[^>]*>/)?.[0].match(/data-sm-tap="([^"{]+)"/)?.[1];
  assert(fixed ? !('e0' in button) : button.e0, 'A handler id comes from the fixed root or its record, never both');
  const event = { type: 'tap', currentTarget: { dataset: { smTap: fixed ?? button.e0 } }, detail: {} };
  a.target.__sm_event(event); g.runtime.flush();
  assert.deepEqual(a.events, [{ name: 'change', detail: { value: 6 } }]);
  assert.equal(a.patches.length, 1, 'One native request stays in flight');
  a.target.properties.value = 9; a.target.properties.settings.step = 3;
  Object.values(definition.observers)[0].call(a.target); g.runtime.flush();
  a.callbacks[0](); g.runtime.flush();
  assert.equal(a.patches.length, 2);
  a.target.__sm_event(event); g.runtime.flush();
  assert.equal(a.events.at(-1).detail.value, 12);
  assert(JSON.stringify(b.target.data).includes('"v":100'));
  const stale = a.target.__sm_event;
  definition.lifetimes.detached.call(a.target);
  const count = a.patches.length, events = a.events.length;
  stale(event); for (const done of a.callbacks) done(); g.runtime.flush();
  assert.equal(a.patches.length, count); assert.equal(a.events.length, events);
  assert.equal(a.target.__sm_event, undefined);
  definition.lifetimes.detached.call(b.target);
  assert.deepEqual(plain(g.app.events), ['attached', 'attached', 'detached', 'cleanup', 'detached', 'cleanup']);
  assert.deepEqual(g.errors, []);
});

test('throwing attached hook cancels TSX submission without flushing other pages', async () => {
  const entry = path.join(temporary, 'waiting.ts');
  await writeFile(entry, `import { definePage } from '@solid-mini/solid-mini'; App({ definePage });`);
  const g = appGuest(await buildApp({ ...options, appEntry: entry, outdir: path.join(temporary, 'waiting') }));
  let setWaiting;
  g.runtime.mountPage(() => {
    const [waiting, write] = g.runtime.createSignal(true); setWaiting = write;
    return g.runtime.template('page', { waiting }, {}, {});
  });
  const page = g.host(); g.pages[0].onLoad.call(page.target, {});
  const before = page.patches.length;
  setWaiting(false);
  g.runtime.mountComponent(() => {
    g.runtime.onAttached(() => { throw new Error('attached failed'); });
    return 'not submitted';
  });
  const component = g.host();
  assert.throws(() => g.components[0].lifetimes.attached.call(component.target), /attached failed/);
  assert.equal(component.patches.length, 0); assert.equal(page.patches.length, before);
  g.runtime.flush(); assert.equal(component.patches.length, 0); assert.equal(page.patches.length, before + 1);
  g.pages[0].onUnload.call(page.target); assert.deepEqual(g.errors, []);
});

test('build validates routes and component references; compilation failure preserves output and manual edits', async () => {
  await assert.rejects(buildApp({ ...options, app: { pages: ['missing/index'] } }), /every declared page/);
  await assert.rejects(buildApp({ ...options, components: {} }), /Unknown native component/);
  await assert.rejects(buildApp({ ...options, outdir: example }), /source root/);
  const destination = path.join(temporary, 'safe');
  await cp(path.join(example, 'src'), path.join(destination, 'src'), { recursive: true });
  const alias = path.join(temporary, 'safe-alias'); await symlink(destination, alias, 'dir');
  const local = { ...config, root: alias };
  await assert.rejects(buildApp({ ...local, outdir: destination }), /source root/);
  const first = await buildApp(local);
  const guest = appGuest(first);
  guest.load(first.entries['pages/home/index'].javascript);
  assert.equal(guest.pages.length, 1, 'Canonical and symlink source paths must identify the same page entry');
  await writeFile(path.join(destination, 'src/home.tsx'), 'export default () => <div/>;');
  await assert.rejects(buildApp(local), error => {
    assert.match(error.errors[0].text, /home\.tsx:1:.*Unsupported native tag/);
    assert.equal(error.errors[0].location.line, 1); return true;
  });
  assert.equal(await readFile(path.join(first.outdir, 'app.json'), 'utf8'), await readFile(path.join(output.outdir, 'app.json'), 'utf8'));
  await cp(path.join(example, 'src/home.tsx'), path.join(destination, 'src/home.tsx'));
  await writeFile(path.join(first.outdir, 'app.js'), '// handwritten\n');
  await assert.rejects(buildApp(local), /modified outside the builder: app.js/);
  assert.equal(await readFile(path.join(first.outdir, 'app.js'), 'utf8'), '// handwritten\n');
  assert.throws(() => compileModule('export default () => <slot/>;', { page: true }), /Unsupported native tag/);
  assert.throws(() => compileModule('export default () => <view>;', { page: true, filename: 'bad.tsx' }), /bad.tsx:1:/);
});

test('watch rebuilds TSX, imported modules, styles and config, recovers from errors, and removes stale owned files', async () => {
  const destination = path.join(temporary, 'watch');
  await cp(path.join(example, 'src'), path.join(destination, 'src'), { recursive: true });
  let current = { ...config, root: destination }, builds = [], errors = [];
  const watcher = await watchApp(() => current, { interval: 30,
    onBuild: value => builds.push(value), onError: error => errors.push(error) });
  async function until(predicate) {
    const deadline = Date.now() + 10000;
    while (!predicate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 30));
    assert(predicate(), 'Watch did not reach expected state');
  }
  async function save(filename, content) {
    // Model an editor's rename-save without exposing a truncated source to polling.
    await writeFile(filename + '.saving', content);
    await rename(filename + '.saving', filename);
  }
  try {
    const outFile = path.join(builds[0].outdir, 'noise.js');
    await writeFile(outFile, '/* generated */\n');
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(builds.length, 1, 'Writes inside outdir must not rebuild');
    const filename = path.join(destination, 'src/CounterLabel.tsx');
    await save(filename, (await readFile(filename, 'utf8')).replace('本地状态', '局部状态'));
    await until(() => builds.length === 2);
    assert.match(await readFile(builds[1].entries['components/counter/index'].wxml, 'utf8'), /局部状态/);
    const original = await readFile(filename, 'utf8');
    await save(filename, 'export default () => <div/>;');
    await until(() => errors.length === 1);
    assert.equal(builds.length, 2);
    assert.match(await readFile(builds[1].entries['components/counter/index'].wxml, 'utf8'), /局部状态/);
    await save(filename, original); await until(() => builds.length === 3);
    current = { ...current, app: { ...current.app, pages: ['pages/home/index'] }, pages: {
      'pages/home/index': current.pages['pages/home/index'],
    } };
    await save(path.join(destination, 'src/home.wxss'), '.page { color: green; }');
    await until(() => builds.some(build => !Object.hasOwn(build.entries, 'pages/about/index')));
    await assert.rejects(readFile(path.join(builds.at(-1).outdir, 'pages/about/index.js')), { code: 'ENOENT' });
    assert.match(await readFile(path.join(builds.at(-1).outdir, 'pages/home/index.wxss'), 'utf8'), /green/);
  } finally { await watcher.close(); }
});

test('CLI config reloads imported helpers and preserves native property constructors', async () => {
  const directory = path.join(temporary, 'configuration');
  await cp(path.join(example, 'src'), path.join(directory, 'src'), { recursive: true });
  const filename = path.join(directory, 'config.mjs'), helper = path.join(directory, 'helper.mjs');
  await writeFile(filename, "import {title} from './helper.mjs'; export default {app:{window:{navigationBarTitleText:title}},properties:{value:Number}};\n");
  await writeFile(helper, "export const title='first';\n");
  const first = await loadConfig(filename);
  assert.equal(first.root, directory); assert.equal(first.properties.value, Number);
  assert.equal(first.app.window.navigationBarTitleText, 'first');
  await writeFile(helper, "export const title='second';\n");
  assert.equal((await loadConfig(filename)).app.window.navigationBarTitleText, 'second');
  await writeFile(helper, 'export const title=;');
  await assert.rejects(loadConfig(filename), /Unexpected token/);
});

test('buildApp extracts shared business chunks across main and normal subpackage pages while isolating independent subpackages', async () => {
  const dir = path.join(temporary, 'shared-chunks-app');
  await cp(path.join(example, 'src/app.ts'), path.join(dir, 'src/app.ts')).catch(async () => {
    const { mkdir } = await import('node:fs/promises');
    await mkdir(path.join(dir, 'src'), { recursive: true });
    await writeFile(path.join(dir, 'src/app.ts'), 'App({ events: [] });\n');
  });
  const { mkdir } = await import('node:fs/promises');
  await mkdir(path.join(dir, 'src/pages/a'), { recursive: true });
  await mkdir(path.join(dir, 'src/pages/b'), { recursive: true });
  await mkdir(path.join(dir, 'src/subpackages/normal'), { recursive: true });
  await mkdir(path.join(dir, 'src/subpackages/indep/p1'), { recursive: true });
  await mkdir(path.join(dir, 'src/subpackages/indep/p2'), { recursive: true });
  await mkdir(path.join(dir, 'src/shared'), { recursive: true });

  const bigPayload = 'SHARED_SENTINEL_' + 'X'.repeat(400);
  await writeFile(path.join(dir, 'src/shared/store.ts'), `
    import { createSignal } from 'solid-js';
    export const SENTINEL = ${JSON.stringify(bigPayload)};
    export const [sharedCount, setSharedCount] = createSignal(10);
  `);
  await writeFile(path.join(dir, 'src/shared/Banner.tsx'), `
    import { SENTINEL, sharedCount } from './store';
    export function Banner(props: { label: string }) {
      return <view class="banner"><text id="banner-text">{\`\${props.label}:\${sharedCount()}:\${SENTINEL.slice(0, 15)}\`}</text></view>;
    }
  `);
  await writeFile(path.join(dir, 'src/shared/OnlyAB.tsx'), `
    export function OnlyAB() { return <text id="only-ab">ONLY_AB_TEMPLATE</text>; }
  `);
  await writeFile(path.join(dir, 'src/pages/a/index.tsx'), `
    import { Banner } from '../../shared/Banner';
    import { OnlyAB } from '../../shared/OnlyAB';
    import { setSharedCount } from '../../shared/store';
    export default function PageA() {
      return <view><Banner label="A" /><OnlyAB /><button id="inc-a" onTap={() => setSharedCount(n => n + 1)}>+</button></view>;
    }
  `);
  await writeFile(path.join(dir, 'src/pages/b/index.tsx'), `
    import { Banner } from '../../shared/Banner';
    import { OnlyAB } from '../../shared/OnlyAB';
    export default function PageB() {
      return <view><Banner label="B" /><OnlyAB /></view>;
    }
  `);
  await writeFile(path.join(dir, 'src/subpackages/normal/index.tsx'), `
    import { Banner } from '../../shared/Banner';
    export default function NormalSub() {
      return <view><Banner label="NORMAL" /></view>;
    }
  `);
  await writeFile(path.join(dir, 'src/subpackages/indep/p1/index.tsx'), `
    import { Banner } from '../../../shared/Banner';
    export default function Indep1() {
      return <view><Banner label="INDEP1" /></view>;
    }
  `);
  await writeFile(path.join(dir, 'src/subpackages/indep/p2/index.tsx'), `
    import { Banner } from '../../../shared/Banner';
    export default function Indep2() {
      return <view><Banner label="INDEP2" /></view>;
    }
  `);

  const built = await buildApp({
    root: dir,
    outdir: 'dist',
    appEntry: 'src/app.ts',
    minify: true,
    development: process.execArgv.includes('--conditions=development'),
    app: {
      pages: ['pages/a/index', 'pages/b/index'],
      subPackages: [
        { root: 'subpackages/normal', pages: ['index'] },
        { root: 'subpackages/indep', pages: ['p1/index', 'p2/index'], independent: true },
      ],
    },
    pages: {
      'pages/a/index': { entry: 'src/pages/a/index.tsx' },
      'pages/b/index': { entry: 'src/pages/b/index.tsx' },
      'subpackages/normal/index': { entry: 'src/subpackages/normal/index.tsx' },
      'subpackages/indep/p1/index': { entry: 'src/subpackages/indep/p1/index.tsx' },
      'subpackages/indep/p2/index': { entry: 'src/subpackages/indep/p2/index.tsx' },
    },
  });

  // Main + normal subpackage share main chunks/
  const mainChunks = Object.keys(built.files).filter(f => f.startsWith('chunks/') && f.endsWith('.js'));
  assert.ok(mainChunks.length >= 1, `Expected main shared chunks, got: ${Object.keys(built.files).join(', ')}`);

  // Sentinel payload appears in a shared chunk, NOT duplicated in page A, page B, or normal subpackage
  const pageAJs = await readFile(built.entries['pages/a/index'].javascript, 'utf8');
  const pageBJs = await readFile(built.entries['pages/b/index'].javascript, 'utf8');
  const normalJs = await readFile(built.entries['subpackages/normal/index'].javascript, 'utf8');
  assert.ok(!pageAJs.includes(bigPayload), 'Page A must not duplicate shared module');
  assert.ok(!pageBJs.includes(bigPayload), 'Page B must not duplicate shared module');
  assert.ok(!normalJs.includes(bigPayload), 'Normal subpackage must reuse main shared chunk');
  assert.match(pageAJs, /require\("\.\.\/\.\.\/chunks\//);
  assert.match(normalJs, /require\("\.\.\/\.\.\/chunks\//);

  // Shared templates (>= 2 pages) are extracted to chunks/t.wxml and imported; page-private templates stay inline
  const pageAWxml = await readFile(built.entries['pages/a/index'].wxml, 'utf8');
  const normalWxml = await readFile(built.entries['subpackages/normal/index'].wxml, 'utf8');
  const sharedWxml = await readFile(path.join(built.outdir, 'chunks/t.wxml'), 'utf8');
  assert.match(pageAWxml, /<import src="\.\.\/\.\.\/chunks\/t\.wxml"\/>/);
  assert.match(normalWxml, /<import src="\.\.\/\.\.\/chunks\/t\.wxml"\/>/);
  assert.match(sharedWxml, /ONLY_AB_TEMPLATE/);
  assert.match(pageAWxml, /id="inc-a"/);
  assert.doesNotMatch(sharedWxml, /id="inc-a"/);
  assert.doesNotMatch(normalWxml, /ONLY_AB_TEMPLATE/);

  // Independent subpackage has its OWN chunks and runtime, NEVER requiring main package
  const indepChunks = Object.keys(built.files).filter(f => f.startsWith('subpackages/indep/chunks/') && f.endsWith('.js'));
  assert.ok(indepChunks.length >= 1, 'Independent subpackage pages should split within their own subpackage');
  assert.ok(Object.hasOwn(built.files, 'subpackages/indep/vendor/solid-mini.js'), 'Independent subpackage needs its own runtime');
  const indep1Js = await readFile(built.entries['subpackages/indep/p1/index'].javascript, 'utf8');
  assert.ok(!indep1Js.includes(bigPayload), 'Independent subpackage pages should deduplicate into subpackage chunk');
  assert.match(indep1Js, /require\("\.\.\/chunks\//);
  assert.doesNotMatch(indep1Js, /\.\.\/\.\.\/\.\.\//, 'Independent subpackage must never require main package');
  for (const chunkRel of indepChunks) {
    const chunkJs = await readFile(path.join(built.outdir, chunkRel), 'utf8');
    assert.doesNotMatch(chunkJs, /\.\.\/\.\.\/vendor\//, 'Independent chunk must never require main runtime');
    assert.match(chunkJs, /require\("\.\.\/vendor\/solid-mini\.js"\)/);
  }

  // Runtime execution: Page A, Page B, and Normal subpackage share one live store signal!
  const g = appGuest(built);
  g.load(built.entries['pages/a/index'].javascript);
  g.load(built.entries['pages/b/index'].javascript);
  g.load(built.entries['subpackages/normal/index'].javascript);
  const hostA = g.host();
  const hostN = g.host();
  g.pages[0].onLoad.call(hostA.target, {});
  g.pages[2].onLoad.call(hostN.target, {});
  g.runtime.flush();
  assert.match(JSON.stringify(hostA.target.data.__sm), /10/);
  assert.match(JSON.stringify(hostN.target.data.__sm), /10/);
  // Trigger Page A's button tap to increment sharedCount -> Normal subpackage sees 11!
  const e0 = hostA.target.data.__sm.e0;
  hostA.target.__sm_event({ type: 'tap', currentTarget: { dataset: { smTap: e0 } }, detail: {} });
  g.runtime.flush();
  assert.match(JSON.stringify(hostA.target.data.__sm), /11/);
  assert.match(JSON.stringify(hostN.target.data.__sm), /11/);
  g.pages[0].onUnload.call(hostA.target);
  g.pages[2].onUnload.call(hostN.target);
  assert.deepEqual(g.errors, []);

  // Independent subpackage executes cleanly in isolation
  const gIndep = appGuest({ ...built, runtime: path.join(built.outdir, 'subpackages/indep/vendor/solid-mini.js') });
  gIndep.load(built.entries['subpackages/indep/p1/index'].javascript);
  const hostI = gIndep.host();
  gIndep.pages[0].onLoad.call(hostI.target, {});
  gIndep.runtime.flush();
  assert.match(JSON.stringify(hostI.target.data.__sm), /INDEP1/);
  assert.match(JSON.stringify(hostI.target.data.__sm), /10/);
  gIndep.pages[0].onUnload.call(hostI.target);
  assert.deepEqual(gIndep.errors, []);
});

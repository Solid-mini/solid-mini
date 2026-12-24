import { collectRuntimeUsageFromCode } from '../compiler/bundler.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildApp, buildPage, compileModule } from '../compiler/index.mjs';
import { minifyWxml } from '../compiler/wxml-optimize.mjs';
import { appGuest } from './helpers/app-guest.mjs';
import { tsxGuest } from './helpers/tsx-guest.mjs';

const temporary = await mkdtemp(path.join(tmpdir(), 'solid-mini-opt-'));
const isDev = process.execArgv.includes('--conditions=development');
test.after(() => rm(temporary, { recursive: true, force: true }));

/**
 * Resolve a page WXML and its direct (non-transitive) <import src="..."/> template definitions,
 * enforcing WeChat's isolated <import> scoping: imported files must be flat (no nested <import>)
 * AND templates inside an imported file may only invoke templates defined inside that same file
 * (i.e. leaf templates only; they cannot see page-local templates, sm_text, sm_list, or sibling imports).
 */
async function loadWxmlTemplates(wxmlPath) {
  const raw = await readFile(wxmlPath, 'utf8');
  const templates = new Map(); // name -> { body, scope: Map<name, body> }
  const parseInto = (text, target) => {
    for (const [, name, body] of text.matchAll(/<template name="([^"]+)">([\s\S]*?)<\/template>/g)) {
      target.set(name, body);
    }
  };
  const pageScope = new Map();
  for (const [, src] of raw.matchAll(/<import src="([^"]+)"\s*\/>/g)) {
    const imported = await readFile(path.resolve(path.dirname(wxmlPath), src), 'utf8');
    assert.doesNotMatch(imported, /<import\b/, `Shared WXML ${src} must be flat (no nested <import>)`);
    const fileScope = new Map();
    parseInto(imported, fileScope);
    for (const [name, body] of fileScope) {
      // Every extracted template in an imported WXML file MUST be a leaf template (no nested <template ...>).
      assert.doesNotMatch(body, /<template(?=[\s/>])/i, `Imported template ${name} in ${src} must be a leaf template`);
      templates.set(name, { body, scope: fileScope });
      pageScope.set(name, { body, scope: fileScope });
    }
  }
  const localOnly = new Map();
  parseInto(raw, localOnly);
  for (const [name, body] of localOnly) {
    const entry = { body, scope: pageScope };
    templates.set(name, entry);
    pageScope.set(name, entry);
  }
  return { raw, templates: pageScope };
}

function renderWithTemplates(data, scope) {
  function expand(node, currentScope) {
    if (node.t === 'sm_recursive') { assert.ok(currentScope.has('sm_recursive'), 'Missing template sm_recursive in WeChat WXML scope'); return expand(node.node, scope); }
    if (node.t === 'sm_list') { assert.ok(currentScope.has('sm_list'), 'Missing template sm_list in WeChat WXML scope'); return node.items.map(item => expand(item.node, currentScope)).join(''); }
    assert.ok(currentScope.has(node.t), `Missing template ${node.t} in WeChat WXML scope`);
    const entry = currentScope.get(node.t);
    const body = typeof entry === 'string' ? entry : entry.body;
    const nextScope = typeof entry === 'string' ? currentScope : entry.scope;
    return body
      .replace(/<template is="\{\{(\w+)\.t\}\}" data="\{\{\.\.\.\1\}\}"\/>/g, (_, slot) => expand(node[slot], nextScope))
      .replace(/\{\{(\w+)\}\}/g, (_, slot) => (node[slot] ?? ''));
  }
  return expand(data, scope);
}

test('Opt 1 & 2: shared WXML extraction, identical-body dedup, recursive <import>, and compact production IDs', async () => {
  const dir = path.join(temporary, 'wxml-shared-app');
  await mkdir(path.join(dir, 'src/shared'), { recursive: true });
  await mkdir(path.join(dir, 'src/pages/p1'), { recursive: true });
  await mkdir(path.join(dir, 'src/pages/p2'), { recursive: true });
  await mkdir(path.join(dir, 'src/pages/rec'), { recursive: true });
  await mkdir(path.join(dir, 'src/subpackages/normal/n1'), { recursive: true });
  await mkdir(path.join(dir, 'src/subpackages/normal/n2'), { recursive: true });
  await mkdir(path.join(dir, 'src/subpackages/indep/i1'), { recursive: true });
  await mkdir(path.join(dir, 'src/subpackages/indep/i2'), { recursive: true });

  await writeFile(path.join(dir, 'src/app.ts'), 'App({});\n');
  // Shared LEAF component used across main + recursive + normal + indep
  await writeFile(path.join(dir, 'src/shared/Card.tsx'), `
    export function Card(props: { title: string }) {
      return <view class="shared-card"><text class="card-title">{\`\${props.title}\`}</text></view>;
    }
  `);
  // Shared NON-LEAF wrapper component (contains <template is="{{c0.t}}"/>) - MUST stay inline per WeChat <import> scope
  await writeFile(path.join(dir, 'src/shared/NonLeafWrap.tsx'), `
    export function NonLeafWrap(props: { children?: any }) {
      return <view class="non-leaf-wrap">{props.children}</view>;
    }
  `);
  // Two distinct components with IDENTICAL compiled WXML body across two pages
  await writeFile(path.join(dir, 'src/shared/DupA.tsx'), `
    export function DupA(props: { cls: string }) {
      return <view class={props.cls}><text class="dup-marker">IDENTICAL_BODY</text></view>;
    }
  `);
  await writeFile(path.join(dir, 'src/shared/DupB.tsx'), `
    export function DupB(props: { cls: string }) {
      return <view class={props.cls}><text class="dup-marker">IDENTICAL_BODY</text></view>;
    }
  `);
  // Normal subpackage-private shared LEAF component (only used by normal/n1 and normal/n2)
  await writeFile(path.join(dir, 'src/subpackages/normal/SubOnly.tsx'), `
    export function SubOnly(props: { label: string }) {
      return <view class="sub-only"><text>{\`\${props.label}\`}</text></view>;
    }
  `);
  // Recursive wrapper that also renders shared Card
  await writeFile(path.join(dir, 'src/pages/rec/index.tsx'), `
    import { Show } from 'solid-js';
    import { Card } from '../../shared/Card';
    function Tree(props: { depth: number }) {
      return <view class="tree">
        <Card title={\`D\${props.depth}\`} />
        <Show when={props.depth > 0}><Tree depth={props.depth - 1} /></Show>
      </view>;
    }
    export default function RecPage() {
      return <Tree depth={1} />;
    }
  `);
  await writeFile(path.join(dir, 'src/pages/p1/index.tsx'), `
    import { Card } from '../../shared/Card';
    import { DupA } from '../../shared/DupA';
    import { NonLeafWrap } from '../../shared/NonLeafWrap';
    export default function P1() {
      return <view id="p1-only"><NonLeafWrap><Card title="P1" /></NonLeafWrap><DupA cls="a" /></view>;
    }
  `);
  await writeFile(path.join(dir, 'src/pages/p2/index.tsx'), `
    import { Card } from '../../shared/Card';
    import { DupB } from '../../shared/DupB';
    import { NonLeafWrap } from '../../shared/NonLeafWrap';
    export default function P2() {
      return <view id="p2-only"><NonLeafWrap><Card title="P2" /></NonLeafWrap><DupB cls="b" /></view>;
    }
  `);
  await writeFile(path.join(dir, 'src/subpackages/normal/n1/index.tsx'), `
    import { Card } from '../../../shared/Card';
    import { SubOnly } from '../SubOnly';
    export default function N1() {
      return <view><Card title="N1" /><SubOnly label="S1" /></view>;
    }
  `);
  await writeFile(path.join(dir, 'src/subpackages/normal/n2/index.tsx'), `
    import { SubOnly } from '../SubOnly';
    export default function N2() {
      return <view><SubOnly label="S2" /></view>;
    }
  `);
  await writeFile(path.join(dir, 'src/subpackages/indep/i1/index.tsx'), `
    import { Card } from '../../../shared/Card';
    export default function I1() {
      return <view><Card title="I1" /></view>;
    }
  `);
  await writeFile(path.join(dir, 'src/subpackages/indep/i2/index.tsx'), `
    import { Card } from '../../../shared/Card';
    export default function I2() {
      return <view><Card title="I2" /></view>;
    }
  `);

  const built = await buildApp({
    root: dir,
    outdir: 'dist',
    appEntry: 'src/app.ts',
    minify: true,
    development: isDev,
    app: {
      pages: ['pages/p1/index', 'pages/p2/index', 'pages/rec/index'],
      subPackages: [
        { root: 'subpackages/normal', pages: ['n1/index', 'n2/index'] },
        { root: 'subpackages/indep', pages: ['i1/index', 'i2/index'], independent: true },
      ],
    },
    pages: {
      'pages/p1/index': { entry: 'src/pages/p1/index.tsx' },
      'pages/p2/index': { entry: 'src/pages/p2/index.tsx' },
      'pages/rec/index': { entry: 'src/pages/rec/index.tsx' },
      'subpackages/normal/n1/index': { entry: 'src/subpackages/normal/n1/index.tsx' },
      'subpackages/normal/n2/index': { entry: 'src/subpackages/normal/n2/index.tsx' },
      'subpackages/indep/i1/index': { entry: 'src/subpackages/indep/i1/index.tsx' },
      'subpackages/indep/i2/index': { entry: 'src/subpackages/indep/i2/index.tsx' },
    },
  });

  // 1. Main shared WXML exists, tracked in manifest & built.chunks
  assert.ok(Object.hasOwn(built.files, 'chunks/t.wxml'));
  assert.ok(built.chunks.some(c => c.endsWith('/chunks/t.wxml')));
  const mainSharedWxml = await readFile(path.join(built.outdir, 'chunks/t.wxml'), 'utf8');
  assert.match(mainSharedWxml, /shared-card/);
  // Non-leaf templates (<template is="{{c0.t}}"/>) must NOT be extracted into chunks/t.wxml!
  assert.doesNotMatch(mainSharedWxml, /non-leaf-wrap/);
  assert.doesNotMatch(mainSharedWxml, /<template is=/);
  const p1WxmlRaw = await readFile(built.entries['pages/p1/index'].wxml, 'utf8');
  const p2WxmlRaw = await readFile(built.entries['pages/p2/index'].wxml, 'utf8');
  assert.match(p1WxmlRaw, /non-leaf-wrap/);
  assert.match(p2WxmlRaw, /non-leaf-wrap/);
  // DupA and DupB deduplicated into a SINGLE template definition in chunks/t.wxml!
  assert.equal((mainSharedWxml.match(/IDENTICAL_BODY/g) ?? []).length, 1);

  // 2. Normal subpackage-private shared WXML placed in subpackages/normal/chunks/t.wxml, NOT main chunks/t.wxml
  assert.ok(Object.hasOwn(built.files, 'subpackages/normal/chunks/t.wxml'));
  const normalSubWxml = await readFile(path.join(built.outdir, 'subpackages/normal/chunks/t.wxml'), 'utf8');
  assert.match(normalSubWxml, /sub-only/);
  assert.doesNotMatch(mainSharedWxml, /sub-only/);
  const n1Wxml = await readFile(built.entries['subpackages/normal/n1/index'].wxml, 'utf8');
  const n2Wxml = await readFile(built.entries['subpackages/normal/n2/index'].wxml, 'utf8');
  assert.match(n1Wxml, /<import src="\.\.\/\.\.\/\.\.\/chunks\/t\.wxml"\/>/);
  assert.match(n1Wxml, /<import src="\.\.\/chunks\/t\.wxml"\/>/);
  assert.match(n2Wxml, /<import src="\.\.\/chunks\/t\.wxml"\/>/);
  assert.doesNotMatch(n2Wxml, /\.\.\/\.\.\/\.\.\/chunks\/t\.wxml/);

  // 3. Independent subpackage has isolated subpackages/indep/chunks/t.wxml
  assert.ok(Object.hasOwn(built.files, 'subpackages/indep/chunks/t.wxml'));
  const i1Wxml = await readFile(built.entries['subpackages/indep/i1/index'].wxml, 'utf8');
  assert.match(i1Wxml, /<import src="\.\.\/chunks\/t\.wxml"\/>/);
  assert.doesNotMatch(i1Wxml, /\.\.\/\.\.\/\.\.\//);

  // 4. Recursive page AND its .recursive/index.wxml both get exact relative <import>
  const recPageWxml = await readFile(built.entries['pages/rec/index'].wxml, 'utf8');
  const recHelperWxml = await readFile(path.join(built.outdir, 'pages/rec/index.recursive/index.wxml'), 'utf8');
  assert.match(recPageWxml, /<import src="\.\.\/\.\.\/chunks\/t\.wxml"\/>/);
  assert.match(recHelperWxml, /<import src="\.\.\/\.\.\/\.\.\/chunks\/t\.wxml"\/>/);
  assert.doesNotMatch(recHelperWxml, /shared-card/);

  // 5. Compact production template IDs: zero sm_<12hex>_<idx> in any WXML or JS, built-ins preserved
  for (const rel of Object.keys(built.files)) {
    if (rel.endsWith('.wxml') || rel.endsWith('.js')) {
      const content = await readFile(path.join(built.outdir, rel), 'utf8');
      assert.doesNotMatch(content, /sm_[0-9a-f]{12}_\d+/, `Unshortened ID left in ${rel}`);
    }
  }
  assert.match(recPageWxml, /<template name="sm_text">/);
  assert.match(recPageWxml, /<template name="sm_list">/);
  assert.match(recPageWxml, /<template name="sm_recursive">/);

  // 6. Compact JSON when minify: true (no newlines/indentation)
  const appJson = await readFile(path.join(built.outdir, 'app.json'), 'utf8');
  const p1Json = await readFile(path.join(built.outdir, 'pages/p1/index.json'), 'utf8');
  const recJson = await readFile(path.join(built.outdir, 'pages/rec/index.recursive/index.json'), 'utf8');
  assert.equal(appJson.includes('\n'), false);
  assert.equal(p1Json.includes('\n'), false);
  assert.equal(recJson.includes('\n'), false);

  // 7. End-to-end runtime rendering with WeChat-compliant non-transitive <import> resolution
  const g = appGuest(built);
  g.load(built.entries['pages/p1/index'].javascript);
  g.load(built.entries['pages/p2/index'].javascript);
  g.load(built.entries['pages/rec/index'].javascript);
  g.load(built.entries['subpackages/normal/n1/index'].javascript);

  const hosts = [0, 1, 2, 3].map(idx => {
    const h = g.host();
    g.pages[idx].onLoad.call(h.target, {});
    return h;
  });
  g.runtime.flush();

  const p1T = await loadWxmlTemplates(built.entries['pages/p1/index'].wxml);
  const p2T = await loadWxmlTemplates(built.entries['pages/p2/index'].wxml);
  const recT = await loadWxmlTemplates(built.entries['pages/rec/index'].wxml);
  const n1T = await loadWxmlTemplates(built.entries['subpackages/normal/n1/index'].wxml);

  assert.match(renderWithTemplates(hosts[0].target.data.__sm, p1T.templates), /P1.*IDENTICAL_BODY/);
  assert.match(renderWithTemplates(hosts[1].target.data.__sm, p2T.templates), /P2.*IDENTICAL_BODY/);
  const recRendered = renderWithTemplates(hosts[2].target.data.__sm, recT.templates);
  assert.match(recRendered, /D1.*D0/);
  assert.match(renderWithTemplates(hosts[3].target.data.__sm, n1T.templates), /N1.*S1/);
  assert.deepEqual(g.errors, []);
});

test('Opt 3: static boolean true attrs, conservative primitive text {{vN}}, WXML minification, and single-page dedup/short IDs', async () => {
  // Unit test minifyWxml preserves <text> interior whitespace & {{...}} bindings
  const raw = `<import src="../../chunks/t.wxml"/>\n<template name="a">\n  <view class="a  b">\n    <text>  keep   spaces  {{v0}}  </text>\n    <view/>\n  </view>\n</template>\n`;
  const min = minifyWxml(raw);
  assert.equal(min, `<import src="../../chunks/t.wxml"/><template name="a"><view class="a  b"><text>  keep   spaces  {{v0}}  </text><view/></view></template>`);

  const dir = path.join(temporary, 'opt3-page');
  await mkdir(dir, { recursive: true });
  const entry = path.join(dir, 'page.tsx');
  await writeFile(entry, `
    import { createSignal, Show } from 'solid-js';
    function Wrap(props: { children: any }) {
      return <view class="wrap">{props.children}</view>;
    }
    export default function Page() {
      const [active, setActive] = createSignal(false);
      const [count, setCount] = createSignal(3);
      Object.assign((globalThis as any).__test, { setActive, setCount });
      return (
        <scroll-view scroll-y enhanced={true} show-scrollbar={false}>
          <text id="ternary">{active() ? 'ON' : 'OFF'}</text>
          <text id="tpl">{\`Count: \${count()}\`}</text>
          <text id="math">{count() + 10}</text>
          <text id="lit">{'STATIC_STR'}-{42}</text>
          <text id="dyn">{count()}</text>
          <Wrap><text id="child-el">WRAPPED</text></Wrap>
          <Show when={active()}><scroll-view scroll-y><text>SHOW_OK</text></scroll-view></Show>
        </scroll-view>
      );
    }
  `);

  const built = await buildPage({ entry, outdir: path.join(dir, 'out'), minify: true, development: isDev });
  const wxml = await readFile(built.wxml, 'utf8');
  const js = await readFile(built.javascript, 'utf8');

  // Short production template IDs & minified WXML
  assert.doesNotMatch(wxml, /sm_[0-9a-f]{12}_\d+/);
  assert.doesNotMatch(js, /sm_[0-9a-f]{12}_\d+/);
  assert.equal(wxml.includes('\n'), false);

  // Static boolean true attrs emitted bare without {{vN}}; false stays dynamic
  assert.match(wxml, /<scroll-view scroll-y enhanced show-scrollbar="\{\{v\d+\}\}">/);
  // Static Show also handles bare scroll-y
  assert.match(wxml, /<block wx:if="\{\{v\d+\}\}"><scroll-view scroll-y><text>SHOW_OK<\/text><\/scroll-view><\/block>/);
  // Guaranteed primitive text compiled directly to {{vN}} or static text, NOT <template is="{{cN.t}}">
  assert.match(wxml, /<text id="ternary">\{\{v\d+\}\}<\/text>/);
  assert.match(wxml, /<text id="tpl">\{\{v\d+\}\}<\/text>/);
  assert.match(wxml, /<text id="math">\{\{v\d+\}\}<\/text>/);
  assert.match(wxml, /<text id="lit">STATIC_STR-42<\/text>/);
  // Arbitrary CallExpression {count()} and {props.children} stay dynamic cN slots
  assert.match(wxml, /<text id="dyn"><template is="\{\{c\d+\.t\}\}" data="\{\{\.\.\.c\d+\}\}"\/><\/text>/);

  // Runtime reactivity verification
  const g = tsxGuest(built);
  g.flush();
  assert.equal(g.text('ternary'), 'OFF');
  assert.equal(g.text('tpl'), 'Count: 3');
  assert.equal(g.text('math'), '13');
  assert.equal(g.text('lit'), 'STATIC_STR-42');
  assert.equal(g.text('dyn'), '3');
  assert.equal(g.text('child-el'), 'WRAPPED');

  g.call('setActive', true);
  g.call('setCount', 7);
  g.flush();
  assert.equal(g.text('ternary'), 'ON');
  assert.equal(g.text('tpl'), 'Count: 7');
  assert.equal(g.text('math'), '17');
  assert.equal(g.text('dyn'), '7');
  assert.deepEqual(g.errors, []);
  g.unload();

  // Sourcemap omitted by default when minify: true, emitted when sourcemap: true
  await assert.rejects(readFile(built.javascript + '.map'), { code: 'ENOENT' });
  const withMap = await buildPage({ entry, outdir: path.join(dir, 'out-map'), minify: true, sourcemap: true, development: isDev });
  const mapJson = JSON.parse(await readFile(withMap.javascript + '.map', 'utf8'));
  assert.equal(mapJson.version, 3);
});

test('Opt 4: subpackage-private JS chunk placement and production hygiene', async () => {
  const dir = path.join(temporary, 'subpkg-private-chunk');
  await mkdir(path.join(dir, 'src/pages/home'), { recursive: true });
  await mkdir(path.join(dir, 'src/subpackages/admin/p1'), { recursive: true });
  await mkdir(path.join(dir, 'src/subpackages/admin/p2'), { recursive: true });
  await mkdir(path.join(dir, 'src/shared'), { recursive: true });

  const adminSecret = 'ADMIN_ONLY_PAYLOAD_' + 'A'.repeat(500);
  const globalSecret = 'GLOBAL_SHARED_PAYLOAD_' + 'G'.repeat(500);

  await writeFile(path.join(dir, 'src/app.ts'), 'App({});\n');
  await writeFile(path.join(dir, 'src/shared/global.ts'), `
    /*! Legal banner that should be stripped in prod */
    import { createSignal } from 'solid-js';
    export const GLOBAL_TAG = ${JSON.stringify(globalSecret)};
    export const [gCount, setGCount] = createSignal(1);
    export function debugHelper() { debugger; console.log('keep-console'); return gCount(); }
  `);
  await writeFile(path.join(dir, 'src/subpackages/admin/admin-shared.ts'), `
    import { createSignal } from 'solid-js';
    import { GLOBAL_TAG, gCount } from '../../shared/global';
    export const ADMIN_TAG = ${JSON.stringify(adminSecret)};
    export const [adminCount, setAdminCount] = createSignal(100);
    export function adminSummary() {
      return \`\${ADMIN_TAG.slice(0, 10)}:\${adminCount()}:\${gCount()}:\${GLOBAL_TAG.slice(0, 6)}\`;
    }
  `);
  await writeFile(path.join(dir, 'src/pages/home/index.tsx'), `
    import { GLOBAL_TAG, debugHelper } from '../../shared/global';
    export default function Home() {
      return <view><text>{\`\${GLOBAL_TAG.slice(0, 6)}:\${debugHelper()}\`}</text></view>;
    }
  `);
  await writeFile(path.join(dir, 'src/subpackages/admin/p1/index.tsx'), `
    import { adminSummary, setAdminCount } from '../admin-shared';
    export default function AdminP1() {
      return <view><text>{adminSummary()}</text><button onTap={() => setAdminCount(n => n + 1)}>+</button></view>;
    }
  `);
  await writeFile(path.join(dir, 'src/subpackages/admin/p2/index.tsx'), `
    import { adminSummary } from '../admin-shared';
    export default function AdminP2() {
      return <view><text>{adminSummary()}</text></view>;
    }
  `);

  const built = await buildApp({
    root: dir,
    outdir: 'dist',
    appEntry: 'src/app.ts',
    minify: true,
    development: isDev,
    app: {
      pages: ['pages/home/index'],
      subPackages: [
        { root: 'subpackages/admin', pages: ['p1/index', 'p2/index'] },
      ],
    },
    pages: {
      'pages/home/index': { entry: 'src/pages/home/index.tsx' },
      'subpackages/admin/p1/index': { entry: 'src/subpackages/admin/p1/index.tsx' },
      'subpackages/admin/p2/index': { entry: 'src/subpackages/admin/p2/index.tsx' },
    },
  });

  const mainJsChunks = Object.keys(built.files).filter(f => f.startsWith('chunks/') && f.endsWith('.js'));
  const adminJsChunks = Object.keys(built.files).filter(f => f.startsWith('subpackages/admin/chunks/') && f.endsWith('.js'));
  assert.ok(mainJsChunks.length >= 1, 'Expected global shared chunk in main chunks/');
  assert.ok(adminJsChunks.length >= 1, `Expected admin-private chunk in subpackages/admin/chunks/, files: ${Object.keys(built.files).join(', ')}`);

  // ADMIN_ONLY_PAYLOAD lives ONLY in subpackages/admin/chunks/, NOT in main chunks/ or page bundles
  for (const rel of mainJsChunks) {
    const code = await readFile(path.join(built.outdir, rel), 'utf8');
    assert.ok(!code.includes('ADMIN_ONLY'), `Admin-private payload leaked into main chunk ${rel}`);
    assert.doesNotMatch(code, /Legal banner/, 'legalComments must be stripped when minify: true');
    assert.doesNotMatch(code, /\bdebugger\b/, 'debugger must be dropped when minify: true');
  }
  const allMainChunkCode = (await Promise.all(mainJsChunks.map(r => readFile(path.join(built.outdir, r), 'utf8')))).join('\n');
  assert.ok(allMainChunkCode.includes('keep-console'), 'console.log must be preserved');

  const adminChunkCode = (await Promise.all(adminJsChunks.map(r => readFile(path.join(built.outdir, r), 'utf8')))).join('\n');
  assert.ok(adminChunkCode.includes('ADMIN_ONLY'), 'Admin-private payload must live in subpackages/admin/chunks/');
  assert.equal(Object.keys(built.files).some(f => f.endsWith('.map')), false, 'No .map files by default when minify: true');

  // Runtime execution: admin p1 & p2 share the relocated chunk AND main global chunk + runtime!
  const g = appGuest(built);
  g.load(built.entries['pages/home/index'].javascript);
  g.load(built.entries['subpackages/admin/p1/index'].javascript);
  g.load(built.entries['subpackages/admin/p2/index'].javascript);
  const hHome = g.host(), h1 = g.host(), h2 = g.host();
  g.pages[0].onLoad.call(hHome.target, {});
  g.pages[1].onLoad.call(h1.target, {});
  g.pages[2].onLoad.call(h2.target, {});
  g.runtime.flush();

  assert.match(JSON.stringify(hHome.target.data.__sm), /GLOBAL:1/);
  assert.match(JSON.stringify(h1.target.data.__sm), /ADMIN_ONLY:100:1:GLOBAL/);
  assert.match(JSON.stringify(h2.target.data.__sm), /ADMIN_ONLY:100:1:GLOBAL/);

  // Tap button on p1 -> increments shared adminCount signal -> p2 updates live!
  h1.target.__sm_event({ type: 'tap', currentTarget: { dataset: { smTap: h1.target.data.__sm.e0 } }, detail: {} });
  g.runtime.flush();
  assert.match(JSON.stringify(h1.target.data.__sm), /ADMIN_ONLY:101:1:GLOBAL/);
  assert.match(JSON.stringify(h2.target.data.__sm), /ADMIN_ONLY:101:1:GLOBAL/);
  assert.deepEqual(g.errors, []);
});

test('Opt 2: native component fixedRoot staticTemplate stays matched after production ID shortening', async () => {
  const dir = path.join(temporary, 'native-comp-short-id');
  await mkdir(path.join(dir, 'src/pages/home'), { recursive: true });
  await mkdir(path.join(dir, 'src/components/badge'), { recursive: true });
  await writeFile(path.join(dir, 'src/app.ts'), 'App({});\n');
  await writeFile(path.join(dir, 'src/components/badge/index.tsx'), `
    import { createSignal } from 'solid-js';
    export default function Badge(props: { label: string }) {
      const [n, setN] = createSignal(0);
      return <view class="badge"><text>{props.label}</text><button id="inc" onTap={() => setN(v => v + 1)}>{n()}</button></view>;
    }
  `);
  await writeFile(path.join(dir, 'src/pages/home/index.tsx'), `
    export default function Home() {
      return <view><my-badge label="hi" /></view>;
    }
  `);
  const built = await buildApp({
    root: dir,
    outdir: 'dist',
    appEntry: 'src/app.ts',
    minify: true,
    development: isDev,
    app: { pages: ['pages/home/index'] },
    pages: { 'pages/home/index': { entry: 'src/pages/home/index.tsx', config: { usingComponents: { 'my-badge': '/components/badge/index' } } } },
    components: { 'components/badge/index': { entry: 'src/components/badge/index.tsx', properties: { label: String } } },
  });
  const compJs = await readFile(built.entries['components/badge/index'].javascript, 'utf8');
  assert.doesNotMatch(compJs, /sm_[0-9a-f]{12}_\d+/);
  const g = appGuest(built);
  g.load(built.entries['components/badge/index'].javascript);
  const h = g.host({ label: 'hello' });
  g.components[0].lifetimes.attached.call(h.target);
  g.runtime.flush();
  // Fixed root uses { r: 1 } rather than { t: ... }!
  assert.equal(h.target.data.__sm.r, 1);
  assert.equal(h.target.data.__sm.t, undefined);
  assert.deepEqual(g.errors, []);
});

test('P0 {{{v0}}} brace-collision protection across emit, fragments, staticShow, tupleFor, and VirtualFor', async () => {
  const dir = path.join(temporary, 'brace-collision');
  await mkdir(dir, { recursive: true });
  const entry = path.join(dir, 'page.tsx');
  await writeFile(entry, `
    import { createSignal, For, Show } from 'solid-js';
    import { VirtualFor } from '@solid-mini/solid-mini';
    export default function Page() {
      const [n, setN] = createSignal(3);
      const [rows] = createSignal([{ id: 1, name: 'alpha' }]);
      Object.assign((globalThis as any).__test, { setN });
      return (
        <view>
          <text id="expr">{'{'}{n() + 1}{'}'}</text>
          <text id="entity">&#123;{\`\${n()}\`}&#125;</text>
          <text id="frag">{'{'}<>{n() + 2}</>{'}'}</text>
          <text id="double">{'{'}{'{'}</text>
          <Show when={n() > 0}><text id="show-double">&#123;{}&#123;</text></Show>
          <For each={rows()}>{row => <text id="tuple">&#123;{row.name}&#125;</text>}</For>
          <VirtualFor each={rows()} itemHeight={40} height={120}>{row => <text id="vfor">&#123;{row.name}&#125;</text>}</VirtualFor>
        </view>
      );
    }
  `);

  const built = await buildPage({ entry, outdir: path.join(dir, 'out'), minify: true, development: isDev });
  const wxml = await readFile(built.wxml, 'utf8');
  assert.doesNotMatch(wxml, /\{\{\{/, 'Generated WXML must never contain malformed {{{ concatenation');
  assert.doesNotMatch(wxml, /<text[^>]*>\{\{<\/text>/, 'Adjacent literal { must never glue into unclosed {{');

  const g = tsxGuest(built);
  g.flush();
  assert.equal(g.text('expr'), '{4}');
  assert.equal(g.text('entity'), '{3}');
  assert.equal(g.text('frag'), '{5}');
  assert.equal(g.text('double'), '{{');
  assert.equal(g.text('show-double'), '{{');
  assert.equal(g.text('tuple'), '{alpha}');
  assert.equal(g.text('vfor'), '{alpha}');

  g.call('setN', 7);
  g.flush();
  assert.equal(g.text('expr'), '{8}');
  assert.equal(g.text('entity'), '{7}');
  assert.equal(g.text('frag'), '{9}');
  assert.deepEqual(g.errors, []);
  g.unload();
});

test('P1 minifyWxml handles comments, mustache strings with }} or >, <wxs>, <rich-text>, and brace-collision safety', () => {
  // 1. Comments with '>' and single quotes stripped cleanly without corrupting tags
  assert.equal(
    minifyWxml("<view>\n  <!-- don't break a > b -->\n  <text>  ok  </text>\n</view>"),
    '<view><text>  ok  </text></view>',
  );
  // 2. Comment separating '{' and '{{v0}}' must NOT be stripped into malformed '{{{v0}}}'
  const braceSafe = minifyWxml('<text>{<!-- sep -->{{v0}}}</text>');
  assert.doesNotMatch(braceSafe, /\{\{\{/);
  // 3. Mustache expressions containing '}}' and '>' inside quoted JS strings stay intact
  const exprWxml = `<view data-x="{{a > b ? '}}' : 'ok'}}">\n  <text>{{x === "}}" ? 1 : 0}}</text>\n</view>`;
  assert.equal(
    minifyWxml(exprWxml),
    `<view data-x="{{a > b ? '}}' : 'ok'}}"><text>{{x === "}}" ? 1 : 0}}</text></view>`,
  );
  // 4. Inline <wxs> block preserves JS '<', '>', comments, and ASI newlines verbatim
  const wxsWxml = `<wxs module="m">\nvar ok = 1 < 2 && 3 > 1\n// keep\nmodule.exports = { ok: ok }\n</wxs>\n<view/>`;
  assert.equal(
    minifyWxml(wxsWxml),
    `<wxs module="m">\nvar ok = 1 < 2 && 3 > 1\n// keep\nmodule.exports = { ok: ok }\n</wxs><view/>`,
  );
  // 5. <rich-text> preserves interior whitespace
  const richWxml = `<view>\n  <rich-text>  <span> a  b </span>  </rich-text>\n</view>`;
  assert.equal(
    minifyWxml(richWxml),
    `<view><rich-text>  <span> a  b </span>  </rich-text></view>`,
  );
});

test('P1 multiple native components in buildApp get unique project-relative template prefixes with zero unshortened ID leaks', async () => {
  const dir = path.join(temporary, 'multi-native-comp');
  await mkdir(path.join(dir, 'src/pages/home'), { recursive: true });
  await mkdir(path.join(dir, 'src/components/a'), { recursive: true });
  await mkdir(path.join(dir, 'src/components/b'), { recursive: true });
  await writeFile(path.join(dir, 'src/app.ts'), 'App({});\n');
  await writeFile(path.join(dir, 'src/components/a/index.tsx'), `export default function A() { return <view class="comp-a"><text>A</text></view>; }`);
  await writeFile(path.join(dir, 'src/components/b/index.tsx'), `export default function B() { return <view class="comp-b"><text>B</text></view>; }`);
  await writeFile(path.join(dir, 'src/pages/home/index.tsx'), `export default function Home() { return <view><comp-a /><comp-b /></view>; }`);

  const built = await buildApp({
    root: dir,
    outdir: 'dist',
    appEntry: 'src/app.ts',
    minify: true,
    development: isDev,
    app: { pages: ['pages/home/index'] },
    pages: {
      'pages/home/index': {
        entry: 'src/pages/home/index.tsx',
        config: { usingComponents: { 'comp-a': '/components/a/index', 'comp-b': '/components/b/index' } },
      },
    },
    components: {
      'components/a/index': { entry: 'src/components/a/index.tsx' },
      'components/b/index': { entry: 'src/components/b/index.tsx' },
    },
  });

  for (const route of ['components/a/index', 'components/b/index']) {
    const js = await readFile(built.entries[route].javascript, 'utf8');
    const wxml = await readFile(built.entries[route].wxml, 'utf8');
    assert.doesNotMatch(js, /sm_[0-9a-f]{12}_\d+/, `${route}.js must not leak unshortened template ID`);
    assert.doesNotMatch(wxml, /sm_[0-9a-f]{12}_\d+/, `${route}.wxml must not leak unshortened template ID`);
  }
});

test('non-leaf templates with identical WXML shape are NOT merged across nested acyclic components (prevents synthetic sm_recursive)', async () => {
  const dir = path.join(temporary, 'non-leaf-no-cycle');
  await mkdir(path.join(dir, 'src/pages/p1'), { recursive: true });
  await writeFile(path.join(dir, 'src/pages/p1/index.tsx'), `
    function Outer(props: { cls: string; children?: any }) {
      return <view class={props.cls}>{props.children}</view>;
    }
    function Inner(props: { cls: string; children?: any }) {
      return <view class={props.cls}>{props.children}</view>;
    }
    export default function Page() {
      return <Outer cls="a"><Inner cls="b"><text>nested-ok</text></Inner></Outer>;
    }
  `);
  const built = await buildApp({
    root: dir,
    outdir: path.join(dir, 'dist'),
    minify: true,
    pages: { 'pages/p1/index': { entry: 'src/pages/p1/index.tsx' } },
  });
  const wxml = await readFile(built.entries['pages/p1/index'].wxml, 'utf8');
  assert.doesNotMatch(wxml, /sm_recursive/, 'acyclic nested Outer->Inner should omit .recursive/');
  const g = appGuest(built);
  g.load(built.entries['pages/p1/index'].javascript);
  const host = g.host();
  g.pages[0].onLoad.call(host.target, {});
  g.runtime.flush();
  const json = JSON.stringify(host.target.data.__sm);
  assert.doesNotMatch(json, /sm_recursive/, 'non-leaf wrappers must keep distinct IDs and never trigger sm_recursive at runtime');
  const t = await loadWxmlTemplates(built.entries['pages/p1/index'].wxml);
  assert.match(renderWithTemplates(host.target.data.__sm, t.templates), /nested-ok/);
  assert.deepEqual(g.errors, []);
});

test('collectRuntimeUsageFromCode does not unwrap arbitrary 1-arg user calls around require(runtime) (A-P1-1)', async () => {
  assert.equal(collectRuntimeUsageFromCode('register(require("./vendor/solid-mini.js"));', './vendor/solid-mini.js'), undefined);
  assert.equal(collectRuntimeUsageFromCode('const x = wrap(require("./vendor/solid-mini.js")); x.foo();', './vendor/solid-mini.js'), undefined);

  const dir = path.join(temporary, 'ap1-1-minify-escape');
  await mkdir(dir, { recursive: true });
  const entry = path.join(dir, 'page.tsx');
  await writeFile(entry, `
    const reg = (m: any) => ((globalThis as any).__rt = m);
    reg(require('@solid-mini/solid-mini'));
    export default function Page() { return <view><text>ok</text></view>; }
  `);
  const built = await buildPage({ entry, outdir: path.join(dir, 'out'), minify: true, development: false });
  const rtCode = await readFile(built.runtime, 'utf8');
  assert.match(rtCode, /createList/, 'escaping runtime require() must retain full runtime exports even when minified');
});

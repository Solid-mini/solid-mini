import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { buildApp, buildPage, watchApp } from '../compiler/index.mjs';
import { loadConfig } from '../compiler/config.mjs';
import { extractClassNames, minifyCss, tailwind, transformPxToRpx } from '../compiler/tailwind.mjs';

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cliPath = path.join(repoRoot, 'compiler/cli.mjs');
const temporary = await realpath(await mkdtemp(path.join(tmpdir(), 'solid-mini-ext-')));
after(() => rm(temporary, { recursive: true, force: true }));

async function createMinimalProject(name) {
  const root = path.join(temporary, name);
  await mkdir(path.join(root, 'src/pages/home'), { recursive: true });
  await mkdir(path.join(root, 'src/pages/about'), { recursive: true });
  await mkdir(path.join(root, 'src/shared'), { recursive: true });
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ name, private: true, type: 'module' }, null, 2));
  await writeFile(
    path.join(root, 'src/shared/Chip.tsx'),
    `export function Chip(props: { label: string }) {\n  return <view class="px-2 py-1 bg-[#1D4ED8]/10"><text>{\`\${props.label}\`}</text></view>;\n}\n`,
  );
  await writeFile(
    path.join(root, 'src/pages/home/index.tsx'),
    `import { Chip } from '../../shared/Chip';\nexport default function Home() {\n  return <view class="p-4"><Chip label="home" /></view>;\n}\n`,
  );
  await writeFile(
    path.join(root, 'src/pages/about/index.tsx'),
    `import { Chip } from '../../shared/Chip';\nexport default function About() {\n  return <view class="p-4"><Chip label="about" /></view>;\n}\n`,
  );
  return root;
}

test('assets copies single files & directories, tracks manifest hashes, prunes removed assets, and rejects unsafe paths', async () => {
  const root = await createMinimalProject('assets-proj');
  await mkdir(path.join(root, 'src/assets/tabbar/sub'), { recursive: true });
  await writeFile(path.join(root, 'project.config.json'), '{"appid":"wx123"}\n');
  await writeFile(path.join(root, 'src/assets/tabbar/home.png'), Buffer.from([137, 80, 78, 71, 1]));
  await writeFile(path.join(root, 'src/assets/tabbar/sub/icon.png'), Buffer.from([137, 80, 78, 71, 2]));
  await writeFile(path.join(temporary, 'outside.txt'), 'secret');

  const baseConfig = {
    root,
    outdir: 'dist',
    minify: true,
    assets: [
      'project.config.json',
      { from: 'src/assets/tabbar', to: 'assets/tabbar' },
    ],
    pages: {
      'pages/home/index': { entry: 'src/pages/home/index.tsx' },
    },
  };

  // First build
  const first = await buildApp(baseConfig);
  assert.equal(await readFile(path.join(first.outdir, 'project.config.json'), 'utf8'), '{"appid":"wx123"}\n');
  assert.deepEqual(await readFile(path.join(first.outdir, 'assets/tabbar/home.png')), Buffer.from([137, 80, 78, 71, 1]));
  assert.deepEqual(await readFile(path.join(first.outdir, 'assets/tabbar/sub/icon.png')), Buffer.from([137, 80, 78, 71, 2]));
  assert.equal(Object.hasOwn(first.files, 'project.config.json'), true);
  assert.equal(Object.hasOwn(first.files, 'assets/tabbar/home.png'), true);
  assert.equal(Object.hasOwn(first.files, 'assets/tabbar/sub/icon.png'), true);
  assert.equal(first.inputs.some(file => file.endsWith('project.config.json')), true);
  assert.equal(first.inputs.some(file => file.endsWith(path.join('assets', 'tabbar', 'home.png'))), true);

  // Repeated build after modifying asset overwrites cleanly without manifest conflict
  await writeFile(path.join(root, 'project.config.json'), '{"appid":"wx456"}\n');
  const second = await buildApp(baseConfig);
  assert.equal(await readFile(path.join(second.outdir, 'project.config.json'), 'utf8'), '{"appid":"wx456"}\n');

  // Removing an asset prunes it from outdir on next build
  const third = await buildApp({ ...baseConfig, assets: ['project.config.json'] });
  await assert.rejects(readFile(path.join(third.outdir, 'assets/tabbar/home.png')), { code: 'ENOENT' });
  assert.equal(Object.hasOwn(third.files, 'assets/tabbar/home.png'), false);

  // Path safety rejections
  await assert.rejects(
    buildApp({ ...baseConfig, assets: ['../outside.txt'] }),
    /stay inside project root/,
  );
  await assert.rejects(
    buildApp({ ...baseConfig, assets: ['does-not-exist.json'] }),
    /Asset source not found/,
  );
  await assert.rejects(
    buildApp({ ...baseConfig, assets: [{ from: 'project.config.json', to: '../escape.json' }] }),
    /traverse outside outdir/,
  );
  await assert.rejects(
    buildApp({ ...baseConfig, assets: [{ from: 'project.config.json', to: '/abs.json' }] }),
    /must be relative/,
  );
  await assert.rejects(
    buildApp({ ...baseConfig, assets: [{ from: 'project.config.json', to: '.solid-mini-build.json' }] }),
    /cannot overwrite \.solid-mini-build\.json/,
  );
});

test('define replaces compile-time constants in buildApp and buildPage and validates safe string entries', async () => {
  const root = await createMinimalProject('define-proj');
  await writeFile(
    path.join(root, 'src/app.ts'),
    `declare const __API_BASE_URL__: string;\ndeclare const __IS_DEV__: boolean;\nApp({ api: __API_BASE_URL__, dev: __IS_DEV__ });\n`,
  );
  await writeFile(
    path.join(root, 'src/pages/home/index.tsx'),
    `declare const __API_BASE_URL__: string;\ndeclare const __IS_DEV__: boolean;\nexport default function Home() {\n  const mode = __IS_DEV__ ? 'DEV_BRANCH' : 'PROD_BRANCH';\n  return <view><text>{__API_BASE_URL__}|{mode}</text></view>;\n}\n`,
  );

  const built = await buildApp({
    root,
    outdir: 'dist',
    minify: true,
    appEntry: 'src/app.ts',
    define: {
      __API_BASE_URL__: JSON.stringify('https://api.example.test'),
      __IS_DEV__: 'false',
    },
    pages: {
      'pages/home/index': { entry: 'src/pages/home/index.tsx' },
    },
  });

  const appJs = await readFile(path.join(built.outdir, 'app.js'), 'utf8');
  const pageJs = await readFile(built.entries['pages/home/index'].javascript, 'utf8');
  assert.match(appJs, /https:\/\/api\.example\.test/);
  assert.equal(appJs.includes('__API_BASE_URL__'), false);
  assert.match(pageJs, /https:\/\/api\.example\.test/);
  assert.match(pageJs, /PROD_BRANCH/);
  assert.equal(pageJs.includes('DEV_BRANCH'), false);

  // Standalone buildPage also supports define
  const single = await buildPage({
    entry: path.join(root, 'src/pages/home/index.tsx'),
    outdir: path.join(root, 'single-out'),
    minify: true,
    define: {
      __API_BASE_URL__: JSON.stringify('https://single.example.test'),
      __IS_DEV__: 'true',
    },
  });
  const singleJs = await readFile(single.javascript, 'utf8');
  assert.match(singleJs, /https:\/\/single\.example\.test/);
  assert.match(singleJs, /DEV_BRANCH/);

  // Validation errors
  await assert.rejects(
    buildApp({ root, outdir: 'dist-bad1', define: /** @type {any} */ ('bad'), pages: { 'pages/home/index': { entry: 'src/pages/home/index.tsx' } } }),
    /config\.define must be a plain object/,
  );
  await assert.rejects(
    buildApp({ root, outdir: 'dist-bad2', define: /** @type {any} */ ({ __X__: 123 }), pages: { 'pages/home/index': { entry: 'src/pages/home/index.tsx' } } }),
    /must be a string/,
  );
  await assert.rejects(
    buildApp({ root, outdir: 'dist-bad3', define: JSON.parse('{"__proto__":"1"}'), pages: { 'pages/home/index': { entry: 'src/pages/home/index.tsx' } } }),
    /Unsafe config key/,
  );
});

test('plugins run buildStart, transformWxml (including chunks/t.wxml), transformJs (with isRuntime flag), and transformStyle cleanly across repeated builds', async () => {
  const root = await createMinimalProject('plugins-proj');
  await writeFile(path.join(root, 'src/pages/home/index.wxss'), '.home { color: red; }\n');
  await writeFile(path.join(root, 'src/extra.css'), '.extra { color: blue; }\n');

  const seenWxml = [];
  const seenJs = [];
  const seenStyle = [];
  let buildStartCalls = 0;

  const pluginA = {
    name: 'plugin-a',
    async buildStart(ctx) {
      buildStartCalls++;
      assert.equal(ctx.minify, true);
      return {
        emitFiles: {
          'app.wxss': '.from-plugin { color: green; }',
          'assets/bin.dat': new Uint8Array([1, 2, 3]),
        },
        watchFiles: ['src/extra.css'],
      };
    },
    transformWxml(code, ctx) {
      seenWxml.push(ctx.file);
      return code.replaceAll('bg-[#1D4ED8]/10', 'bg-escaped-a');
    },
    transformJs(code, ctx) {
      seenJs.push({ file: ctx.file, isRuntime: ctx.isRuntime });
      if (ctx.isRuntime) return code;
      return `/* plugin-a:${ctx.file} */\n${code}`;
    },
    transformStyle(code, ctx) {
      seenStyle.push(ctx.file);
      return `${code}\n/* styled:${ctx.file} */`;
    },
  };

  const pluginB = {
    name: 'plugin-b',
    transformWxml(code) {
      return code.replaceAll('bg-escaped-a', 'bg-escaped-ab');
    },
  };

  const cfg = {
    root,
    outdir: 'dist',
    minify: true,
    plugins: [pluginA, pluginB],
    pages: {
      'pages/home/index': { entry: 'src/pages/home/index.tsx', style: 'src/pages/home/index.wxss' },
      'pages/about/index': { entry: 'src/pages/about/index.tsx' },
    },
  };

  const first = await buildApp(cfg);
  assert.equal(buildStartCalls, 1);
  assert.equal(seenWxml.includes('pages/home/index.wxml'), true);
  assert.equal(seenWxml.includes('pages/about/index.wxml'), true);
  assert.equal(seenWxml.includes('chunks/t.wxml'), true, 'transformWxml must run on shared chunks/t.wxml');
  const runtimeSeen = seenJs.find(entry => entry.file === 'vendor/solid-mini.js');
  assert.deepEqual(runtimeSeen, { file: 'vendor/solid-mini.js', isRuntime: true });
  const homeSeen = seenJs.find(entry => entry.file === 'pages/home/index.js');
  assert.deepEqual(homeSeen, { file: 'pages/home/index.js', isRuntime: false });
  assert.equal(seenStyle.includes('app.wxss'), true);
  assert.equal(seenStyle.includes('pages/home/index.wxss'), true);

  // Verify chained WXML transform in shared chunk
  const sharedWxml = await readFile(path.join(first.outdir, 'chunks/t.wxml'), 'utf8');
  assert.match(sharedWxml, /bg-escaped-ab/);
  assert.equal(sharedWxml.includes('bg-[#1D4ED8]/10'), false);

  // Verify runtime was untouched while page JS was transformed
  const runtimeJs = await readFile(path.join(first.outdir, 'vendor/solid-mini.js'), 'utf8');
  assert.equal(runtimeJs.includes('plugin-a:'), false);
  const homeJs = await readFile(path.join(first.outdir, 'pages/home/index.js'), 'utf8');
  assert.match(homeJs, /plugin-a:pages\/home\/index\.js/);

  // Verify styles & emitted binary file & watchFiles
  const appWxss = await readFile(path.join(first.outdir, 'app.wxss'), 'utf8');
  assert.match(appWxss, /\.from-plugin/);
  assert.match(appWxss, /styled:app\.wxss/);
  assert.deepEqual(await readFile(path.join(first.outdir, 'assets/bin.dat')), Buffer.from([1, 2, 3]));
  assert.equal(first.inputs.includes(path.join(root, 'src/extra.css')), true);

  // Repeated build must succeed cleanly without manifest mismatch
  const second = await buildApp(cfg);
  assert.equal(buildStartCalls, 2);
  assert.equal(Object.hasOwn(second.files, 'app.wxss'), true);
  assert.equal(Object.hasOwn(second.files, 'assets/bin.dat'), true);

  // Reject emitFiles path traversal / manifest overwrite
  await assert.rejects(
    buildApp({
      ...cfg,
      outdir: 'dist-bad',
      plugins: [{ name: 'evil', buildStart: () => ({ emitFiles: { '.solid-mini-build.json': '{}' } }) }],
    }),
    /cannot overwrite \.solid-mini-build\.json/,
  );
  await assert.rejects(
    buildApp({
      ...cfg,
      outdir: 'dist-bad2',
      plugins: [{ name: 'evil', buildStart: () => ({ emitFiles: { '../escape.wxss': 'a{}' } }) }],
    }),
    /traverse outside outdir/,
  );
});

test('loadConfig and CLI solid-mini build work with function plugins across repeated builds', async () => {
  const root = await createMinimalProject('cli-plugins-proj');
  await writeFile(path.join(root, 'project.config.json'), '{"cli":true}\n');
  const configPath = path.join(root, 'solid-mini.config.mjs');
  await writeFile(
    configPath,
    `export default {
  outdir: 'dist',
  minify: true,
  define: { __APP_TAG__: JSON.stringify('CLI_OK') },
  assets: ['project.config.json'],
  plugins: [
    {
      name: 'cli-test-plugin',
      buildStart() {
        return { emitFiles: { 'app.wxss': '.cli-banner{display:flex}' } };
      },
      transformWxml(code) {
        return code.replaceAll('p-4', 'p-4-cli');
      },
    },
  ],
  pages: {
    'pages/home/index': { entry: 'src/pages/home/index.tsx' },
  },
};\n`,
  );

  // Direct loadConfig preserves live plugin functions and reloads cleanly
  const loaded1 = await loadConfig(configPath);
  assert.equal(typeof loaded1.plugins[0].buildStart, 'function');
  assert.equal(typeof loaded1.plugins[0].transformWxml, 'function');
  const loaded2 = await loadConfig(configPath);
  assert.equal(typeof loaded2.plugins[0].buildStart, 'function');

  // Run CLI build TWICE consecutively to ensure zero DataCloneError and zero manifest errors
  const run1 = await execFileAsync(process.execPath, [cliPath, 'build', configPath], { cwd: root });
  assert.match(run1.stdout, /Built 1 entries/);
  const run2 = await execFileAsync(process.execPath, [cliPath, 'build', configPath], { cwd: root });
  assert.match(run2.stdout, /Built 1 entries/);

  assert.equal(await readFile(path.join(root, 'dist/app.wxss'), 'utf8'), '.cli-banner{display:flex}');
  assert.equal(await readFile(path.join(root, 'dist/project.config.json'), 'utf8'), '{"cli":true}\n');
  assert.match(await readFile(path.join(root, 'dist/pages/home/index.wxml'), 'utf8'), /p-4-cli/);
});

test('watchApp rebuilds when CSS files, assets, or plugin watchFiles change', async () => {
  const root = await createMinimalProject('watch-ext-proj');
  await mkdir(path.join(root, 'src/assets'), { recursive: true });
  await writeFile(path.join(root, 'src/app.css'), '.v1 { color: red; }\n');
  await writeFile(path.join(root, 'src/assets/icon.png'), Buffer.from([1, 2, 3]));

  const cfg = {
    root,
    outdir: 'dist',
    assets: [{ from: 'src/assets', to: 'assets' }],
    plugins: [{
      name: 'css-watcher',
      async buildStart({ root: r }) {
        const cssPath = path.join(r, 'src/app.css');
        return {
          emitFiles: { 'app.wxss': await readFile(cssPath, 'utf8') },
          watchFiles: [cssPath],
        };
      },
    }],
    pages: {
      'pages/home/index': { entry: 'src/pages/home/index.tsx' },
    },
  };

  const builds = [];
  const errors = [];
  const watcher = await watchApp(() => cfg, {
    interval: 30,
    onBuild: b => builds.push(b),
    onError: e => errors.push(e),
  });
  async function until(pred) {
    const deadline = Date.now() + 8000;
    while (!pred() && Date.now() < deadline) await new Promise(r => setTimeout(r, 30));
    assert(pred(), `Watch did not reach expected state (builds=${builds.length}, errors=${errors.map(e => e.message).join('; ')})`);
  }
  async function save(file, content) {
    await writeFile(file + '.tmp', content);
    await rename(file + '.tmp', file);
  }
  try {
    await until(() => builds.length === 1);
    await new Promise(r => setTimeout(r, 120));
    assert.equal(builds.length, 1, 'Idle watch must not trigger spurious rebuilds');

    // Editing src/app.css triggers rebuild
    await save(path.join(root, 'src/app.css'), '.v2 { color: blue; }\n');
    await until(() => builds.length === 2);
    assert.match(await readFile(path.join(root, 'dist/app.wxss'), 'utf8'), /\.v2/);

    // Editing binary asset triggers rebuild
    await save(path.join(root, 'src/assets/icon.png'), Buffer.from([9, 8, 7, 6]));
    await until(() => builds.length === 3);
    assert.deepEqual(await readFile(path.join(root, 'dist/assets/icon.png')), Buffer.from([9, 8, 7, 6]));
    assert.deepEqual(errors, []);
  } finally {
    await watcher.close();
  }
});

test('@solid-mini/solid-mini/tailwind loads Tailwind v4 via @tailwindcss/postcss, injects @config/@source, skips optional autoprefixer, and gives clear errors when missing', async () => {
  const root = await createMinimalProject('tailwind-proj');
  await writeFile(
    path.join(root, 'src/app.css'),
    `@import "tailwindcss";\n.safe { padding-bottom: calc(40rpx + env(safe-area-inset-bottom)); }\n`,
  );
  const configAbs = path.join(root, 'tailwind.config.cjs');
  await writeFile(
    configAbs,
    `module.exports = { corePlugins: { preflight: false }, theme: { extend: { colors: { brand: '#1D4ED8' } } } };\n`,
  );

  // Without consumer dependencies installed -> clear actionable error
  await assert.rejects(
    buildApp({
      root,
      outdir: 'dist-missing',
      plugins: [tailwind()],
      pages: { 'pages/home/index': { entry: 'src/pages/home/index.tsx' } },
    }),
    /\[@solid-mini\/solid-mini\/tailwind\] Could not resolve "postcss"/,
  );

  // Install lightweight mock consumer packages in project node_modules (WITHOUT autoprefixer!)
  const nm = path.join(root, 'node_modules');
  await mkdir(path.join(nm, 'postcss'), { recursive: true });
  await mkdir(path.join(nm, '@tailwindcss/postcss'), { recursive: true });
  await mkdir(path.join(nm, 'tailwindcss'), { recursive: true });
  await mkdir(path.join(nm, 'weapp-tailwindcss/dist'), { recursive: true });

  await writeFile(path.join(nm, 'postcss/package.json'), JSON.stringify({ name: 'postcss', main: 'index.js' }));
  await writeFile(
    path.join(nm, 'postcss/index.js'),
    `module.exports = function postcss(plugins) {
  return {
    async process(css) {
      let out = css;
      for (const p of plugins) {
        if (typeof p === 'function') out = p(out);
      }
      return { css: out };
    },
  };
};\n`,
  );

  await writeFile(path.join(nm, 'tailwindcss/package.json'), JSON.stringify({ name: 'tailwindcss', version: '4.0.0', main: 'index.js' }));
  await writeFile(path.join(nm, 'tailwindcss/index.js'), `module.exports = { compile() {}, __unstable__loadDesignSystem() {} };\n`);

  await writeFile(
    path.join(nm, '@tailwindcss/postcss/package.json'),
    JSON.stringify({ name: '@tailwindcss/postcss', version: '4.0.0', main: 'index.js' }),
  );
  await writeFile(
    path.join(nm, '@tailwindcss/postcss/index.js'),
    `const expectedConfig = ${JSON.stringify(configAbs)};
const expectedSource = ${JSON.stringify(path.join(root, 'src/**/*.{ts,tsx}'))};
module.exports = function tailwindPostcss() {
  return (css) => {
    if (!css.includes('@config "' + expectedConfig + '";')) throw new Error('missing @config directive');
    if (!css.includes('@source "' + expectedSource + '";')) throw new Error('missing @source directive');
    return css.replace('@import "tailwindcss";', '.bg-\\\\[\\\\#1D4ED8\\\\]\\\\/10 { background-color: #1D4ED8; }');
  };
};\n`,
  );

  await writeFile(
    path.join(nm, 'weapp-tailwindcss/package.json'),
    JSON.stringify({ name: 'weapp-tailwindcss', version: '5.0.0', exports: { './core': './dist/core.js' } }),
  );
  await writeFile(
    path.join(nm, 'weapp-tailwindcss/dist/core.js'),
    `exports.createContext = function createContext({ rem2rpx, tailwindcss } = {}) {
  if (tailwindcss?.version !== 4 || !tailwindcss?.v4?.cssEntries?.length) throw new Error('missing tailwindcss v4 context options');
  return {
    async transformWxss(css) {
      return { css: css.replace('bg-\\\\[\\\\#1D4ED8\\\\]\\\\/10', 'bg-_b_h1D4ED8_B_f10') + (rem2rpx ? ' /* rpx */' : '') };
    },
    async transformWxml(wxml, opts) {
      if (!opts?.runtimeSet?.has?.('bg-[#1D4ED8]/10')) throw new Error('missing runtimeSet option');
      return wxml.replaceAll('bg-[#1D4ED8]/10', 'bg-_b_h1D4ED8_B_f10');
    },
    async transformJs(code, opts) {
      if (!opts?.runtimeSet?.has?.('bg-[#1D4ED8]/10')) throw new Error('missing runtimeSet option');
      const hasClass = opts?.classNameSet && opts.classNameSet.has('bg-[#1D4ED8]/10');
      return { code: hasClass ? code.replaceAll('bg-[#1D4ED8]/10', 'bg-_b_h1D4ED8_B_f10') : code };
    },
  };
};\n`,
  );

  // Tailwind v3 install -> clear actionable upgrade error
  await writeFile(path.join(nm, 'tailwindcss/package.json'), JSON.stringify({ name: 'tailwindcss', version: '3.4.17', main: 'index.js' }));
  await assert.rejects(
    buildApp({
      root,
      outdir: 'dist-v3',
      plugins: [tailwind({ config: false })],
      pages: { 'pages/home/index': { entry: 'src/pages/home/index.tsx' } },
    }),
    /\[@solid-mini\/solid-mini\/tailwind\] Requires Tailwind CSS v4 \(found v3\)/,
  );
  await writeFile(path.join(nm, 'tailwindcss/package.json'), JSON.stringify({ name: 'tailwindcss', version: '4.0.0', main: 'index.js' }));

  // Add a dynamic Tailwind class in JS too
  await writeFile(
    path.join(root, 'src/pages/home/index.tsx'),
    `import { createSignal } from 'solid-js';\nimport { Chip } from '../../shared/Chip';\nexport default function Home() {\n  const [active] = createSignal(true);\n  return <view class={active() ? 'bg-[#1D4ED8]/10' : 'p-4'}><Chip label="home" /></view>;\n}\n`,
  );

  const built = await buildApp({
    root,
    outdir: 'dist',
    minify: true,
    plugins: [tailwind({ entry: 'src/app.css', config: 'tailwind.config.cjs' })],
    pages: {
      'pages/home/index': { entry: 'src/pages/home/index.tsx' },
      'pages/about/index': { entry: 'src/pages/about/index.tsx' },
    },
  });

  const appWxss = await readFile(path.join(built.outdir, 'app.wxss'), 'utf8');
  assert.match(appWxss, /\.bg-_b_h1D4ED8_B_f10/);
  assert.match(appWxss, /calc\(40rpx \+ env\(safe-area-inset-bottom\)\)/, 'minifyCss must preserve calc() spacing around +');

  const sharedWxml = await readFile(path.join(built.outdir, 'chunks/t.wxml'), 'utf8');
  assert.match(sharedWxml, /bg-_b_h1D4ED8_B_f10/);

  const homeJs = await readFile(path.join(built.outdir, 'pages/home/index.js'), 'utf8');
  assert.match(homeJs, /bg-_b_h1D4ED8_B_f10/);
  assert.equal(homeJs.includes('bg-[#1D4ED8]/10'), false);

  assert.equal(built.inputs.includes(path.join(root, 'src/app.css')), true);
  assert.equal(built.inputs.includes(path.join(root, 'tailwind.config.cjs')), true);

  // Second consecutive build succeeds cleanly
  await buildApp({
    root,
    outdir: 'dist',
    minify: true,
    plugins: [tailwind({ entry: 'src/app.css', config: 'tailwind.config.cjs' })],
    pages: {
      'pages/home/index': { entry: 'src/pages/home/index.tsx' },
      'pages/about/index': { entry: 'src/pages/about/index.tsx' },
    },
  });
});

test('P1 minifyCss preserves strings, url(), calc() +/- spacing, @keyframes 0%, custom property empty values, descendant pseudo-classes, media queries, and escapes', () => {
  const input = `
    /* strip this comment */
    .a::before { content: "/* keep */ a : b ; }"; }
    .bg { background: url( https://cdn.example.com/a/*b*/.png ); }
    .calc-box {
      width: calc(100% - 24rpx);
      padding-bottom: calc(40rpx + env(safe-area-inset-bottom));
      border: 1px/*sep*/solid red;
    }
    .tw-vars { --tw-blur: ; --tw-ring-inset: ; }
    .parent :first-child { color: red; }
    .a > .b + .c ~ .d { display: flex; }
    @keyframes spin { 0% { transform: rotate(0deg); } 100% { transform: rotate(360deg); } }
    @media (min-width: 768px) and (max-width: 1024px) {
      .\\32 xl\\:flex { display: flex; }
      .hover\\:bg-red:hover { background: red; }
    }
  `;
  const out = minifyCss(input);
  assert.doesNotMatch(out, /strip this comment/);
  assert.match(out, /content:"\/\* keep \*\/ a : b ; }"/, 'string literal must be preserved verbatim');
  assert.match(out, /url\(https:\/\/cdn\.example\.com\/a\/\*b\*\/\.png\)/, 'url() must be preserved verbatim');
  assert.match(out, /calc\(100% - 24rpx\)/, 'calc() minus spacing preserved');
  assert.match(out, /calc\(40rpx \+ env\(safe-area-inset-bottom\)\)/, 'calc() plus spacing preserved');
  assert.match(out, /border:1px solid red/, 'comment between adjacent tokens keeps space');
  assert.match(out, /--tw-blur: ;--tw-ring-inset: ;}/, 'empty CSS custom property values keep required single space');
  assert.match(out, /\.parent :first-child\{color:red\}/, 'descendant combinator before pseudo-class preserved');
  assert.match(out, /\.a>\.b\+\.c~\.d\{display:flex\}/, 'selector combinators compacted');
  assert.match(out, /@keyframes spin\{0%\{transform:rotate\(0deg\)\}100%\{transform:rotate\(360deg\)\}\}/, '@keyframes 0% preserved');
  assert.match(out, /@media \(min-width:768px\) and \(max-width:1024px\)/, '@media query spacing preserved');
  assert.match(out, /\.\\32 xl\\:flex\{display:flex\}/, 'CSS hex escape terminating space preserved');
  assert.match(out, /\.hover\\:bg-red:hover\{background:red\}/, 'escaped colon selector preserved');
});

test('P1 extractClassNames decodes CSS hex escapes, arbitrary values, non-ASCII, and ignores declarations/URLs/strings/comments/attr-selectors', () => {
  const css = `
    /* .comment-class */
    @import url("https://cdn.example.com/reset.min.css");
    .\\32 xl\\:text-lg { font-size: 1.5rem; opacity: 0.5; line-height: 1.75; }
    .\\31 \\/2 { width: 50%; }
    .bg-\\[\\#1D4ED8\\]\\/10 { background: url(https://cdn.example.com/x.png); }
    .w-\\[calc\\(100\\%-24rpx\\)\\] { content: ".string-fake"; }
    .\\!p-4 { padding: 1rem !important; }
    .font-\\[\\'微软雅黑\\'\\] { font-family: '微软雅黑'; }
    .group:hover .group-hover\\:text-white { color: #fff; }
    .a:where(.nested-ok)[data-x=".attr-fake"] { display: block; }
    @media (min-width: 48.5rem) {
      .md\\:flex { display: flex; }
    }
    @keyframes fade { 0% { opacity: 0.25; } 100% { opacity: 1; } }
  `;
  const classes = extractClassNames(css);
  for (const expected of [
    '2xl:text-lg',
    '1/2',
    'bg-[#1D4ED8]/10',
    'w-[calc(100%-24rpx)]',
    '!p-4',
    "font-['微软雅黑']",
    'group',
    'group-hover:text-white',
    'a',
    'nested-ok',
    'md:flex',
  ]) {
    assert.equal(classes.has(expected), true, `Expected class "${expected}", got: ${[...classes].join(', ')}`);
  }
  for (const bogus of ['comment-class', '5', '5rem', '75', '25', 'example', 'com', 'png', 'css', 'min', 'string-fake', 'attr-fake']) {
    assert.equal(classes.has(bogus), false, `Must not extract non-selector token "${bogus}"`);
  }
});

test('P1 tailwind() auto-detects .mjs config as @config, maps content option to @source/@source not, resolves ESM-only peer deps, and supports config: false', async () => {
  const root = await createMinimalProject('tailwind-esm-proj');
  await writeFile(path.join(root, 'src/app.css'), `@import "tailwindcss";\n`);
  const configAbs = path.join(root, 'tailwind.config.mjs');
  await writeFile(configAbs, `export default { theme: { extend: { colors: { ok: '#000' } } } };\n`);

  const nm = path.join(root, 'node_modules');
  await mkdir(path.join(nm, 'postcss'), { recursive: true });
  await mkdir(path.join(nm, '@tailwindcss/postcss'), { recursive: true });
  await mkdir(path.join(nm, 'tailwindcss'), { recursive: true });
  await mkdir(path.join(nm, 'weapp-tailwindcss/dist'), { recursive: true });

  // Make postcss & @tailwindcss/postcss ESM-only packages with ONLY "import" export condition (no "require")!
  await writeFile(path.join(nm, 'postcss/package.json'), JSON.stringify({
    name: 'postcss',
    type: 'module',
    exports: { '.': { import: './index.mjs' } },
  }));
  await writeFile(path.join(nm, 'postcss/index.mjs'), `
    export default function postcss(plugins) {
      return {
        async process(css) {
          let out = css;
          for (const p of plugins) if (typeof p === 'function') out = p(out);
          return { css: out };
        },
      };
    }
  `);
  await writeFile(path.join(nm, '@tailwindcss/postcss/package.json'), JSON.stringify({
    name: '@tailwindcss/postcss',
    version: '4.0.0',
    type: 'module',
    exports: { '.': { import: './index.mjs' } },
  }));
  await writeFile(path.join(nm, '@tailwindcss/postcss/index.mjs'), `
    export default function tailwindPostcss() {
      return (css) => {
        const config = (css.match(/^@config "(.*)";$/m) || [])[1] || '';
        const files = [...css.matchAll(/^@source (not )?"(.*)";$/gm)].map(m => (m[1] ? '!' : '') + m[2]);
        return css.replace('@import "tailwindcss";', '/* config=' + config + ' files=' + files.join('|') + ' */ .p-4 { padding: 1rem; }');
      };
    }
  `);
  await writeFile(path.join(nm, 'tailwindcss/package.json'), JSON.stringify({ name: 'tailwindcss', version: '4.0.0', main: 'index.js' }));
  await writeFile(path.join(nm, 'tailwindcss/index.js'), `module.exports = {};\n`);
  await writeFile(path.join(nm, 'weapp-tailwindcss/package.json'), JSON.stringify({
    name: 'weapp-tailwindcss',
    version: '5.0.0',
    type: 'module',
    exports: { './core': { import: './dist/core.mjs' } },
  }));
  await writeFile(path.join(nm, 'weapp-tailwindcss/dist/core.mjs'), `
    export function createContext() {
      return {
        async transformWxss(css) { return { css }; },
        async transformWxml(wxml) { return { code: wxml }; },
        async transformJs(code) { return { code }; },
      };
    }
  `);

  // Auto-detects tailwind.config.mjs -> @config, maps content option to @source / @source not
  const built = await buildApp({
    root,
    outdir: 'dist',
    minify: false,
    plugins: [tailwind({ content: ['./src/**/*.tsx', './extra/**/*.tsx', '!./legacy/**/*.tsx'] })],
    pages: { 'pages/home/index': { entry: 'src/pages/home/index.tsx' } },
  });
  const appWxss = await readFile(path.join(built.outdir, 'app.wxss'), 'utf8');
  const expectedMarker = `/* config=${configAbs} files=${path.join(root, 'src/**/*.tsx')}|${path.join(root, 'extra/**/*.tsx')}|!${path.join(root, 'legacy/**/*.tsx')} */`;
  assert.ok(appWxss.includes(expectedMarker), `Expected @config + resolved @source directives, got: ${appWxss}`);
  assert.equal(built.inputs.includes(configAbs), true);

  // Entry CSS already declaring @config prevents duplicate injection
  await writeFile(path.join(root, 'src/app.css'), `@import "tailwindcss";\n@config "./tailwind.config.mjs";\n`);
  const preconfigured = await buildApp({
    root,
    outdir: 'dist-preconfigured',
    minify: false,
    plugins: [tailwind()],
    pages: { 'pages/home/index': { entry: 'src/pages/home/index.tsx' } },
  });
  const preWxss = await readFile(path.join(preconfigured.outdir, 'app.wxss'), 'utf8');
  assert.ok(preWxss.includes('/* config=./tailwind.config.mjs files='), `Expected user @config preserved, got: ${preWxss}`);
  assert.equal(preWxss.includes(configAbs), false, 'Must not inject a second @config directive');

  // config: false skips config file cleanly
  await writeFile(path.join(root, 'src/app.css'), `@import "tailwindcss";\n`);
  const noCfg = await buildApp({
    root,
    outdir: 'dist-nocfg',
    minify: false,
    plugins: [tailwind({ config: false })],
    pages: { 'pages/home/index': { entry: 'src/pages/home/index.tsx' } },
  });
  const noCfgWxss = await readFile(path.join(noCfg.outdir, 'app.wxss'), 'utf8');
  assert.ok(noCfgWxss.includes('/* config= files='), `Expected no @config injected, got: ${noCfgWxss}`);
  assert.equal(noCfg.inputs.includes(configAbs), false);

  // Missing entry CSS gives clear actionable error
  await assert.rejects(
    buildApp({
      root,
      outdir: 'dist-missing-css',
      plugins: [tailwind({ entry: 'src/missing.css', config: false })],
      pages: { 'pages/home/index': { entry: 'src/pages/home/index.tsx' } },
    }),
    /\[@solid-mini\/solid-mini\/tailwind\] Entry CSS not found/,
  );
});

test('P1 loadConfig validates default export & schema fields, resolves relative root, handles non-encodable plugin state, and recovers from failed first load', async () => {
  const root = await createMinimalProject('loadconfig-hardening');

  // 1. Missing default export (undefined) rejected cleanly
  const noDefault = path.join(root, 'no-default.config.mjs');
  await writeFile(noDefault, 'export const foo = 1;\n');
  await assert.rejects(loadConfig(noDefault), /must default-export a plain object/);

  // 2. Non-plain default export (array) rejected cleanly
  const arrDefault = path.join(root, 'arr.config.mjs');
  await writeFile(arrDefault, 'export default [1, 2, 3];\n');
  await assert.rejects(loadConfig(arrDefault), /must default-export a plain object/);

  // 3. Invalid schema field types rejected cleanly
  const badMinify = path.join(root, 'bad-minify.config.mjs');
  await writeFile(badMinify, 'export default { minify: "yes" };\n');
  await assert.rejects(loadConfig(badMinify), /config\.minify must be a boolean/);

  const badOutdir = path.join(root, 'bad-outdir.config.mjs');
  await writeFile(badOutdir, 'export default { outdir: 123 };\n');
  await assert.rejects(loadConfig(badOutdir), /config\.outdir must be a non-empty string/);

  // 4. Relative config.root resolves against config file directory (not process.cwd())
  await mkdir(path.join(root, 'configs'), { recursive: true });
  const relRootCfg = path.join(root, 'configs/solid-mini.config.mjs');
  await writeFile(relRootCfg, 'export default { root: "..", outdir: "dist" };\n');
  const loadedRel = await loadConfig(relRootCfg);
  assert.equal(loadedRel.root, root);

  // 5. Failed first load does NOT poison metadata cache; fixing the file loads cleanly
  const fixable = path.join(root, 'fixable.config.mjs');
  await writeFile(fixable, 'export default { minify: "broken" };\n');
  await assert.rejects(loadConfig(fixable), /config\.minify must be a boolean/);
  await writeFile(fixable, 'export default { minify: true, plugins: [{ name: "stateful", state: new Map() }] };\n');
  const fixed1 = await loadConfig(fixable);
  assert.equal(fixed1.minify, true);
  assert.equal(fixed1.plugins[0].state instanceof Map, true);
  // Second load also succeeds cleanly without Worker DataCloneError on Map
  const fixed2 = await loadConfig(fixable);
  assert.equal(fixed2.plugins[0].state instanceof Map, true);
});

test('tailwind() px2rpx converts lowercase px to rpx while preserving uppercase PX, rpx, strings, and url()', async () => {
  assert.equal(transformPxToRpx('2px', 1), '2rpx');
  assert.equal(transformPxToRpx('0px', 1), '0rpx');
  assert.equal(transformPxToRpx('2px solid #cbd5e1', 1), '2rpx solid #cbd5e1');
  assert.equal(transformPxToRpx('calc(100% - 2px)', 2), 'calc(100% - 4rpx)');
  assert.equal(transformPxToRpx('1PX solid #000', 1), '1PX solid #000');
  assert.equal(transformPxToRpx('12rpx', 2), '12rpx');
  assert.equal(transformPxToRpx('"10px" url(icon-16px.png) 4px', 1), '"10px" url(icon-16px.png) 4rpx');

  assert.throws(() => tailwind({ px2rpx: 0 }), /options\.px2rpx must be a boolean or a positive number/);
  assert.throws(() => tailwind({ px2rpx: -1 }), /options\.px2rpx must be a boolean or a positive number/);
  assert.throws(() => tailwind({ px2rpx: 'yes' }), /options\.px2rpx must be a boolean or a positive number/);

  const root = await createMinimalProject('tailwind-px2rpx');
  await writeFile(path.join(root, 'src/app.css'), '.a{border-width:2px;margin:0px;border-bottom:1PX solid #000;background:url(a-16px.png)}\n');
  await mkdir(path.join(root, 'node_modules/postcss'), { recursive: true });
  await writeFile(path.join(root, 'node_modules/postcss/package.json'), JSON.stringify({ name: 'postcss', main: 'index.cjs' }));
  await writeFile(path.join(root, 'node_modules/postcss/index.cjs'), `
    module.exports = function postcss(plugins) {
      return {
        async process(css) {
          let out = css;
          for (const pl of plugins) {
            if (pl && typeof pl.Declaration === 'function') {
              out = out.replace(/([a-z-]+)\s*:\s*([^;{}]+)/gi, (_, prop, val) => {
                const d = { prop, value: val };
                pl.Declaration(d);
                return prop + ':' + d.value;
              });
            }
          }
          return { css: out };
        },
      };
    };
  `);
  await mkdir(path.join(root, 'node_modules/@tailwindcss/postcss'), { recursive: true });
  await writeFile(path.join(root, 'node_modules/@tailwindcss/postcss/package.json'), JSON.stringify({ name: '@tailwindcss/postcss', version: '4.0.0', main: 'index.cjs' }));
  await writeFile(path.join(root, 'node_modules/@tailwindcss/postcss/index.cjs'), 'module.exports = () => (css) => css;');
  await mkdir(path.join(root, 'node_modules/tailwindcss'), { recursive: true });
  await writeFile(path.join(root, 'node_modules/tailwindcss/package.json'), JSON.stringify({ name: 'tailwindcss', version: '4.0.0', main: 'index.cjs' }));
  await writeFile(path.join(root, 'node_modules/tailwindcss/index.cjs'), 'module.exports = {};');
  await mkdir(path.join(root, 'node_modules/weapp-tailwindcss'), { recursive: true });
  await writeFile(path.join(root, 'node_modules/weapp-tailwindcss/package.json'), JSON.stringify({ name: 'weapp-tailwindcss', version: '5.0.0', exports: { './core': './core.cjs' } }));
  await writeFile(path.join(root, 'node_modules/weapp-tailwindcss/core.cjs'), `
    exports.createContext = () => ({
      async transformWxss(css) { return { css }; },
      async transformWxml(code) { return code; },
      async transformJs(code) { return { code }; },
    });
  `);

  const built = await buildApp({
    root,
    outdir: 'dist',
    minify: true,
    plugins: [tailwind({ config: false, px2rpx: true })],
    pages: { 'pages/home/index': { entry: 'src/pages/home/index.tsx' } },
  });
  const wxss = await readFile(path.join(built.outdir, 'app.wxss'), 'utf8');
  assert.ok(wxss.includes('border-width:2rpx'), `Expected 2px -> 2rpx, got: ${wxss}`);
  assert.ok(wxss.includes('margin:0rpx'), `Expected 0px -> 0rpx, got: ${wxss}`);
  assert.ok(wxss.includes('border-bottom:1PX solid #000'), `Expected 1PX preserved, got: ${wxss}`);
  assert.ok(wxss.includes('url(a-16px.png)'), `Expected url preserved, got: ${wxss}`);
});

test('transformPxToRpx and minifyCss preserve CSS vars, hyphenated idents, url() after whitespace, and compound selectors (A-P1-2, A-P1-3, A-P3-1)', () => {
  // A-P1-2: var(--gap-16px) and hyphenated identifiers must not be rewritten
  assert.equal(transformPxToRpx('var(--gap-16px)', 2), 'var(--gap-16px)');
  assert.equal(transformPxToRpx('var(--gap-16px, 8px)', 2), 'var(--gap-16px, 16rpx)');
  assert.equal(transformPxToRpx('fade-10px 1s ease', 2), 'fade-10px 1s ease');
  assert.equal(transformPxToRpx('grid-12px', 2), 'grid-12px');
  assert.equal(transformPxToRpx('calc(100% - 16px)', 2), 'calc(100% - 32rpx)');
  assert.equal(transformPxToRpx('-8px 12px', 2), '-16rpx 24rpx');

  // A-P1-3: url(...) after whitespace following identifier preserves inner URL verbatim
  assert.equal(
    minifyCss('a { background: no-repeat url(https://cdn.example.com/a/*x*/b.png); }'),
    'a{background:no-repeat url(https://cdn.example.com/a/*x*/b.png)}'
  );
  assert.equal(
    minifyCss('a { background: red url(data:image/svg+xml;utf8,<svg>{a:1;}</svg>); }'),
    'a{background:red url(data:image/svg+xml;utf8,<svg>{a:1;}</svg>)}'
  );

  // A-P3-1: comment between adjacent compound class selectors must not inject descendant space
  assert.equal(minifyCss('.a/*comment*/.b { color: red; }'), '.a.b{color:red}');
});

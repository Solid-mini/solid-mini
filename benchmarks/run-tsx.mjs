import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { rolldown } from 'rolldown';
import { buildApp, buildPage, buildRuntime } from '../compiler/index.mjs';
import config from '../examples/tsx-app/solid-mini.config.mjs';
import { runPaths, reserveRun, completeRun, failRun, hashFiles, verifyHashes } from './shared/evidence.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const run = runPaths(root, 'tsx'); await reserveRun(run);
try {
  const sourceFiles = ['compiler/index.mjs', 'compiler/app.mjs', 'compiler/bundler.mjs', 'compiler/recursion.mjs', 'compiler/wxml-optimize.mjs', 'compiler/cli.mjs', 'compiler/config.mjs', 'compiler/config-worker.mjs',
    'tests/tsx.test.mjs', 'tests/tsx-list.test.mjs', 'tests/tsx-app.test.mjs', 'tests/tsx-types.tsx', 'tests/helpers/app-guest.mjs',
    'src/jsx-runtime.ts', 'benchmarks/run-tsx.mjs', 'benchmarks/shared/tsx-worker.mjs',
    'benchmarks/shared/evidence.mjs', 'benchmarks/tsx/list.tsx', 'benchmarks/tsx/native.ts',
    'examples/tsx-app/solid-mini.config.mjs', 'package.json', 'package-lock.json'];
  const bootstrap = await hashFiles(root, sourceFiles);
  const directory = path.join(run.generated, 'workloads');
  const runtime = await buildRuntime({ outfile: path.join(directory, 'vendor/solid-mini.js'), minify: true });
  await buildPage({ entry: path.join(root, 'benchmarks/tsx/list.tsx'), outdir: path.join(directory, 'tsx'), runtime, minify: true });
  const nativeWxml = '<view><text class="row" wx:for="{{rows}}" wx:key="id" data-id="{{item.id}}" data-value="{{item.value}}">{{item.value}}</text></view>\n';
  for (const mode of ['native']) {
    await mkdir(path.join(directory, mode), { recursive: true });
    const bundle = await rolldown({
      input: path.join(root, `benchmarks/tsx/${mode}.ts`),
      platform: 'neutral',
      transform: { target: 'es2020' },
      plugins: [{
        name: 'runtime',
        resolveId(source) { return source === '@solid-mini/solid-mini' ? { id: '../vendor/solid-mini.js', external: true } : null; },
      }],
    });
    try {
      const out = await bundle.generate({ format: 'cjs', minify: true, esModule: false, externalLiveBindings: false });
      await writeFile(path.join(directory, mode, 'index.js'), out.output[0].code);
    } finally {
      await bundle.close();
    }
    await writeFile(path.join(directory, mode, 'index.wxml'), nativeWxml);
  }
  const app = await buildApp({ ...config, root: path.join(root, 'examples/tsx-app'), outdir: path.join(run.generated, 'app'), minify: true });
  const repeat = await buildApp({ ...config, root: path.join(root, 'examples/tsx-app'), outdir: path.join(run.generated, 'repeat'), minify: true });
  assert.deepEqual(app.files, repeat.files, 'Independent application builds must be byte-identical');
  const hashes = await hashFiles(root, [...new Set([...sourceFiles, ...runtime.inputs, ...app.inputs,
    'node_modules/solid-js/package.json', 'node_modules/@solidjs/signals/package.json', 'node_modules/rolldown/package.json',
    'node_modules/typescript-compiler/package.json'])].map(file => path.relative(root, path.resolve(root, file))));
  await verifyHashes(root, bootstrap);
  const sizes = [];
  await cp(app.outdir, path.join(run.results, 'artifacts/app'), { recursive: true });
  await cp(directory, path.join(run.results, 'artifacts/workloads'), { recursive: true });
  const artifacts = [];
  for (const [prefix, map, base] of [['app', app.files, app.outdir], ['workloads', {
    'vendor/solid-mini.js': '', 'tsx/index.js': '', 'tsx/index.wxml': '', 'tsx/index.json': '',
    'native/index.js': '', 'native/index.wxml': '',
  }, directory]]) {
    for (const file of Object.keys(map)) {
      const bytes = await readFile(path.join(base, file));
      sizes.push({ group: prefix, file, bytes: bytes.length, gzipBytes: gzipSync(bytes, { level: 9 }).length });
      artifacts.push(path.relative(root, path.join(run.results, 'artifacts', prefix, file)));
    }
  }
  const raw = [];
  // Each workload/count runs in a separate process; each process uses four warmups
  // then sixteen fresh VMs and thirty verified sparse updates per VM.
  for (const count of [100, 1000]) for (const mode of ['native', 'tsx']) {
    const child = spawnSync(process.execPath, [path.join(root, 'benchmarks/shared/tsx-worker.mjs'), directory, mode, String(count), 'leaves'],
      { encoding: 'utf8', timeout: 120000, maxBuffer: 8 * 1024 * 1024 });
    assert.equal(child.status, 0, child.stderr || child.error?.message); raw.push(JSON.parse(child.stdout));
  }
  function distribution(values) {
    const sorted = [...values].sort((a, b) => a - b);
    return { p10: sorted[Math.floor(sorted.length * .1)], median: sorted[Math.floor(sorted.length * .5)], p90: sorted[Math.floor(sorted.length * .9)] };
  }
  const summary = raw.map(row => ({ mode: row.mode, count: row.count,
    firstFrameMs: distribution(row.samples.map(sample => sample.firstFrameMs)),
    installMs: distribution(row.samples.map(sample => sample.installMs)),
    updateMs: distribution(row.samples.flatMap(sample => sample.updateMs)), initialBytes: row.samples[0].initialBytes,
    updateBytes: row.samples[0].updateBytes, initialCalls: row.samples[0].initialCalls, lastPaths: row.samples[0].lastPaths }));
  const bundleHashes = await hashFiles(root, artifacts);
  await verifyHashes(root, { ...hashes, ...bundleHashes });
  const result = { schemaVersion: 1, runId: run.id, generatedAt: new Date().toISOString(),
    layer: 'Node VM JS evaluation + first acknowledged data frame; no WXML rendering, real cold launch, physical input or device timings',
    environment: { node: process.version, platform: process.platform, arch: process.arch, cpu: os.cpus()[0].model },
    methodology: { samples: 16, warmups: 4, updatesPerSample: 30, callback: 'synchronous in-memory host',
      workload: '100/1000 text rows; update one middle row, one submission; exact final values verified',
      comparison: 'Handwritten native direct path and TSX For + createList. TSX keeps template metadata; updates send only changed attribute/text leaves.',
      size: 'Minified production CJS/JSON/WXML/WXSS. Maps reported separately. gzip level 9 is transport reference, not WeChat upload package.',
      reproducibility: 'Two application builds match byte-for-byte; source, installed dependencies, bundles and raw samples retained' },
    hashes, bundleHashes, sizes, repeatBuildIdentical: true, summary, raw };
  await writeFile(path.join(run.results, 'tsx.json'), JSON.stringify(result, null, 2) + '\n');
  const appSizes = sizes.filter(row => row.group === 'app' && !row.file.endsWith('.map'));
  await writeFile(path.join(run.results, 'README.md'), `# TSX 当前性能与产物\n\n运行 ${run.id}。仅 Node VM：模块求值到首次数据 callback，**不是微信 WXML 首屏或设备冷启动**。每组独立进程、4 次预热、16 个新 VM，每 VM 30 次单行更新；同步宿主包含 JSON 编码和路径重放，逐次验证行值与单次稀疏提交。\n\n| 路径 | 行数 | 首帧中位 ms | 更新中位 ms | 初次 JSON B | 每次更新 JSON B |\n| --- | ---: | ---: | ---: | ---: | ---: |\n${summary.map(row => `| ${row.mode} | ${row.count} | ${row.firstFrameMs.median.toFixed(3)} | ${row.updateMs.median.toFixed(3)} | ${row.initialBytes} | ${row.updateBytes} |`).join('\n')}\n\n两组展示相同行数和值；native 为手写原生路径，tsx 为 For + 模板元数据。TSX 当前按变化的属性/文本叶字段提交，模板路径的额外字节如实保留；不能套用旧列投影/窗口化性能。\n\n两页一组件的示例应用（排除 map）：${appSizes.reduce((sum, row) => sum + row.bytes, 0)} B；单份共享 runtime ${appSizes.find(row => row.file === 'vendor/solid-mini.js').bytes} B。全部文件分项与 gzip、p10/p90、原始样本和哈希见 [tsx.json](tsx.json)。两次独立应用构建完全一致。gzip 为参考，不是上传包；应用 runtime 按优化后各入口实际使用的导出并集裁剪；动态访问/传递整个命名空间时保留完整 API，所有入口仍共享一份引擎。\n\n复跑：\`npm run benchmark:tsx\`。模拟器组件语义另有独立封签验收；真机、物理输入、WXML 首屏和完整冷启动不由本报告证明。\n`);
  completeRun(run); console.log(JSON.stringify({ results: path.relative(root, run.results), summary, sizes: appSizes }, null, 2));
} catch (error) { failRun(run, error); throw error; }

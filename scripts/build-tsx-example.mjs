import { buildPage } from '../compiler/index.mjs';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const name = process.argv[2] ?? 'tsx';
if (!['tsx', 'tsx-tasks'].includes(name)) throw new Error(`Unknown TSX example: ${name}`);
const example = fileURLToPath(new URL(`../examples/${name}/`, import.meta.url));
const output = path.join(example, 'miniprogram');
await mkdir(output, { recursive: true });
await buildPage({ entry: path.join(example, 'src/index.tsx'), outdir: path.join(output, 'pages/index') });
await writeFile(path.join(output, 'app.js'), 'App({});\n');
for (const filename of ['app.json', 'app.wxss']) {
  await copyFile(path.join(example, 'src', filename), path.join(output, filename));
}
await copyFile(path.join(example, 'src/index.wxss'), path.join(output, 'pages/index/index.wxss'));
console.log(`Built TSX example: examples/${name}/miniprogram`);

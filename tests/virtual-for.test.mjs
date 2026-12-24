import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildPage } from '../compiler/index.mjs';
import { tsxGuest } from './helpers/tsx-guest.mjs';

const directory = await mkdtemp(path.join(tmpdir(), 'solid-mini-virtual-'));
const entry = path.join(directory, 'page.tsx');
test.after(() => rm(directory, { recursive: true, force: true }));

test('VirtualFor sends the scrolled window and keeps the rest of the list in the logic layer', async () => {
  const { writeFile } = await import('node:fs/promises');
  await writeFile(entry, `import { createList, VirtualFor } from '@solid-mini/solid-mini';
export default function Page() {
  const rows = createList(Array.from({ length: 100 }, (_, id) => ({ id, name: 'n' + id })),
    { key: 'id' });
  Object.assign(globalThis.__test, { rows, setName(id, name) { rows.update(id, { name }); } });
  return <VirtualFor each={rows.rows()} itemHeight={40} height={200} overscan={2}>{row =>
    <text data-id={row.id}>{row.name}</text>}</VirtualFor>;
}
`);
  const output = await buildPage({ entry, outdir: path.join(directory, 'out'),
    development: process.execArgv.includes('--conditions=development') });
  const wxml = await readFile(output.wxml, 'utf8');
  assert.match(wxml, /scroll-view scroll-y="true"/);
  assert.match(wxml, /padding-top: \{\{v1\}\}px; padding-bottom: \{\{v2\}\}px/);
  assert.match(wxml, /wx:for="\{\{v0\}\}" wx:for-item="item" wx:key="0"/);
  assert.match(wxml, /\{\{item\[2\]\}\}/);
  const g = tsxGuest(output);
  g.flush();
  const root = g.host.data.__sm;
  assert.equal(root.v0.length, 9, '200px / 40px plus two overscan rows, clamped at the top');
  assert.equal(root.v1, 0);
  assert.equal(root.v2, (100 - 9) * 40);
  assert.equal(root.v0[0][2], 'n0');
  assert.equal(root.v0.at(-1)[2], 'n8');
  const before = g.patches.length;
  g.call('setName', 80, 'away');
  g.flush();
  assert.equal(g.patches.length, before, 'An offscreen name is not sent');
  g.call('setName', 3, 'here');
  g.flush();
  assert.equal(g.patches.at(-1)['__sm.v0[3]'][2], 'here');
  assert.equal(Object.keys(g.patches.at(-1)).length, 1);
  g.host.__sm_event({ type: 'scroll', detail: { scrollTop: 400 },
    currentTarget: { dataset: { smScroll: root.e0 } } });
  g.flush();
  assert.equal(g.host.data.__sm.v1, 320);
  assert.equal(g.host.data.__sm.v0[0][2], 'n8');
  g.host.__sm_event({ type: 'scroll', detail: { scrollTop: 3280 },
    currentTarget: { dataset: { smScroll: root.e0 } } });
  g.flush();
  assert.equal(g.host.data.__sm.v0.some(row => row[2] === 'away'), true, 'The offscreen edit is present once it scrolls in');
  assert.deepEqual(g.errors, []);
  g.unload();
});

test('VirtualFor text blanks booleans, null and undefined', async () => {
  const file = path.join(directory, 'bool.tsx');
  await writeFile(file, `import { createList, VirtualFor } from '@solid-mini/solid-mini';
export default function Page() {
  const rows = createList([
    { id: 1, on: true },
    { id: 2, on: false },
    { id: 3, on: null },
    { id: 4, on: undefined },
  ], { key: 'id' });
  return <VirtualFor each={rows.rows()} itemHeight={40} height={200}>{row =>
    <text data-id={row.id}>{row.on}</text>}</VirtualFor>;
}
`);
  const output = await buildPage({ entry: file, outdir: path.join(directory, 'bool'),
    development: process.execArgv.includes('--conditions=development') });
  const g = tsxGuest(output);
  g.flush();
  assert.deepEqual(g.host.data.__sm.v0.map(row => row.at(-1)), ['', '', '', '']);
  assert.equal(JSON.stringify(g.host.data.__sm.v0).includes('true'), false);
  assert.equal(JSON.stringify(g.host.data.__sm.v0).includes('false'), false);
  assert.deepEqual(g.errors, []);
  g.unload();
});

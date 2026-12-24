import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildApp } from '../compiler/index.mjs';
import config from '../examples/solid2-lab/solid-mini.config.mjs';
import { appGuest } from './helpers/app-guest.mjs';

const temporary = await mkdtemp(path.join(tmpdir(), 'solid-mini-lab-'));
const output = await buildApp({ ...config, root: fileURLToPath(new URL('../examples/solid2-lab/', import.meta.url)),
  outdir: temporary, development: process.execArgv.includes('--conditions=development') });
test.after(() => rm(temporary, { recursive: true, force: true }));
const entry = output.entries['pages/home/index'];
const wxml = await readFile(entry.wxml, 'utf8');
const templates = new Map([...wxml.matchAll(/<template name="([^"]+)">([\s\S]*?)<\/template>/g)]
  .map(([, name, body]) => [name, body]));

function guest() {
  const g = appGuest(output), jobs = { load: [], save: [], panel: [] };
  for (const name of Object.keys(jobs)) g.app.api[name] = (...args) => new Promise((resolve, reject) => {
    jobs[name].push({ args, resolve, reject });
  });
  g.load(entry.javascript);
  const page = g.pages[0], host = g.host();
  page.onLoad.call(host.target, {}); g.runtime.flush();
  function expand(node) {
    assert(node, 'Missing template data');
    if (node.t === 'sm_recursive') { assert(templates.has('sm_recursive'), 'Missing template sm_recursive'); return expand(node.node); }
    if (node.t === 'sm_list') { assert(templates.has('sm_list'), 'Missing template sm_list'); return node.items.map(item => expand(item.node)).join(''); }
    assert(templates.has(node.t), `Unknown template ${node.t}`);
    return templates.get(node.t)
      .replace(/<template is="\{\{(\w+)\.t\}\}" data="\{\{\.\.\.\1\}\}"\/>/g, (_, key) => expand(node[key]))
      .replace(/\{\{(\w+)\}\}/g, (_, key) => node[key] ?? '');
  }
  const render = () => expand(host.target.data.__sm);
  const text = id => render().match(new RegExp(`<text[^>]*id="${id}"[^>]*>([^<]*)<\\/text>`))?.[1];
  const tap = id => {
    const tag = render().match(new RegExp(`<[^>]+id="${id}"[^>]*>`))?.[0];
    const handler = tag?.match(/data-sm-tap="([^"]+)"/)?.[1];
    assert(handler, `Missing tap handler for ${id}`);
    host.target.__sm_event({ type: 'tap', detail: {}, currentTarget: { dataset: { smTap: handler } } });
    g.runtime.flush();
  };
  return { ...g, host, jobs, render, text, tap, unload: () => page.onUnload.call(host.target) };
}
const settle = async g => { await new Promise(resolve => setImmediate(resolve)); g.runtime.flush(); };

test('Solid 2 demo async reload ignores stale completions, recovers from failure and stops writes on unload', async () => {
  const g = guest();
  assert.equal(g.text('load-pending'), '正在获取新内容…');
  g.tap('reload');
  g.jobs.load[0].resolve('旧响应'); await settle(g);
  assert.equal(g.text('remote-message'), undefined);
  g.jobs.load[1].resolve('最新响应'); await settle(g);
  assert.equal(g.text('remote-message'), '最新响应');
  g.tap('load-fail'); assert.equal(g.jobs.load[2].args[1], true);
  g.jobs.load[2].reject(new Error('offline')); await settle(g);
  assert.equal(g.text('load-error'), 'Error: offline');
  g.tap('retry'); await settle(g); assert.equal(g.jobs.load.length, 4); assert.equal(g.jobs.load[3].args[1], false);
  g.jobs.load[3].resolve('已恢复'); await settle(g);
  assert.equal(g.text('remote-message'), '已恢复');
  g.tap('reload'); g.unload(); const writes = g.host.patches.length;
  g.jobs.load[4].resolve('卸载后返回'); await settle(g);
  assert.equal(g.host.patches.length, writes); assert.deepEqual(g.errors, []);
});

test('Solid 2 demo optimistic save commits, rolls back, rejects duplicate taps and updates the lazy report', async () => {
  const g = guest();
  g.tap('toggle-report'); await settle(g);
  assert.equal(g.text('lazy-report'), '当前收藏 8 次，异步组件也会随状态更新。');
  g.tap('save-ok'); g.tap('save-ok');
  assert.equal(g.jobs.save.length, 1);
  assert.equal(g.text('optimistic-count'), '9'); assert.equal(g.text('saved-count'), '8');
  assert.equal(g.text('lazy-report'), '当前收藏 9 次，异步组件也会随状态更新。');
  g.jobs.save[0].resolve(); await settle(g);
  assert.equal(g.text('saved-count'), '9'); assert.equal(g.text('save-notice'), '保存成功，服务器值已提交。');
  g.tap('save-fail'); assert.equal(g.text('optimistic-count'), '10');
  assert.deepEqual(g.jobs.save[1].args, [10, true]);
  g.jobs.save[1].reject(new Error('save failed')); await settle(g);
  assert.equal(g.text('optimistic-count'), '9'); assert.equal(g.text('saved-count'), '9');
  assert.equal(g.text('save-notice'), '保存失败，数字已自动回滚。');
  assert.equal(g.text('lazy-report'), '当前收藏 9 次，异步组件也会随状态更新。');
  g.tap('save-ok'); g.unload(); const writes = g.host.patches.length;
  g.jobs.save[2].resolve(); await settle(g);
  assert.equal(g.host.patches.length, writes); assert.deepEqual(g.errors, []);
});

test('Solid 2 demo keyed tasks keep local state during reorder and reset it after filtering out', () => {
  const g = guest();
  assert.equal(g.text('task-summary'), '1 / 3 已完成');
  g.tap('task-a'); assert.equal(g.text('task-summary'), '2 / 3 已完成');
  assert.equal(g.text('local-a'), '本行点击 1 次');
  g.tap('reverse');
  const ids = [...g.render().matchAll(/id="title-([abc])"/g)].map(match => match[1]);
  assert.deepEqual(ids, ['c', 'b', 'a']); assert.equal(g.text('local-a'), '本行点击 1 次');
  g.tap('filter'); assert.equal(g.text('title-a'), undefined);
  g.tap('filter'); assert.equal(g.text('local-a'), '本行点击 0 次');
  g.unload(); assert.deepEqual(g.errors, []);
});

test('Solid 2 demo Reveal gates fast content in sequential mode and releases it independently in natural mode', async () => {
  const g = guest();
  const initial = name => g.jobs.panel.find(job => job.args[0] === name);
  initial('快卡片').resolve('快卡片已就绪'); await settle(g);
  assert.equal(g.text('fast-ready'), undefined);
  initial('慢卡片').resolve('慢卡片已就绪'); await settle(g);
  assert.equal(g.text('fast-ready'), '快卡片已就绪'); assert.equal(g.text('slow-ready'), '慢卡片已就绪');
  g.tap('order'); g.tap('remount'); g.tap('remount');
  const fast = g.jobs.panel.filter(job => job.args[0] === '快卡片').at(-1);
  fast.resolve('独立快卡片'); await settle(g);
  assert.equal(g.text('fast-ready'), '独立快卡片'); assert.equal(g.text('slow-ready'), undefined);
  g.unload(); const writes = g.host.patches.length;
  for (const job of g.jobs.panel) job.resolve('晚到'); await settle(g);
  assert.equal(g.host.patches.length, writes); assert.deepEqual(g.errors, []);
});

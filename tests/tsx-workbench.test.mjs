import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildApp } from '../compiler/index.mjs';
import config from '../examples/tsx-workbench/solid-mini.config.mjs';
import { appGuest } from './helpers/app-guest.mjs';

const temporary = await mkdtemp(path.join(tmpdir(), 'solid-mini-workbench-'));
const output = await buildApp({ ...config, root: fileURLToPath(new URL('../examples/tsx-workbench/', import.meta.url)),
  outdir: temporary, development: process.execArgv.includes('--conditions=development') });
test.after(() => rm(temporary, { recursive: true, force: true }));
const entry = output.entries['pages/home/index'];
const wxml = await readFile(entry.wxml, 'utf8');
const templates = new Map([...wxml.matchAll(/<template name="([^"]+)">([\s\S]*?)<\/template>/g)]
  .map(([, name, body]) => [name, body]));

function guest(automatic = true) {
  const g = appGuest(output);
  g.load(entry.javascript);
  const page = g.pages[0], host = g.host({}, automatic);
  page.onLoad.call(host.target, {}); g.runtime.flush();
  function expand(node) {
    if (node.t === 'sm_recursive') { assert(templates.has('sm_recursive'), 'Missing template sm_recursive'); return expand(node.node); }
    if (node.t === 'sm_list') { assert(templates.has('sm_list'), 'Missing template sm_list'); return node.items.map(item => expand(item.node)).join(''); }
    assert(templates.has(node.t), `Unknown template ${node.t}`);
    return templates.get(node.t)
      .replace(/<template is="\{\{(\w+)\.t\}\}" data="\{\{\.\.\.\1\}\}"\/>/g, (_, key) => expand(node[key]))
      .replace(/\{\{(\w+)\}\}/g, (_, key) => node[key] ?? '');
  }
  const render = () => expand(host.target.data.__sm);
  const text = id => render().match(new RegExp(`<text[^>]*id="${id}"[^>]*>([^<]*)<\\/text>`))?.[1];
  const event = (id, type = 'tap', detail = {}) => {
    const tag = render().match(new RegExp(`<[^>]+id="${id}"[^>]*>`))?.[0];
    const handler = tag?.match(new RegExp(`data-sm-${type}="([^"]+)"`))?.[1];
    assert(handler, `Missing ${type} event on ${id}`);
    return { type, detail, currentTarget: { dataset: { [`sm${type[0].toUpperCase()}${type.slice(1)}`]: handler } } };
  };
  const dispatch = e => { const result = host.target.__sm_event(e); g.runtime.flush(); return result; };
  return { ...g, createHost: g.host, host, page, model: g.app.workspace, render, text, event, dispatch,
    tap: id => dispatch(event(id)), input: (id, value) => dispatch(event(id, 'input', { value })),
    unload: () => page.onUnload.call(host.target),
    titles: () => [...render().matchAll(/<text[^>]*class="task-title"[^>]*>([^<]*)<\/text>/g)].map(match => match[1]) };
}
const settle = async g => { await new Promise(resolve => setImmediate(resolve)); g.runtime.flush(); };

test('workbench form, context, edits, derived statistics and filters compose in the generated page', () => {
  const g = guest();
  assert.equal(g.text('summary'), '1/3 已完成');
  assert.deepEqual(g.titles(), ['1. 设计交付', '2. 接口联调', '3. 发布说明']);
  g.input('draft', '  '); g.tap('add'); assert.equal(g.model.tasks.rows().length, 3);
  assert.equal(g.text('notice'), '请先填写任务名称');
  g.input('draft', '  新的交付  '); g.dispatch(g.event('draft', 'confirm'));
  assert.equal(g.text('title-new1'), '4. 新的交付'); assert.equal(g.model.draft(), '');
  g.tap('edit-b'); g.input('editor-b', '未保存'); g.tap('cancel-b');
  assert.equal(g.text('title-b'), '2. 接口联调');
  g.tap('edit-b'); g.input('editor-b', ' '); g.tap('save-b');
  assert.equal(g.text('notice'), '任务名称不能为空');
  g.input('editor-b', '  接口验收  '); g.dispatch(g.event('editor-b', 'confirm'));
  assert.equal(g.text('title-b'), '2. 接口验收');
  g.tap('toggle-b'); assert.equal(g.text('summary'), '2/4 已完成');
  g.tap('done'); assert.deepEqual(g.titles(), ['1. 接口验收', '2. 发布说明']);
  g.tap('open'); assert.deepEqual(g.titles(), ['1. 设计交付', '2. 新的交付']);
  g.input('search', '不存在'); assert.equal(g.text('empty'), '没有匹配任务');
  g.input('search', ''); g.tap('all'); g.tap('clear');
  assert.equal(g.text('summary'), '0/0 已完成'); assert.equal(g.text('empty'), '没有匹配任务');
  g.input('draft', '重新开始'); g.tap('add'); assert.equal(g.text('title-new2'), '1. 重新开始');
  g.unload(); assert.deepEqual(g.errors, []);
});

test('workbench keyed reorder preserves recursive local state; hide, filter and deletion retire old events', () => {
  const g = guest();
  const stale = g.event('toggle-a'), sub = g.event('sub-a11');
  g.dispatch(stale); g.dispatch(sub); g.tap('reverse');
  assert.deepEqual(g.titles(), ['1. 发布说明', '2. 接口联调', '3. 设计交付']);
  assert.equal(g.text('state-a'), '完成 / 操作 1');
  assert.equal(g.text('sub-value-a11'), '检查交互:完成');
  g.tap('edit-a'); g.input('editor-a', '移动后保存'); g.tap('save-a');
  assert.equal(g.text('title-a'), '3. 移动后保存');
  assert.equal(g.text('title-b'), '2. 接口联调');
  assert(Object.keys(g.host.patches.at(-1)).some(key => key.includes('.items[')));
  g.tap('visibility'); const patches = g.host.patches.length;
  g.dispatch(stale); g.dispatch(sub); assert.equal(g.host.patches.length, patches);
  g.tap('visibility'); assert.equal(g.text('state-a'), '完成 / 操作 0');
  assert.equal(g.text('sub-value-a11'), '检查交互:待办');
  const filtered = g.event('toggle-b'); g.tap('done'); g.dispatch(filtered);
  assert.equal(g.text('summary'), '2/3 已完成');
  g.tap('all'); const removed = g.event('toggle-a'); g.tap('remove-a');
  g.dispatch(removed); assert.equal(g.text('summary'), '1/2 已完成');
  assert.equal(g.text('title-a'), undefined); g.unload(); assert.deepEqual(g.errors, []);
});

test('workbench latest async request wins; rejection, retry and unload cannot publish stale results', async () => {
  const g = guest(), jobs = [];
  g.app.loadSuggestion = () => new Promise((resolve, reject) => jobs.push({ resolve, reject }));
  g.tap('refresh'); g.tap('refresh'); assert.equal(g.text('load-status'), 'loading');
  jobs[1].resolve('最新建议'); await settle(g);
  jobs[0].resolve('旧建议'); await settle(g);
  assert.equal(g.text('suggestion'), '最新建议'); assert.equal(g.text('load-status'), 'ready');
  g.tap('refresh'); jobs[2].reject(new Error('offline')); await settle(g);
  assert.equal(g.text('load-error'), '加载失败，可重试'); assert.equal(g.text('suggestion'), '最新建议');
  g.tap('refresh'); jobs[3].resolve('恢复'); await settle(g);
  assert.equal(g.text('load-status'), 'ready'); assert.equal(g.text('suggestion'), '恢复');
  g.tap('refresh'); const stale = g.event('toggle-a');
  g.unload(); const count = g.host.patches.length;
  jobs[4].resolve('卸载后返回'); await settle(g);
  assert.equal(g.model.suggestion(), '恢复'); assert.equal(g.host.patches.length, count);
  assert.equal(g.host.target.__sm_event, undefined); assert(stale); assert.deepEqual(g.errors, []);
});

test('workbench backpressure coalesces mutations and ignores duplicate and retired native callbacks', () => {
  const g = guest(false);
  assert.equal(g.host.patches.length, 1);
  g.model.toggle('a'); g.model.reverse(); g.model.rename('a', '在途修改'); g.runtime.flush();
  assert.equal(g.host.patches.length, 1);
  g.host.callbacks[0](); g.runtime.flush(); assert.equal(g.host.patches.length, 2);
  assert.equal(g.text('title-a'), '3. 在途修改'); assert.equal(g.text('summary'), '2/3 已完成');
  g.host.callbacks[0](); g.runtime.flush(); assert.equal(g.host.patches.length, 2);
  g.unload(); for (const done of g.host.callbacks) done(); g.runtime.flush();
  assert.equal(g.host.patches.length, 2); assert.deepEqual(g.errors, []);
});

test('workbench native progress instances send original custom events and detach independently', async () => {
  const g = guest(), entry = output.entries['components/progress/index'];
  g.load(entry.javascript); const definition = g.components[0];
  const xml = await readFile(entry.wxml, 'utf8');
  function eventFor(host) {
    const names = [...xml.matchAll(/<template name="([^"]+)">([^]*?)<\/template>/g)]
      .filter(([, , body]) => body.includes('id="advance"')).map(([, name]) => name);
    function find(node) {
      if (!node || typeof node !== 'object') return;
      if (names.includes(node.t)) return node;
      for (const value of Object.values(node)) { const result = find(value); if (result) return result; }
    }
    const node = find(host.target.data.__sm);
    // A fixed root names its event slots in WXML instead of sending handler ids.
    const id = node?.e0 ?? host.target.data.__sm.e0
      ?? xml.trim().split('\n').at(-1).match(/<[^>]*id="advance"[^>]*>/)?.[0].match(/data-sm-tap="([^"{]+)"/)?.[1];
    assert(id);
    return { type: 'tap', currentTarget: { dataset: { smTap: id } }, detail: {} };
  }
  const a = g.createHost({ total: 3, done: 1 }), b = g.createHost({ total: 1, done: 0 });
  definition.lifetimes.attached.call(a.target); definition.lifetimes.attached.call(b.target); g.runtime.flush();
  const stale = a.target.__sm_event.bind(a.target), event = eventFor(a);
  a.target.__sm_event(event); g.runtime.flush();
  assert.deepEqual(a.events, [{ name: 'complete', detail: {} }]); assert.deepEqual(b.events, []);
  g.dispatch(g.event('overview', 'complete', a.events[0].detail));
  assert.equal(g.text('summary'), '2/3 已完成');
  definition.lifetimes.detached.call(a.target); stale(event); g.runtime.flush(); assert.equal(a.events.length, 1);
  b.target.__sm_event(eventFor(b)); g.runtime.flush(); assert.equal(b.events.length, 1);
  definition.lifetimes.detached.call(b.target); g.unload(); assert.deepEqual(g.errors, []);
});

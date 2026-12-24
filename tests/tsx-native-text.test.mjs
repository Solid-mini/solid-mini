import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildComponent, buildPage, compileModule } from '../compiler/index.mjs';
import { projectColumns, projectIndexed } from '../dist/renderer.js';
import { appGuest } from './helpers/app-guest.mjs';
import { tsxGuest } from './helpers/tsx-guest.mjs';

const directory = await mkdtemp(path.join(tmpdir(), 'solid-mini-native-text-'));
const entry = path.join(directory, 'entry.tsx');
await writeFile(entry, `import { createSignal } from 'solid-js';
import { useInstance } from '@solid-mini/solid-mini';
export default function Native(props: { info: any }) {
  const host = useInstance();
  const [selected, select] = createSignal(false);
  host.select = () => select(value => !value);
  return <view class={selected() ? 'selected' : ''}>{props.info.value}</view>;
}`);
const built = await buildComponent({ entry, outdir: directory,
  properties: { info: Object }, development: process.execArgv.includes('--conditions=development') });
await writeFile(path.join(directory, 'app.js'), 'App({});');
const wxml = await readFile(built.wxml, 'utf8');
test.after(() => rm(directory, { recursive: true, force: true }));
const plain = value => JSON.parse(JSON.stringify(value));
const nativeExpression = [...wxml.trim().split('\n').at(-1).matchAll(/\{\{([^{}]+)\}\}/g)]
  .map(match => match[1]).find(value => value.includes('info.value'));
const evaluateText = new Function('__sm', 'info', `return (${nativeExpression})`);
const classExpression = wxml.trim().split('\n').at(-1).match(/class="\{\{([^{}]+)\}\}"/)[1];
const evaluateClass = new Function('__sm', 'info', '__sm_s0', `return (${classExpression})`);
// WXML reads through a missing record as undefined; an eager root has none until an override.
const display = guest => {
  const value = evaluateText(guest.target.data.__sm ?? {}, guest.target.properties.info);
  assert.notEqual(value, null, 'WXML must receive an explicit blank rather than null');
  assert.notEqual(value, undefined, 'WXML must receive an explicit blank rather than undefined');
  return String(value);
};
function guest(value = 1, automatic = true) {
  const g = appGuest({ outdir: directory, runtime: built.runtime }); g.load(built.javascript);
  const definition = g.components[0], host = g.host({ info: { value } }, automatic);
  definition.lifetimes.attached.call(host.target); g.runtime.flush();
  const notify = () => { Object.values(definition.observers)[0].call(host.target); g.runtime.flush(); };
  const update = value => {
    // Native properties and renderer values must share the guest realm.
    host.target.properties.info.value = typeof value === 'object' && value !== null
      ? g.host({ value }).target.properties.value : value;
    notify();
  };
  return { ...g, ...host, definition, update, notify,
    detach: () => definition.lifetimes.detached.call(host.target) };
}

test('native text lowers only unshadowed declared entry props and forwards native scope', () => {
  assert.match(wxml, /__sm_p_info\.value/);
  assert.doesNotMatch(wxml, /\.complex|n1\.node/, 'Native text has no generic child placeholder');
  const root = wxml.trim().split('\n').at(-1);
  assert.doesNotMatch(root, /__sm\.r\b/, 'WXML draws this root from properties and declared state without a first frame');
  assert.match(root, /class="\{\{__sm\.n0 \? __sm\.n0\.v : \(.*__sm_s0.*\)\}\}"/);
  assert.match(root, /\{\{__sm\.n1 \? __sm\.n1\.v : \(info\.value === true/);
  for (const [, data] of wxml.matchAll(/<template[^>]* data="([^"]*)"/g)) {
    assert.match(data, /^\{\{[^{}]+\}\}$/, 'Template data must use flat fields with balanced WXML delimiters');
  }
  const compile = source => compileModule(source, { component: true, nativeProperties: ['info'] });
  for (const source of [
    'export default (props) => <view>{props.info.value}</view>',
    'export default function(props){return <view>{props.info.value}</view>}',
  ]) assert.match(compile(source).wxml, /__sm_p_info\.value/);
  for (const source of [
    'export default props => <view>{props.other.value}</view>',
    'export default props => <view>{props.info["value"]}</view>',
    'export default props => <view>{props.info?.value}</view>',
    'export default props => { props = other; return <view>{props.info.value}</view> }',
    'export default props => { for (props of rows) {} return <view>{props.info.value}</view> }',
    'export default props => { for (props in rows) {} return <view>{props.info.value}</view> }',
    'export default props => { for ({ props } of rows) {} return <view>{props.info.value}</view> }',
    'export default props => { props++; return <view>{props.info.value}</view> }',
    'export default props => { --props; return <view>{props.info.value}</view> }',
    'export default props => { props.info.value++; return <view>{props.info.value}</view> }',
    'export default props => { delete props.info; return <view>{props.info.value}</view> }',
    'export default (...props) => <view>{props.info.value}</view>',
    'export default props => { { let props = other; return <view>{props.info.value}</view> } }',
    'export default props => <view>{items.map(props => <text>{props.info.value}</text>)}</view>',
    'export default function Entry(props) { const nested = () => Entry(props); return <view>{props.info.value}</view> }',
  ]) assert.doesNotMatch(compile(source).wxml, /__sm_p_info\.value/);
});

test('native root aliases preserve dollar names and generated-slot-like property names', async () => {
  const entry = path.join(directory, 'dollar.tsx');
  await writeFile(entry, 'export default props => <view class={props.v0}>{props.$info$.value}{props.$$.value}</view>');
  const output = await buildComponent({ entry, outdir: path.join(directory, 'dollar'),
    properties: { '$info$': Object, '$$': Object, v0: String } });
  const wxml = await readFile(output.wxml, 'utf8');
  const root = wxml.trim().split('\n').at(-1);
  assert.match(root, /\$info\$\.value/);
  assert.match(root, /\$\$\.value/);
  assert.doesNotMatch(root, /__sm_p_\$info\$(?!:)/);
  assert.match(root, /class="{{__sm\.n0 \? __sm\.n0\.v : \(v0\)}}"/, 'A property named like a slot stays a property');
  const nestedEntry = path.join(directory, 'dollar-nested.tsx');
  await writeFile(nestedEntry, `import { Show } from 'solid-js';
export default props => <view><Show when={props.v0}><text>{props.$info$.value}</text></Show></view>`);
  const nested = await buildComponent({ entry: nestedEntry, outdir: path.join(directory, 'dollar-nested'),
    properties: { '$info$': Object, '$$': Object, v0: String } });
  assert.match(await readFile(nested.wxml, 'utf8'), /__sm_p_v0: __sm_p_v0/, 'Nested templates still receive the native scope');
});

test('scalar native props avoid text projections and all echo writes, including same-object changes', () => {
  const g = guest(1);
  assert.equal(g.patches.length, 0, 'Properties and the declared signal default need no first frame');
  assert.equal(g.target.data.__sm, undefined);
  assert.equal(g.definition.data.__sm_s0, false);
  assert.equal(evaluateClass({}, g.target.properties.info, g.definition.data.__sm_s0), '');
  for (const value of [2, 'next', true, false, null, undefined, 0, -0, '', '0', 'false', 'true', -2.5]) {
    g.update(value);
    assert.equal(display(g), typeof value === 'boolean' ? '' : String(value ?? ''));
  }
  assert.equal(g.patches.length, 0, 'Native props already reach WXML without a renderer write');
  g.target.select(); g.runtime.flush();
  assert.equal(g.patches.length, 1);
  assert.deepEqual(g.patches[0], { __sm_s0: true }, 'WXML derives the class from the sent state');
  assert.equal(evaluateClass({}, g.target.properties.info, g.target.data.__sm_s0), 'selected');
  g.target.select(); g.target.select(); g.runtime.flush();
  assert.equal(g.patches.length, 1, 'A state that settles on its sent value is not resent');
  assert.deepEqual(g.errors, []); g.detach();
});

test('fixed native For leaves inline without changing keyed row descriptors or ambiguous components', () => {
  const options = { nativeComponents: { 'coupon-card': '/card' } };
  const compile = (imports, body) => compileModule(`${imports}
    export default () => <view>${body}</view>`, options).wxml;
  const imports = "import { For as Each } from 'solid-js';";
  const inline = compile(imports, '<Each each={rows()}>{row => <coupon-card info={row}/>}</Each>');
  assert.match(inline, /wx:for="{{c0\.items}}" wx:key="k"><coupon-card info="{{item\.v0}}"/);
  assert.match(inline, /<template name="[^"]+"><coupon-card info="{{v0}}"/);
  for (const [header, body] of [
    [imports, '<Each each={rows()} fallback={<text/>}>{row => <coupon-card info={row}/>}</Each>'],
    [imports, '<Each each={rows()}>{row => <Logical info={row}/>}</Each>'],
    [imports, '<Each each={rows()}>{row => { return <coupon-card info={row}/> }}</Each>'],
    ["import { For as Each } from './custom';", '<Each each={rows()}>{row => <coupon-card info={row}/>}</Each>'],
    [imports, '{((Each) => <Each each={rows()}>{row => <coupon-card info={row}/>}</Each>)(Custom)}'],
    [imports + ' const Each = Custom;', '<Each each={rows()}>{row => <coupon-card info={row}/>}</Each>'],
  ]) assert.doesNotMatch(compile(header, body), /wx:for="{{c0\.items}}"/);
});

test('invalid native text retains the last valid text, reports errors, and recovers under backpressure', () => {
  const g = guest('before', false);
  assert.equal(g.patches.length, 0);
  g.update({ bad: 'object' });
  assert.equal(g.errors.length, 1);
  assert.deepEqual(g.patches, [{ '__sm.n1': { bad: true, v: 'before' } }]);
  assert.equal(display(g), 'before');
  g.update('after');
  assert.equal(g.patches.length, 1, 'The recovery waits for the request in flight');
  g.callbacks[0](); g.runtime.flush();
  assert.deepEqual(g.patches[1], { '__sm.n1': null });
  assert.equal(display(g), 'after');
  g.callbacks[0](); g.runtime.flush();
  assert.equal(g.patches.length, 2, 'Duplicate callback must not release a newer frame');
  g.callbacks[1](); g.runtime.flush();
  g.update('latest'); assert.equal(g.patches.length, 2);
  g.detach(); g.update({ invalid: true }); assert.equal(g.errors.length, 1);
});

test('native arrays display their joined text through one override and return to the scalar path', () => {
  const g = guest('start');
  g.update([1, 'two', [3]]);
  assert.deepEqual(plain(g.target.data.__sm.n1), { v: '1two3' });
  assert.equal(display(g), '1two3');
  g.update([4]);
  assert.equal(display(g), '4');
  g.update({ invalid: true });
  assert.equal(g.errors.length, 1, 'An invalid value is reported exactly once');
  assert.equal(display(g), '4', 'The last valid text stays visible');
  g.update('scalar');
  assert.equal(g.target.data.__sm.n1, null);
  assert.equal(display(g), 'scalar');
  const count = g.patches.length;
  g.update('no echo'); assert.equal(g.patches.length, count);
  g.detach(); assert.equal(g.errors.length, 1);
});

test('native blank values and nested blanks never serialize null text', () => {
  const g = guest(null);
  assert.equal(display(g), '');
  g.update({ invalid: true });
  assert.equal(display(g), '');
  g.update([true, null, [false, undefined, 0]]);
  assert.deepEqual(plain(g.target.data.__sm.n1), { v: '0' });
  g.update([null, [false]]);
  assert.deepEqual(plain(g.target.data.__sm.n1), { v: '' });
  g.update(false); assert.equal(display(g), '');
  g.update({ invalid: true }); assert.equal(display(g), '');
  g.update('back'); assert.equal(display(g), 'back');
  assert.equal(g.errors.length, 2); g.detach();
});

test('nonfinite and non-JSON native values keep the prior text', () => {
  const g = guest(7);
  g.update(NaN);
  assert.equal(g.errors.length, 1);
  assert.deepEqual(plain(g.target.data.__sm.n1), { bad: true, v: 7 });
  assert.equal(display(g), '7');
  for (const value of [Infinity, -Infinity, [1, { invalid: true }]]) {
    g.update(value);
    assert.equal(display(g), '7');
  }
  // Native properties are JSON; a function can only be a host fault.
  g.update(() => 'accessor');
  assert.equal(display(g), '7');
  assert.equal(g.errors.length, 5);
  g.update(8);
  assert.equal(g.target.data.__sm.n1, null);
  assert.equal(display(g), '8');
  g.detach();
});

test('dense complete row updates coalesce while sparse updates, failures and backpressure retain latest values', async () => {
  const entry = path.join(directory, 'dense.tsx');
  await writeFile(entry, `import { For } from 'solid-js';
import { createStore } from '@solid-mini/solid-mini';
export default function Page() {
  const [state, set] = createStore({ rows: [{ value: 1 }, { value: 2 }] });
  Object.assign(globalThis.__test, {
    all: () => set(s => { s.rows.forEach(row => row.value++); }),
    one: () => set(s => { s.rows[1].value++; }),
    reverse: () => set(s => { s.rows.reverse(); })
  });
  return <view><For each={state.rows}>{row => <input value={row}/>}</For></view>;
}`);
  const output = await buildPage({ entry, outdir: path.join(directory, 'dense'),
    development: process.execArgv.includes('--conditions=development') });
  const g = tsxGuest(output, { automatic: false }); g.flush();
  g.call('all'); g.flush(); assert.equal(g.patches.length, 1);
  g.callbacks[0](); g.flush();
  const [key] = Object.keys(g.patches[1]); assert.match(key, /\.items$/);
  assert.deepEqual(g.patches[1][key].map(row => row.v0.value), [2, 3]);
  g.call('one'); g.flush(); g.callbacks[0](); assert.equal(g.patches.length, 2);
  g.callbacks[1](); g.flush();
  assert.match(Object.keys(g.patches[2])[0], /\.items\[1\]\.v0$/);
  g.callbacks[2](); g.flush();
  g.failNext(); g.call('all'); g.flush(); assert.equal(g.errors.length, 1);
  g.call('reverse'); g.flush();
  assert.deepEqual(g.patches.at(-1)[key].map(row => row.v0.value), [5, 3]);
  g.unload(); const count = g.patches.length;
  g.callbacks.at(-1)(); assert.equal(g.patches.length, count);
});


test('a multi-field For with onTap compiles to delegated columns and keeps row clicks', async () => {
  const entry = path.join(directory, 'events.tsx');
  await writeFile(entry, `import { For } from 'solid-js';
import { createStore } from '@solid-mini/solid-mini';
export default function Page() {
  const [state, set] = createStore({ rows: [{ id: 'a', value: 1 }, { id: 'b', value: 2 }] });
  Object.assign(globalThis.__test, { taps: [], press: [],
    append: () => set(s => { s.rows.push({ id: 'c', value: 3 }); }),
    reverse: () => set(s => { s.rows.reverse(); }),
    one: () => set(s => { s.rows[0].value++; }),
    remove: () => set(s => { s.rows.shift(); }),
    clear: () => set(s => { s.rows.splice(0, s.rows.length); })
  });
  return <view><For each={state.rows}>{row => <button id={row.id} value={row.value}
    onTap={() => globalThis.__test.taps.push(row.id)}
    onLongPress={() => globalThis.__test.press.push(row.id)}/>}</For></view>;
}`);
  const output = await buildPage({ entry, outdir: path.join(directory, 'events'),
    development: process.execArgv.includes('--conditions=development') });
  const wxml = await readFile(output.wxml, 'utf8');
  assert.match(wxml, /wx:for="\{\{v0\}\}" wx:for-item="item" wx:for-index="index" wx:key="\*this"/);
  assert.match(wxml, /data-sm-idx="\{\{index\}\}"/);
  assert.match(wxml, /bindtap="__sm_event"/);
  const button = wxml.match(/<button\b[^>]*>/)?.[0];
  assert(button, 'Missing columnar row button');
  assert.equal((button.match(/data-sm-idx="\{\{index\}\}"/g) ?? []).length, 1,
    'A single row element emits data-sm-idx once even with several events');
  assert.doesNotMatch(wxml, /<template name="sm_list">/);
  assert.doesNotMatch(wxml, /item\.e\d/);
  const g = tsxGuest(output); g.flush();
  const root = () => g.host.data.__sm;
  assert.deepEqual(root().v0, ['a', 'b']);
  assert.deepEqual(root().v1, [1, 2]);
  assert.equal(JSON.stringify([root().v0, root().v1]).includes('e0'), false);
  const handlerKey = type => `sm${type[0].toUpperCase()}${type.slice(1)}`;
  const retained = g.host.__sm_event;
  const fire = (index, type = 'tap') => {
    retained.call(g.host, { type,
      currentTarget: { dataset: { [handlerKey(type)]: type === 'tap' ? root().e0 : root().e1, smIdx: index } }, detail: {} });
    g.flush();
  };
  fire(1); assert.deepEqual(plain(g.state.taps), ['b']);
  fire(0, 'longpress'); assert.deepEqual(plain(g.state.press), ['a']);
  g.call('reverse'); g.flush();
  assert.deepEqual(root().v0, ['b', 'a']);
  fire(0); fire(1); assert.deepEqual(plain(g.state.taps), ['b', 'b', 'a']);
  g.call('append'); g.flush();
  assert.deepEqual(root().v0, ['b', 'a', 'c']);
  fire(2); assert.deepEqual(plain(g.state.taps).at(-1), 'c');
  g.call('one'); g.flush();
  assert.equal(root().v1[0], 3);
  assert.deepEqual(Object.keys(g.patches.at(-1)), ['__sm.v1[0]']);
  g.call('remove'); g.flush();
  assert.deepEqual(root().v0, ['a', 'c']);
  const before = g.state.taps.length;
  fire(2); assert.equal(g.state.taps.length, before, 'out-of-range row index is ignored');
  fire(0); assert.equal(g.state.taps.at(-1), 'a');
  g.call('clear'); g.flush();
  assert.deepEqual(root().v0, []);
  fire(0); assert.equal(g.state.taps.length, before + 1);
  g.unload(); fire(0); assert.equal(g.state.taps.length, before + 1);
  assert.deepEqual(g.errors, []);
});

test('clearing a static native list replaces the row array once and can grow again', async () => {
  const entry = path.join(directory, 'clear.tsx');
  await writeFile(entry, `import { For } from 'solid-js';
import { createStore } from '@solid-mini/solid-mini';
export default function Page() {
  const [state, set] = createStore({ rows: [{ id: 'a', value: 1 }, { id: 'b', value: 2 }] });
  Object.assign(globalThis.__test, { taps: [],
    clear: () => set(s => { s.rows.splice(0, s.rows.length); }),
    grow: () => set(s => { s.rows.push({ id: 'c', value: 3 }); }),
  });
  return <view><For each={state.rows}>{row => <button id={row.id} value={row.value}
    onTap={() => globalThis.__test.taps.push(row.id)}/>}</For></view>;
}`);
  const output = await buildPage({ entry, outdir: path.join(directory, 'clear'),
    development: process.execArgv.includes('--conditions=development') });
  const g = tsxGuest(output); g.flush();
  const columns = () => [g.host.data.__sm.v0, g.host.data.__sm.v1];
  assert.deepEqual(columns(), [['a', 'b'], [1, 2]]);
  const before = g.patches.length;
  g.call('clear'); g.flush();
  assert.equal(g.patches.length, before + 1);
  assert.deepEqual(columns(), [[], []]);
  g.call('grow'); g.flush();
  assert.deepEqual(columns(), [['c'], [3]]);
  assert.match(JSON.stringify(g.host.data.__sm.v0), /"c"/);
  assert.deepEqual(g.errors, []);
  g.unload();
});

test('a multi-field row compiles to parallel columns and patches one cell', async () => {
  const entry = path.join(directory, 'columns.tsx');
  await writeFile(entry, `import { For, createStore } from 'solid-js';
export default function Page() {
  const [rows, setRows] = createStore([{ id: 1, amount: 0 }, { id: 2, amount: 4 }]);
  Object.assign(globalThis.__test, { one: () => setRows(draft => { draft[1].amount = 9; }) });
  return <view><For each={rows}>{row => <text class="n" data-id={row.id}>{row.amount}</text>}</For></view>;
}`);
  const output = await buildPage({ entry, outdir: path.join(directory, 'columns'),
    development: process.execArgv.includes('--conditions=development') });
  const wxml = await readFile(output.wxml, 'utf8');
  assert.match(wxml, /wx:for="\{\{v0\}\}" wx:for-item="item" wx:for-index="index" wx:key="\*this"/);
  assert.match(wxml, /data-id="\{\{v0\[index\]\}\}"/);
  assert.match(wxml, /\{\{v1\[index\]\}\}/);
  const g = tsxGuest(output); g.flush();
  assert.deepEqual(g.host.data.__sm.v0, [1, 2]);
  assert.deepEqual(g.host.data.__sm.v1, [0, 4]);
  g.call('one'); g.flush();
  assert.equal(g.patches.at(-1)['__sm.v1[1]'], 9);
  assert.equal(g.patches.at(-1)['__sm.v0[1]'], undefined);
  g.unload();
  assert.deepEqual(g.errors, []);
});

test('a plain text column compiles to one wx:for and patches changed indexes', async () => {
  const entry = path.join(directory, 'column.tsx');
  await writeFile(entry, `import { For, createStore } from 'solid-js';
export default function Page() {
  const [rows, setRows] = createStore([{ id: 1, amount: 0 }, { id: 2, amount: 4 }]);
  Object.assign(globalThis.__test, {
    one: () => setRows(draft => { draft[1].amount = 9; }),
    all: () => setRows(draft => { for (const row of draft) row.amount++; }),
    grow: () => setRows(draft => { draft.push({ id: 3, amount: 1 }); }),
  });
  return <view>
    <For each={rows}>{row => <text class="n">{row.amount}</text>}</For>
    <For each={rows} fallback={<text>none</text>}>{row => <text>{row.amount}</text>}</For>
  </view>;
}`);
  const output = await buildPage({ entry, outdir: path.join(directory, 'column'),
    development: process.execArgv.includes('--conditions=development') });
  const wxml = await readFile(output.wxml, 'utf8');
  assert.match(wxml, /<text wx:for="\{\{v0\}\}" wx:for-item="item" class="n">\{\{item\}\}<\/text>/);
  assert.equal([...wxml.matchAll(/wx:for-item="item"/g)].length, 1);
  assert.match(wxml, /<text>none<\/text>/);
  const g = tsxGuest(output); g.flush();
  assert.deepEqual(g.host.data.__sm.v0, [0, 4]);
  const start = g.patches.length;
  g.call('one'); g.flush();
  assert.equal(g.patches.length, start + 1);
  assert.equal(g.patches.at(-1)['__sm.v0[1]'], 9);
  g.call('all'); g.flush();
  assert.deepEqual(g.patches.at(-1)['__sm.v0'], [1, 10]);
  g.call('grow'); g.flush();
  assert.deepEqual(g.patches.at(-1)['__sm.v0'], [1, 10, 1]);
  g.unload();
  assert.deepEqual(g.errors, []);
});

test('projectColumns keeps an in-flight column intact and preserves width for an empty list', () => {
  const project = row => [row.id, row.amount];
  const rows = [{ id: 1, amount: true }, { id: 2, amount: false }];
  const first = projectColumns([], null, rows, project, 2, 2);
  assert.deepEqual(first.columns[1], ['', '']);
  const held = first.columns[0];
  const before = held.slice();
  const next = projectColumns(first.columns, [0], [{ id: 9, amount: null }, rows[1]], project, 2, 2);
  assert.deepEqual(held, before);
  assert.notEqual(next.columns[0], held);
  assert.deepEqual(next.columns, [[9, 2], ['', '']]);
  assert.deepEqual(projectColumns(next.columns, null, [], project, 2, 2).columns, [[], []]);
  const tuples = [[1, 'a'], [2, 'b']];
  const indexed = projectIndexed(tuples, [0], [{ id: 1, name: 'z' }, { id: 2, name: 'b' }], row => [row.id, row.name]);
  assert.deepEqual(tuples[0], [1, 'a']);
  assert.notEqual(indexed.rows, tuples);
  assert.deepEqual(indexed.rows[0], [1, 'z']);
  assert.equal(indexed.rows[1], tuples[1]);
});

test('a multi-field column list clears to [], then appends and patches one cell', async () => {
  const file = path.join(directory, 'column-clear.tsx');
  await writeFile(file, `import { For } from 'solid-js';
import { createList } from '@solid-mini/solid-mini';
export default function Page() {
  const rows = createList([{ id: 1, amount: 1 }, { id: 2, amount: 4 }], { key: 'id' });
  Object.assign(globalThis.__test, {
    clear: () => rows.replace([]),
    add: () => rows.append({ id: 3, amount: 8 }),
    one: () => rows.update(3, { amount: 9 }),
  });
  return <view><For each={rows.rows()}>{row => <text data-id={row.id}>{row.amount}</text>}</For></view>;
}
`);
  const output = await buildPage({ entry: file, outdir: path.join(directory, 'column-clear'),
    development: process.execArgv.includes('--conditions=development') });
  const g = tsxGuest(output); g.flush();
  assert.deepEqual(g.host.data.__sm.v0, [1, 2]);
  g.call('clear'); g.flush();
  assert.deepEqual(g.host.data.__sm.v0, []);
  assert.deepEqual(g.host.data.__sm.v1, []);
  g.call('add'); g.flush();
  assert.deepEqual(g.host.data.__sm.v0, [3]);
  assert.deepEqual(g.host.data.__sm.v1, [8]);
  g.call('one'); g.flush();
  assert.equal(g.patches.at(-1)['__sm.v1[0]'], 9);
  assert.equal(g.patches.at(-1)['__sm.v0[0]'], undefined);
  assert.deepEqual(g.errors, []);
  g.unload();
});

test('column text blanks booleans and column attributes carry plain objects', async () => {
  const file = path.join(directory, 'column-types.tsx');
  await writeFile(file, `import { For } from 'solid-js';
export default function Page() {
  const rows = [
    { id: 1, on: true, info: { tag: 'a' } },
    { id: 2, on: false, info: ['b'] },
    { id: 3, on: null, info: { tag: 'c' } },
  ];
  return <view><For each={rows}>{row => <view data-info={row.info}><text>{row.on}</text></view>}</For></view>;
}
`);
  const output = await buildPage({ entry: file, outdir: path.join(directory, 'column-types'),
    development: process.execArgv.includes('--conditions=development') });
  const g = tsxGuest(output); g.flush();
  assert.deepEqual(g.host.data.__sm.v0, [{ tag: 'a' }, ['b'], { tag: 'c' }]);
  assert.deepEqual(g.host.data.__sm.v1, ['', '', '']);
  assert.equal(JSON.stringify(g.host.data.__sm).includes('"true"'), false);
  assert.deepEqual(g.errors, []);
  g.unload();
});

test('a column list without a unique id keys rows by index', async () => {
  const file = path.join(directory, 'column-index.tsx');
  await writeFile(file, `import { For } from 'solid-js';
export default function Page() {
  const rows = [{ name: 'a', rank: 1 }, { name: 'a', rank: 2 }];
  return <view><For each={rows}>{row => <text data-rank={row.rank}>{row.name}</text>}</For></view>;
}
`);
  const output = await buildPage({ entry: file, outdir: path.join(directory, 'column-index'),
    development: process.execArgv.includes('--conditions=development') });
  const wxml = await readFile(output.wxml, 'utf8');
  assert.match(wxml, /wx:key="index"/);
  assert.doesNotMatch(wxml, /wx:key="\*this"/);
});

test('column For and VirtualFor accept pure row expressions and blank boolean text', async () => {
  const entry = path.join(directory, 'expressions.tsx');
  await writeFile(entry, `import { For } from 'solid-js';
import { createList, VirtualFor } from '@solid-mini/solid-mini';
const money = (value: number) => 'M' + value;
export default function Page() {
  const rows = createList([
    { id: 1, done: false, active: true, amount: 5 },
    { id: 2, done: true, active: false, amount: 7 },
  ], { key: 'id' });
  Object.assign(globalThis.__test, { rows });
  return <view>
    <For each={rows.rows()}>{row => <view data-id={row.id} class={row.done ? 'done' : ''}>
      <text>{\`¥\${row.amount}\`}</text>
      <text class="m">{money(row.amount)}</text>
      <text class="flag">{!row.active}</text>
    </view>}</For>
    <VirtualFor each={rows.rows()} itemHeight={20} height={40}>{row =>
      <text class={row.done ? 'done' : ''}>{\`¥\${row.amount}\`}</text>}</VirtualFor>
  </view>;
}`);
  const output = await buildPage({ entry, outdir: path.join(directory, 'expressions'),
    development: process.execArgv.includes('--conditions=development') });
  const wxml = await readFile(output.wxml, 'utf8');
  assert.match(wxml, /wx:for="\{\{v0\}\}" wx:for-item="item" wx:for-index="index" wx:key="\*this"/);
  assert.match(wxml, /wx:key="0"/);
  const g = tsxGuest(output); g.flush();
  const root = g.host.data.__sm;
  assert.deepEqual(root.v0, [1, 2]);
  assert.deepEqual(root.v1, ['', 'done']);
  assert.deepEqual(root.v2, ['¥5', '¥7']);
  assert.deepEqual(root.v3, ['M5', 'M7']);
  assert.deepEqual(root.v4, ['', '']);
  assert.deepEqual(root.v5[1], ['done', 'done', '¥7']);
  assert.equal(JSON.stringify(root.v4).includes('true'), false);
  g.call('rows.update', 1, { amount: 9 }); g.flush();
  assert.deepEqual(Object.keys(g.patches.at(-1)).sort(), ['__sm.v2[0]', '__sm.v3[0]', '__sm.v5[0]']);
  assert.equal(root.v2[0], '¥9');
  assert.equal(root.v3[0], 'M9');
  assert.equal(root.v5[0][2], '¥9');
  g.call('rows.update', 2, { done: false, active: true }); g.flush();
  assert.deepEqual(Object.keys(g.patches.at(-1)).sort(), ['__sm.v1[1]', '__sm.v5[1]']);
  assert.equal(root.v1[1], '');
  assert.deepEqual(root.v4, ['', '']);
  assert.deepEqual(g.errors, []);
  g.unload();
});

test('column object cells reuse unchanged snapshots when another cell changes', async () => {
  const entry = path.join(directory, 'object-cell.tsx');
  await writeFile(entry, `import { For } from 'solid-js';
import { createList } from '@solid-mini/solid-mini';
export default function Page() {
  const rows = createList([
    { id: 1, info: { tag: 'a' }, amount: 1 },
    { id: 2, info: { tag: 'b' }, amount: 2 },
  ], { key: 'id' });
  Object.assign(globalThis.__test, { rows });
  return <view><For each={rows.rows()}>{row =>
    <view data-info={row.info}><text>{row.amount}</text></view>}</For></view>;
}`);
  const output = await buildPage({ entry, outdir: path.join(directory, 'object-cell'),
    development: process.execArgv.includes('--conditions=development') });
  const g = tsxGuest(output); g.flush();
  assert.deepEqual(g.host.data.__sm.v1, [1, 2]);
  g.call('rows.update', 1, { amount: 5 }); g.flush();
  assert.deepEqual(Object.keys(g.patches.at(-1)), ['__sm.v1[0]']);
  assert.equal(g.host.data.__sm.v1[0], 5);
  g.call('rows.update', 1, { info: { tag: 'z' } }); g.flush();
  assert.deepEqual(Object.keys(g.patches.at(-1)), ['__sm.v0[0]']);
  assert.deepEqual(g.host.data.__sm.v0[0], { tag: 'z' });
  assert.deepEqual(g.errors, []);
  g.unload();
});

test('a plain rows() object renders in For and VirtualFor, and two Fors share one list', async () => {
  const file = path.join(directory, 'column-share.tsx');
  await writeFile(file, `import { For } from 'solid-js';
import { createList, VirtualFor } from '@solid-mini/solid-mini';
export default function Page() {
  const rows = createList([{ id: 1, amount: 1 }, { id: 2, amount: 4 }], { key: 'id' });
  const plain = { rows: () => [{ id: 7, amount: 5 }] };
  Object.assign(globalThis.__test, { one: () => rows.update(1, { amount: 9 }) });
  return <view>
    <For each={plain.rows()}>{row => <text data-id={row.id}>{row.amount}</text>}</For>
    <VirtualFor each={plain.rows()} itemHeight={20} height={40}>{row => <text>{row.amount}</text>}</VirtualFor>
    <For each={rows.rows()}>{row => <text class="a" data-id={row.id}>{row.amount}</text>}</For>
    <For each={rows.rows()}>{row => <text class="b" data-id={row.id}>{row.amount}</text>}</For>
  </view>;
}
`);
  const output = await buildPage({ entry: file, outdir: path.join(directory, 'column-share'),
    development: process.execArgv.includes('--conditions=development') });
  const source = await readFile(output.javascript, 'utf8');
  assert.equal(source.includes('peekRows'), false);
  assert.equal(source.includes('takeChanges'), false);
  const g = tsxGuest(output); g.flush();
  assert.equal(JSON.stringify(g.host.data.__sm).includes('7'), true);
  g.call('one'); g.flush();
  const patch = g.patches.at(-1);
  const cells = Object.entries(patch).filter(([, value]) => value === 9);
  assert.equal(cells.length, 2);
  assert.deepEqual(g.errors, []);
  g.unload();
});

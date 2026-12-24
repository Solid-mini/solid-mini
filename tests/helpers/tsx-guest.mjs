import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const clone = value => JSON.parse(JSON.stringify(value));

export function tsxGuest(output, { automatic = true } = {}) {
  let page, fail = false;
  const state = { mounts: [], cleanups: [], shows: [], writes: {} }, errors = [];
  const context = vm.createContext({ __test: state, Page: value => { page = value; },
    console: { log() {}, warn() {}, error: (...args) => errors.push(args) } });
  const cache = new Map();
  function load(filename) {
    filename = path.resolve(filename);
    if (cache.has(filename)) return cache.get(filename).exports;
    const module = { exports: {} }; cache.set(filename, module);
    const execute = vm.runInContext(`(function(require,module,exports){\n${readFileSync(filename, 'utf8')}\n})`, context);
    execute(specifier => {
      assert(specifier.startsWith('.'), `Unexpected dependency ${specifier}`);
      return load(path.resolve(path.dirname(filename), specifier));
    }, module, module.exports);
    return module.exports;
  }
  load(output.javascript);
  const runtime = load(output.runtime), patches = [], callbacks = [];
  const host = { data: {}, setData(patch, done) {
    if (fail) { fail = false; throw new Error('native failed'); }
    const keys = Object.keys(patch);
    for (const parent of keys) for (const child of keys) {
      assert(!(child.startsWith(parent + '.') || child.startsWith(parent + '[')), 'Overlapping native paths');
    }
    patches.push(clone(patch));
    for (const [key, value] of Object.entries(clone(patch))) {
      const segments = key.replace(/\[(\d+)\]/g, '.$1').split('.');
      let target = host.data;
      for (const segment of segments.slice(0, -1)) target = target[segment] ??= {};
      target[segments.at(-1)] = value;
    }
    callbacks.push(done);
    if (automatic) done();
  } };
  page.onLoad.call(host, {});
  const wxml = readFileSync(output.wxml, 'utf8');
  const templates = new Map([...wxml.matchAll(/<template name="([^"]+)">([\s\S]*?)<\/template>/g)]
    .map(([, name, body]) => [name, body]));
  function expand(data) {
    assert(data, 'Missing template data');
    if (data.t === 'sm_recursive') {
      assert(templates.has('sm_recursive'), 'Missing template sm_recursive');
      return expand(data.node);
    }
    if (data.t === 'sm_list') { assert(templates.has('sm_list'), 'Missing template sm_list'); return data.items.map(item => expand(item.node)).join(''); }
    assert(templates.has(data.t), `Missing template ${data.t}`);
    let body = templates.get(data.t)
      .replace(/<template is="\{\{(\w+)\.t\}\}" data="\{\{\.\.\.\1\}\}"\/>/g,
        (_, key) => expand(data[key]));
    const render = (text, row, index) => {
      let out = text;
      if (row !== undefined) {
        out = out.replace(/\{\{item(?:\[(\d+)\]|\.([\w$]+))?\}\}/g, (_, at, prop) => {
          const value = at !== undefined ? (Array.isArray(row) ? row[Number(at)] : undefined)
            : prop !== undefined ? row?.[prop] : row;
          return value == null ? '' : String(value);
        });
      }
      if (index !== undefined) out = out.replace(/\{\{index\}\}/g, String(index));
      out = out.replace(/\{\{(\w+)\[index\]\}\}/g, (_, key) => {
        const value = Array.isArray(data[key]) ? data[key][index] : undefined;
        return value == null ? '' : String(value);
      });
      return out;
    };
    body = body.replace(/<block wx:for="\{\{([\w.]+)\}\}"([^>]*)>([\s\S]*?)<\/block>/g, (match, key, _attrs, inner) => {
      const list = key.split('.').reduce((value, part) => value?.[part], data);
      if (!Array.isArray(list)) return match;
      return list.map((row, index) => render(inner, row, index)).join('');
    });
    return body.replace(/\{\{(\w+)\}\}/g, (_, key) => data[key] ?? '');
  }
  const render = () => expand(host.data.__sm);
  const text = id => render().match(new RegExp(`<text[^>]*id="${id}"[^>]*>([^<]*)<\\/text>`))?.[1];
  const event = (id, type = 'tap', detail = {}) => {
    const tag = render().match(new RegExp(`<[^>]+id="${id}"[^>]*>`))?.[0];
    const handler = tag?.match(new RegExp(`data-sm-${type}="([^"]+)"`))?.[1];
    assert(handler, `Missing ${type} handler for ${id}`);
    return { type, currentTarget: { dataset: { [`sm${type[0].toUpperCase()}${type.slice(1)}`]: handler } }, detail };
  };
  const flush = () => runtime.flush();
  const dispatch = value => { host.__sm_event(value); flush(); };
  const call = (method, ...args) => vm.runInContext(
    `globalThis.__test.${method}(...JSON.parse(${JSON.stringify(JSON.stringify(args))}))`, context);
  return { state, errors, host, patches, callbacks, render, text, event, dispatch, flush,
    template: name => templates.get(name),
    call,
    tap: id => dispatch(event(id)), input: (id, value) => dispatch(event(id, 'input', { value })),
    failNext: () => { fail = true; }, unload: () => page.onUnload.call(host),
    show: () => page.onShow.call(host) };
}

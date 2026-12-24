import { Worker } from 'node:worker_threads';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const constructors = { String, Number, Boolean, Array, Object };
const constructorList = [String, Number, Boolean, Array, Object];
const unsafeNames = new Set(['__proto__', 'prototype', 'constructor']);
const CONFIG_WORKER_TIMEOUT_MS = 30_000;
export const PAGE_SWITCH_KEYS = ['listenPageScroll', 'canShareToOthers', 'canShareToTimeline'];
export const PLUGIN_HOOK_KEYS = ['buildStart', 'transformWxml', 'transformJs', 'transformStyle'];

const loadedConfigMeta = new Map();
let configReloadSeq = 0;

export function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Walk every plain object and array in a config value, rejecting prototype-polluting keys.
 * Other values (constructors, ports, paths) are left to their own validators. */
export function assertSafeConfigKeys(value, label, seen = new Set()) {
  if (seen.has(value)) return;
  if (Array.isArray(value)) {
    seen.add(value);
    for (let i = 0; i < value.length; i++) assertSafeConfigKeys(value[i], `${label}[${i}]`, seen);
    return;
  }
  if (!isPlainObject(value)) return;
  seen.add(value);
  for (const [key, item] of Object.entries(value)) {
    if (unsafeNames.has(key)) throw new TypeError(`Unsafe config key in ${label}: ${key}`);
    assertSafeConfigKeys(item, `${label}.${key}`, seen);
  }
}

function assertPlainJson(value, label, seen = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError(`${label} must contain only finite JSON numbers`);
    return;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new TypeError(`${label} cannot contain circular references`);
    seen.add(value);
    for (let i = 0; i < value.length; i++) assertPlainJson(value[i], `${label}[${i}]`, seen);
    seen.delete(value);
    return;
  }
  if (isPlainObject(value)) {
    if (seen.has(value)) throw new TypeError(`${label} cannot contain circular references`);
    seen.add(value);
    for (const [key, item] of Object.entries(value)) {
      if (unsafeNames.has(key)) throw new TypeError(`Unsafe config key in ${label}: ${key}`);
      if (item !== undefined) assertPlainJson(item, `${label}.${key}`, seen);
    }
    seen.delete(value);
    return;
  }
  throw new TypeError(`${label} must contain only plain JSON values`);
}

export function validateDefine(define, label = 'config.define') {
  if (define === undefined) return {};
  if (!isPlainObject(define)) throw new TypeError(`${label} must be a plain object`);
  assertSafeConfigKeys(define, label);
  const out = {};
  for (const [key, value] of Object.entries(define)) {
    if (!key) throw new TypeError(`${label} keys must be non-empty strings`);
    if (typeof value !== 'string') throw new TypeError(`${label}[${JSON.stringify(key)}] must be a string`);
    out[key] = value;
  }
  return out;
}

export function validateAssets(assets, label = 'config.assets') {
  if (assets === undefined) return [];
  if (!Array.isArray(assets)) throw new TypeError(`${label} must be an array`);
  return assets.map((item, i) => {
    if (typeof item === 'string') {
      if (!item.trim()) throw new TypeError(`${label}[${i}] must be a non-empty string`);
      return { from: item, to: item };
    }
    if (isPlainObject(item)) {
      assertSafeConfigKeys(item, `${label}[${i}]`);
      if (typeof item.from !== 'string' || !item.from.trim()) {
        throw new TypeError(`${label}[${i}].from must be a non-empty string`);
      }
      if (item.to !== undefined && (typeof item.to !== 'string' || !item.to.trim())) {
        throw new TypeError(`${label}[${i}].to must be a non-empty string`);
      }
      return { from: item.from, to: item.to ?? item.from };
    }
    throw new TypeError(`${label}[${i}] must be a string or { from, to? } object`);
  });
}

export function validatePlugins(plugins, label = 'config.plugins') {
  if (plugins === undefined) return [];
  if (!Array.isArray(plugins)) throw new TypeError(`${label} must be an array`);
  return plugins.map((item, i) => {
    if (!isPlainObject(item)) throw new TypeError(`${label}[${i}] must be a plain object`);
    assertSafeConfigKeys(item, `${label}[${i}]`);
    if (item.name !== undefined && typeof item.name !== 'string') {
      throw new TypeError(`${label}[${i}].name must be a string`);
    }
    for (const hook of PLUGIN_HOOK_KEYS) {
      if (item[hook] !== undefined && typeof item[hook] !== 'function') {
        throw new TypeError(`${label}[${i}].${hook} must be a function`);
      }
    }
    return item;
  });
}

function isNonEncodableValue(value, seen = new Set()) {
  if (value === null || ['undefined', 'string', 'boolean', 'number'].includes(typeof value)) return false;
  if (constructorList.includes(value)) return false;
  if (typeof value === 'function') return true;
  if (typeof value !== 'object') return true;
  if (seen.has(value)) return false;
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.some(item => isNonEncodableValue(item, seen));
    if (isPlainObject(value)) return Object.values(value).some(item => isNonEncodableValue(item, seen));
    return true;
  } finally {
    seen.delete(value);
  }
}

export function hasPluginFunctions(config) {
  if (!isPlainObject(config) || !Array.isArray(config.plugins)) return false;
  return config.plugins.some(plugin => isPlainObject(plugin) && isNonEncodableValue(plugin));
}

export function validatePageSwitches(entry, label = 'page') {
  if (!isPlainObject(entry)) return;
  for (const key of PAGE_SWITCH_KEYS) {
    if (entry[key] !== undefined && typeof entry[key] !== 'boolean') {
      throw new TypeError(`${label}.${key} must be a boolean`);
    }
  }
  if (isPlainObject(entry.config)) {
    for (const key of PAGE_SWITCH_KEYS) {
      if (entry.config[key] !== undefined && typeof entry.config[key] !== 'boolean') {
        throw new TypeError(`${label}.config.${key} must be a boolean`);
      }
    }
  }
}

export function extractPageSwitches(entry = {}, config = {}) {
  const flags = {};
  const jsonConfig = isPlainObject(config) ? { ...config } : {};
  for (const key of PAGE_SWITCH_KEYS) {
    const value = entry[key] !== undefined ? entry[key] : jsonConfig[key];
    delete jsonConfig[key];
    if (value === true) flags[key] = true;
  }
  return { flags, jsonConfig };
}

export function validateComponentNativeOptions(entry, label = 'component') {
  if (!isPlainObject(entry)) return;
  if (entry.behaviors !== undefined) {
    if (!Array.isArray(entry.behaviors) || entry.behaviors.some(item => typeof item !== 'string')) {
      throw new TypeError(`${label}.behaviors must be an array of strings`);
    }
  }
  if (entry.externalClasses !== undefined) {
    if (!Array.isArray(entry.externalClasses) || entry.externalClasses.some(item => typeof item !== 'string')) {
      throw new TypeError(`${label}.externalClasses must be an array of strings`);
    }
  }
  if (entry.relations !== undefined) {
    if (!isPlainObject(entry.relations)) {
      throw new TypeError(`${label}.relations must be a plain object`);
    }
    for (const [target, relation] of Object.entries(entry.relations)) {
      if (unsafeNames.has(target)) {
        throw new TypeError(`Unsafe relation key in ${label}.relations: ${target}`);
      }
      if (!isPlainObject(relation)) {
        throw new TypeError(`${label}.relations[${JSON.stringify(target)}] must be a plain object`);
      }
      assertPlainJson(relation, `${label}.relations[${JSON.stringify(target)}]`);
    }
  }
}

export function validateLoadedConfig(config, { requirePlainObject = false } = {}) {
  if (!isPlainObject(config)) {
    if (requirePlainObject) throw new TypeError('Config file must default-export a plain object');
    return;
  }
  assertSafeConfigKeys(config, 'config');
  for (const boolKey of ['minify', 'sourcemap', 'development', 'observe']) {
    if (config[boolKey] !== undefined && typeof config[boolKey] !== 'boolean') {
      throw new TypeError(`config.${boolKey} must be a boolean`);
    }
  }
  for (const strKey of ['root', 'outdir', 'appEntry', 'style']) {
    if (config[strKey] !== undefined && (typeof config[strKey] !== 'string' || !config[strKey].trim())) {
      throw new TypeError(`config.${strKey} must be a non-empty string`);
    }
  }
  for (const objKey of ['app', 'pages', 'components']) {
    if (config[objKey] !== undefined && !isPlainObject(config[objKey])) {
      throw new TypeError(`config.${objKey} must be a plain object`);
    }
  }
  validatePageSwitches(config, 'config');
  validateComponentNativeOptions(config, 'config');
  validateDefine(config.define, 'config.define');
  validateAssets(config.assets, 'config.assets');
  validatePlugins(config.plugins, 'config.plugins');
  if (isPlainObject(config.pages)) {
    for (const [route, entry] of Object.entries(config.pages)) {
      validatePageSwitches(entry, `pages[${JSON.stringify(route)}]`);
    }
  }
  if (isPlainObject(config.components)) {
    for (const [route, entry] of Object.entries(config.components)) {
      validateComponentNativeOptions(entry, `components[${JSON.stringify(route)}]`);
    }
  }
}

function assertNoCircularInPlugin(value, seen = new Set()) {
  if (value === null || typeof value !== 'object') return;
  if (seen.has(value)) throw new TypeError('Config cannot contain circular references');
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      for (const item of value) assertNoCircularInPlugin(item, seen);
    } else if (isPlainObject(value)) {
      for (const item of Object.values(value)) assertNoCircularInPlugin(item, seen);
    }
  } finally {
    seen.delete(value);
  }
}

/** Validate that every non-plugin field contains only plain values, finite numbers,
 * non-circular structures, and native property constructors. */
export function validateConfigStructure(value, seen = new Set(), isRoot = true) {
  if (constructorList.includes(value)) return;
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new TypeError('Config cannot contain circular references');
    seen.add(value);
    try {
      for (const item of value) validateConfigStructure(item, seen, false);
    } finally {
      seen.delete(value);
    }
    return;
  }
  if (isPlainObject(value)) {
    if (seen.has(value)) throw new TypeError('Config cannot contain circular references');
    seen.add(value);
    try {
      for (const [key, item] of Object.entries(value)) {
        if (isRoot && key === 'plugins' && item !== undefined) {
          assertNoCircularInPlugin(item, seen);
          continue;
        }
        validateConfigStructure(item, seen, false);
      }
    } finally {
      seen.delete(value);
    }
    return;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('Config must contain only finite JSON numbers');
    return;
  }
  if (value === null || ['undefined', 'string', 'boolean'].includes(typeof value)) return;
  throw new TypeError('Config accepts plain values and native property constructors');
}

function decode([kind, value]) {
  if (kind === 'constructor') return constructors[value];
  if (kind === 'array') return value.map(decode);
  if (kind === 'object') return Object.fromEntries(value.map(([key, item]) => [key, decode(item)]));
  return value;
}

function normalizeLoadedConfig(filename, config) {
  const configDir = path.dirname(filename);
  const root = config.root !== undefined ? path.resolve(configDir, config.root) : configDir;
  return { ...config, root };
}

async function loadConfigInMain(filename, timeoutMs) {
  const url = `${pathToFileURL(filename).href}?solid_mini_cfg=${Date.now()}-${++configReloadSeq}`;
  let timer;
  try {
    const loadPromise = (async () => {
      const mod = await import(url);
      const config = mod.default;
      validateLoadedConfig(config, { requirePlainObject: true });
      validateConfigStructure(config);
      loadedConfigMeta.set(filename, { hasFunctions: hasPluginFunctions(config) });
      return normalizeLoadedConfig(filename, config);
    })();
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      loadPromise.catch(() => {});
      return await Promise.race([
        loadPromise,
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`Config loader timed out after ${timeoutMs}ms: ${filename}`));
          }, timeoutMs);
        }),
      ]);
    }
    return await loadPromise;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** A fresh module graph also reloads config helpers; configs with function plugins load cleanly in-process. */
export async function loadConfig(filename, { timeoutMs = CONFIG_WORKER_TIMEOUT_MS } = {}) {
  filename = path.resolve(filename);
  const meta = loadedConfigMeta.get(filename);
  if (!meta) {
    return await loadConfigInMain(filename, timeoutMs);
  }
  if (meta.hasFunctions) {
    return await loadConfigInMain(filename, timeoutMs);
  }
  const worker = new Worker(new URL('./config-worker.mjs', import.meta.url), { workerData: filename });
  let timer;
  try {
    const result = await new Promise((resolve, reject) => {
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => {
          reject(new Error(`Config loader timed out after ${timeoutMs}ms: ${filename}`));
        }, timeoutMs);
      }
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.once('exit', code => reject(new Error(`Config loader exited without a result (${code})`)));
    });
    if (result && result.reloadInMain) {
      return await loadConfigInMain(filename, timeoutMs);
    }
    const decoded = decode(result.encoded);
    validateLoadedConfig(decoded, { requirePlainObject: true });
    loadedConfigMeta.set(filename, { hasFunctions: false });
    return normalizeLoadedConfig(filename, decoded);
  } finally {
    if (timer) clearTimeout(timer);
    await worker.terminate();
  }
}

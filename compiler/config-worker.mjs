import { parentPort, workerData } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';
import { hasPluginFunctions, validateConfigStructure, validateLoadedConfig } from './config.mjs';

const constructors = [String, Number, Boolean, Array, Object];
function encode(value, seen = new Set()) {
  if (constructors.includes(value)) return ['constructor', value.name];
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new TypeError('Config cannot contain circular references');
    seen.add(value);
    try { return ['array', value.map(item => encode(item, seen))]; }
    finally { seen.delete(value); }
  }
  if (value && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) {
    if (seen.has(value)) throw new TypeError('Config cannot contain circular references');
    seen.add(value);
    try { return ['object', Object.entries(value).map(([key, item]) => [key, encode(item, seen)])]; }
    finally { seen.delete(value); }
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('Config must contain only finite JSON numbers');
    return ['value', value];
  }
  if (value === null || ['undefined', 'string', 'boolean'].includes(typeof value)) return ['value', value];
  throw new TypeError('Config accepts plain values and native property constructors');
}
const mod = await import(pathToFileURL(workerData).href);
const config = mod.default;
validateLoadedConfig(config, { requirePlainObject: true });
validateConfigStructure(config);
if (hasPluginFunctions(config)) {
  parentPort.postMessage({ reloadInMain: true });
} else {
  parentPort.postMessage({ encoded: encode(config) });
}

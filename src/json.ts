export const unsafeNames = new Set(['__proto__', 'prototype', 'constructor']);
export const isPathKey = (key: string): boolean => /^[A-Za-z_$][\w$]*$/.test(key) && !unsafeNames.has(key);

export function checkKey(key: string): void {
  if (!isPathKey(key)) throw new TypeError(`Invalid binding name: ${key}`);
}

const NEED_DEEP = Symbol('solid-mini.deep');

function storeScalar(item: unknown): unknown {
  if (item === undefined || item === null) return null;
  if (typeof item === 'string' || typeof item === 'boolean') return item;
  if (typeof item === 'number') {
    if (!Number.isFinite(item)) throw new TypeError('Data bindings must contain JSON values');
    return item === 0 ? 0 : item;
  }
  if (typeof item === 'object') return NEED_DEEP;
  throw new TypeError('Data bindings must contain JSON values');
}

function reuseScalar(stored: unknown, prev: unknown): unknown {
  return Object.is(stored, prev) && (stored === null || typeof stored !== 'object') ? prev : stored;
}

/** Flat scalar rows and arrays: one pass, no cycle set, arrays pre-sized. Nested values return NEED_DEEP. */
function snapshotFlat(value: object, prev?: unknown): unknown {
  if (Array.isArray(value)) {
    const prior = Array.isArray(prev) && prev.length === value.length ? prev : undefined;
    const result = new Array(value.length);
    let same = !!prior;
    for (let i = 0; i < value.length; i++) {
      const stored = storeScalar(value[i]);
      if (stored === NEED_DEEP) return NEED_DEEP;
      result[i] = prior ? reuseScalar(stored, prior[i]) : stored;
      if (same && !Object.is(result[i], prior![i])) same = false;
    }
    return same ? prior : result;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new TypeError('Data bindings accept only plain objects and arrays');
  }
  const prior = prev && typeof prev === 'object' && !Array.isArray(prev) ? prev as Record<string, unknown> : undefined;
  const keys = Object.keys(value);
  const result: Record<string, unknown> = {};
  let same = !!prior && Object.keys(prior).length === keys.length;
  for (const key of keys) {
    if (unsafeNames.has(key)) throw new TypeError(`Unsafe data key: ${key}`);
    const stored = storeScalar((value as Record<string, unknown>)[key]);
    if (stored === NEED_DEEP) return NEED_DEEP;
    const hasPrior = !!prior && Object.prototype.hasOwnProperty.call(prior, key);
    if (same && !hasPrior) same = false;
    const kept = hasPrior ? reuseScalar(stored, prior![key]) : stored;
    result[key] = kept;
    if (same && !Object.is(kept, prior![key])) same = false;
  }
  return same ? prior : result;
}

/**
 * Copy in the tracked compute phase. Never retain a mutable input as sent data.
 * `prev` is an earlier snapshot: unchanged subtrees come back as the same reference
 * so a later diff can stop at that node. Cycles, non-JSON values and unsafe keys still throw.
 */
export function snapshot(value: unknown, seen?: Set<object>, prev?: unknown): unknown {
  if (value === undefined || value === null) return prev === null ? prev : null;
  if (typeof value === 'string' || typeof value === 'boolean') return prev === value ? prev : value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('Data bindings must contain JSON values');
    const norm = value === 0 ? 0 : value;
    return Object.is(prev, norm) ? prev : norm;
  }
  if (typeof value !== 'object') throw new TypeError('Data bindings must contain JSON values');
  if (!seen) {
    const flat = snapshotFlat(value, prev);
    if (flat !== NEED_DEEP) return flat;
    seen = new Set();
  }
  if (seen.has(value)) throw new TypeError('Circular data binding');
  const proto = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && proto !== Object.prototype && proto !== null) {
    throw new TypeError('Data bindings accept only plain objects and arrays');
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const prior = Array.isArray(prev) && prev.length === value.length ? prev : undefined;
      const result = new Array(value.length);
      let same = !!prior;
      for (let i = 0; i < value.length; i++) {
        result[i] = snapshot(value[i], seen, prior ? prior[i] : undefined);
        if (same && !Object.is(result[i], prior![i])) same = false;
      }
      return same ? prior : result;
    }
    const prior = prev && typeof prev === 'object' && !Array.isArray(prev) ? prev as Record<string, unknown> : undefined;
    const keys = Object.keys(value as Record<string, unknown>);
    const result: Record<string, unknown> = {};
    let same = !!prior && Object.keys(prior).length === keys.length;
    for (const key of keys) {
      if (unsafeNames.has(key)) throw new TypeError(`Unsafe data key: ${key}`);
      const hasPrior = !!prior && Object.prototype.hasOwnProperty.call(prior, key);
      if (same && !hasPrior) same = false;
      result[key] = snapshot((value as Record<string, unknown>)[key], seen, hasPrior ? prior![key] : undefined);
      if (same && !Object.is(result[key], prior![key])) same = false;
    }
    return same ? prior : result;
  } finally {
    seen.delete(value);
  }
}


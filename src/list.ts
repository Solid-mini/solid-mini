import {
  createEffect, createSignal, getObserver, getOwner, isDisposed, onCleanup, onSettled, runWithOwner, untrack,
  type Accessor,
} from '@solidjs/signals';
import { snapshot, unsafeNames } from './json.js';

export type ListKey = string | number;
type ReadonlyRow<T> = T extends object ? { readonly [P in keyof T]: ReadonlyRow<T[P]> } : T;
export interface ListOptions<T, K extends keyof T & string> {
  key: K;
}
export interface ListState<T extends object, K extends keyof T & string> {
  rows: Accessor<readonly ReadonlyRow<T>[]>;
  /** Functional patches compose even before Solid flushes. Keys cannot change. */
  update(key: T[K] & ListKey, patch: Partial<Omit<T, K>> | ((row: ReadonlyRow<T>) => Partial<Omit<T, K>>)): boolean;
  /** One pass over every row. A returned patch is applied; `undefined` skips that row. */
  updateAll(patch: (row: ReadonlyRow<T>, index: number) => Partial<Omit<T, K>> | void): void;
  /** Current rows without subscribing. Sees pending mirror writes, not the committed view. */
  peekRows(): readonly ReadonlyRow<T>[];
  /** Committed rows. Tracks structural changes and hides writes until Solid flushes them. */
  committedRows(): readonly ReadonlyRow<T>[];
  /**
   * A cursor private to this caller. `null` means the whole list changed since the
   * cursor was created or last saw a structural edit; otherwise the indexes written
   * since this caller's previous read. Other cursors keep their own updates.
   */
  subscribeChanges(): () => number[] | null;
  /**
   * Same contract as `subscribeChanges`, keyed by the current owner so existing
   * callers do not share one destructive buffer.
   */
  takeChanges(): number[] | null;
  /** Alias of `updateAll`: one loop, one dirty tick, no per-row lookup. */
  batchUpdate(patch: (row: ReadonlyRow<T>, index: number) => Partial<Omit<T, K>> | void): void;
  replace(rows: readonly T[]): void;
  append(...rows: T[]): void;
  remove(key: T[K] & ListKey): boolean;
}
type Row = Record<string, unknown>;
type FieldSlot = { read: Accessor<unknown>; write: (value: unknown) => void };
interface RowChange { full: boolean; delta: Row; mirror: Row; committed: Row; signals?: Map<string, FieldSlot> }
const rawRows = new WeakMap<object, Row>();
const listStates = new WeakSet<object>();
const signalsByRow = new WeakMap<object, Map<string, FieldSlot>>();
const scalarOf = (value: unknown): boolean => value === null || value === undefined
  || typeof value === 'string' || typeof value === 'boolean'
  || (typeof value === 'number' && Number.isFinite(value));

function isolate(row: Row): Row {
  const copy: Row = {};
  for (const key of Object.keys(row)) {
    const value = row[key];
    copy[key] = scalarOf(value) ? value ?? null : snapshot(value);
  }
  return copy;
}
/** One readonly proxy per live object, so `row.meta === row.meta` keeps holding inside updates. */
const rowViews = new WeakMap<object, object>();
/** The update callback never receives the live mirror. Deep writes throw in every build and cannot land. */
function rowView<T extends object>(mirror: T): ReadonlyRow<T> {
  const cached = rowViews.get(mirror);
  if (cached) return cached as ReadonlyRow<T>;
  const view = new Proxy(mirror, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if (value !== null && typeof value === 'object') return rowView(value as object);
      return value;
    },
    set() { throw new TypeError('List row is readonly in update; return a patch'); },
    defineProperty() { throw new TypeError('List row is readonly in update; return a patch'); },
    deleteProperty() { throw new TypeError('List row is readonly in update; return a patch'); },
    setPrototypeOf() { throw new TypeError('List row is readonly in update; return a patch'); },
    preventExtensions() { throw new TypeError('List row is readonly in update; return a patch'); },
  }) as unknown as ReadonlyRow<T>;
  rowViews.set(mirror, view as unknown as object);
  return view;
}
function trackRow(committed: Row): { proxy: Row; signals: Map<string, FieldSlot> } {
  const signals = new Map<string, FieldSlot>();
  const proxy = new Proxy(committed, {
    get(target, key) {
      if (typeof key === 'string' && getObserver()) {
        let slot = signals.get(key);
        if (!slot) {
          const [read, write] = runWithOwner(null, () => createSignal(target[key]));
          slot = { read, write };
          signals.set(key, slot);
        }
        slot.read();
      }
      return target[key as keyof Row];
    },
    set() { return true; },
    deleteProperty() { return false; },
    defineProperty() { return false; },
    setPrototypeOf() { return false; },
    preventExtensions() { return false; },
  }) as Row;
  rawRows.set(proxy, committed);
  signalsByRow.set(committed, signals);
  return { proxy, signals };
}
function sameJson(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!sameJson(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const keysA = Object.keys(a as Row);
  const keysB = Object.keys(b as Row);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, k) || !sameJson((a as Row)[k], (b as Row)[k])) return false;
  }
  return true;
}
function publishChange(change: RowChange) {
  const { full, delta, mirror, committed } = change;
  const signals = signalsByRow.get(committed);
  if (full) {
    for (const key of Object.keys(committed)) if (!Object.prototype.hasOwnProperty.call(mirror, key)) {
      delete committed[key];
      signals?.get(key)?.write(undefined);
    }
    for (const key of Object.keys(mirror)) {
      if (sameJson(committed[key], mirror[key])) continue;
      const next = scalarOf(mirror[key]) ? mirror[key] : snapshot(mirror[key]);
      committed[key] = next;
      signals?.get(key)?.write(next);
    }
    return;
  }
  for (const key of Object.keys(delta)) {
    if (sameJson(committed[key], delta[key])) continue;
    const next = scalarOf(delta[key]) ? delta[key] : snapshot(delta[key]);
    committed[key] = next;
    signals?.get(key)?.write(next);
  }
}

function rowKey(row: object, key: string): ListKey {
  if (!row || typeof row !== 'object' || Array.isArray(row)) throw new TypeError('List rows must be objects');
  const proto = Object.getPrototypeOf(row);
  if (proto !== Object.prototype && proto !== null) throw new TypeError('List rows must be plain objects');
  const value = (rawRows.get(row) ?? (row as Row))[key];
  if (typeof value !== 'string' && !(typeof value === 'number' && Number.isFinite(value))) {
    throw new TypeError(`List key ${key} must be a string or finite number`);
  }
  return value as ListKey;
}

/** Own each row and its key lookup. Business code never manages setters or indices. */
export function createList<T extends object, K extends keyof T & string>(
  initial: readonly T[], options: ListOptions<T, K>,
): ListState<T, K> {
  if (!options || typeof options.key !== 'string' || !options.key || unsafeNames.has(options.key)) throw new TypeError('Invalid list key');
  type Slot = RowChange & { queued: boolean; applying: boolean };
  type RecordState = { key: ListKey; index: number; mirror: Row; committed: Row; slot?: Slot; proxy?: T };
  let records: RecordState[] = [];
  let byKey = new Map<ListKey, RecordState>();
  const byCommitted = new WeakMap<object, RecordState>();
  const keyField = options.key;
  let queue: RecordState[] = [];
  let queueSpare: RecordState[] = [];
  const arm = { current: false };
  const owned = !!getOwner();
  const [tick, setTick] = createSignal(0);
  const scratchKeys: string[] = [];
  const scratchVals: unknown[] = [];
  let scratchDepth = 0;
  function armDrain() {
    if (arm.current) return;
    arm.current = true;
    if (owned) setTick(n => n + 1);
    else runWithOwner(null, () => onSettled(drainQueue));
  }
  function slotOf(record: RecordState): Slot {
    return record.slot ??= {
      full: false, delta: {}, mirror: record.mirror, committed: record.committed, queued: false, applying: false,
    };
  }
  function enqueue(record: RecordState, full: boolean) {
    const slot = slotOf(record);
    if (slot.applying) {
      if (!slot.queued) {
        slot.delta = {};
        slot.full = full;
      } else if (full) slot.full = true;
    } else if (!slot.queued) {
      if (slot.delta !== slot.mirror) for (const name in slot.delta) delete slot.delta[name];
      else slot.delta = {};
      slot.full = full;
    } else if (full) slot.full = true;
    if (!slot.queued) { slot.queued = true; queue.push(record); }
    armDrain();
  }
  function drainQueue() {
    const batch = queue;
    queue = queueSpare;
    queueSpare = batch;
    arm.current = false;
    let i = 0;
    try {
      for (; i < batch.length; i++) {
        const record = batch[i]!;
        const slot = record.slot!;
        if (byKey.get(record.key) !== record) {
          slot.queued = false;
          continue;
        }
        const change: RowChange = { full: slot.full, delta: slot.delta, mirror: slot.mirror, committed: slot.committed };
        slot.queued = false;
        slot.applying = true;
        try { publishChange(change); }
        finally { slot.applying = false; }
      }
    } finally {
      let requeued = false;
      for (let j = i + 1; j < batch.length; j++) {
        const record = batch[j]!;
        const slot = record.slot!;
        if (byKey.get(record.key) === record) {
          slot.queued = true;
          queue.push(record);
          requeued = true;
        } else {
          slot.queued = false;
        }
      }
      if (i < batch.length) batch[i]!.slot!.queued = false;
      batch.length = 0;
      if (requeued) armDrain();
    }
  }
  if (owned) createEffect(tick, {
    effect() { drainQueue(); },
    error(error) { throw error; },
  });
  function checked(values: readonly T[], occupied?: { has(key: ListKey): boolean }) {
    if (!Array.isArray(values)) throw new TypeError('List source must be an array');
    const batch = new Set<ListKey>();
    return Array.from(values, value => {
      const row = snapshot(value) as T;
      const key = rowKey(row, keyField);
      if (batch.has(key) || occupied?.has(key)) throw new TypeError(`Duplicate list key: ${String(key)}`);
      batch.add(key);
      return { key, row };
    });
  }
  function make(key: ListKey, value: T): RecordState {
    const mirror = value as unknown as Row;
    const committed = isolate(mirror);
    const record: RecordState = { key, index: 0, mirror, committed };
    byCommitted.set(committed, record);
    return record;
  }
  function ensureProxy(record: RecordState): T {
    if (!record.proxy) {
      const tracked = trackRow(record.committed);
      record.proxy = tracked.proxy as T;
    }
    return record.proxy;
  }
  function syncMirror(mirror: Row, row: Row) {
    for (const name of Object.keys(mirror)) if (!Object.prototype.hasOwnProperty.call(row, name)) delete mirror[name];
    for (const name of Object.keys(row)) mirror[name] = row[name];
  }
  let committedView: readonly T[] = [];
  let mirrorView: readonly T[] = [];
  let proxyView: readonly T[] | undefined;
  function project() {
    for (let i = 0; i < records.length; i++) records[i]!.index = i;
    committedView = Object.freeze(records.map(record => record.committed as unknown as T));
    mirrorView = Object.freeze(records.map(record => record.mirror as unknown as T));
    // A new array identity is the structural signal. Reusing the proxy would
    // make createMemo(() => list.rows()) and <For each={list.rows()}> skip the edit.
    proxyView = undefined;
  }
  const [version, setVersion] = createSignal(0);
  const [revision, setRevision] = createSignal(0);
  type CursorOwner = NonNullable<ReturnType<typeof getOwner>>;
  interface ChangeCursor { structural: boolean; closed: boolean; indexes: Set<number>; owner: CursorOwner | null }
  const subscribers = new Set<ChangeCursor>();
  const cursors = new WeakMap<object, ChangeCursor>();
  let bareCursor: ChangeCursor | undefined;
  let batchingRevision = false;
  let revisionDirty = false;
  function openCursor(owner: CursorOwner | null = null): ChangeCursor {
    const cursor: ChangeCursor = { structural: true, closed: false, indexes: new Set(), owner };
    subscribers.add(cursor);
    return cursor;
  }
  function closeCursor(cursor: ChangeCursor) {
    cursor.closed = true;
    subscribers.delete(cursor);
    cursor.indexes.clear();
  }
  function readCursor(cursor: ChangeCursor): number[] | null {
    if (cursor.closed) return null;
    revision();
    if (cursor.structural) {
      cursor.structural = false;
      cursor.indexes.clear();
      return null;
    }
    const dirty = [...cursor.indexes];
    cursor.indexes.clear();
    return dirty;
  }
  function bumpRevision() {
    if (!subscribers.size) return;
    if (batchingRevision) { revisionDirty = true; return; }
    setRevision(n => n + 1);
  }
  function publish() {
    project();
    if (subscribers.size) {
      for (const cursor of subscribers) {
        if (cursor.owner && isDisposed(cursor.owner)) {
          cursors.delete(cursor.owner);
          closeCursor(cursor);
          continue;
        }
        cursor.structural = true;
        cursor.indexes.clear();
      }
      bumpRevision();
    }
    setVersion(n => n + 1);
  }
  function noteIndex(index: number) {
    if (!subscribers.size) return;
    for (const cursor of subscribers) {
      if (cursor.owner && isDisposed(cursor.owner)) {
        cursors.delete(cursor.owner);
        closeCursor(cursor);
        continue;
      }
      if (!cursor.structural) cursor.indexes.add(index);
    }
    bumpRevision();
  }
  function readPatch(value: object, keys: string[], vals: unknown[]) {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      const copied = snapshot(value) as Row;
      for (const name of Object.keys(copied)) { keys.push(name); vals.push(copied[name]); }
      return;
    }
    for (const name of Object.keys(value)) {
      if (unsafeNames.has(name)) throw new TypeError(`Unsafe data key: ${name}`);
      const item = (value as Row)[name];
      let stored: unknown;
      if (item === undefined || item === null) stored = null;
      else if (typeof item === 'string' || typeof item === 'boolean') stored = item;
      else if (typeof item === 'number') {
        if (!Number.isFinite(item)) throw new TypeError('Data bindings must contain JSON values');
        stored = item;
      } else if (typeof item === 'object') stored = snapshot(item);
      else throw new TypeError('Data bindings must contain JSON values');
      keys.push(name);
      vals.push(stored);
    }
  }
  function writePatch(record: RecordState, value: object) {
    // A nested update keeps its own arrays and never touches the outer scratch.
    const shared = scratchDepth === 0;
    const keys = shared ? scratchKeys : [];
    const vals = shared ? scratchVals : [];
    scratchDepth++;
    try {
      readPatch(value, keys, vals);
      for (let i = 0; i < keys.length; i++) {
        if (keys[i] === keyField && vals[i] !== record.key) throw new TypeError('List update cannot change its key; use replace');
      }
      const slot = slotOf(record);
      if (slot.applying) {
        if (!slot.queued) {
          slot.delta = {};
          slot.full = false;
          slot.queued = true;
          queue.push(record);
        }
      } else if (!slot.queued) {
        for (const name in slot.delta) delete slot.delta[name];
        slot.full = false;
        slot.queued = true;
        queue.push(record);
      }
      for (let i = 0; i < keys.length; i++) {
        const name = keys[i]!, stored = vals[i];
        record.mirror[name] = stored;
        slot.delta[name] = stored;
      }
      armDrain();
      noteIndex(record.index);
    } finally {
      if (shared) {
        scratchKeys.length = 0;
        scratchVals.length = 0;
      }
      scratchDepth--;
    }
  }
  function replace(values: readonly T[]) {
    // Validate everything before changing membership.
    const incoming = checked(values);
    const next = incoming.map(({ key, row }) => byKey.get(key) ?? make(key, row));
    incoming.forEach(({ row }, i) => {
      if (!byKey.has(next[i].key)) return;
      const record = next[i];
      syncMirror(record.mirror, row as unknown as Row);
      enqueue(record, true);
    });
    records = next;
    byKey = new Map(next.map(record => [record.key, record]));
    publish();
  }
  records = checked(initial).map(({ key, row }) => make(key, row));
  byKey = new Map(records.map(record => [record.key, record]));
  project();
  function rowIndex(rows: readonly RecordState[], key: unknown): number | undefined {
    if (typeof key !== 'string') return;
    const index = Number(key);
    if (Number.isInteger(index) && index >= 0 && index < rows.length && String(index) === key) return index;
  }
  function rows() {
    version();
    // A new proxy per structural edit. It keeps the records array from this
    // edit, so a caller who stored the previous view does not see later appends.
    if (!proxyView) {
      const snap = records;
      proxyView = new Proxy([] as T[], {
        get(target, key, receiver) {
          if (key === 'length') return snap.length;
          const index = rowIndex(snap, key);
          if (index !== undefined) return ensureProxy(snap[index]!);
          return Reflect.get(target, key, receiver);
        },
        has(_target, key) {
          if (key === 'length') return true;
          return rowIndex(snap, key) !== undefined;
        },
        ownKeys() {
          const keys = ['length'];
          for (let i = 0; i < snap.length; i++) keys.push(String(i));
          return keys;
        },
        getOwnPropertyDescriptor(_target, key) {
          if (key === 'length') {
            return { value: snap.length, writable: true, enumerable: false, configurable: false };
          }
          const index = rowIndex(snap, key);
          if (index === undefined) return;
          return { value: ensureProxy(snap[index]!), writable: false, enumerable: true, configurable: true };
        },
        set() { return false; },
        defineProperty() { return false; },
        deleteProperty() { return false; },
      }) as unknown as readonly T[];
    }
    return proxyView;
  }
  function publishQueued() {
    if (!arm.current && !queue.length) return;
    drainQueue();
  }
  function committedRows() {
    version();
    // Memos run before the commit effect. A tracked read publishes queued writes
    // first; an untracked read before flush still sees the previous commit.
    if (getObserver()) runWithOwner(null, () => untrack(publishQueued));
    return committedView;
  }
  function subscribeChanges() {
    const cursor = openCursor(getOwner());
    const owner = cursor.owner;
    const stop = () => closeCursor(cursor);
    // A component root does not re-run, so this cleanup is disposal only.
    if (owner) runWithOwner(owner, () => onCleanup(stop));
    const read = () => readCursor(cursor);
    (read as (() => number[] | null) & { dispose?: () => void }).dispose = stop;
    return read;
  }
  function takeChanges() {
    const owner = getOwner();
    if (!owner) {
      bareCursor ??= openCursor(null);
      return readCursor(bareCursor);
    }
    // The caller's computation re-runs its cleanups. Keep the cursor on the owner
    // instead of registering one that would reset every read.
    let cursor = cursors.get(owner);
    if (!cursor) {
      cursor = openCursor(owner);
      cursors.set(owner, cursor);
    }
    return readCursor(cursor);
  }
  function updateAll(patch: (row: ReadonlyRow<T>, index: number) => Partial<Omit<T, K>> | void) {
    const outer = batchingRevision;
    batchingRevision = true;
    try {
      for (let i = 0; i < records.length; i++) {
        const record = records[i]!;
        const value = patch(rowView(record.mirror) as ReadonlyRow<T>, i);
        if (value == null) continue;
        if (typeof value !== 'object' || Array.isArray(value)) throw new TypeError('List update must return an object patch');
        writePatch(record, value);
      }
    } finally {
      batchingRevision = outer;
      if (!outer && revisionDirty) {
        revisionDirty = false;
        if (subscribers.size) setRevision(n => n + 1);
      }
    }
  }
  const state: ListState<T, K> = {
    rows: rows as unknown as Accessor<readonly ReadonlyRow<T>[]>,
    update(key: T[K] & ListKey, patch: Partial<Omit<T, K>> | ((row: ReadonlyRow<T>) => Partial<Omit<T, K>>)) {
      const record = byKey.get(key);
      if (!record) return false;
      // A functional patch sees pending writes on the mirror. Validate before committing them.
      const value = typeof patch === 'function' ? patch(rowView(record.mirror) as ReadonlyRow<T>) : patch;
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('List update must return an object patch');
      writePatch(record, value);
      return true;
    },
    updateAll,
    batchUpdate: updateAll,
    peekRows: () => mirrorView as readonly ReadonlyRow<T>[],
    committedRows: committedRows as unknown as ListState<T, K>['committedRows'],
    subscribeChanges,
    takeChanges,
    replace,
    append(...values: T[]) {
      const incoming = checked(values, byKey).map(({ key, row }) => make(key, row));
      if (!incoming.length) return;
      records = records.concat(incoming);
      for (const record of incoming) byKey.set(record.key, record);
      publish();
    },
    remove(key: T[K] & ListKey) {
      if (!byKey.delete(key)) return false;
      records = records.filter(record => record.key !== key);
      publish();
      return true;
    },
  };
  listStates.add(state);
  return state;
}

/** True for a list state created by `createList`; used by the TSX renderer. */
export function isListState(value: unknown): value is ListState<any, any> {
  return !!value && typeof value === 'object' && listStates.has(value as object);
}

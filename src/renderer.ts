import { createEffect, createMemo, createRoot, flatten, getOwner, OBSERVE, onCleanup, runWithOwner, untrack, type Owner } from '@solidjs/signals';

declare const __SM_OBSERVE__: boolean | undefined;
import { readsBoundary } from './solid.js';
import { observeBinding, trackDeep } from './binding.js';
import { createBridge, type Channel } from './bridge.js';
import { snapshot } from './json.js';
import { isListState } from './list.js';
export { bindVirtualWindow, visibleRange } from './window.js';
import { captureHostScope, definePage, defineComponent, onAttached, onNativeProps, useInstance, type ComponentOptions, type ComponentProps, type PageConfig, type PropertyDeclaration, type MiniEvent, type Query, type RuntimeOptions } from './runtime.js';

type Read<T = unknown> = () => T;
type Handler = (event: MiniEvent) => unknown;
type EventRead = Read<Handler | null | undefined>;
type Data = Record<string, unknown>;
type RowProjection = {
  path: Read<string>;
  positions: WeakMap<Data, { index: number }>;
  updating: number;
  refresh(): void;
};
const marker = Symbol('solid-mini.template');
const textValue = (value: unknown) => typeof value === 'boolean' || value == null ? '' : value;
function scalarText(value: unknown): unknown {
  if (value != null && !['string', 'number', 'boolean'].includes(typeof value)) {
    throw new TypeError('Native property text must be text or arrays of text');
  }
  return snapshot(value);
}
function isPrimitiveArray(value: unknown[], seen = new Set<unknown[]>()): boolean {
  if (seen.has(value)) return false;
  seen.add(value);
  for (let i = 0; i < value.length; i++) {
    const item = value[i];
    if (item == null || typeof item === 'string' || typeof item === 'boolean') continue;
    if (typeof item === 'number') { if (!Number.isFinite(item)) { seen.delete(value); return false; } continue; }
    if (Array.isArray(item)) { if (!isPrimitiveArray(item, seen)) { seen.delete(value); return false; } continue; }
    seen.delete(value);
    return false;
  }
  seen.delete(value);
  return true;
}
function joinText(values: unknown[], seen = new Set<unknown[]>()): string {
  if (seen.has(values)) throw new TypeError('Circular data binding');
  seen.add(values);
  let text = '';
  for (const value of values) text += Array.isArray(value) ? joinText(value, seen) : textValue(scalarText(value));
  seen.delete(values);
  return text;
}
// Validated binding snapshots are replaced, never mutated: a frame may share
// them. Renderer-owned records keep changing and are copied per frame.
const leaves = new WeakSet<object>();
function detach(value: unknown): unknown {
  if (value === undefined) return null;
  if (value === null || typeof value !== 'object' || leaves.has(value) || validatedTuples.has(value)) return value;
  if (Array.isArray(value)) {
    const result = new Array(value.length);
    for (let i = 0; i < value.length; i++) result[i] = detach(value[i]);
    return result;
  }
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(value)) result[key] = detach((value as Record<string, unknown>)[key]);
  return result;
}
/** Whether `snapshot(value)` would equal the already sent `sent`, without copying. */
function unchanged(value: unknown, sent: unknown): boolean {
  if (value === undefined || value === null) return sent === null;
  if (typeof value !== 'object') return value === sent;
  if (sent === null || typeof sent !== 'object') return false;
  if (Array.isArray(value)) {
    if (!Array.isArray(sent) || value.length !== sent.length) return false;
    for (let i = 0; i < value.length; i++) if (!unchanged(value[i], sent[i])) return false;
    return true;
  }
  const proto = Object.getPrototypeOf(value);
  if (Array.isArray(sent) || proto !== Object.prototype && proto !== null) return false;
  const keys = Object.keys(value);
  if (keys.length !== Object.keys(sent).length) return false;
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(sent, key)
      || !unchanged((value as Data)[key], (sent as Data)[key])) return false;
  }
  return true;
}
/** Snapshot the rows of a keyed native list, reusing the sent snapshot of every row whose content is unchanged. */
function keyedRowsOf(value: unknown, rowKey: string, sent?: Map<unknown, unknown>): { rows: unknown[]; byKey: Map<unknown, unknown> } {
  const rows: unknown[] = [], byKey = new Map<unknown, unknown>();
  if (value == null || value === false) return { rows, byKey };
  if (!Array.isArray(value)) throw new TypeError('A keyed native list needs an array');
  for (let i = 0; i < value.length; i++) {
    const row = value[i] as Data | null;
    const key = row !== null && typeof row === 'object' ? row[rowKey] : undefined;
    if (typeof key !== 'string' && !(typeof key === 'number' && Number.isFinite(key))) {
      throw new TypeError(`A keyed native row needs an object with a text or number "${rowKey}"`);
    }
    if (byKey.has(key)) throw new TypeError(`Duplicate native row key: ${key}`);
    let copy = sent?.get(key);
    if (copy === undefined || !unchanged(row, copy)) leaves.add(copy = snapshot(row) as object);
    rows.push(copy);
    byKey.set(key, copy);
  }
  return { rows, byKey };
}
/** A text column is already one array of display values. Keep a number or string array as-is. */
function sameTuple(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] === b[i]) continue;
    if (a[i] === 0 && b[i] === 0) continue;
    return false;
  }
  return true;
}
const validatedTuples = new WeakSet<object>();
type TextMask = number | readonly number[];
function isTextColumn(textMask: TextMask, column: number): boolean {
  if (typeof textMask === 'number') {
    if (textMask === 0) return false;
    if (column >= 31) throw new TypeError('A numeric textMask covers at most 31 columns; pass a word array');
    return (textMask & (1 << column)) !== 0;
  }
  const word = textMask[column >>> 5] ?? 0;
  return (word & (1 << (column & 31))) !== 0;
}
function columnCell(value: unknown, column: number, textMask: TextMask, prev?: unknown): unknown {
  if (isTextColumn(textMask, column) && (typeof value === 'boolean' || value == null)) return '';
  if (value == null) return null;
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('Data bindings must contain JSON values');
    return value;
  }
  if (typeof value === 'object') return snapshot(value, undefined, prev);
  throw new TypeError('Data bindings must contain JSON values');
}
/** `previous` is the row sent last time, so unchanged object cells keep their snapshot identity. */
function acceptTuple(row: unknown, previous?: unknown): unknown[] {
  if (!Array.isArray(row)) throw new TypeError('A tuple row needs an array');
  if (validatedTuples.has(row)) return row;
  let copy: unknown[] | undefined;
  for (let j = 0; j < row.length; j++) {
    const item = row[j];
    if (item === undefined) { (copy ??= row.slice())[j] = null; continue; }
    if (item === null || typeof item === 'string' || typeof item === 'boolean') continue;
    if (typeof item === 'number' && Number.isFinite(item)) continue;
    if (typeof item === 'object') {
      const prev = Array.isArray(previous) ? previous[j] : undefined;
      const snapped = snapshot(item, undefined, prev);
      if (snapped !== item || copy) (copy ??= row.slice())[j] = snapped;
      continue;
    }
    throw new TypeError('Data bindings must contain JSON values');
  }
  const result = copy ?? row.slice();
  validatedTuples.add(result);
  return result;
}
/** Parallel scalar columns. `dirty === null` rebuilds; a short list writes only those rows. */
export function projectColumns(previous: readonly unknown[][], dirty: number[] | null, rows: readonly unknown[],
  project: (row: unknown, index: number) => readonly unknown[], width = 0, textMask: TextMask = 0): { columns: unknown[][]; dirty: number[] | null; edits: number[]; rows: readonly unknown[] } {
  const source = Array.isArray(rows) ? rows : [];
  if (!Array.isArray(rows) || rows.length === 0) {
    return { columns: Array.from({ length: width }, () => []), dirty: null, edits: [], rows: source };
  }
  let sampleCells: readonly unknown[] | undefined;
  const span = width || (sampleCells = project(rows[0], 0)).length;
  if (Array.isArray(dirty) && previous.length === span && (previous[0]?.length ?? 0) === rows.length) {
    const columns = previous.slice() as unknown[][];
    const edits: number[] = [];
    for (let n = 0; n < dirty.length; n++) {
      const index = dirty[n]!;
      if (index < 0 || index >= rows.length) continue;
      const cells = index === 0 && sampleCells ? sampleCells : project(rows[index], index);
      for (let c = 0; c < span; c++) {
        const before = columns[c]![index];
        const value = columnCell(cells[c], c, textMask, before);
        if (before === value || (before === 0 && value === 0)) continue;
        if (columns[c] === previous[c]) columns[c] = previous[c]!.slice();
        columns[c]![index] = value;
        edits.push(c, index);
      }
    }
    return { columns, dirty, edits, rows: source };
  }
  sampleCells ??= project(rows[0], 0);
  const canReuse = previous.length === span && (previous[0]?.length ?? 0) === rows.length;
  const columns = Array.from({ length: span }, () => new Array(rows.length));
  for (let c = 0; c < span; c++) {
    columns[c]![0] = columnCell(sampleCells[c], c, textMask, canReuse ? previous[c]![0] : undefined);
  }
  for (let i = 1; i < rows.length; i++) {
    const cells = project(rows[i], i);
    for (let c = 0; c < span; c++) {
      columns[c]![i] = columnCell(cells[c], c, textMask, canReuse ? previous[c]![i] : undefined);
    }
  }
  return { columns, dirty: null, edits: [], rows: source };
}
/** Reuse one row array. `dirty === null` rebuilds it; a short list copies before writing changed indexes. */
export function projectIndexed<T>(previous: readonly T[], dirty: number[] | null, rows: readonly unknown[],
  project: (row: unknown, index: number) => T): { rows: T[]; dirty: number[] | null } {
  if (!Array.isArray(rows)) return { rows: [], dirty: null };
  if (Array.isArray(dirty) && previous.length === rows.length) {
    let target = previous as T[];
    let copied = false;
    for (let n = 0; n < dirty.length; n++) {
      const index = dirty[n]!;
      if (index < 0 || index >= rows.length) continue;
      const next = project(rows[index], index);
      if (target[index] === next) continue;
      if (!copied) { target = previous.slice(); copied = true; }
      target[index] = next;
    }
    return { rows: target, dirty };
  }
  const next = new Array<T>(rows.length);
  for (let i = 0; i < rows.length; i++) next[i] = project(rows[i], i);
  return { rows: next, dirty: null };
}
/** Read committed rows when `source` is a createList; otherwise call its `rows()` array. */
export function listRows(source: unknown): readonly unknown[] {
  if (isListState(source)) {
    const read = (source as { committedRows?: () => readonly unknown[] }).committedRows;
    if (typeof read === 'function') return read.call(source);
  }
  const read = (source as { rows?: unknown }).rows;
  const value = typeof read === 'function' ? (read as () => unknown).call(source) : undefined;
  return Array.isArray(value) ? value : [];
}
/** One change cursor per call site. A function source re-subscribes when the list identity switches. */
export function listChanges(source: unknown): () => number[] | null {
  if (typeof source === 'function') {
    const readSource = source as () => unknown;
    const scopeOwner = getOwner();
    let current: unknown = Symbol();
    let currentRead: (() => number[] | null) & { dispose?: () => void } = () => null;
    const close = () => { currentRead.dispose?.(); currentRead = () => null; };
    if (scopeOwner) onCleanup(close);
    return () => {
      const next = readSource();
      if (next !== current) {
        close();
        current = next;
        currentRead = runWithOwner(null, () => listChanges(next)) as (() => number[] | null) & { dispose?: () => void };
      }
      return currentRead();
    };
  }
  if (isListState(source)) {
    const subscribe = (source as { subscribeChanges?: () => () => number[] | null }).subscribeChanges;
    if (typeof subscribe === 'function') return subscribe.call(source);
  }
  return () => null;
}
function indexedRows(value: unknown): { rows: unknown[][]; dirty: number[] | null } | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const record = value as { rows?: unknown; dirty?: unknown };
  if (!Array.isArray(record.rows) || (record.dirty !== null && !Array.isArray(record.dirty))) return;
  return { rows: record.rows as unknown[][], dirty: record.dirty as number[] | null };
}
function tupleColumn(value: unknown, previous?: readonly unknown[][]): unknown[][] {
  if (value == null || value === false) return [];
  if (!Array.isArray(value)) throw new TypeError('A tuple list needs an array');
  let copy: unknown[][] | undefined;
  for (let i = 0; i < value.length; i++) {
    const accepted = acceptTuple(value[i], previous?.[i]);
    if (accepted !== value[i] || copy) (copy ??= (value as unknown[][]).slice())[i] = accepted;
  }
  return copy ?? (value as unknown[][]).slice();
}
function scalarColumn(value: unknown): unknown[] {
  if (value == null || value === false) return [];
  if (!Array.isArray(value)) throw new TypeError('A text list needs an array');
  for (let i = 0; i < value.length; i++) {
    const item = value[i];
    if (typeof item === 'string') continue;
    if (typeof item === 'number') {
      if (!Number.isFinite(item)) throw new TypeError('Data bindings must contain JSON values');
      continue;
    }
    if (item == null || typeof item === 'boolean') return scalarColumnNormalized(value);
    throw new TypeError('Native property text must be text or arrays of text');
  }
  return value.slice();
}
function scalarColumnNormalized(value: unknown[]): unknown[] {
  const rows = new Array(value.length);
  for (let i = 0; i < value.length; i++) {
    const item = value[i];
    if (item != null && !['string', 'number', 'boolean'].includes(typeof item)) {
      throw new TypeError('Native property text must be text or arrays of text');
    }
    if (typeof item === 'number' && !Number.isFinite(item)) throw new TypeError('Data bindings must contain JSON values');
    rows[i] = textValue(item);
  }
  return rows;
}
function flattenSafe(values: unknown[], seen = new Set<unknown[]>(), out: unknown[] = []): unknown[] {
  if (seen.has(values)) throw new TypeError('Circular data binding');
  seen.add(values);
  for (let i = 0; i < values.length; i++) {
    const item = values[i];
    if (Array.isArray(item)) flattenSafe(item, seen, out);
    else out.push(item);
  }
  seen.delete(values);
  return out;
}
function flattenBoundary(value: unknown, seen = new Set<unknown>()): unknown {
  let cur = value;
  while (typeof cur === 'function') cur = (cur as () => unknown)();
  if (!Array.isArray(cur)) return cur;
  if (seen.has(cur)) throw new TypeError('Circular data binding');
  seen.add(cur);
  const out: unknown[] = [];
  for (let i = 0; i < cur.length; i++) {
    const item = flattenBoundary(cur[i], seen);
    if (Array.isArray(item)) {
      for (let j = 0; j < item.length; j++) out.push(item[j]);
    } else {
      out.push(item);
    }
  }
  seen.delete(cur);
  return out;
}
function validateChildren(value: unknown, seen = new Set<unknown[]>()): void {
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new TypeError('Circular data binding');
    seen.add(value);
    try { for (let i = 0; i < value.length; i++) validateChildren(value[i], seen); }
    finally { seen.delete(value); }
    return;
  }
  if (value && typeof value === 'object' && marker in value) return;
  if (value != null && !['string', 'number', 'boolean'].includes(typeof value)) {
    throw new TypeError('TSX children must be templates, arrays, text or accessors');
  }
  snapshot(value);
}

export interface Template {
  readonly [marker]: true;
  readonly name: string;
  readonly owner: Owner | null;
  readonly bindings: Record<string, Read>;
  readonly events: Record<string, EventRead>;
  readonly children: Record<string, Read>;
  readonly nativeText: Record<string, Read>;
  readonly nativeLists: Record<string, string>;
  /** Bindings whose value is a list of rows WXML keys by this field of each row. */
  readonly keyedRows: Record<string, string>;
  /** Bindings whose value is one column of text, rendered with wx:for. */
  readonly scalarLists: Record<string, boolean>;
  /** Bindings whose value is `[key, ...cells]` rows, rendered with `item[n]`. */
  /** `true` is a tuple list. A positive number is a column group of that width. `0` reserves a follower slot. */
  readonly tupleLists: Record<string, boolean | number>;
  /** Column-list event slots that dispatch by row index to the current row array of this binding. */
  readonly tupleEvents: Record<string, string>;
  readonly nativeAttrs: Record<string, Read>;
  readonly state: Record<string, Read>;
}
/** Compiler facts about a fixed native root: literal state defaults, and whether WXML alone draws its first frame. */
export interface NativeRoot { data?: Record<string, unknown>; eager?: boolean }

/** Compiler target: static WXML plus lazy bindings, never a virtual DOM tree. */
export function template(name: string, bindings: Record<string, Read>,
  events: Record<string, EventRead>, children: Record<string, Read>,
  nativeText: Record<string, Read> = {}, nativeLists: Record<string, string> = {},
  nativeAttrs: Record<string, Read> = {}, state: Record<string, Read> = {}, keyedRows: Record<string, string> = {},
  scalarLists: Record<string, boolean> = {}, tupleLists: Record<string, boolean | number> = {},
  tupleEvents: Record<string, string> = {}): Template | Read<Template> {
  const boundary = readsBoundary();
  if (boundary) {
    children = Object.fromEntries(Object.entries(children).map(([slot, read]) => {
      const value = createMemo(read, { lazy: true });
      return [slot, () => value];
    }));
    // Stateful list cursors must not be drained twice by the boundary memo and view binding.
    if (Object.keys(tupleLists).length) {
      bindings = Object.fromEntries(Object.entries(bindings).map(([slot, read]) => [
        slot,
        tupleLists[slot] ? createMemo(read, { lazy: true }) : read,
      ]));
    }
  }
  const node: Template = { [marker]: true, name, owner: getOwner(), bindings, events, children, nativeText, nativeLists, nativeAttrs, state, keyedRows, scalarLists, tupleLists, tupleEvents };
  if (!boundary) return node;
  // Solid's boundaries resolve accessors, but cannot see through opaque WXML
  // records. Read their lazy slots before exposing the record to the host.
  return createMemo(() => {
    for (const slot in bindings) {
      if (slot in keyedRows) keyedRowsOf(bindings[slot]!(), keyedRows[slot]!);
      else if (slot in tupleLists) {
        const kind = tupleLists[slot];
        if (kind !== 0) {
          const value = bindings[slot]!();
          if (typeof kind === 'number') {
            const columns = value && typeof value === 'object' ? (value as { columns?: unknown }).columns : undefined;
            if (!Array.isArray(columns)) throw new TypeError('A column list needs columns');
          } else {
            const packed = indexedRows(value);
            tupleColumn(packed ? packed.rows : value);
          }
        }
      }
      else if (slot in scalarLists) scalarColumn(bindings[slot]!());
      else snapshot(bindings[slot]!());
    }
    for (const read of Object.values(events)) {
      const value = read();
      if (value != null && typeof value !== 'function') throw new TypeError('TSX event handlers must be functions');
    }
    for (const read of Object.values(nativeText)) validateChildren(flattenBoundary(read()));
    for (const read of Object.values(nativeAttrs)) snapshot(read());
    for (const read of Object.values(state)) snapshot(read());
    for (const read of Object.values(children)) validateChildren(flattenBoundary(read()));
    return node;
  }, { lazy: true });
}

/** WXML attribute names are static; reject runtime keys outside the typed set. */
export function nativeProps(read: Read, keys: readonly string[]): Read<Record<string, unknown>> {
  const allowed = new Set(keys);
  return createMemo(() => {
    const value = read();
    if (value == null || value === false) return {};
    if (typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Native spread requires an object');
    for (const key of Reflect.ownKeys(value)) {
      if (Object.prototype.propertyIsEnumerable.call(value, key) && (typeof key !== 'string' || !allowed.has(key))) {
        throw new TypeError(`Native spread has an undeclared property: ${String(key)}`);
      }
    }
    return value as Record<string, unknown>;
  }, { lazy: true });
}

export interface PageOptions extends RuntimeOptions, PageConfig {}

export function mountPage(component: (props: { query: Query }) => unknown, options: PageOptions = {}): void {
  const pageConfig: PageConfig = {};
  if (options.listenPageScroll !== undefined) pageConfig.listenPageScroll = options.listenPageScroll;
  if (options.canShareToOthers !== undefined) pageConfig.canShareToOthers = options.canShareToOthers;
  if (options.canShareToTimeline !== undefined) pageConfig.canShareToTimeline = options.canShareToTimeline;
  definePage(query => render(() => component({ query }), options), pageConfig);
}

export function mountComponent<P extends Record<string, PropertyDeclaration>>(
  component: (props: ComponentProps<P>) => unknown, options: Omit<ComponentOptions<P>, 'setup'> = {}, staticRoot?: string,
  native: NativeRoot = {},
): void {
  defineComponent({ ...options, data: native.data, setup: props => render(() => component(props), options, true, staticRoot, native) });
}

function render(component: Read, options: RuntimeOptions, nativeComponent = false, staticRoot?: string, native: NativeRoot = {}) {
    const host = useInstance();
    const inScope = captureHostScope();
    const report = options.onError ?? ((error: unknown) => console.error('[solid-mini:tsx]', error));
    // A host whose WXML draws everything never needs a native request.
    let bridge: ReturnType<typeof createBridge> | undefined;
    const connected = () => bridge ??= createBridge(host, report);
    const data: Data = {};
    // Parent-linked dirty nodes. prepare walks ancestors instead of scanning path strings.
    interface DNode { path: string; parent: DNode; seg: string; index: number; dirty: boolean; children: Map<string, DNode> }
    const rootNode: DNode = { path: '', parent: undefined as unknown as DNode, seg: '', index: -1, dirty: false, children: new Map() };
    rootNode.parent = rootNode;
    const nodes = new Map<string, DNode>();
    const dirtyList: DNode[] = [];
    function link(path: string): DNode {
      let node = nodes.get(path);
      if (node) return node;
      const dot = path.lastIndexOf('.');
      const bracket = path.lastIndexOf('[');
      const cut = dot > bracket ? dot : bracket;
      const parent = cut <= 0 ? rootNode : link(path.slice(0, cut));
      const indexed = cut > 0 && path.charCodeAt(cut) === 91;
      const seg = cut <= 0 ? path : path.charCodeAt(cut) === 46 ? path.slice(cut + 1) : path.slice(cut);
      const index = indexed ? Number(path.slice(cut + 1, -1)) : -1;
      node = { path, parent, seg, index, dirty: false, children: new Map() };
      parent.children.set(seg, node);
      nodes.set(path, node);
      return node;
    }
    function readNode(node: DNode): unknown {
      if (node.parent === rootNode) return data[node.seg];
      const parentValue = readNode(node.parent);
      if (parentValue == null) return undefined;
      if (node.index >= 0) return (parentValue as unknown[])[node.index];
      return (parentValue as Data)[node.seg];
    }
    function drop(node: DNode) {
      if (node === rootNode || !nodes.has(node.path)) return;
      for (const child of [...node.children.values()]) drop(child);
      node.parent.children.delete(node.seg);
      nodes.delete(node.path);
      sentLists.delete(node.path);
      node.dirty = false;
      node.children.clear();
    }
    function prunePrefix(prefix: string) {
      const node = nodes.get(prefix);
      if (!node) return;
      for (const child of [...node.children.values()]) drop(child);
    }
    function pruneIndexes(prefix: string, count: number) {
      const node = nodes.get(prefix);
      if (!node) return;
      for (const child of [...node.children.values()]) if (child.index >= count) drop(child);
    }
    function markDirty(path: string) {
      const node = link(path);
      if (!node.dirty) { node.dirty = true; dirtyList.push(node); }
    }
    function unmark(path: string) {
      const node = nodes.get(path);
      if (node) node.dirty = false;
    }
    function hasDirty() {
      for (const node of dirtyList) if (node.dirty) return true;
      return false;
    }
    function ancestorDirty(node: DNode): boolean {
      for (let parent = node.parent; parent !== rootNode; parent = parent.parent) if (parent.dirty) return true;
      return false;
    }
    const handlers = new Map<string, Handler>();
    // The row keeps its handler id. Dispatch reads that id's current function,
    // so a second map is not consulted on the way in.
    let serial = 0;
    let active = true;
    let attached = !nativeComponent;
    // The fixed root of a native component whose first frame WXML draws from
    // properties and declared state defaults. It is sent only once it holds data.
    let eagerRoot: Data | undefined;
    // New subtrees are sent by the path that installs them; their own marks are covered.
    let building = 0;
    // Row arrays the host received by their own path. A projected row keeps its
    // wrapper while its node is replaced, so both identities describe a row.
    type SentRows = { rows: unknown[]; nodes: unknown[] };
    const sentLists = new Map<string, SentRows>();
    const rowsOf = (rows: unknown[]): SentRows => ({ rows: rows.slice(), nodes: rows.map(row => (row as Data | null)?.node) });
    const channel: Channel = {
      prepare() {
        if (!active || !hasDirty()) return;
        // Growth keeps every acknowledged row in place: send the new tail by index
        // instead of the whole list. Pending leaves of kept rows remain uncovered.
        const appended = new Map<string, SentRows>();
        for (const [path, before] of sentLists) {
          const node = nodes.get(path);
          if (!node?.dirty) continue;
          const rows = readNode(node);
          if (!Array.isArray(rows) || !before.rows.length || rows.length <= before.rows.length
            || !before.rows.every((row, index) => row === rows[index] && before.nodes[index] === (rows[index] as Data | null)?.node)) continue;
          unmark(path);
          for (let index = before.rows.length; index < rows.length; index++) markDirty(`${path}[${index}]`);
          appended.set(path, rowsOf(rows));
        }
        const denseLists = new Set<DNode>();
        for (const node of dirtyList) {
          if (!node.dirty || !/^[vc]\d+$/.test(node.seg)) continue;
          for (let parent = node.parent; parent !== rootNode; parent = parent.parent) {
            if (parent.seg === 'items') { denseLists.add(parent); break; }
          }
        }
        for (const list of denseLists) {
          if (list.dirty) continue;
          const rows = readNode(list) as Data[];
          // Coalesce only complete row replacements across the entire list.
          // Partial edits keep their leaf paths and never resend unrelated bindings.
          if (Array.isArray(rows) && rows.length > 1 && rows.every((row, index) => {
            if (!row || typeof row !== 'object') return false;
            const value = row.node as Data | undefined;
            const keys = Object.keys(value ?? row).filter(key => key !== 't' && key !== 'k');
            const host = value ? `${list.path}[${index}].node` : `${list.path}[${index}]`;
            return keys.length > 0 && keys.every(key => nodes.get(`${host}.${key}`)?.dirty === true);
          })) markDirty(list.path);
        }
        const included: DNode[] = [];
        const patch: Data = {};
        for (const node of dirtyList) {
          if (!node.dirty || ancestorDirty(node)) continue;
          included.push(node);
          const value = readNode(node);
          if (Array.isArray(value) && node.seg === 'items') appended.set(node.path, rowsOf(value));
          else if (value && typeof value === 'object') {
            const rec = value as Data;
            if (rec.t === 'sm_list' && Array.isArray(rec.items)) appended.set(`${node.path}.items`, rowsOf(rec.items as Data[]));
            else if (rec.t === 'sm_recursive' && rec.node && (rec.node as Data).t === 'sm_list' && Array.isArray((rec.node as Data).items)) {
              appended.set(`${node.path}.node.items`, rowsOf((rec.node as Data).items as Data[]));
            }
          }
          patch[node.path] = detach(value);
        }
        for (const node of dirtyList) node.dirty = false;
        dirtyList.length = 0;
        if (sentLists.size) {
          for (const path of [...sentLists.keys()]) {
            const listNode = nodes.get(path);
            if (!listNode) { sentLists.delete(path); continue; }
            for (let parent = listNode.parent; parent !== rootNode; parent = parent.parent) {
              if (Object.prototype.hasOwnProperty.call(patch, parent.path)) { sentLists.delete(path); break; }
            }
          }
        }
        for (const [path, rows] of appended) {
          const ownerPath = path.endsWith('.node.items') ? path.slice(0, -11) : path.endsWith('.items') ? path.slice(0, -6) : '';
          if (Object.prototype.hasOwnProperty.call(patch, path)
            || Object.prototype.hasOwnProperty.call(patch, `${path}[${rows.rows.length - 1}]`)
            || (ownerPath && Object.prototype.hasOwnProperty.call(patch, ownerPath))) {
            link(path);
            sentLists.set(path, rows);
          } else appended.delete(path);
        }
        if (!included.length) return;
        return {
          patch,
          acknowledge() {},
          failed() {
            if (!active) return;
            for (const path of appended.keys()) sentLists.delete(path);
            for (const node of included) {
              const list = node.seg.charCodeAt(0) === 91 && node.parent.seg === 'items' && appended.has(node.parent.path)
                ? node.parent.path : node.path;
              markDirty(list);
            }
          },
        };
      },
    };
    const submit = () => { if (attached) connected().submit(channel); };
    function changed(path: string) {
      if (!active) return;
      markDirty(path);
      submit();
    }
    const noAncestors: ReadonlySet<string> = new Set();
    function attach(factory: Read, path: Read<string>, parent: Data, key: string, staticTemplate?: string, staticList?: string,
      rowProjection?: RowProjection, ancestors = noAncestors, inline = false): () => void {
      const body = (disposeAttached: () => void) => {
        const outerPath = path;
        let boundary = false;
        path = () => outerPath() + (boundary ? '.node' : '');
        let descendants = ancestors;
        const mark = (suffix: string) => { if (!building) changed(path() + suffix); };
        const owner = getOwner();
        let disposeView = () => {};
        let updateRows: (values: unknown[]) => void = () => {};
        let current: unknown = Symbol();
        let primitive = false;
        let record: Data;
        const install = (next: Data, name?: string) => {
          // A native component resets WXML's template stack only on re-entry.
          // Logical owners remain in this renderer; the extra node is transport.
          boundary = !!name && ancestors.has(name);
          record = next;
          parent[key] = boundary ? { t: 'sm_recursive', node: record } : record;
          descendants = name ? new Set([...(boundary ? [] : ancestors), name]) : ancestors;
          if (rowProjection) rowProjection.refresh(); else if (!building) changed(outerPath());
        };
        const resolveOutput = (value: unknown, depth = 0): unknown => {
          if (typeof value !== 'function') return value;
          if (depth === 100) throw new TypeError('Cyclic TSX accessor');
          // Track each accessor separately. A nested boundary changing its
          // output must not re-run the outer expression that created it.
          return createMemo(() => inScope(() => resolveOutput((value as Read)(), depth + 1)), { lazy: true });
        };
        const output = inScope(() => untrack(() => resolveOutput(factory())));
        onCleanup(() => {
          const prefix = outerPath();
          disposeView();
          prunePrefix(prefix);
        });
        const check = (value: unknown) => {
          const isTemplate = !!value && typeof value === 'object' && marker in value;
          if (Array.isArray(value)) {
            flattenSafe(value);
          } else if (!isTemplate) {
            if (value != null && !['string', 'number', 'boolean'].includes(typeof value)) {
              throw new TypeError('TSX children must be templates, arrays, text or accessors');
            }
            snapshot(value);
          }
          return value;
        };
        const apply = (value: unknown) => {
          if (value === current) return;
          const isTemplate = !!value && typeof value === 'object' && marker in value;
          const primitiveArr = Array.isArray(value) && value.length > 0 && !staticList && !rowProjection && isPrimitiveArray(value);
          const isList = Array.isArray(value) && !primitiveArr;
          current = value;
          if (!isTemplate && !isList && primitive) {
            const nextText = primitiveArr ? joinText(value as unknown[]) : textValue(value);
            if (nextText !== record.v) {
              record.v = nextText;
              mark('.v');
            }
            return;
          }
          if (isList && !primitive && record?.t === 'sm_list') {
            updateRows(value as unknown[]);
            return;
          }
          disposeView();
          prunePrefix(outerPath());
          if (isList) {
            primitive = false;
            install({ t: 'sm_list', items: [] }, rowProjection || staticList ? undefined : 'sm_list');
            runWithOwner(owner, () => createRoot(dispose => {
              disposeView = dispose;
              // Numeric keys: the native list diff handles them faster than strings.
              type Entry = { value: unknown; k: number; index: number; holder: Data; dispose(): void };
              let entries: Entry[] = [];
              const projection: RowProjection | undefined = staticList ? undefined : rowProjection ?? {
                path,
                positions: new WeakMap(),
                updating: 0,
                refresh() {
                  if (projection!.updating) return;
                  const flat: Data[] = [];
                  const append = (rows: Data[]) => {
                    for (const row of rows) {
                      const node = row.node as Data;
                      if (!node) continue; // An initially rejected child has no valid view yet.
                      if (node.t === 'sm_list') append(node.items as Data[]);
                      else {
                        projection!.positions.get(row)!.index = flat.length;
                        flat.push(row);
                      }
                    }
                  };
                  // Keep logical groups and their owners, but never recursively
                  // invoke sm_list for adjacent groups on the native side.
                  append(entries.map(entry => entry.holder.projection as Data));
                  pruneIndexes(`${projection!.path()}.items`, flat.length);
                  record.items = flat;
                  mark('.items');
                },
              };
              onCleanup(() => { for (const entry of entries) entry.dispose(); });
              let rowDispose: (() => void) | undefined;
              let rowOwner: Owner | null = null;
              updateRows = values => {
                // Adjacent array groups have no host node. Flatten them before
                // projection so WXML never needs to re-enter sm_list for them.
                if (values.some(Array.isArray)) values = flattenSafe(values);
                if (staticList && !values.length) {
                  if (rowDispose) rowDispose();
                  else for (const entry of entries) entry.dispose();
                  rowDispose = undefined;
                  rowOwner = null;
                  entries = [];
                  record.items = [];
                  pruneIndexes(`${path()}.items`, 0);
                  if (!projection) mark('.items');
                  return;
                }
                if (projection) projection.updating++;
                try {
                  const available = new Map<unknown, Entry[]>();
                  for (const entry of entries) {
                    const queue = available.get(entry.value) ?? [];
                    queue.push(entry); available.set(entry.value, queue);
                  }
                  const planned = values.map((value, index) => ({ value, index, entry: available.get(value)?.shift() }));
                  for (const queue of available.values()) for (const entry of queue) entry.dispose();
                  const next = planned.map(({ value, index, entry }) => {
                    if (entry) { entry.index = index; return entry; }
                    const holder: Data = {};
                    const target: Entry = { value, k: ++serial, index, holder, dispose() {} };
                    building++;
                    try {
                      runWithOwner(owner, () => {
                        if (staticList && !rowOwner) createRoot(dispose => {
                          rowDispose = dispose;
                          rowOwner = getOwner();
                        }, { transparent: true });
                        const mount = () => {
                          target.dispose = attach(() => value, () => `${projection ? projection.path() : path()}.items[${target.index}]${staticList ? '' : '.node'}`,
                            holder, 'node', staticList, undefined, projection, descendants);
                        };
                        if (staticList && rowOwner) runWithOwner(rowOwner, mount);
                        else mount();
                      });
                    } finally { building--; }
                    if (staticList && holder.node) (holder.node as Data).k = target.k;
                    if (!staticList) Object.defineProperty(holder, 'projection', { value: {
                      k: target.k, get node() { return holder.node as Data; },
                    } });
                    if (projection) projection.positions.set(holder.projection as Data, target);
                    return target;
                  });
                  entries = next;
                  pruneIndexes(`${path()}.items`, entries.length);
                  if (rowProjection || staticList) record.items = entries.map(entry => staticList ? (entry.holder.node ?? { k: entry.k }) : entry.holder.projection);
                  if (!projection) mark('.items');
                } finally {
                  if (projection) { projection.updating--; projection.refresh(); }
                }
              };
              updateRows(value);
            }, { transparent: true }));
            return;
          }
          updateRows = () => {};
          primitive = !isTemplate;
          // Fixed native bodies do not need a template name in every transmitted row.
          const fixedRoot = isTemplate && nativeComponent && (value as Template).name === staticTemplate && outerPath() === '__sm';
          install(isTemplate
            ? (value as Template).name === staticTemplate
              ? fixedRoot && !native.eager ? { r: 1 } : {}
              : { t: (value as Template).name }
            : { t: 'sm_text', v: primitiveArr ? joinText(value as unknown[]) : textValue(value) },
            isTemplate && (value as Template).name !== staticTemplate ? (value as Template).name : undefined);
          eagerRoot = fixedRoot && native.eager ? record : undefined;
          if (!isTemplate) { disposeView = () => {}; return; }
          const node = value as Template;
          // A template returned straight into this root shares it: nothing can replace it.
          const shared = typeof output !== 'function' && node.owner === owner;
          const isTopRoot = inline || (shared && outerPath() === '__sm');
          const view = (dispose: () => void) => {
            disposeView = dispose;
            const templateOwner = getOwner();
            const inBoundary = readsBoundary();
            const bindingError = inBoundary ? (error: unknown) => { throw error; } : report;
            const tupleRows = new Map<string, readonly unknown[]>();
            let mounted = true;
            // Only the page/component top root ends with the whole render; nested
            // shared views inside dynamic parents must clean up on unmount.
            if (!isTopRoot) onCleanup(() => { mounted = false; });
            for (const slot in node.bindings) {
              const read = node.bindings[slot]!;
              const rowKey = node.keyedRows[slot];
              if (rowKey !== undefined) {
                // One read of the whole list. Bulk edits stay one pass; unchanged rows
                // keep the snapshot already sent.
                let rows: unknown[] | undefined;
                let byKey = new Map<unknown, unknown>();
                observeBinding(() => keyedRowsOf(trackDeep(read()), rowKey, byKey), next => {
                  if (!mounted) return;
                  let dirty = 0;
                  if (rows && next.rows.length >= rows.length) {
                    for (let i = 0; i < next.rows.length; i++) if (rows[i] !== next.rows[i]) dirty++;
                    if (!dirty) { byKey = next.byKey; return; }
                  }
                  const grown = dirty > 0 && dirty < next.rows.length;
                  if (grown) for (let i = 0; i < next.rows.length; i++) if (rows![i] !== next.rows[i]) mark(`.${slot}[${i}]`);
                  rows = next.rows;
                  byKey = next.byKey;
                  record[slot] = rows;
                  if (!grown) mark('.' + slot);
                }, bindingError, true);
                continue;
              }
              if (node.tupleLists[slot] === 0) continue;
              if (typeof node.tupleLists[slot] === 'number') {
                const width = node.tupleLists[slot] as number;
                const leader = Number(slot.slice(1));
                const nameAt = (index: number) => `v${leader + index}`;
                let previous: unknown[][] | undefined;
                const acceptCell = (value: unknown) => {
                  if (value == null || typeof value === 'string' || typeof value === 'boolean') return;
                  if (typeof value === 'number' && Number.isFinite(value)) return;
                  if (typeof value === 'object') { snapshot(value); return; }
                  throw new TypeError('Data bindings must contain JSON values');
                };
                observeBinding(() => {
                  const next = read();
                  const packed = next as { columns?: unknown; dirty?: unknown; edits?: number[]; rows?: unknown };
                  if (!packed || !Array.isArray(packed.columns) || packed.columns.length !== width
                    || (packed.dirty !== null && !Array.isArray(packed.dirty))) {
                    throw new TypeError('A column list needs columns');
                  }
                  const columns = packed.columns as unknown[][];
                  const dirty = packed.dirty as number[] | null;
                  const edits = packed.edits;
                  if (previous && edits && dirty) {
                    for (let n = 0; n < edits.length; n += 2) {
                      const column = edits[n]!, index = edits[n + 1]!;
                      acceptCell(columns[column]![index]);
                    }
                  } else if (!(previous && dirty && !dirty.length)) {
                    for (let c = 0; c < width; c++) {
                      const column = columns[c] ?? [];
                      for (let i = 0; i < column.length; i++) acceptCell(column[i]);
                    }
                  }
                  return { columns, dirty, edits, rows: Array.isArray(packed.rows) ? packed.rows as readonly unknown[] : [] };
                }, ({ columns, dirty, edits, rows }) => {
                  if (!mounted) return;
                  tupleRows.set(slot, rows);
                  if (previous && edits && dirty) {
                    if (!edits.length) return;
                    for (let n = 0; n < edits.length; n += 2) {
                      const column = edits[n]!, index = edits[n + 1]!;
                      mark(`.${nameAt(column)}[${index}]`);
                    }
                    for (let c = 0; c < width; c++) record[nameAt(c)] = columns[c];
                    previous = columns;
                    return;
                  }
                  if (previous && dirty && !dirty.length) return;
                  const length = columns[0]?.length ?? 0;
                  const indexes = dirty && previous && previous[0]?.length === length && dirty.length < length
                    ? dirty
                    : !dirty && previous && previous[0]?.length === length
                      ? Array.from({ length }, (_, index) => index) : undefined;
                  if (indexes) {
                    for (let c = 0; c < width; c++) {
                      const colDirty: number[] = [];
                      for (let n = 0; n < indexes.length; n++) {
                        const index = indexes[n]!;
                        if (index < 0 || index >= length) continue;
                        const value = columns[c]![index];
                        if (previous![c]![index] === value || (previous![c]![index] === 0 && value === 0)) continue;
                        colDirty.push(index);
                      }
                      if (colDirty.length >= length && length > 2) {
                        mark('.' + nameAt(c));
                      } else {
                        for (let k = 0; k < colDirty.length; k++) mark(`.${nameAt(c)}[${colDirty[k]}]`);
                      }
                    }
                    for (let c = 0; c < width; c++) record[nameAt(c)] = columns[c];
                    previous = columns;
                    return;
                  }
                  for (let c = 0; c < width; c++) {
                    const column = columns[c] ?? [];
                    if (previous && column.length < (previous[c]?.length ?? 0)) pruneIndexes(`${path()}.${nameAt(c)}`, column.length);
                    record[nameAt(c)] = column;
                    mark('.' + nameAt(c));
                  }
                  previous = columns;
                }, bindingError, true);
                continue;
              }
              if (node.tupleLists[slot]) {
                let previous: unknown[][] | undefined;
                observeBinding(() => {
                  const next = read();
                  const packed = indexedRows(next);
                  if (packed) {
                    const rows = packed.rows;
                    if (previous && packed.dirty && !packed.dirty.length) return { kind: 'noop' as const };
                    if (previous && packed.dirty && previous.length === rows.length && packed.dirty.length < rows.length) {
                      const nextRows = previous.slice();
                      const changedIdx: number[] = [];
                      for (let n = 0; n < packed.dirty.length; n++) {
                        const index = packed.dirty[n]!;
                        if (index < 0 || index >= rows.length) continue;
                        const accepted = acceptTuple(rows[index], previous[index]);
                        if (previous[index] !== accepted && !sameTuple(previous[index], accepted)) {
                          nextRows[index] = accepted;
                          changedIdx.push(index);
                        }
                      }
                      return changedIdx.length ? { kind: 'patch' as const, nextRows, changedIdx } : { kind: 'noop' as const };
                    }
                    return { kind: 'full' as const, nextRows: tupleColumn(rows, previous) };
                  }
                  return { kind: 'diff' as const, nextRows: tupleColumn(next, previous) };
                }, result => {
                  if (!mounted || result.kind === 'noop') return;
                  if (result.kind === 'patch') {
                    for (const index of result.changedIdx) mark(`.${slot}[${index}]`);
                    record[slot] = result.nextRows;
                    previous = result.nextRows;
                    return;
                  }
                  if (result.kind === 'full') {
                    if (previous && result.nextRows.length < previous.length) pruneIndexes(`${path()}.${slot}`, result.nextRows.length);
                    previous = result.nextRows;
                    record[slot] = result.nextRows;
                    mark('.' + slot);
                    return;
                  }
                  const validated = result.nextRows;
                  if (previous && previous.length === validated.length) {
                    let dirty = 0;
                    for (let i = 0; i < validated.length; i++) {
                      if (previous[i] !== validated[i] && !sameTuple(previous[i], validated[i])) dirty++;
                    }
                    if (!dirty) return;
                    record[slot] = validated;
                    if (dirty < validated.length) {
                      for (let i = 0; i < validated.length; i++) {
                        if (previous![i] !== validated[i] && !sameTuple(previous[i], validated[i])) mark(`.${slot}[${i}]`);
                      }
                      previous = validated;
                      return;
                    }
                    previous = validated;
                    mark('.' + slot);
                    return;
                  }
                  if (previous && validated.length < previous.length) pruneIndexes(`${path()}.${slot}`, validated.length);
                  previous = validated;
                  record[slot] = validated;
                  mark('.' + slot);
                }, bindingError, true);
                continue;
              }
              if (node.scalarLists[slot]) {
                let previous: unknown[] | undefined;
                observeBinding(() => scalarColumn(read()), next => {
                  if (!mounted) return;
                  if (previous && previous.length === next.length) {
                    let dirty = 0;
                    for (let i = 0; i < next.length; i++) if (previous[i] !== next[i]) dirty++;
                    if (!dirty) return;
                    record[slot] = next;
                    if (dirty < next.length) {
                      for (let i = 0; i < next.length; i++) if (previous[i] !== next[i]) mark(`.${slot}[${i}]`);
                      previous = next;
                      return;
                    }
                    previous = next;
                    mark('.' + slot);
                    return;
                  }
                  if (previous && next.length < previous.length) pruneIndexes(`${path()}.${slot}`, next.length);
                  previous = next;
                  record[slot] = next;
                  mark('.' + slot);
                }, bindingError, true);
                continue;
              }
              let encoded: unknown;
              let encodedIsObject = false;
              let sent = false;
              observeBinding(() => snapshot(trackDeep(read())), next => {
                if (!mounted) return;
                // Scalars compare by value; only containers need their encoding.
                const isObj = next !== null && typeof next === 'object';
                const text = isObj ? JSON.stringify(next) : next;
                if (sent && isObj === encodedIsObject && text === encoded && typeof text === typeof encoded) return;
                sent = true;
                encoded = text;
                encodedIsObject = isObj;
                if (isObj) leaves.add(next as object);
                record[slot] = next;
                mark('.' + slot);
              }, bindingError, true);
            }
            const texts = Object.keys(node.nativeText);
            const lastText: unknown[] = texts.map(() => '');
            const bindText = (slot: string, index: number) => {
              const read = node.nativeText[slot]!;
              let previous = lastText[index];
              let overridden = false;
              observeBinding(() => {
                const value = read();
                // A native property is JSON: an array of text reads as its joined items.
                return Array.isArray(value) ? { joined: joinText(value) } : scalarText(value);
              }, value => {
                if (!mounted) return;
                if (value !== null && typeof value === 'object') {
                  previous = (value as { joined: string }).joined;
                  overridden = true;
                  record[slot] = { v: previous };
                  mark('.' + slot);
                  return;
                }
                previous = textValue(value);
                if (overridden) {
                  overridden = false;
                  record[slot] = null;
                  mark('.' + slot);
                }
              }, error => {
                if (!mounted) return;
                // Native properties already reach WXML. Echo only an invalid
                // value's last valid text, or the recovery flag, across the bridge.
                overridden = true;
                record[slot] = { bad: true, v: previous };
                mark('.' + slot);
                bindingError(error);
              }, true, true);
            };
            const attrs = Object.keys(node.nativeAttrs);
            const lastAttr: unknown[] = attrs.map(() => null);
            const bindAttr = (slot: string, index: number) => {
              const read = node.nativeAttrs[slot]!;
              let previous = lastAttr[index];
              let invalid = false;
              observeBinding(() => snapshot(read()), value => {
                if (!mounted) return;
                previous = value;
                if (!invalid) return;
                invalid = false;
                record[slot] = null;
                mark('.' + slot);
              }, error => {
                if (!mounted) return;
                // WXML computes this attribute itself; hold its last valid value.
                invalid = true;
                record[slot] = { v: previous };
                mark('.' + slot);
                bindingError(error);
              }, true, true);
            };
            const bindTexts = () => { texts.forEach(bindText); attrs.forEach(bindAttr); };
            // Native slots read properties (and, on a fixed root, state) that WXML
            // already displays. Check them when those inputs change, outside the
            // reactive graph; the first complex or failing value hands every slot
            // to its own binding, which owns overrides and error delivery.
            let split = inBoundary || !(texts.length + attrs.length);
            const readSlots = () => {
              for (let i = 0; i < texts.length; i++) {
                const value = node.nativeText[texts[i]!]!();
                const type = typeof value;
                if (value != null && type !== 'string' && type !== 'boolean' && !(type === 'number' && Number.isFinite(value))) return false;
                lastText[i] = type === 'boolean' || value == null ? '' : value;
              }
              for (let i = 0; i < attrs.length; i++) {
                const value = node.nativeAttrs[attrs[i]!]!();
                lastAttr[i] = snapshot(value);
              }
              return true;
            };
            const inspectSlots = () => {
              if (split || !mounted) return;
              let plain = false;
              try { plain = untrack(readSlots); } catch { /* the slot's own binding reports it */ }
              if (plain) return;
              split = true;
              runWithOwner(templateOwner, bindTexts);
            };
            if (inBoundary) bindTexts();
            else if (!split) {
              inspectSlots();
              if (!split) { const remove = onNativeProps(inspectSlots); if (!isTopRoot) onCleanup(remove); }
            }
            if (fixedRoot) for (const key in node.state) {
              const read = node.state[key]!;
              let sent = native.data && Object.prototype.hasOwnProperty.call(native.data, key)
                ? JSON.stringify(native.data[key]) : undefined;
              const send = (next: unknown) => {
                if (!mounted) return;
                const text = JSON.stringify(next);
                if (text === sent) return;
                sent = text;
                // State lives beside the root record: WXML expressions read it directly.
                data[key] = next;
                changed(key);
                inspectSlots();
              };
              // The first frame needs a non-default value now; the effect repeats it harmlessly.
              try { send(snapshot(untrack(read))); } catch { /* the effect reports it */ }
              createEffect(() => snapshot(read()), { effect: send, error: bindingError });
            }
            for (const slot in node.events) {
              const read = node.events[slot]!;
              // A fixed root has one live instance per host: its WXML names the slot itself.
              const id = fixedRoot ? slot : String(++serial);
              const rowList = node.tupleEvents[slot];
              const current = inBoundary
                ? (() => {
                  let handler: ((...args: unknown[]) => unknown) | undefined;
                  observeBinding(() => {
                    const next = read();
                    if (next != null && typeof next !== 'function') throw new TypeError('TSX event handlers must be functions');
                    return (next ?? undefined) as ((...args: unknown[]) => unknown) | undefined;
                  }, next => {
                    handler = next;
                  }, bindingError, true);
                  return () => handler;
                })()
                : () => {
                  const next = runWithOwner(templateOwner, () => untrack(read));
                  if (next != null && typeof next !== 'function') throw new TypeError('TSX event handlers must be functions');
                  return next as ((...args: unknown[]) => unknown) | null | undefined;
                };
              if (!inBoundary) { try { current(); } catch (error) { bindingError(error); } }
              if (rowList !== undefined) {
                // One template-level delegate per slot; WXML passes the row index instead of a handler id.
                handlers.set(id, event => {
                  const raw = event.currentTarget?.dataset?.smIdx;
                  const index = typeof raw === 'number' ? raw
                    : typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN;
                  if (!Number.isInteger(index) || index < 0) return;
                  const rows = tupleRows.get(rowList);
                  if (!rows || index >= rows.length) return;
                  let factory: ((row: unknown, event: MiniEvent) => unknown) | null | undefined;
                  try { factory = current(); }
                  catch (error) { bindingError(error); return; }
                  if (typeof factory !== 'function') {
                    bindingError(new TypeError('TSX event handlers must be functions'));
                    return;
                  }
                  try { return factory(rows[index], event); }
                  catch (error) { bindingError(error); return; }
                });
              } else {
                handlers.set(id, event => {
                  let handler: Handler | null | undefined;
                  try { handler = current(); }
                  catch (error) { bindingError(error); return; }
                  return handler?.(event);
                });
              }
              if (!fixedRoot) record[slot] = id;
              if (!isTopRoot) onCleanup(() => { handlers.delete(id); });
            }
            for (const slot in node.children) {
              attach(node.children[slot]!, () => `${path()}.${slot}`, record, slot, undefined, node.nativeLists[slot], undefined, descendants);
            }
          };
          if (shared) view(() => {});
          else runWithOwner(node.owner, () => createRoot(view, { transparent: true }));
        };
        // Solid 2.0.5 runs a user effect's error arm even when an ancestor
        // boundary already owns the compute error. Rethrowing keeps it there.
        const inChildBoundary = readsBoundary();
        const childError = inChildBoundary ? (error: unknown) => { throw error; } : report;
        if (typeof output === 'function') {
          observeBinding(() => inScope(() => {
            let value: unknown = output;
            // Solid control-flow components return accessors. Resolve them in
            // the tracked phase while retaining their own owner and cleanups.
            for (let depth = 0; typeof value === 'function'; depth++) {
              if (depth === 100) throw new TypeError('Cyclic TSX accessor');
              value = (value as Read)();
            }
            return check(value);
          }), apply, childError, true);
        } else {
          // A plain template, text or array never changes: no computation.
          let valid = true;
          try { check(output); } catch (error) { valid = false; childError(error); }
          if (valid) apply(output);
        }
        return disposeAttached;
      };
      // A native component's root lives exactly as long as its host's own owner.
      return inline ? body(() => {}) : createRoot(body, { transparent: true });
    }
    onCleanup(() => {
      active = false;
      bridge?.stop();
      dirtyList.length = 0;
      handlers.clear();
      sentLists.clear();
      nodes.clear();
      rootNode.children.clear();
    });
    const initialize = () => {
      building++;
      try { attach(component, () => '__sm', data, '__sm', staticRoot, undefined, undefined, noAncestors, nativeComponent); }
      finally { building--; }
      if ('__sm' in data && (data.__sm !== eagerRoot || Object.keys(eagerRoot!).length)) changed('__sm');
    };
    if (nativeComponent) {
      initialize();
      onAttached(() => { attached = true; if (hasDirty()) connected().initialize(submit); });
    } else connected().initialize(initialize);
    const dispatch = (event: MiniEvent) => {
        if (!active || !event || typeof event.type !== 'string' || !event.type) return;
        const type = event.type.toLowerCase();
        const key = `sm${type[0]!.toUpperCase()}${type.slice(1).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())}`;
        const id = event.currentTarget?.dataset?.[key];
        if (typeof id !== 'string') return;
        const handler = handlers.get(id);
        if (!handler) return;
        if ((typeof __SM_OBSERVE__ === 'undefined' || __SM_OBSERVE__) && OBSERVE) {
          const target = typeof event.currentTarget?.id === 'string' && event.currentTarget.id
            ? `#${event.currentTarget.id}` : undefined;
          return OBSERVE.attribution.withInteraction({ type, target }, () => handler(event));
        }
        return handler(event);
    };
    return { methods: {
      __sm_event: dispatch,
      __sm_relay(event: MiniEvent<MiniEvent>) { return event?.detail ? dispatch(event.detail) : undefined; },
    } };
}

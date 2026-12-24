import { createMemo, getOwner, runWithOwner, type Accessor } from '@solidjs/signals';
import type { Element as SolidElement } from 'solid-js';

export interface WindowRange {
  start: number;
  end: number;
  padTop: number;
  padBottom: number;
}

/** Pixel window over `total` rows. The full list stays with the caller. */
export function visibleRange(total: number, scrollTop: number, itemHeight: number, viewport: number, overscan = 3): WindowRange {
  const count = Number.isFinite(total) && total > 0 ? Math.floor(total) : 0;
  const height = typeof itemHeight === 'number' && itemHeight > 0 && Number.isFinite(itemHeight) ? itemHeight : 1;
  const view = typeof viewport === 'number' && viewport > 0 && Number.isFinite(viewport) ? viewport : 0;
  const extra = typeof overscan === 'number' && overscan > 0 && Number.isFinite(overscan) ? Math.floor(overscan) : 0;
  const span = Math.max(1, Math.ceil(view / height) + extra * 2);
  const offset = typeof scrollTop === 'number' && Number.isFinite(scrollTop) && scrollTop > 0 ? scrollTop : 0;
  const start = Math.max(0, Math.min(count, Math.floor(offset / height) - extra));
  const end = Math.min(count, start + span);
  return { start, end, padTop: start * height, padBottom: Math.max(0, count - end) * height };
}

export interface VirtualWindow<T> {
  rows: Accessor<unknown[][]>;
  padTop: Accessor<number>;
  padBottom: Accessor<number>;
}

/**
 * Project only the scrolled window. `readChanges()` returns `null` for a structural
 * change and the indexes written since the previous read. Offscreen indexes keep the
 * previous row identities, so setData is not asked to send them.
 */
export function bindVirtualWindow<T extends object>(
  readItems: () => readonly T[],
  readChanges: (() => number[] | null) | undefined,
  scroll: Accessor<number>,
  options: { itemHeight: number; viewport: number; overscan?: number; external?: boolean },
  project: (row: T) => unknown[],
): VirtualWindow<T> {
  type WindowState = {
    items: readonly T[];
    start: number;
    end: number;
    padTop: number;
    padBottom: number;
    visible: number[] | null;
  };
  const sameTuple = (a: unknown[], b: unknown[]): boolean => {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false;
    return true;
  };
  let prevState: WindowState | undefined;
  const windowState = createMemo<WindowState>(() => {
    const rawChanges = readChanges ? readChanges() : null;
    const changes = options.external ? null : rawChanges;
    const items = readItems();
    const scrollTop = scroll();
    const total = Array.isArray(items) ? items.length : 0;
    const range = visibleRange(total, scrollTop, options.itemHeight, options.viewport, options.overscan ?? 3);
    const samePlace = prevState !== undefined && prevState.start === range.start && prevState.end === range.end
      && prevState.padTop === range.padTop && prevState.padBottom === range.padBottom;
    if (changes && samePlace) {
      const visible = changes.filter(index => index >= range.start && index < range.end);
      if (!visible.length) return prevState!;
      prevState = { items, start: range.start, end: range.end, padTop: range.padTop, padBottom: range.padBottom, visible };
      return prevState;
    }
    prevState = { items, start: range.start, end: range.end, padTop: range.padTop, padBottom: range.padBottom, visible: null };
    return prevState;
  });

  const windowOwner = getOwner();
  const tracked = windowOwner !== null;
  const slotRows: Accessor<unknown[] | undefined>[] = [];
  const ensureSlots = (count: number) => {
    if (slotRows.length >= count) return;
    runWithOwner(windowOwner, () => {
      while (slotRows.length < count) {
        const slotIndex = slotRows.length;
        let prevSlot: { item: T; rev: number } | undefined;
        let prevIdx = -1;
        const slotInput = createMemo(() => {
          const st = windowState();
          const idx = st.start + slotIndex;
          if (idx >= st.end) {
            prevSlot = undefined;
            prevIdx = -1;
            return undefined;
          }
          if (st.visible && prevSlot !== undefined && prevIdx === idx && !st.visible.includes(idx)) {
            return prevSlot;
          }
          prevIdx = idx;
          prevSlot = { item: st.items[idx]!, rev: (prevSlot?.rev ?? 0) + 1 };
          return prevSlot;
        });
        slotRows.push(createMemo(() => {
          const input = slotInput();
          return input === undefined ? undefined : project(input.item);
        }));
      }
    });
  };
  if (tracked) {
    const height = typeof options.itemHeight === 'number' && options.itemHeight > 0 && Number.isFinite(options.itemHeight) ? options.itemHeight : 1;
    const viewPx = typeof options.viewport === 'number' && options.viewport > 0 && Number.isFinite(options.viewport) ? options.viewport : 0;
    const extra = typeof options.overscan === 'number' && options.overscan > 0 && Number.isFinite(options.overscan) ? Math.floor(options.overscan) : 0;
    const maxInitial = Math.max(1, Math.ceil(viewPx / height) + extra * 2);
    ensureSlots(maxInitial);
  }

  let prevRows: unknown[][] = [];
  let lastState: WindowState | undefined;
  const view = createMemo(() => {
    const state = windowState();
    const count = state.end - state.start;
    const sameState = state === lastState;
    lastState = state;

    if (tracked) {
      ensureSlots(count);
      const rows = new Array<unknown[]>(count);
      let changed = prevRows.length !== count;
      for (let i = 0; i < count; i++) {
        const tuple = slotRows[i]!()!;
        rows[i] = tuple;
        if (!changed && tuple !== prevRows[i]) changed = true;
      }
      if (!changed) return { rows: prevRows, padTop: state.padTop, padBottom: state.padBottom };
      prevRows = rows;
      return { rows, padTop: state.padTop, padBottom: state.padBottom };
    }

    // Ownerless mode: project visible rows and preserve array/tuple identity when unchanged.
    if (!sameState && state.visible && prevRows.length === count) {
      const next = prevRows.slice();
      for (const index of state.visible) next[index - state.start] = project(state.items[index]!);
      let changed = false;
      for (let i = 0; i < count; i++) {
        if (state.visible.includes(state.start + i)) { changed = true; continue; }
        const cand = project(state.items[state.start + i]!);
        if (!sameTuple(cand, prevRows[i]!)) { next[i] = cand; changed = true; }
      }
      if (!changed) return { rows: prevRows, padTop: state.padTop, padBottom: state.padBottom };
      prevRows = next;
      return { rows: next, padTop: state.padTop, padBottom: state.padBottom };
    }
    const rows = new Array<unknown[]>(count);
    let changed = prevRows.length !== count;
    for (let i = 0; i < count; i++) {
      const cand = project(state.items[state.start + i]!);
      if (sameState && prevRows[i] && sameTuple(cand, prevRows[i]!)) {
        rows[i] = prevRows[i]!;
      } else {
        rows[i] = cand;
        changed = true;
      }
    }
    if (!changed) return { rows: prevRows, padTop: state.padTop, padBottom: state.padBottom };
    prevRows = rows;
    return { rows, padTop: state.padTop, padBottom: state.padBottom };
  });
  return { rows: () => view().rows, padTop: () => view().padTop, padBottom: () => view().padBottom };
}

/**
 * Props for compiled `<VirtualFor>`.
 *
 * Compile-time constraints enforced by `@solid-mini/solid-mini/compiler`:
 * - `itemHeight`, `height`, and `overscan` must be numeric literals (not variables or expressions).
 * - Provide the row template as a nested single-identifier arrow expression (`{row => <text>{row.name}</text>}`),
 *   not as a `children={...}` attribute or destructured/block callback.
 * - JSX `{...props}` spread, inline event handlers, and custom components inside the row tree are rejected at compile time.
 */
export interface VirtualForProps<T extends object> {
  each: readonly T[] | undefined | null | false;
  itemHeight: number;
  height: number;
  overscan?: number;
  children: (row: T) => SolidElement;
}

/** Compiled `<VirtualFor>` is replaced before this runs. A direct call is a mistake. */
export function VirtualFor<T extends object>(_props: VirtualForProps<T>): SolidElement {
  throw new Error('VirtualFor is compiled to native WXML');
}

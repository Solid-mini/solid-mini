import {
  createEffect, createMemo, createOwner, createProjection, createReaction, createRenderEffect, createRoot,
  createSignal, createStore, createTrackedEffect, Errored, flatten, For, getObserver, getOwner, isDisposed,
  isEqual, isWrappable, Loading, mapArray, onCleanup, reconcile, runWithOwner, snapshot, untrack,
} from 'solid-js';

const test = (globalThis as any).__test;
export default function Surface() {
  const log: string[] = test.log = [];
  const [count, setCount] = createSignal(1);
  // Owners
  const owner = getOwner()!;
  let disposeRoot = () => {};
  const child = createRoot(dispose => { disposeRoot = dispose; onCleanup(() => log.push('root-cleanup')); return getOwner()!; });
  const manual = createOwner();
  runWithOwner(manual, () => onCleanup(() => log.push('owner-cleanup')));
  // Effects
  createEffect(() => count(), value => { log.push('effect:' + value); });
  createRenderEffect(() => count(), value => { log.push('render:' + value); });
  createTrackedEffect(() => { log.push('tracked:' + count()); });
  const track = createReaction(() => { log.push('reaction'); });
  track(() => count());
  const frozen = createMemo(() => untrack(count));
  // Arrays and stores
  const [items, setItems] = createSignal(['a', 'b']);
  const mapped = mapArray(items, item => item.toUpperCase());
  const [store, setStore] = createStore({ rows: [{ id: 1, n: 1 }, { id: 2, n: 2 }] });
  const doubled = createProjection(() => store.rows.map(row => ({ id: row.id, n: row.n * 2 })), [], { key: 'id' });
  const firstRow = store.rows[0];
  // Keyed native rows fed by async and failing sources
  const [version, setVersion] = createSignal(0);
  let resolveRows = (_rows: { id: number; n: number }[]) => {};
  const remote = createMemo(() => {
    version();
    return new Promise<{ id: number; n: number }[]>(resolve => { resolveRows = resolve; });
  });
  const [faulty, setFaulty] = createSignal<any>([{ id: 1 }]);
  Object.assign(test, {
    setCount, setItems, setVersion, setFaulty,
    resolveRows: (rows: { id: number; n: number }[]) => resolveRows(rows),
    disposeRoot: () => { disposeRoot(); return isDisposed(child); },
    disposeOwner: () => { manual.dispose(); return isDisposed(manual); },
    sameOwner: () => runWithOwner(owner, () => getOwner() === owner),
    rearm: () => track(() => count()),
    observerOutside: getObserver() === null,
    flat: () => flatten([() => 'x', ['y', () => ['z']]]),
    draft: (id: number, n: number) => setStore(state => { state.rows.find(row => row.id === id)!.n = n; }),
    push: (row: { id: number; n: number }) => setStore(state => { state.rows.push(row); }),
    reconcile: (rows: { id: number; n: number }[]) => setStore(reconcile({ rows }, 'id')),
    sameRow: () => store.rows[0] === firstRow,
    plain: () => { const copy = snapshot(store); return [isWrappable(copy), isEqual(copy.rows[0], copy.rows[0]), JSON.stringify(copy)]; },
  });
  return <view>
    <text id="count">{count()}</text>
    <text id="frozen">{frozen()}</text>
    <text id="mapped">{mapped().join(',')}</text>
    <view id="store"><For each={store.rows} keyed={row => row.id}>{row => <view info={row()} />}</For></view>
    <view id="projection"><For each={doubled} keyed={row => row.id}>{row => <view info={row()} />}</For></view>
    <Loading fallback={<text id="rows-pending">pending</text>}>
      <view id="remote"><For each={remote()} keyed={row => row.id}>{row => <view info={row()} />}</For></view>
    </Loading>
    <Errored fallback={error => <text id="rows-error">{String(error())}</text>}>
      <view id="faulty"><For each={faulty()} keyed={row => row.id}>{row => <view info={row()} />}</For></view>
    </Errored>
  </view>;
}

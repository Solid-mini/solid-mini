import {
  action, createMemo, createOptimistic, createOptimisticStore, createProjection,
  createSignal, createStore, createUniqueId, For, isPending, latest, Loading,
  merge, omit, onSettled, refresh, until,
} from 'solid-js';

const test = (globalThis as any).__test;
export default function State() {
  const [source, setSource] = createSignal(2);
  const [derived, setDerived] = createSignal(() => source() * 2);
  const [store, setStore] = createStore({ amount: 2 });
  const [derivedStore] = createStore(() => ({ amount: store.amount * 2 }), { amount: 0 });
  const projection = createProjection(() => [{ id: 'a', value: store.amount }], [], { key: 'id' });
  const [optimistic, setOptimistic] = createOptimistic(() => source());
  const [optimisticStore, setOptimisticStore] = createOptimisticStore(() => ({ amount: store.amount }), { amount: 0 });
  const [list, setList] = createSignal([{ id: 'a', value: 1 }, { id: 'b', value: 2 }]);
  const [request, setRequest] = createSignal(0);
  const resource = createMemo(() => {
    request();
    return new Promise<number>((resolve, reject) => { test.resolve = resolve; test.reject = reject; });
  });
  const [streamVersion, setStreamVersion] = createSignal(0);
  const stream = createMemo(() => {
    streamVersion();
    return (async function* () {
      try {
        yield await new Promise<number>(resolve => { test.next = resolve; });
        yield await new Promise<number>(resolve => { test.next = resolve; });
      } finally { test.streamClosed = (test.streamClosed ?? 0) + 1; }
    })();
  });
  const selected = omit(merge({ label: 'base', skipped: true }, () => ({ label: `v${source()}` })), 'skipped');
  const save = action(function* (fail: boolean) {
    setOptimistic(90);
    setOptimisticStore(draft => { draft.amount = 90; });
    yield new Promise<void>((resolve, reject) => {
      test.finish = () => fail ? reject(new Error('save failed')) : resolve();
    });
    setSource(10); setStore(draft => { draft.amount = 10; });
  });
  const id = createUniqueId();
  test.uid = id; test.setSource = setSource; test.setDerived = setDerived;
  test.setAmount = (amount: number) => setStore(draft => { draft.amount = amount; });
  test.setList = setList; test.save = save; test.setRequest = setRequest; test.setStreamVersion = setStreamVersion;
  test.refresh = () => refresh(resource);
  test.wait = () => until(resource);
  onSettled(() => { test.settled = (test.settled ?? 0) + 1; return () => { test.settledCleanup = true; }; });
  return <view>
    <text id="derived">{derived()}</text>
    <text id="derived-store">{derivedStore.amount}</text>
    <text id="projection">{projection[0]?.value}</text>
    <text id="optimistic">{optimistic()}</text>
    <text id="optimistic-store">{optimisticStore.amount}</text>
    <text id="merge">{selected.label}:{'skipped' in selected ? 'bad' : 'ok'}</text>
    <For each={list()} keyed={false}>{(item, index) => <text id={`index-${index}`}>{item().value}</text>}</For>
    <Loading fallback={<text id="pending">pending</text>}><text id="resource">{resource()}</text></Loading>
    <Loading fallback={<text id="probe-loading">loading</text>}><text id="is-pending">{String(isPending(resource))}</text></Loading>
    <Loading fallback={<text id="stream-pending">pending stream</text>}><text id="stream">{stream()}</text></Loading>
    <text id="latest">{String(latest(source))}</text>
  </view>;
}

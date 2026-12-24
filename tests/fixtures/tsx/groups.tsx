import { createSignal, For, Show, onCleanup } from 'solid-js';
import { onShow } from '@solid-mini/solid-mini';

const probe = globalThis.__test ??= { mounts: [], cleanups: [], shows: [], writes: {} };

function Row(props) {
  const id = props.id;
  const [count, setCount] = createSignal(0);
  probe.mounts.push(id);
  probe.writes[id] = setCount;
  onCleanup(() => probe.cleanups.push(id));
  onShow(() => probe.shows.push(id));
  return <view class="row" data-id={id}>
    <text id={'value-' + id}>{id}:{count()}</text>
    <button class="tap" id={'tap-' + id} onTap={() => setCount(n => n + 1)}>+</button>
  </view>;
}

export default function Page() {
  const [amount, setAmount] = createSignal(1);
  const [fault, setFault] = createSignal(false);
  const [extra, setExtra] = createSignal<unknown>(null);
  const [visible, setVisible] = createSignal(true);
  const [groups, setGroups] = createSignal([
    { id: 'first', rows: ['a', 'b'] }, { id: 'second', rows: ['c'] },
  ]);
  Object.assign(probe, { setAmount, setVisible, setGroups, setFault, setExtra });
  if (typeof getApp === 'function') getApp().__groups = probe;
  return <view>
    <view id="accessors">{[
      () => ['A', () => { if (fault()) throw new Error('group fault'); return [amount(), 'B']; }],
      () => visible() ? ['C'] : [],
    ]}</view>
    <view id="nested"><Show when={visible()}><For each={groups()}>
      {group => <For each={group.rows}>{id => <Row id={id}/>}</For>}
    </For></Show></view>
    <view id="extra">{[() => extra()]}</view>
  </view>;
}

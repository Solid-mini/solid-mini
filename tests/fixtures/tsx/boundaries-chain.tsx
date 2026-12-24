import { createSignal, For, Show, onCleanup } from 'solid-js';

const probe = globalThis.__test ??= { mounts: [], cleanups: [], writes: {} };

function Leaf(props) {
  const id = props.id;
  const [count, setCount] = createSignal(0);
  probe.mounts.push(id);
  probe.writes[id] = setCount;
  onCleanup(() => probe.cleanups.push(id));
  return <view class="leaf">
    <text id={'value-' + id}>{id}:{count()}</text>
    <button id={'tap-' + id} class="tap" onTap={() => setCount(n => n + 1)}>+</button>
  </view>;
}

function Branch(props) {
  return <view class="branch" data-id={props.node.id}>
    <Show when={props.node.children?.[0]}>{node => <Branch node={node()}/>}</Show>
    <Show when={props.node.children?.[1]}>{node => <Branch node={node()}/>}</Show>
    <Show when={!props.node.children}><Leaf id={props.node.id}/></Show>
  </view>;
}

export default function Page() {
  const a = { id: 'left', children: [{ id: 'a' }, { id: 'deep', children: [{ id: 'b' }] }] };
  const c = { id: 'right', children: [{ id: 'c' }] };
  const [nodes, setNodes] = createSignal([a, c]);
  const [visible, setVisible] = createSignal(true);
  Object.assign(probe, { setNodes, setVisible });
  if (typeof getApp === 'function') getApp().__boundaries = probe;
  return <view id="boundaries"><Show when={visible()}>
    <For each={nodes()}>{node => <Branch node={node}/>}</For>
  </Show></view>;
}

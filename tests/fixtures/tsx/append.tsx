import { createSignal, For, Show } from 'solid-js';

const probe = globalThis.__test ??= { mounts: [], cleanups: [], shows: [], writes: {} };

function Row(props) {
  const id = props.id;
  const [label, setLabel] = createSignal(id);
  const [badge, setBadge] = createSignal(false);
  const [tags, setTags] = createSignal<string[]>([]);
  probe.writes[id] = { setLabel, setBadge, setTags };
  // Toggling the top-level branch replaces the row node under a stable wrapper.
  return <Show when={!badge()} fallback={<view class="badge"><text id={'badge-' + id}>{label()}!</text></view>}>
    <view class="row">
      <text id={'label-' + id}>{label()}</text>
      <For each={tags()}>{tag => <text id={'tag-' + id + '-' + tag}>{tag}</text>}</For>
    </view>
  </Show>;
}

export default function Page() {
  const [ids, setIds] = createSignal(['a']);
  Object.assign(probe, {
    append: (...next: string[]) => setIds(list => [...list, ...next]),
    setIds,
    label: (id: string, value: string) => probe.writes[id].setLabel(value),
    badge: (id: string, value: boolean) => probe.writes[id].setBadge(value),
    tags: (id: string, value: string[]) => probe.writes[id].setTags(value),
  });
  return <view id="list"><For each={ids()}>{id => <Row id={id}/>}</For></view>;
}

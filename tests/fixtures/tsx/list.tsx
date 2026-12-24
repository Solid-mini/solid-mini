import { createContext, createSignal, For, Show, useContext, onSettled } from 'solid-js';
import { createList, onShow } from '@solid-mini/solid-mini';

const Theme = createContext('paper');
function Task(props: { task: { id: string; title: string }; index: number }) {
  const id = props.task.id;
  const [count, setCount] = createSignal(0);
  const theme = useContext(Theme);
  globalThis.__test.mounts.push(id);
  globalThis.__test.writes[id] = setCount;
  onSettled(() => () => globalThis.__test.cleanups.push(id));
  onShow(() => globalThis.__test.shows.push(id));
  return <view>
    <text id={'title-' + id}>{props.task.title}</text>
    <text id={'index-' + id}>{props.index}</text>
    <text id={'local-' + id}>{count()}</text>
    <text id={'theme-' + id}>{theme}</text>
    <button id={'inc-' + id} onTap={() => setCount(n => n + 1)}>+</button>
    <For each={[1, 2]}>{n => <text id={'nested-' + id + n}>{count() + n}</text>}</For>
  </view>;
}

export default function Page() {
  const tasks = createList([{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }, { id: 'c', title: 'C' }],
    { key: 'id' });
  const [immutable, setImmutable] = createSignal([{ id: 'x', title: 'X' }, { id: 'y', title: 'Y' }]);
  const [visible, setVisible] = createSignal(true);
  const [draft, setDraft] = createSignal('');
  Object.assign(globalThis.__test, { tasks, setImmutable, setVisible });
  return <Theme value="forest"><view>
    <input id="draft" value={draft()} onInput={event => setDraft(String(event.detail.value))} />
    <text id="draft-value">{draft()}</text>
    <Show when={visible()}>
      <For each={tasks.rows()} fallback={<text id="empty">Empty</text>}>
        {(task, index) => <Task task={task} index={index()} />}
      </For>
    </Show>
    <For each={immutable()} keyed={task => task.id}>
      {(task, index) => <Task task={task()} index={index()} />}
    </For>
  </view></Theme>;
}

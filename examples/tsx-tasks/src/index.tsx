import { createMemo, createSignal, For, Show } from 'solid-js';
import { createList } from '@solid-mini/solid-mini';
import Task, { type TaskData } from './Task.js';

export default function Home() {
  const tasks = createList<TaskData, 'id'>([
    { id: '1', title: '喝一杯水', done: false },
    { id: '2', title: '站起来走走', done: false },
    { id: '3', title: '读两页书', done: false },
  ], { key: 'id' });
  const [draft, setDraft] = createSignal('');
  const [visible, setVisible] = createSignal(true);
  const completed = createMemo(() => tasks.rows().filter(task => task.done).length);
  let nextId = 3;
  const add = () => {
    const title = draft().trim();
    if (!title) return;
    tasks.append({ id: String(++nextId), title, done: false });
    setDraft('');
  };
  return <view class="page">
    <view class="masthead"><text class="wordmark">点滴</text><text class="edition">TODAY / CHECKLIST</text></view>
    <text class="title">让小事，一件件完成。</text>
    <text id="summary" class="summary" data-total={tasks.rows().length} data-completed={completed()}>
      今日 {tasks.rows().length} 件，已完成 {completed()} 件。
    </text>
    <view class="composer">
      <input id="task-input" class="task-input" value={draft()} placeholder="下一件想做的小事"
        onInput={event => setDraft(String((event.detail as { value: string }).value))} onConfirm={add} />
      <button id="add-task" class="add" disabled={!draft().trim()} onTap={add}>添加</button>
    </view>
    <view class="toolbar">
      <button id="reverse" onTap={() => tasks.replace([...tasks.rows()].reverse())}>倒序排列</button>
      <button id="clear" onTap={() => tasks.replace([])}>清空</button>
      <button id="toggle-list" onTap={() => setVisible(value => !value)}>{visible() ? '收起' : '展开'}</button>
    </view>
    <Show when={visible()} fallback={<text id="hidden" class="empty">清单已收起，任务进度保留。</text>}>
      <For each={tasks.rows()} fallback={<text id="empty" class="empty">留一点空白，再添加一件小事。</text>}>
        {(task, index) => <Task task={task} index={index()}
          toggle={() => tasks.update(task.id, row => ({ done: !row.done }))}
          remove={() => tasks.remove(task.id)} />}
      </For>
    </Show>
    <text class="footnote">倒序保留每项的切换次数；收起再展开会重新计次。</text>
  </view>;
}

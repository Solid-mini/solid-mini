import { createSignal, For, Show } from 'solid-js';
import { useWorkspace, type Task, type Subtask } from './workspace.js';

function Branch(props: { node: Subtask }) {
  const [done, setDone] = createSignal(false);
  return <view class="branch">
    <button id={'sub-' + props.node.id} class="subtask" onTap={() => setDone(value => !value)}>
      <text id={'sub-value-' + props.node.id} class="sub-value">{props.node.title}:{done() ? '完成' : '待办'}</text>
    </button>
    <For each={props.node.children} keyed={node => node.id}>{node => <Branch node={node()} />}</For>
    <Show when={props.node.id === 'a11'}>
      <progress-card id="nested-progress" total={1} done={done() ? 1 : 0} onComplete={() => setDone(true)}>
        <text id="nested-heading" slot="heading">交互检查</text>
        <text id="nested-slot">递归子任务的验收记录</text>
      </progress-card>
    </Show>
  </view>;
}

export default function TaskCard(props: { task: Readonly<Task>; index: number }) {
  const workspace = useWorkspace();
  const [clicks, setClicks] = createSignal(0);
  const [editing, setEditing] = createSignal(false);
  const [title, setTitle] = createSignal('');
  const save = () => { if (workspace.rename(props.task.id, title())) setEditing(false); };
  return <view class={props.task.done ? 'task done' : 'task'} data-task={props.task.id}>
    <text id={'title-' + props.task.id} class="task-title">{props.index + 1}. {props.task.title}</text>
    <text id={'state-' + props.task.id} class="task-state">{props.task.done ? '完成' : '待办'} / 操作 {clicks()}</text>
    <view class="row-actions">
      <button id={'toggle-' + props.task.id} class="toggle-task" onTap={() => { setClicks(n => n + 1); workspace.toggle(props.task.id); }}>切换完成</button>
      <button id={'edit-' + props.task.id} onTap={() => { setTitle(props.task.title); setEditing(true); }}>编辑</button>
      <button id={'remove-' + props.task.id} onTap={() => workspace.tasks.remove(props.task.id)}>删除</button>
    </view>
    <Show when={editing()}>
      <input id={'editor-' + props.task.id} class="field" value={title()} onInput={event => setTitle(String((event.detail as { value: string }).value))} onConfirm={save} />
      <button id={'save-' + props.task.id} onTap={save}>保存</button>
      <button id={'cancel-' + props.task.id} onTap={() => setEditing(false)}>取消</button>
    </Show>
    <For each={props.task.children} keyed={node => node.id}>{node => <Branch node={node()} />}</For>
  </view>;
}

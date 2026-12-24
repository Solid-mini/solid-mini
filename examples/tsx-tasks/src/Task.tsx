import { createSignal, onSettled } from 'solid-js';
import { onShow } from '@solid-mini/solid-mini';

export type TaskData = { id: string; title: string; done: boolean };

export default function Task(props: {
  task: Readonly<TaskData>; index: number; toggle(): void; remove(): void;
}) {
  const [touches, setTouches] = createSignal(0);
  onShow(() => console.log('Task page shown', props.task.id));
  onSettled(() => () => console.log('Task disposed', props.task.id));
  return <view class="task" data-task={props.task.id} data-done={props.task.done}
    data-local={touches()} data-index={props.index} data-title={props.task.title}>
    <button id={'check-' + props.task.id} class="check" onTap={() => {
      setTouches(n => n + 1);
      props.toggle();
    }}>{props.task.done ? '✓' : '○'}</button>
    <view class="task-copy">
      <text class={props.task.done ? 'task-title completed' : 'task-title'}>{props.task.title}</text>
      <text class="task-note">第 {props.index + 1} 项 · 本轮切换 {touches()} 次</text>
    </view>
    <button id={'remove-' + props.task.id} class="remove" onTap={() => props.remove()}>删除</button>
  </view>;
}

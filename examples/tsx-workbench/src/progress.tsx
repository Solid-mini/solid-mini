import { createSignal } from 'solid-js';
import { useInstance } from '@solid-mini/solid-mini';

export default function Progress(props: { done: number; total: number }) {
  const host = useInstance();
  const [clicks, setClicks] = createSignal(0);
  return <view class="progress-shell">
    <slot name="heading" />
    <text id="progress-value" class="progress-value">{props.done}/{props.total}</text>
    <text id="progress-clicks">推进 {clicks()} 次</text>
    <button id="advance" onTap={() => { setClicks(n => n + 1); host.triggerEvent?.('complete', {}); }}>推进一步</button>
    <slot />
  </view>;
}

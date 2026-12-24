import { createMemo, createSignal, onSettled } from 'solid-js';
import { onShow } from '@solid-mini/solid-mini';

export default function Counter(props: { step: number }) {
  const [count, setCount] = createSignal(0);
  const groups = createMemo(() => Math.floor(count() / 10));
  onShow(() => console.log('Counter is visible'));
  onSettled(() => () => console.log('Counter disposed'));
  return (
    <view id="counter" class="counter-panel">
      <view class="counter-heading">
        <text class="panel-label">本轮累计</text>
        <text class="live-label">记录中</text>
      </view>
      <view class="count-display">
        <text id="count" class="count" data-value={count()}>{count()}</text>
        <text class="count-unit">次</text>
      </view>
      <view class="counter-summary">
        <text>已完成 </text>
        <text id="groups" data-value={groups()}>{groups()}</text>
        <text> 组 · 每组 10 次</text>
      </view>
      <button id="increment" class="primary-button" onTap={() => setCount(n => n + props.step)}>
        <text>记一次</text>
        <view class="increment-value">
          <text>+</text>
          <text id="step" data-value={props.step}>{props.step}</text>
        </view>
      </button>
      <button id="reset" class="reset-button" disabled={count() === 0} onTap={() => setCount(0)}>
        重置本轮
      </button>
    </view>
  );
}

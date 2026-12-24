import { createSignal, Show } from 'solid-js';
import Counter from './Counter.js';

export default function Home() {
  const [step, setStep] = createSignal(1);
  const [visible, setVisible] = createSignal(true);
  return (
    <view id="home" class="page">
      <view class="masthead">
        <text class="wordmark">点滴</text>
        <text class="edition">DAILY COUNTER / 01</text>
      </view>

      <view class="intro">
        <text class="eyebrow">一次记录，一点进步</text>
        <text class="title">把每一步，数清楚。</text>
        <text class="description">喝水、拉伸、练习。把注意力留给正在做的事。</text>
      </view>

      <view class="step-panel">
        <view class="step-copy">
          <text class="panel-label">每次记几下</text>
          <text class="muted">步长可在 1–10 之间调整</text>
        </view>
        <view class="stepper">
          <button id="step-down" class="step-button" disabled={step() <= 1}
            onTap={() => setStep(n => Math.max(1, n - 1))}>−</button>
          <text id="selected-step" class="step-number" data-value={step()}>{step()}</text>
          <button id="step-up" class="step-button" disabled={step() >= 10}
            onTap={() => setStep(n => Math.min(10, n + 1))}>+</button>
        </view>
      </view>

      <Show when={visible()} fallback={
        <view class="empty-panel">
          <text class="empty-mark">暂停一下</text>
          <text id="empty" class="empty-title">计数器已收起</text>
          <text class="description">准备好了，就从零开始新一轮。</text>
        </view>
      }>
        <Counter step={step()} />
      </Show>

      <view class="visibility-panel">
        <text class="visibility-note">收起会清空本轮计数，保留步长。</text>
        <button id="toggle" class="text-button" onTap={() => setVisible(value => !value)}>
          {visible() ? '收起计数器' : '重新开始'}
        </button>
      </view>

      <view class="footer">
        <text class="footer-line" />
        <text>轻触记录 · 专注当下</text>
      </view>
    </view>
  );
}

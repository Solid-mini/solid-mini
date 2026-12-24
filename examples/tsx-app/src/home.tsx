import { createSignal, Show } from 'solid-js';

export default function Home() {
  const [value, setValue] = createSignal(0);
  const [step, setStep] = createSignal(1);
  const [visible, setVisible] = createSignal(true);
  return <view class="page">
    <text class="eyebrow">SOLID MINI / APPLICATION</text>
    <text class="title">一个应用，原生边界。</text>
    <text class="intro">两个页面共享运行时；卡片拥有独立属性、事件、插槽和生命周期。</text>
    <text id="parent-value" data-value={value()} class="parent">页面收到：{value()}</text>
    <Show when={visible()} fallback={<text id="removed">组件已卸载</text>}>
      <native-counter id="primary" value={value()} settings={{ step: step() }}
        onChange={event => setValue(Number((event.detail as { value: number }).value))}>
        <text id="named-slot" slot="heading" class="slot-heading">来自页面的具名插槽</text>
        <text id="default-slot" class="slot-copy">默认插槽 · 内容由页面提供</text>
      </native-counter>
    </Show>
    <native-counter id="secondary" value={100} settings={{ step: 10 }}>
      <text slot="heading" class="slot-heading">另一个独立实例</text>
    </native-counter>
    <view class="controls">
      <button id="parent-increment" onTap={() => setValue(n => n + 1)}>页面 +1</button>
      <button id="step-up" onTap={() => setStep(n => n + 1)}>步长 {step()}</button>
      <button id="toggle-native" onTap={() => setVisible(v => !v)}>卸载 / 重建</button>
      <button id="next-page" onTap={() => wx.navigateTo({ url: '/pages/about/index' })}>打开第二页 →</button>
    </view>
  </view>;
}

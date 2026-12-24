import { createSignal } from 'solid-js';

export default function About() {
  const [value, setValue] = createSignal(20);
  return <view class="page">
    <text class="eyebrow">SOLID MINI / SECOND PAGE</text>
    <text class="title">同一个运行时，新的状态。</text>
    <native-counter id="other" value={value()} settings={{ step: 5 }}
      onChange={event => setValue(Number((event.detail as { value: number }).value))}>
      <text slot="heading" class="slot-heading">第二页的原生组件</text>
    </native-counter>
    <button id="back-page" onTap={() => wx.navigateBack()}>← 返回，保留首页状态</button>
  </view>;
}

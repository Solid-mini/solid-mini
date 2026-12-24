export default function Report(props: { count: number }) {
  return <view class="note">
    <text class="label">LAZY MODULE</text>
    <text id="lazy-report">当前收藏 {props.count} 次，异步组件也会随状态更新。</text>
  </view>;
}

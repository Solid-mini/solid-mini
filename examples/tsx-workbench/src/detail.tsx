export default function Detail() {
  const workspace = getApp().workspace;
  return <view class="page">
    <text class="eyebrow">PROJECT / OVERVIEW</text>
    <text class="title">进度，也是积累。</text>
    <text id="detail-summary">{workspace ? workspace.completed() : 0}/{workspace ? workspace.tasks.rows().length : 0} 已完成</text>
    <button id="back" onTap={() => wx.navigateBack()}>返回工作台</button>
  </view>;
}

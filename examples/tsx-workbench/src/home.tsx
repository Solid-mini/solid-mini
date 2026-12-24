import { For, Show } from 'solid-js';
import { WorkspaceContext, createWorkspace } from './workspace.js';
import TaskCard from './TaskCard.js';

export default function Home() {
  const app = getApp();
  const workspace = app.workspace = createWorkspace(() => app.loadSuggestion());
  return <WorkspaceContext value={workspace}>
    <view id="workbench" class="page">
      <text class="eyebrow">点滴 / PROJECT NOTEBOOK</text>
      <text class="title">把想法，做到交付。</text>
      <text id="summary" class="summary">{workspace.completed()}/{workspace.tasks.rows().length} 已完成</text>
      <progress-card id="overview" done={workspace.completed()} total={workspace.tasks.rows().length} onComplete={() => workspace.completeNext()}>
        <text id="overview-heading" slot="heading">今天的推进</text>
        <text id="overview-slot">每完成一步，离交付更近一点。</text>
      </progress-card>
      <view class="composer">
        <input id="draft" class="field" value={workspace.draft()} placeholder="添加一个任务" onInput={event => workspace.setDraft(String((event.detail as { value: string }).value))} onConfirm={() => workspace.add()} />
        <button id="add" onTap={() => workspace.add()}>添加</button>
      </view>
      <text id="notice" class="notice">{workspace.notice()}</text>
      <input id="search" class="field" value={workspace.query()} placeholder="按名称搜索" onInput={event => workspace.setQuery(String((event.detail as { value: string }).value))} />
      <view class="toolbar">
        <button id="all" onTap={() => workspace.setFilter('all')}>全部</button>
        <button id="open" onTap={() => workspace.setFilter('open')}>待办</button>
        <button id="done" onTap={() => workspace.setFilter('done')}>已完成</button>
        <button id="reverse" onTap={() => workspace.reverse()}>倒序</button>
        <button id="visibility" onTap={() => workspace.setVisible(value => !value)}>{workspace.visible() ? '收起' : '展开'}</button>
        <button id="clear" onTap={() => workspace.clear()}>清空</button>
      </view>
      <Show when={workspace.visible()} fallback={<text id="hidden" class="empty">任务已收起，数据仍保留。</text>}>
        <For each={workspace.shown()} fallback={<text id="empty" class="empty">没有匹配任务</text>}>
          {(task, index) => <TaskCard task={task} index={index()} />}
        </For>
      </Show>
      <view class="suggestion">
        <text class="section-title">下一步建议</text>
        <text id="suggestion">{workspace.suggestion()}</text>
        <text id="load-status">{workspace.status()}</text>
        <button id="refresh" loading={workspace.status() === 'loading'} onTap={() => { void workspace.refresh(); }}>刷新建议</button>
        <Show when={workspace.status() === 'error'}><text id="load-error">加载失败，可重试</text></Show>
      </view>
      <button id="detail" onTap={() => wx.navigateTo({ url: '/pages/detail/index' })}>查看项目概览 →</button>
    </view>
  </WorkspaceContext>;
}

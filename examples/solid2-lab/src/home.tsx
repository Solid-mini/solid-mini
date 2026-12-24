import {
  action, createContext, createMemo, createOptimistic, createSignal,
  createStore, Errored, For, lazy, Loading, onCleanup, Reveal, Show, useContext,
} from 'solid-js';
import type { MiniEvent } from '@solid-mini/solid-mini';
import type { JSX } from '@solid-mini/solid-mini/jsx-runtime';

const Palette = createContext('blue');
const Report = lazy(() => import('./report.js'));

function Section(props: { number: string; title: string; caption: string; children?: JSX.Element }) {
  return <view class="section">
    <view class="section-heading"><text class="number">{props.number}</text><text class="section-title">{props.title}</text></view>
    <text class="caption">{props.caption}</text>
    {props.children}
  </view>;
}

type ButtonProps = { id: string; onTap: (event: MiniEvent) => unknown; disabled?: boolean };
const UI = {
  Button: (props: ButtonProps & { children?: JSX.Element }) => {
    const palette = useContext(Palette);
    // Native spreads need a finite key set; children are forwarded separately.
    const native = (): ButtonProps => ({ id: props.id, onTap: props.onTap, disabled: props.disabled });
    return <button class={`button ${palette}`} {...native()}>{props.children}</button>;
  },
};

function RemoteNote() {
  let active = true;
  onCleanup(() => { active = false; });
  let version = 0;
  const issue = (fail: boolean) => ({ version, response: getApp().api.load(version, fail) });
  const [request, setRequest] = createSignal(issue(false));
  // A boundary reset may reevaluate the memo; reuse the request's Promise.
  const message = createMemo(() => request().response);
  const reload = (fail: boolean) => { version++; setRequest(issue(fail)); };
  return <view>
    <view class="actions">
      <UI.Button id="reload" onTap={() => reload(false)}>重新加载</UI.Button>
      <UI.Button id="load-fail" onTap={() => reload(true)}>模拟失败</UI.Button>
    </view>
    <Errored fallback={(error, reset) => <view class="message error">
      <text id="load-error">{String(error())}</text>
      <button id="retry" class="button" onTap={() => {
        reload(false);
        // Reset after the new request dependency has committed in Solid 2.
        void Promise.resolve().then(() => { if (active) reset(); });
      }}>恢复并重试</button>
    </view>}>
      <Loading on={request().version} fallback={<view class="message loading"><text id="load-pending">正在获取新内容…</text></view>}>
        <view class="message"><text id="remote-message">{message()}</text></view>
      </Loading>
    </Errored>
  </view>;
}

function Favorites() {
  const [saved, setSaved] = createSignal(8);
  const [visible, setVisible] = createOptimistic(() => saved());
  const [pending, setPending] = createSignal(false);
  const [notice, setNotice] = createSignal('点击后数字立即变化，约 1 秒后完成保存。');
  const [showReport, setShowReport] = createSignal(false);
  let active = true, inFlight = false;
  onCleanup(() => { active = false; });
  const save = action(function* (value: number, fail: boolean) {
    setVisible(value);
    yield getApp().api.save(value, fail);
    if (active) setSaved(value);
  });
  const submit = (fail: boolean) => {
    // Guard in code too: a second tap may arrive before disabled reaches the view.
    if (inFlight) return;
    inFlight = true;
    setPending(true); setNotice('正在保存，可先观察上面的数字。');
    void save(saved() + 1, fail).then(() => {
      if (active) setNotice('保存成功，服务器值已提交。');
    }, () => {
      if (active) setNotice('保存失败，数字已自动回滚。');
    }).finally(() => { inFlight = false; if (active) setPending(false); });
  };
  return <view>
    <view class="metrics">
      <view><text class="metric" id="optimistic-count">{visible()}</text><text class="label">当前可见</text></view>
      <view><text class="metric muted" id="saved-count">{saved()}</text><text class="label">已保存</text></view>
    </view>
    <view class="actions">
      <UI.Button id="save-ok" disabled={pending()} onTap={() => submit(false)}>收藏 +1</UI.Button>
      <UI.Button id="save-fail" disabled={pending()} onTap={() => submit(true)}>失败并回滚</UI.Button>
    </view>
    <text class="caption" id="save-notice">{notice()}</text>
    <button id="toggle-report" class="text-button" onTap={() => setShowReport(value => !value)}>展开 / 收起异步报告</button>
    <Show when={showReport()}>
      <Loading fallback={<text class="caption">正在准备报告…</text>}><Report count={visible()} /></Loading>
    </Show>
  </view>;
}

interface Task { id: string; title: string; done: boolean }
function TaskRow(props: { task: Task; toggle: () => void }) {
  const [clicks, setClicks] = createSignal(0);
  return <view class={props.task.done ? 'task done' : 'task'}>
    <view class="task-copy">
      <text class="task-title" id={`title-${props.task.id}`}>{props.task.title}</text>
      <text class="caption" id={`local-${props.task.id}`}>本行点击 {clicks()} 次</text>
    </view>
    <button class="task-button" id={`task-${props.task.id}`} onTap={() => {
      setClicks(value => value + 1); props.toggle();
    }}>{props.task.done ? '已完成' : '完成'}</button>
  </view>;
}

function Tasks() {
  const [state, setState] = createStore({ tasks: [
    { id: 'a', title: '读一段 Solid 2 代码', done: false },
    { id: 'b', title: '试一次乐观回滚', done: true },
    { id: 'c', title: '做一个自己的小程序', done: false },
  ] as Task[] });
  const [reversed, setReversed] = createSignal(false);
  const [onlyOpen, setOnlyOpen] = createSignal(false);
  const completed = createMemo(() => state.tasks.filter(task => task.done).length);
  const shown = createMemo(() => {
    const rows = state.tasks.filter(task => !onlyOpen() || !task.done);
    return reversed() ? rows.reverse() : rows;
  });
  const toggle = (id: string) => setState(draft => {
    const task = draft.tasks.find(item => item.id === id);
    if (task) task.done = !task.done;
  });
  return <view>
    <text class="summary" id="task-summary">{completed()} / {state.tasks.length} 已完成</text>
    <view class="actions">
      <UI.Button id="reverse" onTap={() => setReversed(value => !value)}>倒序排列</UI.Button>
      <UI.Button id="filter" onTap={() => setOnlyOpen(value => !value)}>{onlyOpen() ? '查看全部' : '只看待办'}</UI.Button>
    </view>
    <For each={shown()} keyed={task => task.id} fallback={<text class="caption">所有待办都完成了。</text>}>
      {task => <TaskRow task={task()} toggle={() => toggle(task().id)} />}
    </For>
    <text class="footnote">倒序保留本行点击数；筛选移除后再显示，本行状态重新建立。</text>
  </view>;
}

function DeferredCard(props: { name: string; id: string }) {
  const content = createMemo(() => getApp().api.panel(props.name));
  return <view class="reveal-card"><text class="label">{props.name}</text><text id={props.id}>{content()}</text></view>;
}

function RevealDemo() {
  const [sequential, setSequential] = createSignal(true);
  const [visible, setVisible] = createSignal(true);
  return <view>
    <view class="actions">
      <UI.Button id="order" onTap={() => setSequential(value => !value)}>{sequential() ? '顺序揭示' : '独立揭示'}</UI.Button>
      <UI.Button id="remount" onTap={() => setVisible(value => !value)}>{visible() ? '卸载卡片' : '重新挂载'}</UI.Button>
    </view>
    <Show when={visible()}>
      <Reveal order={sequential() ? 'sequential' : 'natural'}>
        <Loading fallback={<view class="reveal-card skeleton"><text id="slow-pending">慢卡片准备中…</text></view>}>
          <DeferredCard id="slow-ready" name="慢卡片" />
        </Loading>
        <Loading fallback={<view class="reveal-card skeleton"><text id="fast-pending">快卡片准备中…</text></view>}>
          <DeferredCard id="fast-ready" name="快卡片" />
        </Loading>
      </Reveal>
    </Show>
    <text class="footnote">慢卡片约 1.8 秒、快卡片约 0.45 秒。切换模式后卸载再挂载，对比首次出现顺序。</text>
  </view>;
}

export default function Home() {
  return <Palette value="blue"><view class="page">
    <view class="hero"><text class="eyebrow">SOLID MINI / RC.14</text><text class="title">{'让状态，\n自己流动。'}</text>
      <text class="intro">Solid 2 核心能力，在微信小程序里的一次小实验。</text><text class="edition">交互实验室　/　四个可以动手的例子</text></view>
    <Section number="01" title="等待，也有边界" caption="异步 memo · Loading · Errored · 重试"><RemoteNote /></Section>
    <Section number="02" title="先回应，再确认" caption="generator action · optimistic · lazy"><Favorites /></Section>
    <Section number="03" title="顺序变，身份不变" caption="store · memo · keyed For · Context · props spread"><Tasks /></Section>
    <Section number="04" title="决定内容何时出现" caption="Reveal · 顺序协调 · 卸载与重新挂载"><RevealDemo /></Section>
    <text class="footer">SOLID 2 / 原生 WXML / 无 DOM</text>
  </view></Palette>;
}

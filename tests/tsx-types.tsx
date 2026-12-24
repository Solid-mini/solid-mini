import { createSignal, For, Show } from 'solid-js';
import { createList } from '../src/list.js';
import type { MiniEvent } from '../src/runtime.js';
import type { NativeAttributes } from '@solid-mini/solid-mini/jsx-runtime';
import {
  action, children, createContext, createGlobalContext, createMemo, createOptimistic, createOptimisticStore,
  createProjection, createStore, Errored, lazy, Loading, Match, merge, omit, Repeat, Reveal, Switch,
  createErrorBoundary, createLoadingBoundary, createRevealOrder,
  onAddToFavorites, onError, onMove, onPageScroll, onPullDownRefresh, onReachBottom,
  onResize, onRouteDone, onSaveExitState, onShareAppMessage, onShareTimeline, onTabItemTap,
  useGlobalContext, useHostContext, VirtualFor,
  type Component, type ComponentProps, type GlobalContext, type HostContext, type NoFn, type PageConfig, type ParentComponent, type VirtualForProps,
} from '@solid-mini/solid-mini';

declare module '@solid-mini/solid-mini/jsx-runtime' {
  namespace JSX {
    interface IntrinsicElements { 'typed-counter': NativeAttributes<{ value: number }> }
  }
}
const native = <typed-counter value={1} onValueChange={(event: MiniEvent) => event.detail} />;
// @ts-expect-error registered native properties keep their declared type
const badNativeProperty = <typed-counter value="wrong" />;
// @ts-expect-error a custom event handler must be a function
const badNativeEvent = <typed-counter value={1} onValueChange="change" />;

function Child(props: { value: number }) { return <text>{props.value}</text>; }
export function Page() {
  const [value, setValue] = createSignal(0);
  return <view>
    <button disabled={false} onTap={(event: MiniEvent) => setValue(n => n + 1)}>{value()}</button>
    <Show when={value()}><Child value={value()} /></Show>
  </view>;
}
// @ts-expect-error props remain statically typed
const badProp = <Child value="wrong" />;
// @ts-expect-error event handlers are functions
const badEvent = <button onTap="increment" />;
// @ts-expect-error a browser DOM tag is not a WeChat primitive
const browserElement = <div />;

export function Lists() {
  const list = createList([{ id: 'a', label: 'A' }], { key: 'id' });
  return <view>
    <For each={list.rows()}>{(row, index) => <text data-index={index()}>{row.label}</text>}</For>
    <For each={list.rows()} keyed={row => row.id}>{(row, index) => <text>{row().label}{index()}</text>}</For>
    <For each={list.rows()} keyed={false}>{(row, index) => <text>{row().label}{index}</text>}</For>
  </view>;
}

const Theme = createContext('default');
const UI = { Child };
const Async = lazy(async () => ({ default: Child }));
const Named = lazy(async () => ({ Label: Child }), { export: 'Label' });
const props: ComponentProps<typeof Child> = { value: 1 };
const nativeProps: ComponentProps<{ value: NumberConstructor }> = { value: 1 };
// @ts-expect-error Solid component prop extraction retains value types
const invalidExtracted: ComponentProps<typeof Child> = { value: 'wrong' };
const Wrapper: ParentComponent = props => <>{children(() => props.children)()}</>;
const Typed: Component<{ value: number }> = Child;

export function Solid2Types() {
  const [source] = createSignal(1);
  const [derived] = createSignal(() => source() * 2);
  const [store] = createStore({ amount: 1 });
  const projected = createProjection(() => [{ id: 'a', amount: store.amount }], [], { key: 'id' });
  const [optimistic, setOptimistic] = createOptimistic(() => source());
  const [optimisticStore, setOptimisticStore] = createOptimisticStore(() => ({ amount: store.amount }), { amount: 0 });
  const resource = createMemo(async () => String(source()));
  const save = action(function* () {
    setOptimistic(2); setOptimisticStore(draft => { draft.amount = 2; });
    yield Promise.resolve();
  });
  const selected = omit(merge({ ...props, ignored: true }, () => ({ value: source() })), 'ignored');
  const low = createErrorBoundary(() => createLoadingBoundary(() => resource(), () => 'pending'), error => String(error()));
  const reveal = createRevealOrder(() => low, { order: () => 'together' });
  return <Theme value="mini"><Wrapper>
    <UI.Child {...selected} /><Typed {...props} /><text>{derived()}{projected[0].amount}{optimistic()}{optimisticStore.amount}</text>
    <button {...{ disabled: false, onTap: () => save() }}>save</button>
    <Switch fallback="empty"><Match when={source() > 0}>{value => <text>{String(value())}</text>}</Match></Switch>
    <Repeat count={source()}>{index => <text>{index}</text>}</Repeat>
    <Errored fallback={(error, reset) => <button onTap={reset}>{String(error())}</button>}>
      <Reveal order="sequential" collapsed><Loading on={source()} fallback="pending">
        <Async value={1} /><Named value={1} /><text>{resource()}{reveal}</text>
      </Loading></Reveal>
    </Errored>
  </Wrapper></Theme>;
}
// @ts-expect-error member expressions and spreads do not erase component prop types
const invalidSpread = <UI.Child {...{ value: 'bad' }} />;
// @ts-expect-error async component preserves its prop type
const invalidLazy = <Async value="bad" />;
// @ts-expect-error only upstream reveal orders are accepted
const invalidOrder = <Reveal order="reverse" />;
// @ts-expect-error Repeat children receive a number, not an accessor
const invalidRepeat = <Repeat count={2}>{index => <text>{index()}</text>}</Repeat>;

const SharedTheme: GlobalContext<string> = createGlobalContext('light');
const pageSwitchConfig: PageConfig = { listenPageScroll: true, canShareToOthers: false, canShareToTimeline: true };
export function RezorEnhancementTypes() {
  const [theme] = createSignal('dark');
  const readTheme = useGlobalContext(SharedTheme);
  useGlobalContext(SharedTheme, theme);
  useGlobalContext(SharedTheme, 'static');
  const host: HostContext = useHostContext();
  host.triggerEvent?.('done', { theme: readTheme(), config: pageSwitchConfig });
  host.createSelectorQuery?.();
  host.getPageId?.();
  // @ts-expect-error HostContext intentionally excludes setData
  const badSetData = host.setData;
  // @ts-expect-error HostContext intentionally excludes groupSetData
  const badGroupSetData = host.groupSetData;
  onPullDownRefresh(() => {});
  onReachBottom(() => {});
  onPageScroll(opt => opt.scrollTop);
  onShareAppMessage(opt => ({ title: opt.from, path: '/pages/home/index' }));
  onShareTimeline(() => ({ title: 'timeline' }));
  onAddToFavorites(opt => ({ title: opt.webviewUrl ?? '' }));
  onResize(opt => opt.size.windowWidth);
  onTabItemTap(opt => opt.pagePath);
  onSaveExitState(() => ({ data: { ok: true } }));
  onRouteDone(() => {});
  onMove(() => {});
  onError(err => err);
  return <text>{readTheme()}{String(badSetData)}{String(badGroupSetData)}</text>;
}

export function Solid205AlignmentTypes() {
  const list = createList([{ id: '1', label: 'row' }], { key: 'id' });
  // ComponentProps<'tag'> extracts full intrinsic types; narrow with Pick<> when spreading onto native tags.
  const fullBtnProps: ComponentProps<'button'> = { disabled: false, catchTap: (event: MiniEvent) => event.type };
  const btnSpread: Pick<ComponentProps<'button'>, 'disabled' | 'catchTap'> = {
    disabled: fullBtnProps.disabled,
    catchTap: fullBtnProps.catchTap,
  };
  const pickerSpread: Pick<ComponentProps<'picker'>, 'mode' | 'range' | 'onCancel'> = {
    mode: 'selector',
    range: ['a', 'b'],
    onCancel: () => {},
  };
  // VirtualForProps<T> describes the JSX contract (compile-time requires numeric literals & nested row arrow, no spread).
  const checkVfProps = (p: VirtualForProps<{ id: string; label: string }>) => p.height;
  const nonFnValue: NoFn<string> = 'ok';
  const noop = (event: MiniEvent) => event.type;
  // @ts-expect-error ComponentProps<'button'> enforces button prop types
  const badBtnProp: ComponentProps<'button'> = { disabled: 'yes' };
  // @ts-expect-error catchTap must be a function
  const badCatch = <button catchTap="nope" />;
  // @ts-expect-error NativeAttributes custom event names must start with uppercase after on/catch
  const badLowerEvent = <typed-counter value={1} onfoo={noop} />;
  // @ts-expect-error NativeAttributes rejects lowercase catch* and hyphen directly after on/catch
  const badLowerCatch = <typed-counter value={1} catchfoo={noop} />;
  // @ts-expect-error NativeAttributes type rejects hyphen directly after on/catch
  const badDashEvent: NativeAttributes<{ value: number }> = { value: 1, 'on-tap': noop };
  // @ts-expect-error VirtualFor requires height
  const badVf = <VirtualFor each={list.rows()} itemHeight={40}>{row => <text>{row.label}</text>}</VirtualFor>;
  // @ts-expect-error VirtualFor itemHeight must be a number
  const badVfHeight = <VirtualFor each={list.rows()} itemHeight="40" height={200}>{row => <text>{row.label}</text>}</VirtualFor>;
  // @ts-expect-error onGetPhoneNumber must be a function
  const badPhoneHandler = <button open-type="getPhoneNumber" onGetPhoneNumber="nope" />;
  return (
    <form onSubmit={noop} catchReset={noop}>
      <button {...btnSpread}>{nonFnValue}</button>
      <button
        open-type="getPhoneNumber"
        onGetPhoneNumber={noop}
        catchGetPhoneNumber={noop}
        onGetRealtimePhoneNumber={noop}
        onAgreePrivacyAuthorization={noop}
        onGetUserInfo={noop}
        onContact={noop}
        onOpenSetting={noop}
        onLaunchApp={noop}
        onChooseAvatar={noop}
        onError={noop}
        catchError={noop}
      >
        verify
      </button>
      <typed-counter value={1} catchValueChange={noop} onItem-select={noop} catchItem-select={noop} />
      <picker {...pickerSpread} />
      <textarea placeholder="note" auto-height />
      <image src="/a.png" catchLoad={noop} catchError={noop} />
      <swiper indicator-dots circular catchTransition={noop} catchAnimationFinish={noop}>
        <swiper-item><switch checked /></swiper-item>
      </swiper>
      <navigator url="/pages/b/index" catchSuccess={noop} catchFail={noop} catchComplete={noop} />
      <canvas type="2d" catchError={noop} />
      <video src="/a.mp4" catchPlay={noop} catchPause={noop} catchEnded={noop} catchTimeUpdate={noop} catchError={noop} />
      <web-view src="https://example.com" catchMessage={noop} catchLoad={noop} catchError={noop} />
      <cover-image src="/a.png" catchLoad={noop} catchError={noop} />
      <page-container show catchEnter={noop} catchLeave={noop} catchAfterEnter={noop} catchAfterLeave={noop} />
      <VirtualFor each={list.rows()} itemHeight={40} height={200} overscan={2}>{row => <text>{row.label}</text>}</VirtualFor>
      {String(checkVfProps({ each: list.rows(), itemHeight: 40, height: 200, children: row => <text>{row.label}</text> }))}
      {String(badBtnProp)}{String(badCatch)}{String(badPhoneHandler)}{String(badLowerEvent)}{String(badLowerCatch)}{String(badDashEvent)}{String(badVf)}{String(badVfHeight)}
    </form>
  );
}

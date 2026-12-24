import {
  children, createContext, createMemo, createSignal, Errored, lazy, Loading,
  createEffect, Match, onCleanup, Repeat, Reveal, Switch, useContext,
} from 'solid-js';
import { createErrorBoundary, createLoadingBoundary } from '@solidjs/signals';
import { onShow } from '@solid-mini/solid-mini';

const test = (globalThis as any).__test;
const Theme = createContext('default');
const UI = { Label: (props: { value: string }) => <text id="spread">{props.value}:{useContext(Theme)}</text> };
const FragmentValue = (props: { value: string }) => <>{props.value}</>;

function Collect(props: { children?: any }) {
  const list = children(() => props.children);
  test.childCount = () => list.toArray().length;
  return <>{list()}</>;
}
function Deferred(props: { name: string }) {
  onCleanup(() => test.cleanups.push(props.name));
  onShow(() => test.shows.push(props.name));
  const result = createMemo(() => new Promise<string>((resolve, reject) => {
    test[`resolve${props.name}`] = resolve;
    test[`reject${props.name}`] = reject;
  }));
  createEffect(result, value => { test.writes[props.name] = value; });
  return <text id={props.name}>{result()}</text>;
}
export default function Solid2() {
  const [mode, setMode] = createSignal(0);
  const [count, setCount] = createSignal(2);
  const [value, setValue] = createSignal('first');
  const [fault, setFault] = createSignal(false);
  const [order, setOrder] = createSignal<'natural' | 'together' | 'sequential'>('sequential');
  const [collapsed, setCollapsed] = createSignal(false);
  const [visible, setVisible] = createSignal(true);
  const [version, setVersion] = createSignal(0);
  const [invalid, setInvalid] = createSignal(0);
  test.setInvalid = setInvalid;
  const native = (): { id: string; disabled?: boolean; onTap?: () => void } => invalid() === 4
    ? { id: 'native-spread', extra: true } as any
    : { id: 'native-spread', disabled: mode() === 2,
      onTap: mode() === 1 ? undefined : () => { test.clicked = value(); } };
  const refreshed = createMemo(() => {
    version();
    return new Promise<string>((resolve, reject) => { test.resolveRefresh = resolve; test.rejectRefresh = reject; });
  });
  test.setMode = setMode; test.setCount = setCount; test.setValue = setValue; test.setFault = setFault;
  test.setOrder = setOrder; test.setCollapsed = setCollapsed; test.setVisible = setVisible; test.setVersion = setVersion;
  const Async = lazy(() => new Promise<any>(resolve => { test.load = () => resolve({ default: () => <text id="lazy">loaded</text> }); }));
  const Named = lazy(() => import('./solid2-lazy.js'), { export: 'Named' });
  test.preload = () => Named.preload();
  const check = () => { if (fault()) throw new Error('broken'); return 'healthy'; };
  const low = createErrorBoundary(() => createLoadingBoundary(() => <text id="low">{refreshed()}</text>,
    () => <text id="low-pending">pending low</text>), error => <text id="low-error">{String(error())}</text>);
  return <view>
    <Theme value="mini"><UI.Label value="overridden" {...{ get value() { return value(); } }} /></Theme>
    <text id="fragment"><FragmentValue value={value()} /></text>
    <Switch fallback={<text id="switch">none</text>}>
      {/* comments are not children */}
      <Match when={mode() === 1}><text id="switch">one</text></Match>
      <Match when={mode() === 2}><text id="switch">two</text></Match>
    </Switch>
    <Repeat count={count()} from={3} fallback={<text id="repeat-empty">empty</text>}>
      {index => <text>{index}</text>}
    </Repeat>
    <Collect><><text>alpha</text><text>beta</text></></Collect>
    <Errored fallback={(error, reset) => { test.reset = reset; return <text id="error">{String(error())}</text>; }}>
      <text id="health">{check()}</text>
    </Errored>
    <Errored fallback={error => <text id="outer-error">{String(error())}</text>}>
      <Errored fallback={_error => { throw new Error('fallback failed'); }}><text>{check()}</text></Errored>
    </Errored>
    {low}
    <button id="dynamic-event" onTap={value() === 'first' ? () => { test.clicked = 'first'; } : undefined}>event</button>
    <Errored fallback={error => <text id="invalid-error">{String(error())}</text>}>
      <view data-value={invalid() === 2 ? (() => {}) as any : 'valid'}>
        <text>{invalid() === 1 ? {} as any : 'valid'}</text>
        <button id="overridden" {...native()} loading={false} onLongPress={invalid() === 3 ? 'bad' as any : undefined}>spread</button>
      </view>
    </Errored>
    <Loading fallback={<text id="lazy-fallback">lazy pending</text>}><Async /></Loading>
    <Loading fallback={<text id="named-pending">pending named</text>}><Named value={value()} /></Loading>
    <Loading on={version()} fallback={<text id="refresh-fallback">refresh pending</text>}>
      <text id="refreshed">{refreshed()}</text>
    </Loading>
    <Reveal order={order()} collapsed={collapsed()}>
      <Loading fallback={<text id="fallbackA">pending A</text>}><Deferred name="A" /></Loading>
      <Loading fallback={<text id="fallbackB">pending B</text>}><Deferred name="B" /></Loading>
    </Reveal>
    {() => visible() ? <Errored fallback={(error) => <text id="async-error">{String(error())}</text>}>
      <Loading fallback={<text id="fallbackC">pending C</text>}><Deferred name="C" /></Loading>
    </Errored> : null}
  </view>;
}

import { createContext, createSignal, onSettled, Show, useContext, type Element } from 'solid-js';
import { onShow } from '@solid-mini/solid-mini';
const Theme = createContext<string>();

function Wrapper(props: { children: Element }) {
  return <view id="wrapper">{props.children}</view>;
}

function Counter(props: { step: number }) {
  globalThis.__test.mounts++;
  const [count, setCount] = createSignal(0);
  const theme = useContext(Theme);
  globalThis.__test.writeOld = setCount;
  onSettled(() => () => globalThis.__test.cleanups++);
  onShow(() => globalThis.__test.shows++);
  return <view id="counter">
    <text id="count">{count()}</text>
    <text id="step">{props.step}</text>
    <text id="theme">{theme}</text>
    <button id="increment" onTap={() => setCount(n => n + props.step)}>Increment</button>
  </view>;
}

export default function Home() {
  const [step, setStep] = createSignal(1);
  const [visible, setVisible] = createSignal(true);
  globalThis.__test.setStep = setStep;
  globalThis.__test.setVisible = setVisible;
  return <Theme value="warm">
    <Wrapper>
      <text id="query">{propsQuery()}</text>
      <button id="step-up" onTap={() => setStep(n => n + 1)}>Step</button>
      <button id="toggle" onTap={() => setVisible(value => !value)}>Toggle</button>
      <Show when={visible()} fallback={<text id="empty">Hidden</text>}>
        <Counter step={step()} />
      </Show>
    </Wrapper>
  </Theme>;
}

function propsQuery() { return 'ready'; }

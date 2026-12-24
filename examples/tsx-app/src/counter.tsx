import { createSignal, onSettled } from 'solid-js';
import { onAttached, onDetached, useInstance } from '@solid-mini/solid-mini';
import CounterLabel from './CounterLabel.js';

export default function Counter(props: { value: number; settings: Record<string, unknown> }) {
  const host = useInstance();
  const [local, setLocal] = createSignal(0);
  onAttached(() => { setLocal(1); getApp().events.push('attached'); });
  onDetached(() => getApp().events.push('detached'));
  onSettled(() => () => getApp().events.push('cleanup'));
  return <view class="native-card">
    <slot name="heading" />
    <CounterLabel value={props.value} local={local()} />
    <button id="native-increment" onTap={() => {
      setLocal(n => n + 1);
      host.triggerEvent?.('change', { value: props.value + Number(props.settings.step ?? 1) });
    }}>组件内 +{String(props.settings.step)}</button>
    <slot />
  </view>;
}

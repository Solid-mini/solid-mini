import { onCleanup } from 'solid-js';

export function Named(props: { value: string }) {
  onCleanup(() => { (globalThis as any).__test.namedCleaned = true; });
  return <text id="named-lazy">{props.value}</text>;
}

import { For } from 'solid-js';
import { createList } from '@solid-mini/solid-mini';
declare const __bench: { count: number; update(value: number): void };

export default function List() {
  const rows = createList(Array.from({ length: __bench.count }, (_, id) => ({ id, value: id })),
    { key: 'id' });
  __bench.update = value => rows.update(Math.floor(__bench.count / 2), { value });
  return <view><For each={rows.rows()}>{row => <text class="row" data-id={row.id} data-value={row.value}>{row.value}</text>}</For></view>;
}

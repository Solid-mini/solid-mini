import { createList, type ListState } from '../src/index.js';

interface Coupon { id: number; amount: number; info: { label: string } }
const list: ListState<Coupon, 'id'> = createList<Coupon, 'id'>([], {
  key: 'id',
});
list.append({ id: 1, amount: 10, info: { label: 'A' } });
list.update(1, row => ({ amount: row.amount + 1 }));
list.replace([]);
const changes: number[] | null = list.takeChanges();
const committed = list.committedRows();
void changes; void committed;
// @ts-expect-error key type is numeric
list.update('1', { amount: 2 });
// @ts-expect-error keys are changed only by replace
list.update(1, { id: 2 });
// @ts-expect-error wrong field value
list.update(1, { amount: '2' });
// @ts-expect-error fields is no longer a list option
createList<Coupon, 'id'>([], { key: 'id', fields: ['amount'] });
// @ts-expect-error readonly rows
list.rows().push({ id: 1, amount: 1, info: { label: 'A' } });
// @ts-expect-error nested readonly fields
list.rows()[0].info.label = 'B';

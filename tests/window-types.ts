import { bindVirtualWindow, createSignal, VirtualFor, visibleRange } from '../src/index.js';

const range: ReturnType<typeof visibleRange> = visibleRange(10, 0, 40, 200, 2);
void range;
const [scroll] = createSignal(0);
bindVirtualWindow(() => [{ id: 1, amount: 1 }], () => null, scroll,
  { itemHeight: 40, viewport: 200 }, row => [row.id, row.amount]);

// @ts-expect-error VirtualFor is compiled to WXML and takes no arguments
VirtualFor(1);
// @ts-expect-error item height is a number
bindVirtualWindow(() => [], () => null, scroll, { itemHeight: '40', viewport: 200 }, row => [row]);

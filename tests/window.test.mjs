import test from 'node:test';
import assert from 'node:assert/strict';
import { createList, createSignal, bindVirtualWindow, visibleRange, flush } from '../dist/index.js';

test('visibleRange keeps a constant window and the rest as padding', () => {
  assert.deepEqual(visibleRange(100, 0, 40, 200, 2), { start: 0, end: 9, padTop: 0, padBottom: 3640 });
  assert.deepEqual(visibleRange(100, 400, 40, 200, 2), { start: 8, end: 17, padTop: 320, padBottom: 3320 });
  assert.deepEqual(visibleRange(5, 1000, 40, 200, 2), { start: 5, end: 5, padTop: 200, padBottom: 0 });
});

test('bindVirtualWindow keeps offscreen edits out of the row array', () => {
  const list = createList(Array.from({ length: 40 }, (_, id) => ({ id, name: `n${id}` })), { key: 'id' });
  const [scroll, setScroll] = createSignal(0);
  const win = bindVirtualWindow(() => list.peekRows(), () => list.takeChanges(), scroll,
    { itemHeight: 20, viewport: 80, overscan: 1 }, row => [row.id, row.name]);
  flush();
  const first = win.rows();
  // viewport 80 / 20 = 4, plus overscan 1 on each side, but start is clamped at 0: span = 4+2 = 6.
  assert.equal(first.length, 6);
  assert.equal(win.padTop(), 0);
  assert.equal(win.padBottom(), (40 - 6) * 20);
  const held = first;
  list.update(30, { name: 'off' });
  flush();
  assert.equal(win.rows(), held, 'Offscreen edit reuses the window array');
  list.update(1, { name: 'on' });
  flush();
  assert.notEqual(win.rows(), held);
  assert.equal(win.rows()[1][1], 'on');
  assert.equal(win.rows()[0], held[0], 'Untouched rows keep their tuple');
  setScroll(200);
  flush();
  assert.equal(win.padTop(), visibleRange(40, 200, 20, 80, 1).padTop);
  assert.equal(win.rows().length, visibleRange(40, 200, 20, 80, 1).end - visibleRange(40, 200, 20, 80, 1).start);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createList, flush, createRoot, createMemo, createEffect, getOwner } from '../dist/index.js';
import { isDisposed } from '@solidjs/signals';

const options = { key: 'id' };
const fixture = () => [{ id: 1, amount: 10, label: 'A' }, { id: 2, amount: 20, label: 'B' }];
function rooted(initial = fixture(), config = options) {
  let list;
  const dispose = createRoot(dispose => { list = createList(initial, config); return dispose; });
  return { list, dispose };
}

test('same-key replacement reuses row identity and new objects stay input-isolated', () => {
  const input = fixture();
  const { list: list2, dispose } = rooted(input);
  const row = list2.rows()[0];
  input[0].amount = 999;
  list2.replace(fixture().map(value => ({ ...value, amount: value.amount + 1 })));
  flush();
  assert.equal(list2.rows()[0], row);
  assert.equal(list2.committedRows()[0].amount, 11);
  assert.equal(list2.committedRows()[1].amount, 21);
  list2.update(1, { label: 'C' });
  flush();
  assert.equal(list2.committedRows()[0].amount, 11);
  assert.equal(list2.peekRows()[0].label, 'C');
  dispose();
});

test('helper rejects ambiguous keys and invalid patches without corrupting pending state', () => {
  assert.throws(() => createList([{ id: 1 }, { id: 1 }], { key: 'id' }), /Duplicate/);
  const { list, dispose } = rooted();
  list.update(1, { amount: 11 });
  assert.throws(() => list.update(1, { id: 7, amount: 99 }), /cannot change/);
  assert.throws(() => list.replace([{ id: 1, amount: 77 }, { id: 1, amount: 88 }]), /Duplicate/);
  assert.throws(() => list.append({ id: 3, amount: 30 }, { id: 2, amount: 99 }), /Duplicate/);
  assert.throws(() => list.update(1, { amount: NaN }), /JSON/);
  assert.equal(list.update(77, { amount: 1 }), false);
  flush();
  assert.deepEqual(list.committedRows().map(row => ({ id: row.id, amount: row.amount })), [{ id: 1, amount: 11 }, { id: 2, amount: 20 }]);
  list.append({ id: 3, amount: 30, label: 'C' }); list.update(3, { amount: 31 }); list.remove(2); flush();
  assert.deepEqual(list.committedRows().map(row => ({ id: row.id, amount: row.amount })), [{ id: 1, amount: 11 }, { id: 3, amount: 31 }]);
  dispose();
});

test('configuration rejects unsafe keys and invalid rows', () => {
  assert.throws(() => createList([{ id: 1 }], { key: '__proto__' }), /Invalid list key/);
  assert.throws(() => createList(Array(2), options), /rows must be objects/);
});

test('nested list updates apply every field of both rows', () => {
  const { list, dispose } = rooted();
  list.update(1, row => {
    list.update(2, { amount: 20, label: 'BB' });
    return { amount: row.amount + 1, label: 'AA' };
  });
  assert.equal(list.peekRows()[0].amount, 11);
  assert.equal(list.peekRows()[0].label, 'AA');
  assert.equal(list.peekRows()[1].amount, 20);
  assert.equal(list.peekRows()[1].label, 'BB');
  const { list: again, dispose: disposeAgain } = rooted();
  const patch = {};
  Object.defineProperty(patch, 'label', { enumerable: true, get() { return 'AA'; } });
  Object.defineProperty(patch, 'amount', {
    enumerable: true,
    get() { again.update(2, { amount: 20, label: 'BB' }); return 11; },
  });
  again.update(1, patch);
  assert.equal(again.peekRows()[0].amount, 11);
  assert.equal(again.peekRows()[0].label, 'AA');
  assert.equal(again.peekRows()[1].amount, 20);
  assert.equal(again.peekRows()[1].label, 'BB');
  dispose(); disposeAgain();
});

test('change cursors are independent and idle lists do not queue index growth', () => {
  const list = createList(fixture(), options);
  for (let i = 0; i < 1000; i++) list.update(1, { amount: i });
  const first = list.subscribeChanges();
  const second = list.subscribeChanges();
  assert.equal(first(), null);
  assert.equal(second(), null);
  list.update(2, { amount: 21 });
  assert.deepEqual(first(), [1]);
  assert.deepEqual(second(), [1]);
  assert.equal(list.takeChanges(), null);
  list.update(2, { amount: 22 });
  assert.deepEqual(list.takeChanges(), [1]);
});

test('dirty indexes record row edits and a structural edit returns null to every cursor', () => {
  const list = createList(fixture(), options);
  const stop = list.subscribeChanges();
  assert.equal(stop(), null);
  list.update(2, { amount: 21 });
  assert.deepEqual(stop(), [1]);
  list.update(1, { amount: 11 });
  assert.deepEqual(stop(), [0]);
  list.update(1, { amount: 12 });
  assert.deepEqual([...new Set(stop())], [0]);
  assert.deepEqual(stop(), []);
  list.append({ id: 3, amount: 30, label: 'C' });
  assert.equal(stop(), null);
  list.update(3, { amount: 31 });
  assert.deepEqual(stop(), [2]);
});

test('rows keep one reference for untracked and tracked reads and a mistaken write cannot reach the mirror', () => {
  let list, untracked;
  const dispose = createRoot(dispose => {
    list = createList(fixture(), options);
    untracked = list.rows()[0];
    const tracked = createMemo(() => list.rows()[0])();
    assert.equal(tracked, untracked);
    assert.notEqual(untracked, list.committedRows()[0]);
    return dispose;
  });
  untracked.amount = 999;
  assert.equal(list.rows()[0].amount, 10);
  assert.equal(list.peekRows()[0].amount, 10);
  list.update(1, { amount: 11, label: 'Z' });
  assert.equal(list.committedRows()[0].amount, 10);
  assert.equal(list.rows()[0].label, 'A');
  assert.equal(list.peekRows()[0].amount, 11);
  flush();
  assert.equal(list.committedRows()[0].amount, 11);
  assert.equal(list.rows()[0].label, 'Z');
  assert.equal(list.rows()[0], untracked);
  assert.throws(() => list.update(1, row => { row.amount = 5; return { amount: 7 }; }), /readonly/);
  flush();
  assert.equal(list.rows()[0].amount, 11);
  assert.equal(list.peekRows()[0].amount, 11);
  dispose();
});

test('rows() enumerates like a readonly array and changes identity when the structure changes', () => {
  let list, updates = 0, seen;
  const dispose = createRoot(dispose => {
    list = createList(fixture(), options);
    const view = createMemo(() => list.rows());
    seen = view();
    createEffect(() => view(), next => { updates++; seen = next; });
    return dispose;
  });
  flush();
  assert.deepEqual(Object.keys(list.rows()), ['0', '1']);
  assert.deepEqual(Object.values(list.rows()).map(row => row.id), [1, 2]);
  assert.equal(Object.values(list.rows())[0], list.rows()[0]);
  assert.equal('-1' in list.rows(), false);
  assert.equal('2' in list.rows(), false);
  assert.equal('0' in list.rows(), true);
  assert.throws(() => { list.rows()[0] = list.rows()[1]; });
  const baseline = updates;
  const initial = list.rows();
  list.append({ id: 3, amount: 30, label: 'C' });
  flush();
  assert.notEqual(list.rows(), initial);
  assert.equal(seen, list.rows());
  assert.equal(seen.length, 3);
  assert.equal(updates, baseline + 1);
  const appended = list.rows();
  list.remove(3);
  flush();
  assert.notEqual(list.rows(), appended);
  assert.equal(seen.length, 2);
  assert.equal(updates, baseline + 2);
  const removed = list.rows();
  list.replace([fixture()[0]]);
  flush();
  assert.notEqual(list.rows(), removed);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].id, 1);
  assert.equal(updates, baseline + 3);
  dispose();
});

test('a saved rows() view keeps its length and elements after later structure edits', () => {
  const list = createList(fixture(), options);
  const prev = list.rows();
  const first = prev[0];
  const second = prev[1];
  list.append({ id: 3, amount: 30, label: 'C' });
  flush();
  assert.equal(prev.length, 2);
  assert.equal(prev[0], first);
  assert.equal(prev[1], second);
  assert.equal(prev[0].id, 1);
  assert.equal(prev[1].amount, 20);
  assert.equal(list.rows().length, 3);
  assert.notEqual(list.rows(), prev);
  list.remove(2);
  flush();
  assert.equal(prev.length, 2);
  assert.equal(prev[0], first);
  assert.equal(prev[1], second);
  assert.equal(list.rows().length, 2);
  assert.equal(list.rows()[0].id, 1);
  assert.notEqual(list.rows(), prev);
  list.replace([{ id: 9, amount: 1, label: 'Z' }]);
  flush();
  assert.equal(prev.length, 2);
  assert.equal(prev[0].id, 1);
  assert.equal(prev[1].id, 2);
  assert.equal(list.rows().length, 1);
  assert.equal(list.rows()[0].id, 9);
  assert.notEqual(list.rows(), prev);
});

test('deterministic mixed updates replay correctly on owned rows', () => {
  for (const seed of [1, 17, 12345]) {
    let randomState = seed, nextId = 3, expected = fixture();
    const random = max => { randomState = (Math.imul(randomState, 1664525) + 1013904223) >>> 0; return randomState % max; };
    const { list, dispose } = rooted();
    for (let step = 0; step < 160; step++) {
      const operation = random(5);
      if (operation < 2 && expected.length) {
        const item = expected[random(expected.length)]; item.amount = random(100);
        list.update(item.id, { amount: item.amount });
      } else if (operation === 2) {
        const item = { id: nextId++, amount: random(100), label: 'new' };
        expected.push(item); list.append(item);
      } else if (operation === 3 && expected.length) {
        const [item] = expected.splice(random(expected.length), 1); list.remove(item.id);
      } else { expected.reverse(); list.replace(expected); }
      if (random(3)) flush();
    }
    flush();
    assert.deepEqual(JSON.parse(JSON.stringify(list.peekRows())), expected, `seed ${seed} peek`);
    assert.deepEqual(JSON.parse(JSON.stringify(list.committedRows())), expected, `seed ${seed} committed`);
    dispose();
  }
});

test('unowned createList drains updates on settle and deep rowView blocks nested mutations', () => {
  const list = createList([{ id: 1, amount: 10, meta: { count: 1 } }], options);
  const seen = [];
  const dispose = createRoot(dispose => {
    createEffect(() => list.rows()[0].amount, value => { seen.push(value); });
    return dispose;
  });
  flush();
  assert.deepEqual(seen, [10]);
  list.update(1, { amount: 25 });
  assert.equal(list.rows()[0].amount, 10);
  flush();
  assert.equal(list.rows()[0].amount, 25);
  assert.equal(list.committedRows()[0].amount, 25);
  assert.deepEqual(seen, [10, 25]);
  assert.throws(() => list.update(1, row => { row.meta.count = 99; return {}; }), /readonly/);
  assert.equal(list.peekRows()[0].meta.count, 1);
  // The same live object keeps one proxy identity, and prototype edits are blocked too.
  list.update(1, row => {
    assert.equal(row.meta, row.meta);
    assert.throws(() => Object.setPrototypeOf(row.meta, null), /readonly/);
    return {};
  });
  dispose();
});

test('a disposed cursor owner is detected through the public isDisposed API', () => {
  const list = createList(fixture(), options);
  let owner;
  const dispose = createRoot(dispose => {
    owner = getOwner();
    assert.equal(isDisposed(owner), false);
    assert.equal(list.takeChanges(), null);
    return dispose;
  });
  list.update(1, { amount: 11 });
  dispose();
  assert.equal(isDisposed(owner), true, '@solidjs/signals isDisposed must see disposed owners in this build');
  // The evicted cursor no longer receives index notifications; updates still commit for live readers.
  list.update(2, { amount: 22 });
  flush();
  assert.equal(list.committedRows()[1].amount, 22);
});

test('structural edits evict disposed takeChanges cursors without disrupting live readers', () => {
  const list = createList(fixture(), options);
  const disposedOwners = [];
  for (let i = 0; i < 3; i++) {
    const dispose = createRoot(dispose => {
      disposedOwners.push(getOwner());
      assert.equal(list.takeChanges(), null);
      return dispose;
    });
    dispose();
  }
  for (const owner of disposedOwners) {
    assert.equal(isDisposed(owner), true);
  }
  const seen = [];
  const stopLive = createRoot(dispose => {
    createEffect(() => ({ dirty: list.takeChanges() }), ({ dirty }) => { seen.push(dirty); });
    return dispose;
  });
  flush();
  assert.deepEqual(seen, [null]);

  // Structural edits alone (without field update()) evict disposed cursors and still notify live readers.
  list.append({ id: 3, amount: 30, label: 'C' });
  flush();
  list.remove(1);
  flush();
  list.replace([{ id: 10, amount: 100, label: 'X' }]);
  flush();
  list.update(10, { amount: 101 });
  flush();
  assert.deepEqual(seen, [null, null, null, null, [0]]);
  stopLive();

  // After all cursors are disposed, structural edits cleanly evict the last subscriber.
  list.append({ id: 11, amount: 110, label: 'Y' });
  flush();
  assert.equal(list.committedRows().length, 2);
});

test('committedRows tracked read with active row field signals stays unowned in dev mode and subscribeChanges cleanup preserves takeChanges', () => {
  const list = createList([{ id: 1, amount: 10 }, { id: 2, amount: 20 }], options);
  const seen = [];
  const stop = createRoot(dispose => {
    createEffect(() => list.rows()[0].amount, value => { seen.push(`row:${value}`); });
    const memo = createMemo(() => {
      list.takeChanges();
      return list.committedRows()[0].amount;
    });
    createEffect(memo, value => { seen.push(`memo:${value}`); });
    return dispose;
  });
  flush();
  assert.deepEqual(seen, ['row:10', 'memo:10']);
  list.update(1, { amount: 25 });
  flush();
  assert.deepEqual(seen, ['row:10', 'memo:10', 'row:25', 'memo:25']);
  stop();

  // subscribeChanges cleanup on the same owner must not remove takeChanges cursor from cursors map
  const list2 = createList(fixture(), options);
  let sub;
  const seenSame = [];
  const stopSameOwner = createRoot(dispose => {
    sub = list2.subscribeChanges();
    assert.equal(sub(), null);
    createEffect(() => ({ dirty: list2.takeChanges() }), ({ dirty }) => { seenSame.push(dirty); });
    return dispose;
  });
  flush();
  assert.deepEqual(seenSame, [null]);
  list2.update(1, { amount: 15 });
  flush();
  assert.deepEqual(seenSame, [null, [0]]);
  assert.deepEqual(sub(), [0]);
  stopSameOwner();
  list2.update(2, { amount: 25 });
  flush();
  assert.equal(list2.committedRows()[1].amount, 25);
});

test('update skips firing field signals when cloned JSON array/object fields are structurally identical', () => {
  let tagRuns = 0;
  let flagRuns = 0;
  let list;
  const dispose = createRoot(end => {
    list = createList([{ id: 1, flag: false, tags: ['a', 'b'], meta: { n: 1 } }], { key: 'id' });
    createEffect(() => list.rows()[0].tags, () => { tagRuns++; });
    createEffect(() => list.rows()[0].flag, () => { flagRuns++; });
    return end;
  });
  flush();
  const baseTags = tagRuns;
  const baseFlags = flagRuns;
  list.update(1, { flag: true, tags: ['a', 'b'], meta: { n: 1 } });
  flush();
  assert.equal(tagRuns, baseTags, 'structurally identical array should not re-trigger field observer');
  assert.equal(flagRuns, baseFlags + 1, 'changed primitive field should trigger observer');
  list.update(1, { tags: ['a', 'c'] });
  flush();
  assert.equal(tagRuns, baseTags + 1, 'modified array should trigger field observer');
  dispose();
});

test('createList keeps committed and mirror isolated for nested arrays/objects after update() (A-P2-2)', () => {
  let seen = 0;
  const list = createList([{ id: 1, tags: ['a'] }], { key: 'id' });
  createRoot(() => {
    createEffect(() => list.rows()[0].tags, () => { seen++; });
  });
  flush();
  assert.equal(seen, 1);

  list.update(1, { tags: ['a', 'b'] });
  flush();
  assert.equal(seen, 2);

  // Even if caller unsafely mutates the nested array read from committed row, mirror stays isolated
  list.rows()[0].tags.push('hacked');
  assert.deepEqual(list.peekRows()[0].tags, ['a', 'b']);

  list.update(1, { tags: ['a', 'b', 'c'] });
  flush();
  assert.equal(seen, 3);
  assert.deepEqual(list.rows()[0].tags, ['a', 'b', 'c']);
});

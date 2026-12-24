import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildPage } from '../compiler/index.mjs';
import { tsxGuest } from './helpers/tsx-guest.mjs';

const temporary = await mkdtemp(path.join(tmpdir(), 'solid-mini-rec-'));
const isDev = process.execArgv.includes('--conditions=development');
test.after(() => rm(temporary, { recursive: true, force: true }));

async function hasRecursiveHelper(built) {
  const wxml = await readFile(built.wxml, 'utf8');
  const json = JSON.parse(await readFile(built.wxml.replace(/\.wxml$/, '.json'), 'utf8'));
  const hasTemplate = /<template name="sm_recursive">/.test(wxml);
  const hasUsing = Object.hasOwn(json.usingComponents ?? {}, 'sm-internal-node');
  assert.equal(hasTemplate, hasUsing, 'sm_recursive template and sm-internal-node usingComponents must agree');
  return hasTemplate;
}

test('recursion analysis fails closed on mutual non-JSX wrappers, prop aliases, bare refs, spreads, escaping JSX, opaque ops, and .ts->.tsx barrels', async () => {
  // 1. Mutual recursion through a non-JSX wrapper function `A -> B -> A`
  {
    const dir = path.join(temporary, 'mutual-non-jsx');
    await mkdir(dir, { recursive: true });
    const entry = path.join(dir, 'page.tsx');
    await writeFile(entry, `
      function A(props: { d: number }): any { return B(props); }
      function B(props: { d: number }) {
        return <view>{props.d > 0 ? A({ d: props.d - 1 }) : 'done'}</view>;
      }
      export default function Page() { return <B d={2} />; }
    `);
    const built = await buildPage({ entry, outdir: path.join(dir, 'out'), development: isDev });
    assert.equal(await hasRecursiveHelper(built), true, 'Mutual recursion via non-JSX wrapper must emit .recursive/');
    const g = tsxGuest(built); g.flush();
    assert.match(g.render(), /done/);
    g.unload(); assert.deepEqual(g.errors, []);
  }

  // 2. Indirect self-nesting via aliased `props.children` (`const c = props.children` and `const { children } = props`)
  {
    const dir = path.join(temporary, 'prop-alias');
    await mkdir(dir, { recursive: true });
    const entry = path.join(dir, 'page.tsx');
    await writeFile(entry, `
      function Box(props: { children?: any }) {
        const c = props.children;
        return <view class="box">{c}</view>;
      }
      export default function Page() {
        return <Box><Box><text id="ok">aliased</text></Box></Box>;
      }
    `);
    const built = await buildPage({ entry, outdir: path.join(dir, 'out'), development: isDev });
    assert.equal(await hasRecursiveHelper(built), true, 'Aliased props.children self-nesting must emit .recursive/');
    const g = tsxGuest(built); g.flush();
    assert.equal(g.text('ok'), 'aliased');
    g.unload(); assert.deepEqual(g.errors, []);
  }

  // 3. Bare imported component passed as render prop `<Holder comp={Holder} />`
  {
    const dir = path.join(temporary, 'bare-import-prop');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'Holder.tsx'), `
      export function Holder(props: { d: number; comp: any }) {
        return <view>{props.d > 0 ? props.comp({ d: props.d - 1, comp: props.comp }) : 'end'}</view>;
      }
    `);
    const entry = path.join(dir, 'page.tsx');
    await writeFile(entry, `
      import { Holder } from './Holder';
      export default function Page() { return <Holder d={1} comp={Holder} />; }
    `);
    const built = await buildPage({ entry, outdir: path.join(dir, 'out'), development: isDev });
    assert.equal(await hasRecursiveHelper(built), true, 'Bare imported component passed as prop must emit .recursive/');
  }

  // 4. `<For>` with bare callback ref `{renderRow}` and `arr.map(x => renderRow(x))` without inline JSX
  {
    const dir = path.join(temporary, 'for-bare-ref');
    await mkdir(dir, { recursive: true });
    const entry = path.join(dir, 'page.tsx');
    await writeFile(entry, `
      import { For } from 'solid-js';
      function Tag(props: { v: string }) { return <text>{props.v}</text>; }
      function renderGroup(tags: string[]) {
        return <view><For each={tags}>{t => <Tag v={t} />}</For></view>;
      }
      export default function Page() {
        return <view><For each={[['a', 'b']]}>{renderGroup}</For></view>;
      }
    `);
    const built = await buildPage({ entry, outdir: path.join(dir, 'out'), development: isDev });
    assert.equal(await hasRecursiveHelper(built), true, '<For>{renderGroup}</For> nested list must emit .recursive/');
  }

  // 5. `arr.map(x => renderGroup(x))` without inline JSX inside arrow body
  {
    const dir = path.join(temporary, 'map-indirect-call');
    await mkdir(dir, { recursive: true });
    const entry = path.join(dir, 'page.tsx');
    await writeFile(entry, `
      import { For } from 'solid-js';
      function Tag(props: { v: string }) { return <text>{props.v}</text>; }
      function renderGroup(tags: string[]) {
        return <view><For each={tags}>{t => <Tag v={t} />}</For></view>;
      }
      export default function Page() {
        const groups = [['a']];
        return <view>{groups.map(g => renderGroup(g))}</view>;
      }
    `);
    const built = await buildPage({ entry, outdir: path.join(dir, 'out'), development: isDev });
    assert.equal(await hasRecursiveHelper(built), true, 'arr.map calling nested-list helper must emit .recursive/');
  }

  // 6. Spread props forwarding through intermediate component (`Outer -> Mid({...p}) -> Inner(children)`)
  {
    const dir = path.join(temporary, 'spread-forward');
    await mkdir(dir, { recursive: true });
    const entry = path.join(dir, 'page.tsx');
    await writeFile(entry, `
      function Inner(props: { children?: any }) { return <view>{props.children}</view>; }
      function Mid(props: { children?: any }) { return <Inner children={props.children} />; }
      export default function Page() {
        const p: any = { children: <text>hi</text> };
        return <Mid {...p} />;
      }
    `);
    const built = await buildPage({ entry, outdir: path.join(dir, 'out'), development: isDev });
    assert.equal(await hasRecursiveHelper(built), true, 'Spread into prop-forwarding component must fail closed');
  }

  // 7. Escaping JSX in event handler / signal setter (`onTap={() => setView(<Tree/>)}`)
  {
    const dir = path.join(temporary, 'escaping-jsx-event');
    await mkdir(dir, { recursive: true });
    const entry = path.join(dir, 'page.tsx');
    await writeFile(entry, `
      import { createSignal } from 'solid-js';
      function Node() { return <view>{slot()}</view>; }
      const [slot, setSlot] = createSignal<any>(null);
      export default function Page() {
        return <view><button onTap={() => setSlot(<Node />)}>go</button><Node /></view>;
      }
    `);
    const built = await buildPage({ entry, outdir: path.join(dir, 'out'), development: isDev });
    assert.equal(await hasRecursiveHelper(built), true, 'Escaping JSX inside native event attribute must fail closed');
  }

  // 8. Escaping imported TSX component stored in array/variable
  {
    const dir = path.join(temporary, 'escaping-import');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'Leaf.tsx'), `export function Leaf() { return <text>leaf</text>; }`);
    const entry = path.join(dir, 'page.tsx');
    await writeFile(entry, `
      import { Leaf } from './Leaf';
      export default function Page() {
        const list = [Leaf];
        const fn = list[0];
        return <view>{fn()}</view>;
      }
    `);
    const built = await buildPage({ entry, outdir: path.join(dir, 'out'), development: isDev });
    assert.equal(await hasRecursiveHelper(built), true, 'Escaping imported TSX component must fail closed');
  }

  // 9. Opaque props destructuring (`...rest` / computed `props[k]`) and parameter default JSX
  {
    const dir = path.join(temporary, 'opaque-props');
    await mkdir(dir, { recursive: true });
    const entry = path.join(dir, 'page.tsx');
    await writeFile(entry, `
      function Box({ title, ...rest }: any) {
        return <view><text>{title}</text>{rest.body}</view>;
      }
      export default function Page() {
        return <Box title="x" body={<text>y</text>} />;
      }
    `);
    const built = await buildPage({ entry, outdir: path.join(dir, 'out'), development: isDev });
    assert.equal(await hasRecursiveHelper(built), true, 'Rest destructured props must fail closed');
  }

  // 10. Non-TSX `.ts` barrel file importing `.tsx` component
  {
    const dir = path.join(temporary, 'ts-barrel');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'Item.tsx'), `export function Item(props: { v: string }) { return <text>{props.v}</text>; }`);
    await writeFile(path.join(dir, 'barrel.ts'), `import { Item } from './Item'; export function makeItem(v: string) { return Item({ v }); }`);
    const entry = path.join(dir, 'page.tsx');
    await writeFile(entry, `
      import { makeItem } from './barrel';
      export default function Page() { return <view>{makeItem('ok')}</view>; }
    `);
    const built = await buildPage({ entry, outdir: path.join(dir, 'out'), development: isDev });
    assert.equal(await hasRecursiveHelper(built), true, 'Non-TSX module importing TSX module must fail closed');
  }
});

test('recursion analysis still omits .recursive/ for genuinely acyclic dynamic pages (including pure JS math recursion)', async () => {
  const dir = path.join(temporary, 'acyclic-pure-math');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'utils.ts'), `export function fmt(n: number) { return '#' + n; }`);
  const entry = path.join(dir, 'page.tsx');
  await writeFile(entry, `
    import { createSignal, Show } from 'solid-js';
    import { fmt } from './utils';
    function fact(n: number): number { return n <= 1 ? 1 : n * fact(n - 1); }
    function Badge(props: { label: string }) {
      const text = props.label;
      return <text class="badge">{text}</text>;
    }
    export default function Page() {
      const [open, setOpen] = createSignal(true);
      const toggle = () => setOpen(v => !v);
      return <view>
        <Show when={open()}><Badge label={fmt(fact(4))} /></Show>
        <button onTap={toggle}>toggle</button>
      </view>;
    }
  `);
  const built = await buildPage({ entry, outdir: path.join(dir, 'out'), development: isDev });
  assert.equal(await hasRecursiveHelper(built), false, 'Acyclic page with pure JS math recursion and aliased scalar prop must omit .recursive/');
  const g = tsxGuest(built); g.flush();
  assert.match(g.render(), /#24/);
  g.unload(); assert.deepEqual(g.errors, []);
});

test('acyclic local const JSX helper inside component omits .recursive/, while recursive/mutable/escaping local helpers still fail closed', async () => {
  // 1. Acyclic local const JSX helper (e.g. StateView's `const renderCard = () => <view/>`)
  {
    const dir = path.join(temporary, 'local-const-acyclic');
    await mkdir(dir, { recursive: true });
    const entry = path.join(dir, 'page.tsx');
    await writeFile(entry, `
      import { Show } from '@solid-mini/solid-mini';
      function StateCard(props: { full: boolean; title: string }) {
        const renderCard = () => <view><text>{props.title}</text></view>;
        return <Show when={props.full} fallback={renderCard()}><view>{renderCard()}</view></Show>;
      }
      export default function Page() {
        return <StateCard full={true} title="ok" />;
      }
    `);
    const built = await buildPage({ entry, outdir: path.join(dir, 'out'), development: isDev });
    assert.equal(await hasRecursiveHelper(built), false, 'acyclic local const JSX helper should omit .recursive/');
    const g = tsxGuest(built); g.flush();
    assert.match(g.render(), /ok/);
    g.unload(); assert.deepEqual(g.errors, []);
  }

  // 2. Recursive local const JSX helper still emits .recursive/
  {
    const dir = path.join(temporary, 'local-const-recursive');
    await mkdir(dir, { recursive: true });
    const entry = path.join(dir, 'page.tsx');
    await writeFile(entry, `
      import { Show } from '@solid-mini/solid-mini';
      export default function Page() {
        const renderNode = (n: number): any => <view><Show when={n > 0} fallback={<text>leaf</text>}>{renderNode(n - 1)}</Show></view>;
        return renderNode(2);
      }
    `);
    const built = await buildPage({ entry, outdir: path.join(dir, 'out'), development: isDev });
    assert.equal(await hasRecursiveHelper(built), true, 'recursive local const JSX helper must still emit .recursive/');
  }

  // 3. Mutable local let JSX helper still fails closed
  {
    const dir = path.join(temporary, 'local-let-jsx');
    await mkdir(dir, { recursive: true });
    const entry = path.join(dir, 'page.tsx');
    await writeFile(entry, `
      export default function Page() {
        let renderCard = () => <view><text>a</text></view>;
        return renderCard();
      }
    `);
    const built = await buildPage({ entry, outdir: path.join(dir, 'out'), development: isDev });
    assert.equal(await hasRecursiveHelper(built), true, 'mutable local let JSX helper must still fail closed');
  }
});

function hasSmRecursive(value) {
  if (!value || typeof value !== 'object') return false;
  if (value.t === 'sm_recursive') return true;
  return Object.values(value).some(hasSmRecursive);
}

test('multi-child <Show>/<Switch>/<Match> and direct fallback Fragments compile to static templates without .recursive/', async () => {
  // 1. Direct multi-child <Show> containing <For> (RelayBoard / DonateModal / UnreturnedBoard pattern)
  {
    const dir = path.join(temporary, 'multi-child-show-for');
    await mkdir(dir, { recursive: true });
    const entry = path.join(dir, 'page.tsx');
    await writeFile(entry, `
      import { For, Show } from '@solid-mini/solid-mini';
      export default function Page() {
        const items = [{ id: 1, name: 'Alpha', hi: true }, { id: 2, name: 'Beta', hi: false }];
        return (
          <view>
            <Show when={items.length > 0}>
              <view><For each={items}>{(it) => <view><text>{it.name}</text><Show when={it.hi}><text>!</text></Show></view>}</For></view>
              <text>footer</text>
            </Show>
          </view>
        );
      }
    `);
    const built = await buildPage({ entry, outdir: path.join(dir, 'out'), development: isDev });
    assert.equal(await hasRecursiveHelper(built), false, 'multi-child <Show> compiles to static template and must omit .recursive/');
    const g = tsxGuest(built); g.flush();
    assert.equal(hasSmRecursive(g.host.data), false, 'must not emit sm_recursive at runtime');
    assert.match(g.render(), /Alpha.*!.*Beta.*footer/);
    g.unload(); assert.deepEqual(g.errors, []);
  }

  // 2. Multi-child <Show> in wrapper passing props.children containing <For> (Popup pattern)
  {
    const dir = path.join(temporary, 'multi-child-popup-for');
    await mkdir(dir, { recursive: true });
    const entry = path.join(dir, 'page.tsx');
    await writeFile(entry, `
      import { For, Show } from '@solid-mini/solid-mini';
      function Popup(props: { open: boolean; children?: any }) {
        return (
          <Show when={props.open}>
            <view class="mask" />
            <view class="sheet">{props.children}</view>
          </Show>
        );
      }
      export default function Page() {
        const rows = [{ id: 1, label: 'Row1' }];
        return (
          <Popup open={true}>
            <For each={rows}>{(r) => <view><text>{r.label}</text><Show when={r.id > 0}><text>*</text></Show></view>}</For>
          </Popup>
        );
      }
    `);
    const built = await buildPage({ entry, outdir: path.join(dir, 'out'), development: isDev });
    assert.equal(await hasRecursiveHelper(built), false, 'multi-child <Show> in Popup compiles to static template without .recursive/');
    const g = tsxGuest(built); g.flush();
    assert.equal(hasSmRecursive(g.host.data), false, 'must not emit sm_recursive at runtime');
    assert.match(g.render(), /Row1.*\*/);
    g.unload(); assert.deepEqual(g.errors, []);
  }

  // 3. <Show fallback={<>...</>}> containing <For> and nested multi-child <Show> (PerkModal / RelayConsole pattern)
  {
    const dir = path.join(temporary, 'show-fallback-frag-for');
    await mkdir(dir, { recursive: true });
    const entry = path.join(dir, 'page.tsx');
    await writeFile(entry, `
      import { For, Show, createSignal } from '@solid-mini/solid-mini';
      const test = (globalThis as any).__test;
      export default function Page() {
        const [done, setDone] = createSignal(false);
        test.setDone = setDone;
        const opts = [1, 3, 7];
        return (
          <view>
            <Show
              when={done()}
              fallback={
                <>
                  <text>pick-lead</text>
                  <view>
                    <For each={opts}>{(d) => <view><text>{d}d</text><Show when={d === 3}><text>rec</text></Show></view>}</For>
                  </view>
                </>
              }
            >
              <text>sent</text>
              <Show when={done()}><text>ok</text><text>!</text></Show>
            </Show>
          </view>
        );
      }
    `);
    const built = await buildPage({ entry, outdir: path.join(dir, 'out'), development: isDev });
    assert.equal(await hasRecursiveHelper(built), false, 'direct fallback Fragment in <Show> compiles to static template without .recursive/');
    const g = tsxGuest(built); g.flush();
    assert.equal(hasSmRecursive(g.host.data), false);
    assert.match(g.render(), /pick-lead.*1d.*3d.*rec.*7d/);
    g.call('setDone', true); g.flush();
    assert.equal(hasSmRecursive(g.host.data), false);
    assert.match(g.render(), /sent.*ok.*!/);
    g.unload(); assert.deepEqual(g.errors, []);
  }

  // 4. <Switch> with multiple <Match> containing <For> and fallback Fragment omits .recursive/
  {
    const dir = path.join(temporary, 'switch-match-for');
    await mkdir(dir, { recursive: true });
    const entry = path.join(dir, 'page.tsx');
    await writeFile(entry, `
      import { For, Match, Show, Switch, createSignal } from '@solid-mini/solid-mini';
      const test = (globalThis as any).__test;
      export default function Page() {
        const [tab, setTab] = createSignal(1);
        test.setTab = setTab;
        const rows = [{ id: 1, t: 'M1' }];
        return (
          <view>
            <Switch fallback={<><text>fb1</text><For each={rows}>{(r) => <view><text>{r.t}</text><Show when={r.id === 1}><text>+</text></Show></view>}</For></>}>
              <Match when={tab() === 1}>
                <text>tab1</text>
                <For each={rows}>{(r) => <view><text>{r.t}</text><Show when={r.id === 1}><text>*</text></Show></view>}</For>
              </Match>
              <Match when={tab() === 2}><text>tab2</text></Match>
            </Switch>
          </view>
        );
      }
    `);
    const built = await buildPage({ entry, outdir: path.join(dir, 'out'), development: isDev });
    assert.equal(await hasRecursiveHelper(built), false, '<Switch>/<Match> multi-child and fallback Fragment must omit .recursive/');
    const g = tsxGuest(built); g.flush();
    assert.equal(hasSmRecursive(g.host.data), false);
    assert.match(g.render(), /tab1.*M1.*\*/);
    g.call('setTab', 0); g.flush();
    assert.equal(hasSmRecursive(g.host.data), false);
    assert.match(g.render(), /fb1.*M1.*\+/);
    g.unload(); assert.deepEqual(g.errors, []);
  }

  // 5. User component receiving multi-child children containing <For> keeps array semantics and still emits .recursive/ (fail-closed)
  {
    const dir = path.join(temporary, 'user-comp-multi-children-for');
    await mkdir(dir, { recursive: true });
    const entry = path.join(dir, 'page.tsx');
    await writeFile(entry, `
      import { For, Show } from '@solid-mini/solid-mini';
      function Box(props: { children?: any }) {
        return <view>{props.children}</view>;
      }
      export default function Page() {
        const rows = [{ id: 1, name: 'BoxRow' }];
        return (
          <Box>
            <text>header</text>
            <For each={rows}>{(r) => <view><text>{r.name}</text><Show when={r.id > 0}><text>!</text></Show></view>}</For>
          </Box>
        );
      }
    `);
    const built = await buildPage({ entry, outdir: path.join(dir, 'out'), development: isDev });
    assert.equal(await hasRecursiveHelper(built), true, 'user component multi-child children still uses array/sm_list and must emit .recursive/');
    const g = tsxGuest(built); g.flush();
    assert.match(g.render(), /header.*BoxRow.*!/);
    g.unload(); assert.deepEqual(g.errors, []);
  }

  // 6. Multi-child <Show> inside <Errored> still catches errors thrown by child expressions
  {
    const dir = path.join(temporary, 'errored-multi-child-show');
    await mkdir(dir, { recursive: true });
    const entry = path.join(dir, 'page.tsx');
    await writeFile(entry, `
      import { Errored, Show, createSignal } from '@solid-mini/solid-mini';
      const test = (globalThis as any).__test;
      export default function Page() {
        const [boom, setBoom] = createSignal(false);
        test.setBoom = setBoom;
        const read = () => { if (boom()) throw new Error('kaboom'); return 'ok'; };
        return (
          <view>
            <Errored fallback={err => <text id="err">{String(err())}</text>}>
              <Show when={true}>
                <text>prefix</text>
                <text>{read()}</text>
              </Show>
            </Errored>
          </view>
        );
      }
    `);
    const built = await buildPage({ entry, outdir: path.join(dir, 'out'), development: isDev });
    const g = tsxGuest(built); g.flush();
    assert.match(g.render(), /prefix.*ok/);
    g.call('setBoom', true); g.flush();
    assert.match(g.render(), /kaboom/);
    g.unload(); assert.deepEqual(g.errors, []);
  }
});

test('recursion fail-closed soundness: prop-forwarding inList, concise arrow calls, empty fragments, and primitive arrays (A-P0-1..4)', async () => {
  // A-P0-1: Wrap forwards props.children inside multi-child Box while Page passes multi-child children to Wrap
  {
    const dir = path.join(temporary, 'ap0-1-wrap-box');
    await mkdir(dir, { recursive: true });
    const entry = path.join(dir, 'page.tsx');
    await writeFile(entry, `
      function Box(props: { children?: any }) { return <view>{props.children}</view>; }
      function Wrap(props: { children?: any }) {
        return <Box><view>header</view><view>{props.children}</view></Box>;
      }
      export default function Page() {
        return <Wrap><view>alpha</view><view>beta</view></Wrap>;
      }
    `);
    const built = await buildPage({ entry, outdir: path.join(dir, 'out'), development: isDev });
    assert.equal(await hasRecursiveHelper(built), true, 'forwarded props.children inside multi-child list must emit .recursive/');
    const g = tsxGuest(built); g.flush();
    assert.match(g.render(), /header.*alpha.*beta/);
    g.unload(); assert.deepEqual(g.errors, []);
  }

  // A-P0-2: Concise arrow calling JSX-producing helper passed to signal setter (onTap={trigger} and inline onTap)
  {
    const dir = path.join(temporary, 'ap0-2-concise-arrow');
    await mkdir(dir, { recursive: true });
    const entry = path.join(dir, 'page.tsx');
    await writeFile(entry, `
      import { createSignal } from 'solid-js';
      export default function Page() {
        const [slot, setSlot] = createSignal<any>(null);
        const make = () => <Page />;
        const trigger = () => setSlot(make());
        return <view id="btn" onTap={trigger}><text>root</text>{slot()}</view>;
      }
    `);
    const built = await buildPage({ entry, outdir: path.join(dir, 'out'), development: isDev });
    assert.equal(await hasRecursiveHelper(built), true, 'concise arrow calling recursive helper must emit .recursive/');
    const g = tsxGuest(built); g.flush();
    assert.match(g.render(), /root/);
    g.unload(); assert.deepEqual(g.errors, []);
  }

  // A-P0-3: Empty fragment <></> inside <For fallback={...}> compiles to null (no sm_list, no sm_recursive)
  {
    const dir = path.join(temporary, 'ap0-3-empty-fragment');
    await mkdir(dir, { recursive: true });
    const entry = path.join(dir, 'page.tsx');
    await writeFile(entry, `
      import { For, createSignal } from '@solid-mini/solid-mini';
      export default function Page() {
        const [rows] = createSignal([{ id: 1, ok: false }, { id: 2, ok: true }]);
        return (
          <For each={rows()} fallback={<text>none</text>}>
            {(row: any) => <view>{row.ok ? <text>yes</text> : <></>}</view>}
          </For>
        );
      }
    `);
    const built = await buildPage({ entry, outdir: path.join(dir, 'out'), development: isDev });
    assert.equal(await hasRecursiveHelper(built), false, 'empty fragment compiles to null without sm_list');
    const g = tsxGuest(built); g.flush();
    assert.equal(hasSmRecursive(g.host.data), false);
    assert.match(g.render(), /yes/);
    g.unload(); assert.deepEqual(g.errors, []);
  }

  // A-P0-4: Dynamic runtime primitive array {row.tags} inside <For fallback={...}> renders via sm_text without sm_recursive
  {
    const dir = path.join(temporary, 'ap0-4-primitive-array');
    await mkdir(dir, { recursive: true });
    const entry = path.join(dir, 'page.tsx');
    await writeFile(entry, `
      import { For, createSignal } from '@solid-mini/solid-mini';
      export default function Page() {
        const [rows] = createSignal([{ id: 1, tags: ['a', 'b'] }]);
        return (
          <For each={rows()} fallback={<text>none</text>}>
            {(row: any) => <view>{row.tags}</view>}
          </For>
        );
      }
    `);
    const built = await buildPage({ entry, outdir: path.join(dir, 'out'), development: isDev });
    assert.equal(await hasRecursiveHelper(built), false, 'primitive array child renders via sm_text without needing .recursive/');
    const g = tsxGuest(built); g.flush();
    assert.equal(hasSmRecursive(g.host.data), false);
    assert.match(g.render(), /ab/);
    g.unload(); assert.deepEqual(g.errors, []);
  }
});

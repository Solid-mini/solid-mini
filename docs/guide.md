# 开发指南

在 `solid-mini` 中，微信小程序页面、逻辑组件与原生自定义组件均使用 TSX 编写，并在构建期编译为原生 WXML、JSON 与 CJS。以下各节说明项目配置、语法规则、运行时能力与使用限制。

## 1. TypeScript 配置

业务项目需启用 `jsx: "preserve"` 并将 `jsxImportSource` 指向 `@solid-mini/solid-mini`（参见仓库根目录 `tsconfig.tsx.json`）：

```json
{
  "compilerOptions": {
    "target": "ES2020",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "noEmit": true,
    "jsx": "preserve",
    "jsxImportSource": "@solid-mini/solid-mini"
  }
}
```

编译器只做转译与打包，不替代完整语义类型检查；建议在构建前运行 `tsc -p <tsconfig>`。

## 2. 页面与组件模型

### 页面入口

页面 `.tsx` 文件必须默认导出一个函数组件，接收 `{ query }`（来自微信 `Page.onLoad(query)`）：

```tsx
import type { Query } from '@solid-mini/solid-mini';

export default function Detail(props: { query: Query }) {
  return <view>参数 id：{props.query.id ?? ''}</view>;
}
```

### 逻辑子组件

首字母大写的 JSX 标签（如 `<TaskCard />`）或成员表达式（如 `<UI.Button />`）编译为逻辑组件，通过 `solid-js` 的 `createComponent` 调用：

- 逻辑组件拥有独立的 Solid owner 与 `onCleanup` 作用域，共享所属页面或原生自定义组件的宿主实例与 WXSS 样式。
- `props` 以 getter 形式传入。不要在组件函数顶层解构 `props`（例如 `const { step } = props`），否则会丢失响应式追踪；应在 JSX、memo、effect 或事件回调中访问 `props.step`。
- 逻辑组件支持 `{...props}` 展开（编译为 `solid-js` `merge(...)`）、多 children 与 Fragment（`<>...</>`）。

### 状态与 Solid 2 约定

`@solid-mini/solid-mini` 锁定 `solid-js@2.0.5` / `@solidjs/signals@2.0.5`：

- 状态默认异步调度提交，调用 `setCount(...)` 后立刻同步读取信号仍可能是旧值；在测试或需要立即结算并提交更新的场景下，可显式调用 `flush()`。
- `createEffect` 采用 Solid 2 的双参数写法：`createEffect(compute, effect)`（第二个参数也可传 `{ effect, error }`）。
- `createStore` 支持传入修改草稿的函数：`setState(draft => { draft.tasks[0].done = true; })`。
- `onSettled` / `flush` 仅表示 Solid 计算图与桥接层已提交 `setData`，不代表微信视图层渲染完成。

## 3. JSX 标签、属性与事件

### 内置原生标签

`@solid-mini/solid-mini/jsx-runtime` 与编译器内置支持以下微信原生标签：

`view`、`text`、`button`、`input`、`textarea`、`image`、`scroll-view`、`block`、`form`、`picker`、`picker-view`、`picker-view-column`、`swiper`、`swiper-item`、`navigator`、`switch`、`checkbox`、`checkbox-group`、`radio`、`radio-group`、`slider`、`progress`、`label`、`rich-text`、`canvas`、`video`、`web-view`、`cover-view`、`cover-image`、`movable-area`、`movable-view`、`page-container`、`root-portal`。

在原生自定义组件中额外允许 `<slot />` 与 `<slot name="..." />`。

### 属性写法

- 所有原生属性使用微信小写或连字符名称（如 `class`、`style`、`hover-class`、`scroll-y`、`data-id`），不能使用 React 风格的 `className`、`htmlFor`。
- `class` 与 `style` 当前类型为字符串。
- 文本节点和字符串属性字面量中不能直接包含 `{{`；需要输出字面量 `{{` 时放入 JSX 表达式（例如 `{'{{foo}}'}`）。当字面量 `{` 紧邻 `{{...}}` 动态绑定或另一个字面量 `{` 时（如 `<text>{'{'}{count() + 1}{'}'}</text>`），编译器会自动保护并拆分为绑定槽位，避免生成非法的 `{{{v0}}}`。
- 禁止在原生标签上直接写 `wx:*`、`bind*`、`catch*`、`capture-*`、`data-sm-*`、`ref`、`key`、`children` 属性。

### 事件处理

编译器将 JSX 事件属性映射为微信的 `bind*`（冒泡）或 `catch*`（阻止冒泡）：

- 通用事件：`onTap` / `catchTap`、`onLongPress` / `catchLongPress`、`onInput` / `catchInput`、`onChange` / `catchChange`、`onConfirm` / `catchConfirm`、`onFocus` / `catchFocus`、`onBlur` / `catchBlur`、`onTouchStart` / `onTouchMove` / `onTouchEnd` / `onTouchCancel`（及对应 `catch*`）、`onScroll` / `onScrollToUpper` / `onScrollToLower`（及对应 `catch*`）。
- 标签专属事件：`button`（`onGetPhoneNumber`、`onAgreePrivacyAuthorization`、`onGetRealtimePhoneNumber`、`onGetUserInfo`、`onContact`、`onOpenSetting`、`onLaunchApp`、`onChooseAvatar`、`onError`）、`form`（`onSubmit`/`onReset`）、`picker`（`onCancel`）、`image`/`cover-image`/`web-view`（`onLoad`/`onError`）、`canvas`（`onError`）、`swiper`（`onTransition`/`onAnimationFinish`）、`navigator`（`onSuccess`/`onFail`/`onComplete`）、`slider`（`onChanging`）、`video`（`onPlay`/`onPause`/`onEnded`/`onTimeUpdate`/`onError`）、`web-view`（`onMessage`）、`page-container`（`onEnter`/`onLeave`/`onAfterEnter`/`onAfterLeave`），以及各自对应的 `catch*` 版本。
- 注册在 `usingComponents` 中的原生自定义组件允许任意匹配 `/^(?:on|catch)[A-Z][a-zA-Z0-9]*(?:-[a-zA-Z0-9]+)*$/` 的自定义事件名（例如 `onComplete` -> `bindcomplete`，`catchItem-tap` -> `catchitem-tap`）。
- 事件回调参数为 `MiniEvent<D>`，输入框值从 `event.detail.value` 读取：

```tsx
<input
  value={draft()}
  onInput={event => setDraft(String((event.detail as { value: string }).value))}
  onConfirm={submit}
/>
```

- 事件表达式在触发时动态求值；传 `null` 或 `undefined` 会移除当前处理函数，传非函数值会报错。

### 原生标签属性展开

原生标签支持 `{...obj}` 展开，但编译器必须能在编译期通过 TypeScript 类型推导确定有限且封闭的属性名集合：

- `any`、`unknown`、带索引签名或调用签名的类型会在编译期报错。
- 运行时如果展开对象包含未声明在静态类型中的键，会抛出 `TypeError`。
- WXML 无法在同一事件上混用 `bind*` 和 `catch*`。如果展开类型同时包含 `onTap` 和 `catchTap`（例如直接展开完整的 `ComponentProps<'button'>`），编译器会报错，需用 `Pick` 缩窄类型或显式写出事件属性覆盖。

## 4. 条件渲染与列表

### `<Show>`

```tsx
<Show when={visible()} fallback={<text>已隐藏</text>}>
  <Counter step={step()} />
</Show>
```

当 `<Show>` 的分支和 `fallback` 全部是纯静态原生标签树（无动态表达式、事件或组件）且只传了 `when` / `fallback` 时，编译器会直接降级为原生 `<block wx:if>` / `<block wx:else>`，不走模板派发。

### `<For>` 与行身份

`<For>` 直接使用 Solid 2 的实现：

- 按引用追踪（默认）：`<For each={tasks.rows()}>{(task, index) => ...}</For>`，行参数 `task` 是行对象，`index` 是 `Accessor<number>`。配合 `createList` 使用时，行对象在增删重排中保持稳定引用。
- 按业务 key 追踪：`<For each={items()} keyed={item => item.id}>{item => <Row task={item()} />}</For>`。传入 `keyed` 函数时，Solid 2 回调收到的 `item` 是 `Accessor<T>`，需要通过 `item()` 读取。

当 `<For>` 满足特定静态结构时，编译器会自动启用更轻量的 WXML 降级路径（详见[编译器与构建](compiler.md#6-编译期降级优化)）。

### `createList`

`createList` 管理带唯一主键的列表状态，隔离输入数据、维护行级响应式追踪，并向编译器生成的列投影和虚拟列表提供脏行索引游标：

```tsx
import { For } from 'solid-js';
import { createList } from '@solid-mini/solid-mini';

type Task = { id: string; title: string; done: boolean };

const tasks = createList<Task, 'id'>(
  [{ id: '1', title: '写文档', done: false }],
  { key: 'id' },
);

// 读取列表（触发结构订阅，每行返回按字段惰性建 signal 的代理）
const list = tasks.rows();

// 按 key 局部更新（支持对象补丁或函数补丁；行对象只读，不能直接改属性，也不能修改 key 字段）
tasks.update('1', row => ({ done: !row.done }));

// 一次遍历批量更新多行（返回 undefined 跳过该行）
tasks.updateAll(row => (row.done ? undefined : { done: true }));

// 结构变更
tasks.append({ id: '2', title: '跑测试', done: false });
tasks.remove('1');
tasks.replace([...tasks.rows()].reverse());
```

约束：

- 行必须是普通对象，主键字段值必须是 `string` 或有限 `number`，不能重复，且不能通过 `update` 修改主键。
- 传入 `update` 回调的 `row` 是深度只读代理，任何原地写操作都会抛出 `TypeError`。
- `update` 回调读取的是包含待提交写入的镜像视图，连续多次函数式更新可按调用顺序叠加。

### `<VirtualFor>` 虚拟列表

用于固定行高大列表的虚拟滚动组件，编译为原生 `<scroll-view scroll-y="true">` 加 `padding-top`/`padding-bottom` 占位：

```tsx
import { createList, VirtualFor } from '@solid-mini/solid-mini';

export default function BigList() {
  const rows = createList(
    Array.from({ length: 10000 }, (_, id) => ({ id, title: `条目 ${id}` })),
    { key: 'id' },
  );

  return (
    <VirtualFor each={rows.rows()} itemHeight={48} height={600} overscan={4}>
      {row => (
        <view class="row">
          <text>{row.title}</text>
        </view>
      )}
    </VirtualFor>
  );
}
```

编译期限制：

- `itemHeight`、`height` 必须是正数字面量，`overscan`（默认 `3`）必须是非负数字面量。
- 子节点必须是单个单参数箭头函数，且行体只能包含内置原生标签与纯行表达式（不能有组件、属性展开或内联事件回调）。
- 当 `each` 写成 `list.rows()`（来自 `createList`）时，仅视口内变更的行会重新投影，视口外修改不触发 `setData`。

## 5. 生命周期与宿主能力

所有生命周期 hooks 均从 `@solid-mini/solid-mini` 导入，必须在页面或组件渲染同步阶段注册。在子响应式 owner（如 `<Show>` 分支、逻辑子组件）内注册的 hook，会在该 owner 销毁时自动取消注册。

### 页面生命周期

| Hook | 说明 | 额外配置 |
| --- | --- | --- |
| `onLoad(query => ...)` | 页面加载（仅页面） | 无 |
| `onReady(() => ...)` | 页面初次渲染完成（页面/组件通用） | 无 |
| `onShow(() => ...)` | 页面显示（组件映射到 `pageLifetimes.show`） | 无 |
| `onHide(() => ...)` | 页面隐藏（组件映射到 `pageLifetimes.hide`） | 无 |
| `onUnload(() => ...)` | 页面卸载，触发后销毁根 owner（仅页面） | 无 |
| `onPullDownRefresh(() => ...)` | 下拉刷新（仅页面） | 需在页面 JSON 中开启 `enablePullDownRefresh` |
| `onReachBottom(() => ...)` | 触底（仅页面） | 无 |
| `onPageScroll(opt => ...)` | 页面滚动（仅页面） | 需开启 `PageConfig.listenPageScroll: true` |
| `onShareAppMessage(opt => content)` | 转发给好友（仅页面，仅取首个注册回调的返回值） | 需开启 `PageConfig.canShareToOthers: true` |
| `onShareTimeline(() => content)` | 分享到朋友圈（仅页面，仅取首个注册回调的返回值） | 需开启 `PageConfig.canShareToTimeline: true` |
| `onAddToFavorites(opt => content)` | 收藏（仅页面，仅取首个注册回调的返回值） | 无 |
| `onResize(opt => ...)` | 窗口尺寸变化（组件映射到 `pageLifetimes.resize`） | 无 |
| `onTabItemTap(opt => ...)` | 点击 Tab 项（仅页面） | 无 |
| `onSaveExitState(() => result)` | 退出状态保存（仅页面，仅取首个注册回调的返回值） | 无 |
| `onRouteDone(() => ...)` | 路由动画完成（组件映射到 `pageLifetimes.routeDone`） | 无 |

`listenPageScroll`、`canShareToOthers`、`canShareToTimeline` 默认均为 `false`，避免无意间挂载滚动派发或开启分享菜单。在 `solid-mini.config.mjs` 的页面项上开启：

```js
pages: {
  'pages/feed/index': {
    entry: 'src/feed.tsx',
    listenPageScroll: true,
    canShareToOthers: true,
  },
}
```

这三个开关也可写在页面项的 `config` 字段中。编译器会将其提取给 `mountPage`，不输出到生成的 `<page>.json`；开发态下如果注册了对应 hook 却未开启开关，控制台会输出警告。

### 原生组件专属生命周期

| Hook | 对应原生 `lifetimes` |
| --- | --- |
| `onAttached(() => ...)` | `attached` |
| `onDetached(() => ...)` | `detached`（随后销毁组件根 owner） |
| `onMove(() => ...)` | `moved` |
| `onError(error => ...)` | `error` |

### 访问宿主实例：`useHostContext` 与 `useInstance`

优先使用 `useHostContext()`。它返回冻结的宿主上下文对象，仅暴露已绑定 `this` 的常用原生宿主方法（不含 `setData` 和 `groupSetData`）；宿主销毁后调用这些方法返回 `undefined`：

- `triggerEvent`、`createSelectorQuery`、`createIntersectionObserver`、`createMediaQueryObserver`
- `selectComponent`、`selectAllComponents`、`selectOwnerComponent`、`getRelationNodes`
- `getTabBar`、`getPageId`、`animate`、`clearAnimation`、`getOpenerEventChannel`

需要访问底层 `MiniInstance`（包括自定义挂载字段）时使用 `useInstance()`。

## 6. 原生自定义组件

当需要微信原生的样式隔离、`<slot>` 插槽、独立 `properties`、`behaviors`、`externalClasses` 或组件间 `relations` 时，在 `solid-mini.config.mjs` 的 `components` 字段中声明原生自定义组件：

```js
components: {
  'components/counter/index': {
    entry: 'src/counter.tsx',
    style: 'src/counter.wxss',
    properties: {
      value: Number,
      settings: { type: Object, value: { step: 1 } },
    },
    options: { multipleSlots: true, styleIsolation: 'isolated' },
    behaviors: ['wx://form-field'],
    externalClasses: ['custom-class'],
    relations: {
      '../group/index': { type: 'parent' },
    },
  },
}
```

在页面或其他组件的 `config.usingComponents`（或全局 `app.usingComponents`）中注册标签名后，可在 TSX 中使用该组件（标签名必须包含连字符，如 `native-counter`）。

为了让 TypeScript 识别自定义组件标签及其属性与事件，可在项目的 `.d.ts` 中扩展 `@solid-mini/solid-mini/jsx-runtime`：

```ts
import type { NativeAttributes } from '@solid-mini/solid-mini/jsx-runtime';

declare module '@solid-mini/solid-mini/jsx-runtime' {
  namespace JSX {
    interface IntrinsicElements {
      'native-counter': NativeAttributes<{
        value: number;
        settings: { step: number };
      }>;
    }
  }
}
```

组件源码同样默认导出函数组件，通过 `useHostContext().triggerEvent?.('change', { value })` 向父级派发事件。

## 7. 跨组件与跨页面状态共享

### 树内共享：Solid `createContext`

在同一个页面或组件子树内，直接使用 `solid-js` 的 `createContext` / `useContext`（Solid 2 直接将 Context 作为标签 `<WorkspaceContext value={workspace}>...</WorkspaceContext>`）。

### 跨原生边界与跨页面共享：`createGlobalContext`

`buildApp` 会将每个页面和原生组件分别打包为独立 CJS 入口，但共享同一份 `vendor/solid-mini.js`。使用 `createGlobalContext` 和 `useGlobalContext` 可以跨原生组件边界与跨页面响应式共享状态：

```tsx
// src/theme.ts
import { createGlobalContext } from '@solid-mini/solid-mini';

// 传入稳定 key，使不同打包入口通过共享运行时解析到同一份 store
export const ThemeContext = createGlobalContext('light', 'app:theme');
```

```tsx
// Provider 端（同步在响应式 owner 内调用；销毁时自动回退到 defaultValue）
import { createSignal } from 'solid-js';
import { useGlobalContext } from '@solid-mini/solid-mini';
import { ThemeContext } from './theme.js';

const [theme, setTheme] = createSignal('dark');
useGlobalContext(ThemeContext, theme); // 支持传入 Accessor<T> 或静态值 T
```

```tsx
// Consumer 端（返回细粒度 Accessor<T>）
import { useGlobalContext } from '@solid-mini/solid-mini';
import { ThemeContext } from './theme.js';

const theme = useGlobalContext(ThemeContext);
return <text>{theme()}</text>;
```

规则：

- 同一 `GlobalContext` 在同一时刻只允许一个活跃 Provider；重复注册时开发态会发出警告并忽略冲突写入。
- 底层使用 boxed signal 和 `Object.is` 比较，可以直接存储函数类型的值，不会被误当成 updater 调用。

## 8. Solid 2 异步、错误边界与乐观更新

`@solid-mini/solid-mini` 导出已适配 WXML 模板的 `Loading`、`Errored`、`Reveal` 以及 `createLoadingBoundary`、`createErrorBoundary`、`createRevealOrder`（也可从 `solid-js` 导入，打包器会统一重定向到共享运行时中的适配版本）：

- 异步读取与 `<Loading>`：`createMemo` 可直接返回 `Promise`，放在 `<Loading fallback={...}>` 内等待解析；通过 `on={dep}` 可在依赖切换时重新显示 fallback。
- 错误恢复与 `<Errored>`：`<Errored fallback={(error, reset) => ...}>` 捕获子树计算与绑定异常；在回调中更新导致错误的信号后，在微任务中调用 `reset()` 恢复（参考 `examples/solid2-lab/src/home.tsx`）。
- 揭示顺序 `<Reveal>`：支持 `order="sequential"` / `"natural"` 协调多个异步 `<Loading>` 区块的展现顺序。
- 乐观更新：支持 `createOptimistic` 配合 generator `action(function* (...) { ... yield promise; ... })`，提交失败时自动回滚可见值。
- 组件懒加载：支持 `lazy(() => import('./report.js'))` 配合 `<Loading>`。

## 9. 数据序列化与常见限制

1. 绑定值必须是可序列化 JSON：支持 `string`、`boolean`、有限 `number`、`null`、普通对象和数组，`undefined` 会转为 `null`。传入 `NaN`/`Infinity`、`BigInt`、函数、`Symbol`、`Date`/`Map`/`Set`/类实例、循环引用，或包含 `__proto__`/`prototype`/`constructor` 键的对象时，运行时会抛出 `TypeError`。
2. 不包含的能力：不提供浏览器 DOM、`ref`、SSR/hydration、HMR、微信 `App` 组合式封装或自动 `setData` 拆包（业务代码仍需遵守微信单次 `setData` 体积上限）。
3. 只改源码不改产物：`buildApp` 通过 `.solid-mini-build.json` 校验输出文件哈希，手动修改生成的 JS/WXML/JSON 会导致下次构建拒绝覆盖；生成的 `vendor/solid-mini.js` 与 `*.recursive/` 目录需随产物一起部署。

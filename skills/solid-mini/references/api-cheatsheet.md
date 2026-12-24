# `solid-mini` API、生命周期与标签事件速查

## 1. 包导出子路径

| 导入路径 | 用途与核心导出 |
| --- | --- |
| `@solid-mini/solid-mini` | 业务开发主入口：转出 `solid-js@2.0.5` 与 `@solidjs/signals@2.0.5` 全部公开 API（含适配后的 `Loading`、`Errored`、`Reveal`），以及生命周期 hooks、`useHostContext`、`useInstance`、`createGlobalContext`、`useGlobalContext`、`createList`、`VirtualFor`、`visibleRange`、`bindVirtualWindow`、`ComponentProps`、`MiniEvent` 等类型 |
| `@solid-mini/solid-mini/jsx-runtime` | 纯 TypeScript 类型入口：`JSX.Element`、`JSX.Attributes`、`JSX.IntrinsicElements`、`NativeAttributes<Props>` |
| `@solid-mini/solid-mini/renderer` | 编译器生成代码调用的底层接口（`mountPage`、`mountComponent`、`template` 等），业务代码无需直接调用 |
| `@solid-mini/solid-mini/compiler` | 构建与编译 API（`buildApp`、`watchApp`、`buildPage`、`buildComponent`、`compileModule`） |
| `@solid-mini/solid-mini/tailwind` | 可选 Tailwind CSS + `weapp-tailwindcss` 插件（`tailwind`、`extractClassNames`、`minifyCss`、`transformPxToRpx`） |

---

## 2. `createList` 返回的 `ListState<T, K>` 方法

```ts
const tasks = createList<Task, 'id'>(initialRows, { key: 'id' });
```

| 方法 | 签名 | 行为说明 |
| --- | --- | --- |
| `rows()` | `() => readonly ReadonlyRow<T>[]` | 建立列表结构订阅；按索引读取行时返回按字段惰性创建 signal 的只读代理 |
| `update(key, patch)` | `(key, Partial<Omit<T, K>> \| (row => Partial<Omit<T, K>>)) => boolean` | 按主键局部更新单行，未命中返回 `false`；函数式更新基于最新 `mirror` 视图可连续叠加，禁止修改主键 |
| `updateAll(fn)` / `batchUpdate(fn)` | `(row, index) => Partial<Omit<T, K>> \| void` | 单遍扫描批量更新多行，返回 `undefined` 或 `null` 时跳过该行 |
| `append(...rows)` | `(...rows: T[]) => void` | 尾部追加一行或多行（校验唯一主键，触发尾部增量 `items[i]` 提交优化） |
| `remove(key)` | `(key) => boolean` | 按主键删除单行，未命中返回 `false` |
| `replace(rows)` | `(rows: readonly T[]) => void` | 全量替换列表，相同主键自动复用既有行记录 |
| `peekRows()` | `() => readonly ReadonlyRow<T>[]` | 无订阅读取同步镜像视图（含当前尚未 flush 的待提交修改） |
| `committedRows()` | `() => readonly ReadonlyRow<T>[]` | 读取已提交行视图（追踪结构变更，tracked 读取时先排空待提交队列） |
| `subscribeChanges()` / `takeChanges()` | 脏行下标游标 | 供列投影与虚拟窗口读取局部变更下标；结构变化返回 `null` |

---

## 3. 生命周期与宿主能力速查

所有生命周期 hooks 必须在页面或组件同步挂载阶段（或同步子 owner 内）注册；子 owner 销毁时自动注销对应回调。

### 3.1 页面与通用生命周期

| Hook | 适用范围 | 对应微信事件与附加规则 |
| --- | --- | --- |
| `onLoad(query => ...)` | 仅页面 | `Page.onLoad(query)`（页面组件默认参数 `props.query` 亦可直接读取） |
| `onReady(() => ...)` | 页面 / 原生组件 | 页面 `onReady`；组件 `lifetimes.ready` |
| `onShow(() => ...)` | 页面 / 原生组件 | 页面 `onShow`；组件 `pageLifetimes.show` |
| `onHide(() => ...)` | 页面 / 原生组件 | 页面 `onHide`；组件 `pageLifetimes.hide` |
| `onUnload(() => ...)` | 仅页面 | `Page.onUnload`，回调执行完毕后销毁页面根 owner |
| `onPullDownRefresh(() => ...)` | 仅页面 | 需在页面 `config` 开启 `enablePullDownRefresh: true` |
| `onReachBottom(() => ...)` | 仅页面 | `Page.onReachBottom` |
| `onPageScroll(opt => ...)` | 仅页面 | `opt.scrollTop`；**必须**开启页面项 `listenPageScroll: true` |
| `onShareAppMessage(opt => content)` | 仅页面 | 仅采用首个注册回调的返回值；**必须**开启页面项 `canShareToOthers: true` |
| `onShareTimeline(() => content)` | 仅页面 | 仅采用首个注册回调的返回值；**必须**开启页面项 `canShareToTimeline: true` |
| `onAddToFavorites(opt => content)` | 仅页面 | 仅采用首个注册回调的返回值 |
| `onResize(opt => ...)` | 页面 / 原生组件 | 页面 `onResize`；组件 `pageLifetimes.resize` |
| `onTabItemTap(opt => ...)` | 仅页面 | `Page.onTabItemTap` |
| `onSaveExitState(() => result)` | 仅页面 | 仅采用首个注册回调的返回值 |
| `onRouteDone(() => ...)` | 页面 / 原生组件 | 页面 `onRouteDone`；组件 `pageLifetimes.routeDone` |

### 3.2 原生自定义组件专属生命周期

- `onAttached(() => ...)` -> `lifetimes.attached`
- `onDetached(() => ...)` -> `lifetimes.detached`（回调执行后销毁组件根 owner）
- `onMove(() => ...)` -> `lifetimes.moved`
- `onError(err => ...)` -> `lifetimes.error`

### 3.3 `useHostContext()` 暴露的绑定方法

返回冻结对象（不含 `setData` / `groupSetData`，宿主销毁后调用返回 `undefined`）：
`triggerEvent`、`createSelectorQuery`、`createIntersectionObserver`、`createMediaQueryObserver`、`selectComponent`、`selectAllComponents`、`selectOwnerComponent`、`getRelationNodes`、`getTabBar`、`getPageId`、`animate`、`clearAnimation`、`getOpenerEventChannel`。

---

## 4. 内置原生标签、事件与自定义组件类型扩展

### 4.1 支持的微信原生标签

`view`、`text`、`button`、`input`、`textarea`、`image`、`scroll-view`、`block`、`form`、`picker`、`picker-view`、`picker-view-column`、`swiper`、`swiper-item`、`navigator`、`switch`、`checkbox`、`checkbox-group`、`radio`、`radio-group`、`slider`、`progress`、`label`、`rich-text`、`canvas`、`video`、`web-view`、`cover-view`、`cover-image`、`movable-area`、`movable-view`、`page-container`、`root-portal`（以及原生自定义组件内的 `slot`）。

### 4.2 通用事件与标签专属事件（均支持 `on*` 冒泡与 `catch*` 阻止冒泡）

- **通用事件**：`onTap`、`onLongPress`、`onInput`、`onChange`、`onConfirm`、`onFocus`、`onBlur`、`onTouchStart`、`onTouchMove`、`onTouchEnd`、`onTouchCancel`、`onScroll`、`onScrollToUpper`、`onScrollToLower`。
- **标签专属事件**：
  - `button`：`onGetPhoneNumber`、`onAgreePrivacyAuthorization`、`onGetRealtimePhoneNumber`、`onGetUserInfo`、`onContact`、`onOpenSetting`、`onLaunchApp`、`onChooseAvatar`、`onError`
  - `form`：`onSubmit`、`onReset`
  - `picker`：`onCancel`
  - `image` / `cover-image`：`onLoad`、`onError`
  - `canvas`：`onError`
  - `swiper`：`onTransition`、`onAnimationFinish`
  - `navigator`：`onSuccess`、`onFail`、`onComplete`
  - `slider`：`onChanging`
  - `video`：`onPlay`、`onPause`、`onEnded`、`onTimeUpdate`、`onError`
  - `web-view`：`onLoad`、`onError`、`onMessage`
  - `page-container`：`onEnter`、`onLeave`、`onAfterEnter`、`onAfterLeave`

### 4.3 原生自定义组件 `.d.ts` 声明模板

`NativeAttributes<Props>` 已内置通用属性、`data-*` 以及任意 `onXxx` / `catchXxx` 自定义事件签名，泛型参数只需声明组件 `properties` 数据字段：

```ts
// src/env.d.ts
import type { NativeAttributes } from '@solid-mini/solid-mini/jsx-runtime';

declare module '@solid-mini/solid-mini/jsx-runtime' {
  namespace JSX {
    interface IntrinsicElements {
      'native-counter': NativeAttributes<{
        value: number;
        settings?: { step: number };
      }>;
    }
  }
}
```

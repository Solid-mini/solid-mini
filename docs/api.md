# API 参考

以下按 `package.json` 的五个导出入口列出全部公开 API、类型签名与调用约束。

## 1. `@solid-mini/solid-mini`

源码入口：`src/index.ts`。

### 1.1 响应式与 Solid 2 核心转出

直接转出 `@solidjs/signals@2.0.5` 与 `solid-js@2.0.5` 的全部公开 API（除下列经适配覆盖的导出外），常用项包括：

- 状态与计算：`createSignal`、`createMemo`、`createEffect`、`createStore`、`createOptimistic`、`createProjection`、`reconcile`、`action`
- 作用域与调度：`createRoot`、`getOwner`、`runWithOwner`、`onCleanup`、`onSettled`、`untrack`、`flush`、`createReaction`、`mapArray`
- 控制流与上下文：`Show`、`For`、`Switch`、`Match`、`Index`、`createContext`、`useContext`、`createComponent`、`merge`、`lazy`、`flatten`
- 类型：`Accessor`、`Setter`、`Signal`、`SolidComponentProps`（上游 `solid-js` 的 `ComponentProps`）

### 1.2 Solid 2 边界适配（`src/solid.ts`）

为适配 WXML 不透明模板记录的读取方式，以下导出覆盖了上游实现，签名与 Solid 2 一致：

- `Loading` / `createLoadingBoundary(read, fallback, options?)`
- `Errored` / `createErrorBoundary(read, fallback)`
- `Reveal` / `createRevealOrder(read, options?)`

### 1.3 页面与组件宿主（`src/runtime.ts`）

> TSX 模式下由编译器自动调用 `mountPage` / `mountComponent`，业务代码通常不需要直接调用 `definePage` / `defineComponent`。

- `definePage(setup: (query: Query) => Bindings | void, config?: PageConfig): void`
  - 注册原生微信 `Page`。`config` 支持 `listenPageScroll?: boolean`、`canShareToOthers?: boolean`、`canShareToTimeline?: boolean`（默认均为 `false`）。
- `defineComponent<P>(options: ComponentOptions<P>): void`
  - 注册原生微信 `Component`。`options` 支持 `properties`、`options`、`behaviors`、`externalClasses`、`relations`、`data`、`onError`、`setup`。

### 1.4 生命周期 Hooks 与宿主访问（`src/runtime.ts`）

以下函数必须在页面或组件 `setup` 或其同步子 owner 内调用，否则抛错。

#### 仅页面

- `onLoad(fn: (query: Query) => unknown): void`
- `onUnload(fn: () => unknown): void`
- `onPullDownRefresh(fn: () => unknown): void`
- `onReachBottom(fn: () => unknown): void`
- `onPageScroll(fn: (option: PageScrollOption) => unknown): void`
- `onShareAppMessage(fn: (option: ShareAppMessageOption) => ShareAppMessageContent | void): void`
- `onShareTimeline(fn: () => ShareTimelineContent | void): void`
- `onAddToFavorites(fn: (option: AddToFavoritesOption) => AddToFavoritesContent | void): void`
- `onTabItemTap(fn: (option: TabItemTapOption) => unknown): void`
- `onSaveExitState(fn: () => SaveExitStateResult | void): void`

#### 页面与原生组件通用

- `onReady(fn: () => unknown): void`
- `onShow(fn: () => unknown): void`
- `onHide(fn: () => unknown): void`
- `onResize(fn: (option: ResizeOption) => unknown): void`
- `onRouteDone(fn: () => unknown): void`

#### 仅原生组件

- `onAttached(fn: () => unknown): void`
- `onDetached(fn: () => unknown): void`
- `onMove(fn: () => unknown): void`（对应微信 `lifetimes.moved`）
- `onError(fn: (error: unknown) => unknown): void`（对应微信 `lifetimes.error`）

#### 宿主访问

- `useHostContext(): HostContext`：返回冻结的宿主方法集合（不含 `setData`/`groupSetData`），宿主销毁后调用返回 `undefined`。
- `useInstance(): MiniInstance`：返回当前原始微信页面或组件实例。

### 1.5 全局响应式 Context（`src/global-context.ts`）

- `createGlobalContext<T>(defaultValue: T, key?: string): GlobalContext<T>`
  - 创建由 Solid signal 驱动的全局 Context。传入非空字符串 `key` 时会在共享运行时注册表内去重，使多个独立打包入口共享同一 store。
- `useGlobalContext<T>(context: GlobalContext<T>): Accessor<T>`
  - 消费全局 Context，返回响应式 `Accessor<T>`（仅在调用方读取时建立订阅）。
- `useGlobalContext<T>(context: GlobalContext<T>, source: T | Accessor<T>): Accessor<T>`
  - 在当前响应式 owner 内注册为该 Context 的活跃 Provider；`source` 可为静态值或 `Accessor<T>`，owner 清理时自动恢复为 `defaultValue`。

### 1.6 列表状态（`src/list.ts`）

- `createList<T extends object, K extends keyof T & string>(initial: readonly T[], options: ListOptions<T, K>): ListState<T, K>`
  - `options`: `{ key: K }`

`ListState<T, K>` 方法：

| 方法 | 签名 | 说明 |
| --- | --- | --- |
| `rows` | `() => readonly ReadonlyRow<T>[]` | 追踪结构变化；按索引读取行时返回惰性按字段建 signal 的代理 |
| `update` | `(key, patch \| (row => patch)) => boolean` | 按主键更新单行，不存在时返回 `false`；禁止修改主键值 |
| `updateAll` | `(row, index) => patch \| void` | 单次遍历更新多行；返回 `undefined`/`null` 跳过该行 |
| `batchUpdate` | 同 `updateAll` | `updateAll` 的别名 |
| `append` | `(...rows: T[]) => void` | 尾部追加新行（校验唯一主键） |
| `remove` | `(key) => boolean` | 按主键删除行，不存在时返回 `false` |
| `replace` | `(rows: readonly T[]) => void` | 全量替换并按主键复用已有行记录 |
| `peekRows` | `() => readonly ReadonlyRow<T>[]` | 无订阅读取镜像行视图（包含尚未 flush 的写入） |
| `committedRows` | `() => readonly ReadonlyRow<T>[]` | 读取已提交行视图（追踪结构变更，在 tracked 读取时会先排空待提交队列） |
| `subscribeChanges` | `() => () => number[] \| null` | 创建调用方私有变更游标：`null` 表示发生结构变更，否则返回自上次读取以来变更的行下标列表；返回的读取函数附带 `.dispose()` 并在当前 owner 销毁时自动清理 |
| `takeChanges` | `() => number[] \| null` | 返回值语义与 `subscribeChanges` 相同，按当前 `getOwner()` 复用游标 |

### 1.7 虚拟窗口（`src/window.ts`）

- `VirtualFor<T extends object>(props: VirtualForProps<T>): SolidElement`
  - 编译期组件，`props`: `{ each, itemHeight, height, overscan?, children: (row: T) => SolidElement }`。直接运行时调用会抛错。
- `visibleRange(total: number, scrollTop: number, itemHeight: number, viewport: number, overscan = 3): WindowRange`
  - 纯计算函数，返回 `{ start, end, padTop, padBottom }`。
- `bindVirtualWindow<T extends object>(readItems, readChanges, scroll, options, project): VirtualWindow<T>`
  - 根据滚动位置与行变更游标投影可见窗口，返回 `{ rows, padTop, padBottom }` 三个 `Accessor`。

### 1.8 类型工具

- `ComponentProps<T>`：同时支持微信内置标签名（`keyof JSX.IntrinsicElements`）、Solid 逻辑组件（`ValidComponent`）与原生 `properties` 声明对象（`Record<string, PropertyDeclaration>`）。
- 事件与配置类型：`MiniEvent<D>`、`Query`、`Methods`、`Bindings`、`HostContext`、`MiniInstance`、`RuntimeOptions`、`PageConfig`、`PageOptions`、`ComponentRelation`、`PropertyDeclaration`、`ComponentOptions`、`PageScrollOption`、`ShareAppMessageOption`、`ShareAppMessageContent`、`ShareTimelineContent`、`AddToFavoritesOption`、`AddToFavoritesContent`、`ResizeOption`、`TabItemTapOption`、`SaveExitStateResult`、`GlobalContext<T>`、`ListKey`、`ListOptions`、`ListState`、`WindowRange`、`VirtualWindow`、`VirtualForProps`。

---

## 2. `@solid-mini/solid-mini/jsx-runtime`

源码入口：`src/jsx-runtime.ts`（纯类型模块，不产出运行时 JSX 工厂）。

- `JSX.Element`：等同 `solid-js` 的 `Element`。
- `JSX.Attributes`：微信标签通用属性（`id`、`class`、`style`、`slot`、`hidden`、`data-*` 与通用 `on*`/`catch*` 事件）。
- `JSX.IntrinsicElements`：32 个内置微信组件 + `block` + `slot` 的基础属性与事件类型。
- `NativeAttributes<Props = {}>`：用于通过 `declare module '@solid-mini/solid-mini/jsx-runtime'` 扩展已注册的原生自定义组件标签类型。

---

## 3. `@solid-mini/solid-mini/renderer`

源码入口：`src/renderer.ts`（供编译器生成代码调用的底层渲染接口）。

- `mountPage(component: (props: { query: Query }) => unknown, options?: PageOptions): void`
- `mountComponent<P>(component: (props: ComponentProps<P>) => unknown, options?: Omit<ComponentOptions<P>, 'setup'>, staticRoot?: string, native?: NativeRoot): void`
- `template(name, bindings, events, children, nativeText?, nativeLists?, nativeAttrs?, state?, keyedRows?, scalarLists?, tupleLists?, tupleEvents?): Template | Read<Template>`
- `nativeProps(read, keys): Read<Record<string, unknown>>`
- `projectColumns(previous, dirty, rows, project, width?, textMask?)`
- `projectIndexed(previous, dirty, rows, project)`
- `listRows(source)`、`listChanges(source)`
- `bindVirtualWindow`、`visibleRange`
- 类型：`Template`、`NativeRoot`、`PageOptions`

---

## 4. `@solid-mini/solid-mini/compiler`

源码入口：`compiler/index.mjs`（以及 `compiler/app.mjs`、`compiler/config.mjs`）。

- `compileModule(source, options?)`
  - 将单个 `.tsx` 模块源码转换为 ESM 代码、WXML `<template>` 片段与静态递归图。
  - 返回 `{ code, templates, templateDefs, map, wxml, nativeRoot, nativeState, eager, entryTemplate, typeInputs, recursion, usedNativeComponents }`。
- `buildPage(options)`
  - 编译并打包单个页面（`kind: 'page'`）或组件（`kind: 'component'`），支持 `minify`、`sourcemap`（默认 `!minify`）、`define`、`root` 等选项，生成 `<name>.js`、可选 `<name>.js.map`、`<name>.wxml`、`<name>.json`、按需 `<name>.recursive/` 以及（未传入共享 `runtime` 时）`vendor/solid-mini.js`。
  - 返回 `{ javascript, wxml, runtime, modules, inputs, runtimeInputs }`。
- `buildComponent(options)`
  - 等价于 `buildPage({ ...options, kind: 'component' })`。
- `buildRuntime({ outfile, minify?, development?, observe?, exports? })`
  - 通过 Rolldown 生成 CJS 格式的共享运行时 `vendor/solid-mini.js`，返回 `{ file, inputs }`。
- `buildApp(config)`
  - 校验配置并依次执行插件 `buildStart`、按分包组单遍 Rolldown 打包与共享业务 chunk 拆包、叶子 WXML `<import>` 提取与压缩、插件 `transformWxml` / `transformJs` / `transformStyle` 钩子、静态 `assets` 拷贝以及共享 `vendor/solid-mini.js` 裁剪；通过 `.solid-mini-build.json` 校验所有权后先清理过期产物与空目录再提交写入目标目录，并原子更新 `.solid-mini-build.json`。
  - 返回 `{ outdir, entries, runtime, chunks, runtimeInputs, inputs, files }`。
- `watchApp(configuration, { interval?, watchFiles?, onBuild?, onError? }?)`
  - `configuration` 可为静态配置对象或每次重建调用的异步加载函数（如 `() => loadConfig(file)`）。自动监听源码、`.css`/`.wxss`、`config.assets` 与插件返回的 `watchFiles`。
  - 返回 `{ close(): Promise<void> }`。
- 辅助导出：`loadConfig`、`CompileError`、`runtimeConditions`、`runtimeModules`、`blockedRuntimeModules`、`blockedRuntimeError`。

---

## 5. `@solid-mini/solid-mini/tailwind`

源码入口：`compiler/tailwind.mjs`（类型声明：`compiler/tailwind.d.ts`）。

- `tailwind(options?: TailwindPluginOptions): SolidMiniPlugin`
  - 仅支持 Tailwind CSS v4 + `weapp-tailwindcss` v5：从业务项目 `root` 动态解析 `peerDependencies`（`postcss`、`@tailwindcss/postcss`、`tailwindcss`、`weapp-tailwindcss/core` 与可选 `autoprefixer`，兼容 CJS 与纯 ESM `"import"` 导出；检测到 `tailwindcss` v3 会抛出升级错误），生成转译后的 `app.wxss` 并在构建管线中自动转换 WXML（含共享 `chunks/t.wxml`）与业务 JS 中的类名。
  - `options`：`entry`（默认 `'src/app.css'`，CSS-first 入口）、`config`（默认自动探测 `tailwind.config.{cjs,js,mjs}` 并注入为 `@config` 指令，入口 CSS 已声明 `@config` 时不重复注入；传 `false` 跳过）、`content`（注入为 `@source` / `@source not` 指令，相对 `root` 解析，默认 `['src/**/*.{ts,tsx}']`）、`rem2rpx`（默认 `true`）、`px2rpx`（默认 `false`，设 `true` 按 1:1 适配 750 设计稿，或传自定义倍率如 `2` 转换声明体中的小写 `px`）、`outFile`（默认 `'app.wxss'`）、`minify`（默认跟随构建 `minify`）、`skipRuntime`（默认 `true`）。
- `transformPxToRpx(value: string, ratio?: number): string`
  - 将 CSS 声明值中的小写 `px` 数值按比例转换为 `rpx`，跳过字符串、`url(...)`、CSS 变量名及连字符标识符。
- `extractClassNames(css: string): Set<string>`
  - 仅从 CSS 选择器上下文提取解码后的原始类名（正确解码 `\\32 xl` 等 CSS 十六进制转义、任意值与非 ASCII 字符，跳过声明体数值、URL、字符串、注释与属性选择器）。
- `minifyCss(css: string): string`
  - 状态机 CSS/WXSS 压缩器，完整保留字符串字面量、`url(...)`、`calc()` 加减号空格、`@keyframes` 中的 `0%`、自定义属性空值（`--tw-*: ;`）、后代伪类空格（`.parent :first-child`）、媒体查询与转义字符。
- 类型导出：`SolidMiniPlugin`、`SolidMiniBuildStartContext`、`SolidMiniBuildStartResult`、`SolidMiniTransformWxmlContext`、`SolidMiniTransformJsContext`、`SolidMiniTransformStyleContext`、`TailwindContentConfig`、`TailwindPluginOptions`。

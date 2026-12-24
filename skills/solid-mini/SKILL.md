---
name: solid-mini
description: >-
  使用 solid-mini（基于 Solid 2.0.5 的微信小程序 TSX 编译与运行时框架）初始化工程、编写页面与组件、管理列表与跨页状态、配置构建及排查报错。
  Use when: 使用 solid-mini 开发、修改、重构或调试微信小程序（含搭建 npm 工程、编写页面/逻辑组件/原生自定义组件、配置 solid-mini.config.mjs、处理生命周期/事件/列表/异步边界，或审阅粘贴的 solid-mini 代码）。
  Don't use for: 浏览器端标准 SolidJS Web 或 SSR 应用、未使用 solid-mini 的手写 WXML/JS 小程序、React/Taro/uni-app/Vue 小程序，或纯后端接口开发。
created_by: skill_creator
---

# solid-mini 微信小程序开发指南

默认使用中文回复并撰写注释与说明文档；所有命令、文件路径、配置键名、TSX 代码与 API 标识符保持原样。

## 1. 运行机制与反惯性规则

`solid-mini` 在构建期将 TSX 编译为微信原生 WXML、JSON 与 CJS 代码，把所有入口的框架依赖重定向到单份裁剪后的 `vendor/solid-mini.js`，并在微任务结算点（`onSettled`）通过 `setData` 或同页 `groupSetData` 批量提交脏路径，不引入浏览器 DOM 或虚拟 DOM。

编写代码前先核对以下与 React、Solid 1.x 及手写小程序不同的硬约束：

| 场景 | 常见错误写法（惯性误用） | `solid-mini`（Solid 2.0.5）写法 | 原因与后果 |
| --- | --- | --- | --- |
| 组件函数求值 | 在函数体顶层写依赖重渲染的计算 | 用 `createMemo` 或直接在 JSX 表达式中调 getter | 组件函数仅在挂载时执行一次，状态更新不会重跑组件函数 |
| 读取 `props` | `function Card({ title }: Props)` | `function Card(props: Props)` 后在 JSX / memo / 回调中读 `props.title` | 顶层解构只在挂载时取值一次，会丢失后续响应式更新 |
| 副作用 `createEffect` | `createEffect(() => { log(n()); })` | `createEffect(() => n(), val => { log(val); })` | Solid 2 采用双参数 `createEffect(compute, effect)`，单参数不会执行副作用回调 |
| 同步断言状态 | `setCount(1); assert(count() === 1)` | `setCount(1); flush(); assert(count() === 1)` | Solid 2 默认异步调度提交；测试或需立即结算 `setData` 时显式调 `flush()` |
| Context 注入 | `<ThemeCtx.Provider value={v}>` | `<ThemeCtx value={v}>...</ThemeCtx>` | Solid 2 直接把 Context 对象当作 JSX 组件标签使用 |
| Store 更新 | 原地改字段或 Solid 1 多级路径参数 | `setState(draft => { draft.items[0].done = true; })` | Solid 2 `createStore` 通过草稿函数更新状态 |
| `<For>` 行参数类型 | 传了 `keyed` 仍写 `row.title` | 无 `keyed` 读 `row.title`；有 `keyed={r => r.id}` 读 `row().title` | Solid 2 传入 `keyed` 函数时回调首参变为 `Accessor<T>` |
| `<Errored>` 重试 | 改信号后同帧同步调 `reset()` | 改信号后在 `Promise.resolve().then(() => reset())` 中调 `reset()` | 须等新信号在 Solid 2 计算图中完成提交后再重置错误边界 |

---

## 2. 初始化小程序工程（npm 包接入）

环境要求：Node.js `>=22.12.0`。新建独立小程序项目时创建以下 4 个基础文件：

### 2.1 `package.json`

```json
{
  "name": "my-miniprogram",
  "private": true,
  "type": "module",
  "scripts": {
    "typecheck": "tsc -p tsconfig.json",
    "build": "npm run typecheck && solid-mini build",
    "dev": "solid-mini watch"
  },
  "dependencies": {
    "@solid-mini/solid-mini": "^0.1.0"
  },
  "devDependencies": {
    "typescript": "^7.0.2"
  }
}
```

- 编译器只做 AST 转换与 `rolldown` 打包，不执行完整类型检查；正式构建前始终先运行 `tsc -p tsconfig.json`。
- 代码中可从 `@solid-mini/solid-mini`（或 `solid-js`）导入标准响应式 API；小程序宿主生命周期、`createList`、`VirtualFor`、`useHostContext`、`createGlobalContext` 统一从 `@solid-mini/solid-mini` 导入。

### 2.2 `tsconfig.json`

```json
{
  "compilerOptions": {
    "target": "ES2020",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "noEmit": true,
    "skipLibCheck": true,
    "types": [],
    "jsx": "preserve",
    "jsxImportSource": "@solid-mini/solid-mini"
  },
  "include": ["src/**/*.ts", "src/**/*.tsx"]
}
```

- 必须保留 `"jsx": "preserve"` 与 `"jsxImportSource": "@solid-mini/solid-mini"`，且不得在 `lib` 中加入 `"DOM"`（小程序逻辑层不存在 `window` / `document`）。
- 采用 `"NodeNext"` 时，项目内相对导入写 `.js` 后缀（如 `import Card from './Card.js'`，`rolldown` 会自动解析到 `.ts` / `.tsx`）；若希望省略相对导入后缀，可改用 `"module": "ESNext"` 与 `"moduleResolution": "Bundler"`。
- 如需 `wx`、`App`、`getApp` 类型，可安装 `miniprogram-api-typings` 并填入 `types`，或在 `src/env.d.ts` 中按实际用到的接口声明 `declare global`。

### 2.3 `solid-mini.config.mjs` 与 `project.config.json`

```js
// solid-mini.config.mjs
export default {
  outdir: 'miniprogram',
  appEntry: 'src/app.ts',
  style: 'src/app.wxss',
  app: {
    pages: ['pages/home/index'],
    window: { navigationBarTitleText: '示例小程序' },
  },
  pages: {
    'pages/home/index': {
      entry: 'src/home.tsx',
      style: 'src/home.wxss',
    },
  },
};
```

在微信 `project.config.json` 中设置 `"miniprogramRoot": "miniprogram/"`，用微信开发者工具导入项目根目录。完整配置项、分包校验、`development` / `observe` 模式及编译期报错排查见同目录下的 `references/config-and-cli.md`。

严禁手工编辑 `miniprogram/` 下的生成文件：`buildApp` 会比对 `miniprogram/.solid-mini-build.json` 中的 SHA-256 哈希，检测到人工改动会拒绝覆盖并中止构建。

---

## 3. 核心架构选型决策

### 3.1 页面、逻辑子组件与原生自定义组件

- 页面入口（`pages`）：`.tsx` 文件必须 `export default function PageName(props: { query: Query })`，参数 `props.query` 对应微信 `Page.onLoad(query)`。

- 逻辑子组件（默认首选）：首字母大写标签（`<TaskCard />`）或成员标签（`<UI.Button />`）。拥有独立 Solid owner 与 `onCleanup` 作用域，支持任意函数回调 `props`、`{...props}` 展开、多 `children` 与 `<>...</>`，共享所属页面或原生组件的宿主实例与 WXSS。

- 原生自定义组件（按需使用）：仅在需要微信 `styleIsolation` 样式隔离、`<slot>` 插槽、`behaviors`（如 `wx://form-field`）、`externalClasses` 或组件间 `relations` 时，在 `solid-mini.config.mjs` 的 `components` 中注册：
  1. 组件路由至少两段（如 `components/counter/index`），在消费方 `usingComponents` 注册带连字符的小写标签名（如 `native-counter`，禁用保留名 `sm-internal-node`）。
  2. 在 `src/env.d.ts` 中扩展 `@solid-mini/solid-mini/jsx-runtime` 的 `JSX.IntrinsicElements`（使用 `NativeAttributes<{...}>`，模板见 `references/api-cheatsheet.md`）。
  3. 组件内部通过 `useHostContext().triggerEvent?.('change', detail)` 向父级派发自定义事件，父级用 `onChange` / `catchChange` 监听。

### 3.2 状态共享方案

| 共享范围 | API 选型 | 关键约束 |
| --- | --- | --- |
| 组件内部局部状态 | `createSignal` / `createMemo` / `createStore` | 引用类数据需满足 JSON 可序列化要求（仅当值写入模板绑定或原生属性时校验） |
| 同一页面或同一原生组件内的逻辑子树 | `createContext` + `useContext` | 无法跨越独立打包的原生自定义组件边界或跨页面传递 |
| 跨原生自定义组件边界、跨页面响应式共享 | `createGlobalContext(defaultVal, 'app:key')` + `useGlobalContext` | 多入口构建必须传非空字符串 `key` 以复用同一 store；同一时刻只允许一个活跃 Provider（owner 销毁自动回退 `defaultVal`） |

### 3.3 列表渲染选型

| 场景特征 | 推荐写法 | 性能与编译行为 |
| --- | --- | --- |
| 纯单行文本数组 | `<For each={items()}>{x => <text>{x.label}</text>}</For>` | 编译为单列 `scalarLists`，不创建行级 owner |
| 常规增删改查列表（数百行内，行体仅含内置原生标签与纯表达式） | `const list = createList(init, { key: 'id' })` + `<For each={list.rows()}>{row => ...}</For>` | 编译为 SoA 列投影（`projectColumns`）；调 `list.update(id, patch)` 只提交单格路径 `vK[index]` |
| 行内含逻辑子组件、`<Show>` 分支或行私有信号 | `createList` + `<For each={list.rows()}>`（或 `createStore` + `<For each={...} keyed={r => r.id}>`） | 每行独立 Solid owner，保留子组件局部状态 |
| 固定行高长列表（千行至万行） | `createList` + `<VirtualFor each={list.rows()} itemHeight={48} height={600} overscan={4}>` | 编译为原生 `scroll-view` 视口窗口，视口外行更新不触发 `setData` |

列表硬规则：
- `createList` 的行必须是普通对象，主键值为唯一 `string` 或有限 `number`；`update(key, row => patch)` 中的 `row` 是深度只读代理，原地修改属性或修改主键字段会抛 `TypeError`。批量改多行用 `list.updateAll(row => patchOrUndefined)`。
- `<VirtualFor>` 的 `itemHeight`、`height` 必须是正数字面量，`overscan` 必须是非负数字面量；子节点只能是单参数箭头函数且行体不能包含组件、属性展开或内联事件。若虚拟列表行需要点击交互，在行根节点挂 `data-id={row.id}`，并在 `<VirtualFor>` 外层包一层 `<view onTap={e => ...}>` 通过 `e.target?.dataset.id` 做事件委托。

---

## 4. JSX、事件、生命周期与数据红线

1. **原生标签与属性语法**
   - 仅使用内置微信原生标签（`view`、`text`、`button`、`input`、`scroll-view` 等 33 个标签，完整列表见 `references/api-cheatsheet.md`）；原生自定义组件内额外可使用 `<slot />` 与 `<slot name="..." />`。
   - 原生属性一律用微信小写或连字符名（`class`、`style`、`hover-class`、`scroll-y`、`data-*`），`class` 与 `style` 仅传字符串。
   - 严禁在原生标签上写 `className`、`htmlFor`、`wx:*`、`bind*`、`catch*`、`capture-*`、`data-sm-*`、`ref`、`key`、`children`，严禁声明 `__sm_` 开头的标识符。
   - JSX 文本和字符串字面量属性中不能直接出现 `{{`（需写为 `{'{{'}`），仅支持 `&amp;`、`&lt;`、`&gt;`、`&quot;`、`&apos;`、`&nbsp;` 与合法数字实体。

2. **事件与原生属性展开**
   - 冒泡事件写 `onTap`、`onInput`、`onConfirm` 等，阻止冒泡写 `catchTap`、`catchInput` 等；输入框取值写法：`onInput={e => setVal(String((e.detail as { value: string }).value))}`。
   - 原生标签 `{...obj}` 展开要求 `obj` 静态类型为封闭有限属性集（`any`、`unknown`、索引签名或调用签名会在编译期报错；运行时出现未声明键会抛 `TypeError`）。
   - WXML 同一事件不能混用 `bind*` 与 `catch*`：展开 `ComponentProps<'button'>` 前须用 `Pick<ComponentProps<'button'>, 'disabled' | 'onTap'>` 收窄，或在展开后显式声明同名事件属性覆盖。

3. **生命周期与 `PageConfig` 显式开关**
   - 所有 `on*` 生命周期必须在页面或组件同步挂载阶段（或同步子 owner 内）调用。
   - `onPageScroll`、`onShareAppMessage`、`onShareTimeline` 默认不挂载到底层 `Page`（避免无谓跨线程滚动通信或误开分享菜单）：使用它们时**必须**在 `solid-mini.config.mjs` 对应页面项同步配置 `listenPageScroll: true`、`canShareToOthers: true` 或 `canShareToTimeline: true`；使用 `onPullDownRefresh` 时需在页面 `config` 中配置 `enablePullDownRefresh: true`。
   - 访问原生宿主能力（`createSelectorQuery`、`createIntersectionObserver`、`triggerEvent`、`animate` 等）优先调 `useHostContext()`；不要通过 `useInstance().setData(...)` 手写改动模板托管数据。

4. **视图绑定 JSON 序列化限制**
   - 任何写入视图槽位或组件数据的值仅允许 `string`、`boolean`、有限 `number`、`null`（`undefined` 自动转 `null`）、普通对象与数组。
   - `Date`、`Map`、`Set`、函数、`Symbol`、`BigInt`、`NaN`、`Infinity`、类实例、循环引用及含 `__proto__` / `prototype` / `constructor` 键的对象会在运行时抛出 `TypeError`——日期、集合等应在 memo 或投影表达式中先转为字符串、数字或普通数组。

---

## 5. Solid 2 异步边界与乐观更新模板

`Loading`、`Errored`、`Reveal` 与 `createOptimistic` + `action` 已针对 WXML 模板完成边界适配：

```tsx
import { action, createMemo, createOptimistic, createSignal, Errored, Loading, onCleanup } from '@solid-mini/solid-mini';

export function AsyncPanel(props: { fetcher: (v: number) => Promise<string>; saver: (n: number) => Promise<void> }) {
  let active = true, inFlight = false;
  onCleanup(() => { active = false; });

  // 1. 异步读取 + 错误恢复 + 重新加载过渡
  const [ver, setVer] = createSignal(0);
  const data = createMemo(() => props.fetcher(ver()));

  // 2. 乐观更新（generator action 抛错时自动回滚 visible）
  const [saved, setSaved] = createSignal(0);
  const [visible, setVisible] = createOptimistic(() => saved());
  const commit = action(function* (next: number) {
    setVisible(next);
    yield props.saver(next);
    if (active) setSaved(next);
  });

  const onSaveTap = () => {
    if (inFlight) return; // 防止 setData 抵达视图层前的连续点击重入
    inFlight = true;
    void commit(saved() + 1).finally(() => { inFlight = false; });
  };

  return (
    <view>
      <Errored fallback={(err, reset) => (
        <view>
          <text>{String(err())}</text>
          <button onTap={() => {
            setVer(v => v + 1);
            void Promise.resolve().then(() => { if (active) reset(); });
          }}>重试</button>
        </view>
      )}>
        <Loading on={ver()} fallback={<text>加载中...</text>}>
          <text>{data()}</text>
        </Loading>
      </Errored>
      <button onTap={onSaveTap}>计数：{visible()}</button>
    </view>
  );
}
```

## 6. 按需查阅参考文件

从读取本 `SKILL.md` 所在的技能目录按需打开以下参考文档：

- `references/config-and-cli.md`：CLI 命令、编程式构建接口、`solid-mini.config.mjs` 全量字段、分包与自定义组件路由规则、构建调试模式及 `CompileError` 对照修复表。
- `references/api-cheatsheet.md`：`solid-mini` 五个子路径导出清单（含 `@solid-mini/solid-mini/tailwind`）、`ListState` 全方法签名、页面与组件生命周期完整映射表、原生自定义组件 `.d.ts` 类型扩展模板及内置标签专属事件清单。

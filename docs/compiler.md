# 编译器与构建

`@solid-mini/solid-mini/compiler` 将 TSX 页面和原生组件编译为微信原生 WXML、JSON 与 CJS 脚本，通过 `rolldown` 单遍打包、按分包边界拆分共享业务 chunk，并在应用级构建中裁剪出单份共享运行时 `vendor/solid-mini.js`。

## 1. CLI 用法

业务项目通过 `solid-mini` 命令调用（仓库内部开发可直接运行 `node compiler/cli.mjs`）：

```sh
npx solid-mini build [config.mjs]
npx solid-mini watch [config.mjs]
```

`config.mjs` 默认为当前目录下的 `solid-mini.config.mjs`。

- `build`：加载配置并执行一次完整构建，完成后输出入口数与输出目录。
- `watch`：首次构建后持续监听源码与配置变更，收到 `SIGINT` 或 `SIGTERM` 时关闭 watcher 并退出进程（退出码 `0`）。

## 2. 配置文件 `solid-mini.config.mjs`

配置文件必须默认导出普通对象，所有非插件字段仅接受普通 JSON 值与原生属性构造函数（`String`、`Number`、`Boolean`、`Array`、`Object`），拒绝 `__proto__`、`prototype`、`constructor` 键、循环引用及非法字段类型；相对路径的 `root` 会相对配置文件所在目录解析。纯配置的重载在独立 `Worker` 线程中执行（带超时保护），以热重载其导入的辅助模块；包含函数钩子或有状态插件（`plugins`）的配置自动在主进程通过带 cache-bust 查询参数的 ESM 动态导入加载。

### 完整配置结构

```js
import { tailwind } from '@solid-mini/solid-mini/tailwind';

export default {
  root: '.',                  // 可选，默认配置文件所在目录（相对路径相对配置文件目录解析）
  outdir: 'miniprogram',      // 可选，默认 'miniprogram'（不能包含 root）
  appEntry: 'src/app.ts',     // 可选，不填时自动生成 'App({});'
  style: 'src/app.wxss',      // 可选，复制到 <outdir>/app.wxss
  minify: false,              // 可选，是否压缩 JS/WXML/JSON、启用短模板 ID 并去除 debugger 与注释（默认 false）
  sourcemap: true,            // 可选，是否生成 .js.map（默认 !minify）
  development: false,         // 可选，启用 Solid development 条件与组件源码位置诊断
  observe: false,             // 可选，启用 Solid observe 条件与交互归因（与 development 互斥）
  define: {                   // 可选，编译期常量替换（键为非空字符串，值必须为源码字符串，如 JSON.stringify(...)）
    __API_BASE_URL__: JSON.stringify('https://api.example.com'),
  },
  assets: [                   // 可选，拷贝静态文件或目录到 outdir（受项目根边界与 .solid-mini-build.json 清单托管）
    'project.config.json',
    { from: 'src/assets/tabbar', to: 'assets/tabbar' },
  ],
  plugins: [                  // 可选，构建插件（buildStart / transformWxml / transformJs / transformStyle）
    tailwind(),
  ],

  app: {
    // 直接输出为 <outdir>/app.json 的字段
    pages: ['pages/home/index', 'pages/about/index'], // 可选，省略时按 pages 对象键顺序生成
    subPackages: [            // 可选（也兼容小写的 subpackages，输出统一规范为 subPackages）
      { root: 'pkgA', pages: ['detail/index'] },
      { root: 'pkgIndep', pages: ['landing/index'], independent: true }, // 独立分包：隔离 chunks 与 runtime
    ],
    usingComponents: {},      // 可选，全局原生组件映射（仅支持项目内相对路径或 '/' 开头路径）
    window: {
      navigationBarTitleText: '示例应用',
    },
  },

  pages: {
    'pages/home/index': {
      entry: 'src/home.tsx',           // 必填，必须为 .tsx 文件
      style: 'src/home.wxss',          // 可选，复制到对应路由的 .wxss
      listenPageScroll: false,         // 可选，布尔值，开启 Page.onPageScroll
      canShareToOthers: false,         // 可选，布尔值，开启 Page.onShareAppMessage
      canShareToTimeline: false,       // 可选，布尔值，开启 Page.onShareTimeline
      config: {                        // 可选，输出到 <route>.json（上述三个开关若写在这里也会被提取）
        navigationBarTitleText: '首页',
        usingComponents: {
          'native-counter': '/components/counter/index',
        },
      },
    },
  },

  components: {
    'components/counter/index': {
      entry: 'src/counter.tsx',        // 必填，必须为 .tsx 文件
      style: 'src/counter.wxss',       // 可选
      properties: {                    // 可选，微信 Component.properties
        value: Number,
        settings: { type: Object, value: { step: 1 } },
      },
      options: {                       // 可选，微信 Component.options
        multipleSlots: true,
        styleIsolation: 'isolated',
      },
      behaviors: [],                   // 可选，string[]
      externalClasses: [],             // 可选，string[]
      relations: {},                   // 可选，纯 JSON 对象字典
      config: {                        // 可选，合并输出到 <route>.json（自动加 component: true）
        usingComponents: {},
      },
    },
  },
};
```

### 路由与配置校验规则

1. 至少声明一个 `pages` 入口；`pages` 与 `components` 的路由不能重名。
2. 所有路由必须匹配 `/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)+$/`（至少两段），且不能以 `vendor/` 或 `chunks/` 开头；独立分包内的页面与组件也不能以 `${root}/vendor/` 或 `${root}/chunks/` 开头。
3. 使用 `subPackages` 时，每个子包的 `root` 与 `pages` 拼接后的完整路由必须都声明在顶层 `pages` 中；主包 `app.pages` 与所有子包 `pages` 的并集必须不重不漏覆盖全部声明的页面。
4. `usingComponents` 仅支持项目内路径（以 `/` 或 `.` 开头），且解析后的路由必须已在 `components` 中声明；组件标签名必须匹配 `/^[a-z][a-z0-9]*-[a-z0-9-]+$/`，禁止使用保留标签名 `sm-internal-node`。

## 3. 共享运行时与自动裁剪

`buildApp`（以及独立调用的 `buildPage`）会将以下模块导入全部外部化，重定向到单份 `vendor/solid-mini.js`：

- `solid-js`、`solid-js/attribution`、`solid-js/refresh`
- `@solidjs/signals`、`@solidjs/signals/attribution`
- `@solid-mini/solid-mini`、`@solid-mini/solid-mini/renderer`

重定向外部模块使所有页面、组件和 `app.js` 共享同一个响应式调度器与全局上下文注册表；构建器同时禁止导入 `solid-js/internal`，遇到该导入直接报错。

打包期间，`compiler/bundler.mjs` 使用 Rolldown 进行单遍内存构建与分包感知拆包：

- 被 2 个及以上页面共享的业务模块会合并到共享 chunk（主包与跨分包共享放入 `chunks/`；仅由单个普通分包内页面消费的 chunk 自动迁移至 `<subRoot>/chunks/`；独立分包完全隔离，各自生成 `<subRoot>/chunks/` 与 `<subRoot>/vendor/solid-mini.js`，绝不引用主包）。
- 直接在内存中使用 Rolldown 内置的 Rust OXC 解析器扫描各 CJS chunk，收集实际读取的运行时导出名并求并集（始终保留 `flush`），仅将这些符号打包进对应 `vendor/solid-mini.js`；若命名空间逃逸或动态访问则自动回退全量导出。

`buildRuntime` 还会注入顶部 banner，为缺少全局 `queueMicrotask` 或 `performance.now` 的小程序基础库或测试 VM 提供兜底实现（分别回退到 `Promise.resolve().then` 和 `Date.now`）。

## 4. `development` 与 `observe` 条件

`runtimeConditions({ development, observe })` 决定打包条件（两者互斥，不能同时为 `true`）：

| 模式 | Rolldown `conditionNames` | 额外行为 |
| --- | --- | --- |
| 默认（生产） | `['browser']` | `minify` 默认 `false`（按配置开启压缩）；`bundleRuntime` 启用 `dce-only` 死代码裁剪，`__SM_OBSERVE__ = false` |
| `development: true` | `['browser', 'development']` | 开启开发态警告、`__SM_OBSERVE__ = true`，并向逻辑组件 `createComponent` 注入 `filename:line:col` 诊断信息 |
| `observe: true` | `['browser', 'observe']` | 启用 Solid `OBSERVE` 归因追踪，`__SM_OBSERVE__ = true`，事件派发包裹在 `OBSERVE.attribution.withInteraction` 中，并注入组件诊断位置 |

## 5. 隔离构建、所有权清单与 Watch

### 隔离构建与 `.solid-mini-build.json`

`buildApp` 先在 `<outdir>` 同级的临时目录 `.solid-mini-build-*` 中完成所有页面、组件、runtime 和配置文件编译：

- 编译出错时，构建器清理临时目录，上一次成功构建的 `<outdir>` 保持不变。
- 写入前比对 `<outdir>/.solid-mini-build.json` 中记录的 SHA-256 哈希；若目标文件与记录不一致（说明经过人工修改），构建器中止写入并报错，避免覆盖手改内容。
- 写入时先删除上次清单中不再生成的旧产物与空目录（支持文件↔目录路径切换），再提交新产物并原子更新 `.solid-mini-build.json`。

### `watchApp`

- 同时使用 `fs.watch(root, { recursive: true })` 和定时元数据轮询（默认 `interval: 250` ms，最小 `25` ms）计算 `.ts`/`.tsx`/`.js`/`.mjs`/`.cjs`/`.json`/`.wxss`/`.css`、`config.assets` 以及插件返回的 `watchFiles` 的路径、`mtimeMs` 与 `size` 指纹。
- 自动忽略 `outdir`、`node_modules`、`.git`、`.agents` 和 `.solid-mini-build-*`。
- 不支持在 watch 期间热切换 `root` 或 `outdir`（修改后需重启 watch）。

## 6. 编译期降级优化

编译器按 JSX 结构选择更轻量的 WXML 输出路径，只在无法静态降级时回退到通用动态模板。

### 6.1 静态 `<Show>` 降级为原生 `wx:if` / `wx:else`

当 `when` 分支和可选 `fallback` 仅由静态原生标签与静态字符串属性构成时，编译器只生成单个布尔值槽位 `vN` 和原生 `<block wx:if>` / `<block wx:else>` 块。

### 6.2 纯文本 `<For>` 降级为 `scalarLists` 单列数组

形如 `<For each={rows}>{row => <text class="...">{expr}</text>}</For>`（可选 `keyed={true}`）的列表，直接映射为单个文本数组绑定 `<text wx:for="{{vN}}">{{item}}</text>`，不创建行级 Solid owner。

### 6.3 固定原生行 `<For>` 降级为 SoA 列投影（`projectColumns`）

满足以下条件时，编译器将每列拆为平行数组 `vN`、`vN+1`...，事件通过模板级委托配合 `data-sm-idx="{{index}}"` 派发：

- 不带 `keyed` / `fallback`；
- 行体为固定原生标签树；
- 所有动态表达式只依赖行参数，且为纯表达式（无副作用、无嵌套 JSX 或函数）。

若 `each` 为 `list.rows()`（来自 `createList`），运行时利用增量变更游标仅提交变动单元格路径 `vK[index]`。若投影了 `row.id`，编译器自动以 `wx:key="*this"` 作为主键列；否则使用 `wx:key="index"`。

### 6.4 无状态 Keyed 原生组件 `<For>` 降级为 `keyedRows`

形如 `<For each={rows()} keyed={row => row.id}>{row => <my-card info={row()} />}</For>`（自闭合标签且仅有一个属性接收 `row()`）的列表，编译为 `<block wx:for="{{vN}}" wx:key="id"><my-card info="{{item}}"/></block>`。运行时按 key 复用未变化行的快照。

### 6.5 `<VirtualFor>` 降级为原生 `scroll-view` 窗口

编译为固定高度的 `<scroll-view scroll-y="true">`、`padding-top`/`padding-bottom` 占位与 `bindVirtualWindow`，只向视图层发送可见窗口及 `overscan` 范围内的行元组。

### 6.6 原生组件固定根（`nativeRoot` 与 `eager`）

当原生组件默认导出函数末尾只有单个顶层 JSX 返回且不含属性展开时，编译器将根模板直接内联到组件 WXML 根部。对 `props.xxx` 路径与顶层字面量初始化的 `createSignal(literal)`，简单表达式（字面量、模板字符串、三元、`!`、`===`/`!==`/`&&`/`||`/`+`/`-`/`*`）直接下沉给 WXML 求值。

如果组件根部没有其他动态绑定和动态子节点，编译器会标记 `eager: true`，首帧直接由微信 WXML 绘制，无需等待 JS `setData`。

### 6.7 严格 Fail-Closed 的按需递归边界（`<name>.recursive/`）

仅当生成的 WXML 含有动态 `<template is="{{...">` 或缺少固定入口模板，**且** `compiler/recursion.mjs` 的跨模块静态分析未能证明无重入风险时，编译器才输出 `<name>.recursive/`（内部注册 `sm-internal-node` 虚拟宿主组件，`virtualHost: true, styleIsolation: 'shared'`）以及 `sm_recursive` 模板，用以绕过微信 WXML `<template>` 不能自递归的限制并通过 `bindsmrelay` 转发事件。

静态分析严格采用 **fail-closed** 策略：只有在整个可达模块图上可以严格证明没有任何模板或 `sm_list` 可能重入自身时才会省略 `.recursive/`。以下任意情况均会保守输出 `.recursive/`：

- 直接自递归、跨非 JSX 包装函数的互递归、嵌套动态列表（`sm_list -> sm_list`）或嵌套包装组件（`<Popup><Popup/></Popup>`）；
- 通过属性别名（`const c = props.children`）、透传属性（`...spread` 进入渲染或转发属性的组件）、裸组件引用（`<Holder comp={Holder} />`、`<For>{renderRow}</For>`）构成潜在环路；
- 存在逃逸 JSX（存入变量、事件回调中传入 signal setter 等）、逃逸的本地或导入 TSX 组件函数、`...rest` 解构或动态 `props[key]`、参数默认值 JSX、`lazy` / `Dynamic` / `import()` / `createComponent`，或非 `.tsx` 模块（如 `.ts` barrel）导入 `.tsx` / `@solid-mini/solid-mini/renderer`。

### 6.8 WXML 共享叶子模板提取（`<import>`）、去重、短 ID 与压缩

在 `buildApp` 中，`compiler/wxml-optimize.mjs` 按分包组执行 WXML 优化：

- **仅提取叶子模板（WeChat `<import>` 隔离作用域约束）**：微信小程序 `<import src="..."/>` 具有非传递、隔离的模板作用域——被导入文件中的 `<template>` **无法**解析调用方页面的本地模板、内置模板（`sm_text` / `sm_list` / `sm_recursive`）或其他兄弟 `<import>` 文件中的模板。因此构建器严格**只提取叶子模板**（模板体内不含任何 `<template ...>` 调用且被 `>= 2` 个入口共享）到扁平的 `chunks/t.wxml`（或普通分包独占的 `<subRoot>/chunks/t.wxml` / 独立分包隔离的 `<subRoot>/chunks/t.wxml`）；所有非叶子模板保留在各入口 WXML 内联定义。
- **叶子相同体去重与短生产 ID**：同一分组内完全相同的**叶子模板**体自动合并（非叶子模板不去重，防止跨组件产生合成递归环）；`minify: true` 时按引用频次分配确定性短 ID（`a..Z`、`a0..`）并同步重写内存中的 JS 引用。
- **安全 WXML 压缩（`minifyWxml`）**：`minify: true` 时去除注释与标签间多余空白，同时完整保留 `<text>`、`<rich-text>` 内部空白、`<wxs>` 原生 JS 代码块、`{{...}}` 内带 `}}` 或 `>` 的字符串，并防止剥离注释导致 `{` 与 `{{` 粘连成非法 `{{{`。

### 6.9 基础类型文本降级（`{{vN}}`）、静态 `true` 属性与 `{{{v0}}}` 拼接保护

- 语法上保证求值为 `string` 或 `number` 的文本表达式（字面量、模板字符串、算术/位运算、两端均为基础类型的三元/`||`/`??`、未遮蔽的 `String(...)`/`Number(...)`）直接编译为 `{{vN}}`（或静态文本），免去动态 `<template is="{{cN.t}}"/>` 派发。
- 静态布尔 `true` 属性（如 `scroll-y`、`enhanced={true}`）直接输出为裸属性名，不再分配 `{{vN}}` 槽位。
- **`{{{v0}}}` 拼接保护**：在微信 WXML 中，字面量 `{` 紧邻 `{{v0}}` 会拼成 `{{{v0}}}`（被解析为对象简写字面量或语法错误），相邻两个字面量 `{` 会拼成未闭合的 `{{`。编译器在所有子元素拼接路径（含普通元素、Fragment、静态 `<Show>`、列投影 `<For>` 与 `<VirtualFor>`）均自动检测 `{` + `{` 相邻边界并将前一个 `{` 提升为安全绑定槽位，保证永远不产出畸形 `{{{`。

## 7. 插件体系与 `@solid-mini/solid-mini/tailwind`

`config.plugins` 支持在构建关键节点挂载自定义插件：

- `buildStart(ctx)`：在打包前运行，可返回 `{ emitFiles, watchFiles }` 产出托管文件（如 `app.wxss`）并注册监听文件。
- `transformWxml(code, ctx)`：对所有产物 `.wxml`（包括共享 `chunks/t.wxml` 与 `.recursive/index.wxml`）执行链式转换。
- `transformJs(code, ctx)`：对所有产物 `.js` 执行转换，通过 `ctx.isRuntime` 区分 `vendor/solid-mini.js` 与业务代码。
- `transformStyle(code, ctx)`：对所有产物 `.wxss` 执行转换。

内置可选插件 `@solid-mini/solid-mini/tailwind` 需要业务项目安装 Tailwind CSS v4 与 `weapp-tailwindcss` v5（`tailwindcss@^4`、`@tailwindcss/postcss@^4`、`postcss`、`weapp-tailwindcss@^5`，及可选 `autoprefixer`）后即可零配置接入；入口 `src/app.css` 按 v4 CSS-first 编写（如 `@import "tailwindcss";`），检测到 `tailwindcss@3` 会直接报错：

```js
import { tailwind } from '@solid-mini/solid-mini/tailwind';

export default {
  minify: true,
  plugins: [tailwind()],
  // ...
};
```

> 提示：`tailwind()` 默认将编译后的样式输出到 `app.wxss`（可通过 `outFile` 修改）；全局自定义样式建议直接写在 `entry`（默认 `src/app.css`）中，避免与顶层 `config.style` 覆盖冲突。`config` 自动探测到的 legacy JS 配置会注入为 `@config "<绝对路径>";`；`content` 选项会注入为 `@source "<绝对路径>";`（`!` 前缀转为 `@source not`），入口 CSS 中已有 `@source` 时自动探测仍生效。

## 8. 编译期保留字与报错

以下写法会在编译阶段抛出 `CompileError`（带 `file:line:column` 位置信息）：

- 使用以 `__sm_` 开头的标识符。

- 页面或原生组件入口缺少默认导出的函数组件。

- 在原生标签上使用未支持的标签名（或在非组件中使用 `<slot>`）、非小写连字符属性名、`ref`/`key`/`children`/未注册的 `on*` 事件，或 `wx:`/`bind*`/`catch*`/`capture-*`/`data-sm-*`。

- 原生事件属性未传表达式，或同一标签对同一事件名重复绑定（包括展开中混用 `on*` 与 `catch*`）。

- 原生标签展开使用了 `any`、`unknown`、索引签名或调用签名类型。

- `VirtualFor` 缺少 `each`/`itemHeight`/`height`，参数不是数字字面量，或行体包含组件、事件、展开或非纯表达式。

- JSX 文本或字面量属性中直接出现 `{{`，或使用了除 `&amp;`、`&lt;`、`&gt;`、`&quot;`、`&apos;`、`&nbsp;` 及合法数字实体之外的 HTML 命名实体。

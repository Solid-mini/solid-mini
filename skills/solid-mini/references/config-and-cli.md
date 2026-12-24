# 构建 CLI、配置文件与编译报错排查

## 1. CLI 命令

在安装了 `@solid-mini/solid-mini` 的业务项目中通过 `npx` 或 `package.json` `scripts` 调用：

```sh
solid-mini build [config.mjs]
solid-mini watch [config.mjs]
```

- `config.mjs` 省略时默认读取当前工作目录下的 `solid-mini.config.mjs`。
- `build`：在临时目录隔离编译全部页面、原生组件、`app.js`、裁剪后的共享 `vendor/solid-mini.js`、`app.json` 与样式文件，校验 `.solid-mini-build.json` 所有权后清理过期文件与空目录、提交写入 `outdir` 并原子更新清单。编译失败不会破坏上一次成功构建的 `outdir`。
- `watch`：首次完整构建后持续监听 `.ts`、`.tsx`、`.js`、`.mjs`、`.cjs`、`.json`、`.wxss`、`.css`、`config.assets`、插件 `watchFiles` 及配置文件本身的变更（纯配置修改依赖的辅助模块自动热重载；修改 `root` 或 `outdir` 需重启 `watch`）。

---

## 2. `solid-mini.config.mjs` 全量结构

配置文件必须默认导出普通对象，非插件字段只允许普通 JSON 值与 `String`、`Number`、`Boolean`、`Array`、`Object` 五个原生属性构造函数，拒绝循环引用及 `__proto__`、`prototype`、`constructor` 键。相对 `root` 按配置文件所在目录解析。纯配置在独立 `Worker` 中重载；含函数钩子或有状态插件的 `plugins` 自动在主进程 cache-bust 加载。

```js
import { tailwind } from '@solid-mini/solid-mini/tailwind';

export default {
  root: '.',                  // 可选，默认配置文件所在目录
  outdir: 'miniprogram',      // 可选，默认 'miniprogram'（禁止等于或包含 root）
  appEntry: 'src/app.ts',     // 可选，省略时自动输出 'App({});\n'
  style: 'src/app.wxss',      // 可选，复制到 <outdir>/app.wxss
  minify: false,              // 可选，开启 JS/WXML/JSON 压缩与短模板 ID（生产发布建议设为 true）
  sourcemap: true,            // 可选，是否输出 .js.map（默认 !minify）
  development: false,         // 可选，开启 Solid development 条件警告与组件源码位置诊断
  observe: false,             // 可选，开启 Solid observe 交互归因（与 development 互斥）
  define: {                   // 可选，编译期常量替换（值须为 JS 源码字符串）
    __API_BASE_URL__: JSON.stringify('https://api.example.com'),
  },
  assets: [                   // 可选，静态文件/目录拷贝（受项目根边界与清单托管）
    'project.config.json',
    { from: 'src/assets/tabbar', to: 'assets/tabbar' },
  ],
  plugins: [                  // 可选，构建插件（buildStart / transformWxml / transformJs / transformStyle）
    tailwind(),
  ],

  app: {
    // 原样输出到 <outdir>/app.json（subpackages 会统一规范化为 subPackages）
    pages: ['pages/home/index'], // 可选，省略时按顶层 pages 键顺序去除分包页后生成
    subPackages: [
      { root: 'pkgA', pages: ['detail/index'] },
    ],
    usingComponents: {
      'app-badge': '/components/badge/index',
    },
    window: {
      navigationBarTitleText: '应用标题',
    },
  },

  pages: {
    'pages/home/index': {
      entry: 'src/home.tsx',           // 必填，.tsx 文件
      style: 'src/home.wxss',          // 可选
      listenPageScroll: false,         // 可选，使用 onPageScroll 时必须设为 true
      canShareToOthers: false,         // 可选，使用 onShareAppMessage 时必须设为 true
      canShareToTimeline: false,       // 可选，使用 onShareTimeline 时必须设为 true
      config: {                        // 可选，输出到 <route>.json（上述 3 个布尔开关写在此处也会被自动提取且不写入 JSON）
        navigationBarTitleText: '首页',
        enablePullDownRefresh: true,   // 使用 onPullDownRefresh 时开启
        usingComponents: {
          'native-counter': '/components/counter/index',
        },
      },
    },
    'pkgA/detail/index': {
      entry: 'src/detail.tsx',
    },
  },

  components: {
    'components/counter/index': {
      entry: 'src/counter.tsx',        // 必填，.tsx 文件
      style: 'src/counter.wxss',       // 可选
      properties: {                    // 可选，微信 Component.properties 声明
        value: Number,
        settings: { type: Object, value: { step: 1 } },
      },
      options: {                       // 可选，微信 Component.options
        multipleSlots: true,
        styleIsolation: 'isolated',
      },
      behaviors: ['wx://form-field'],  // 可选，string[]
      externalClasses: ['custom-cls'], // 可选，string[]
      relations: {                     // 可选，纯 JSON 对象字典
        '../group/index': { type: 'parent' },
      },
      config: {                        // 可选，输出到 <route>.json（自动附带 component: true）
        usingComponents: {},
      },
    },
    'components/badge/index': {
      entry: 'src/badge.tsx',
      properties: { label: String },
    },
  },
};
```

### 路由与分包校验规则

1. `pages` 至少包含 1 个入口，`pages` 与 `components` 路由不可重名。
2. 所有路由必须至少包含两段路径（匹配 `/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)+$/`），且禁止以 `vendor/` 或 `chunks/` 开头（独立分包内的页面与组件也禁止 `${root}/vendor/` 与 `${root}/chunks/`）。
3. 配置 `subPackages` 时，子包拼接后的完整路由（`${root}/${page}`）必须同时声明在顶层 `pages` 对象中；主包 `app.pages` 与全部子包页面的并集必须恰好覆盖顶层 `pages` 的全部键且无重复。
4. `usingComponents` 仅支持以 `/` 或 `.` 开头的项目内路径，且解析后的路由必须已在 `components` 中声明；自定义组件标签名必须匹配 `/^[a-z][a-z0-9]*-[a-z0-9-]+$/`，且不得使用保留名 `sm-internal-node`。

---

## 3. 编程式构建 API（`@solid-mini/solid-mini/compiler`）

自定义构建脚本可直接从 `@solid-mini/solid-mini/compiler` 导入：

- `buildApp(config)`：执行完整多页应用构建（含 Rolldown 共享拆包、叶子 WXML `<import>` 提取与 fail-closed 按需递归分析），返回 `{ outdir, entries, runtime, chunks, runtimeInputs, inputs, files }`。
- `watchApp(configOrLoader, { interval?, onBuild?, onError? })`：启动监听，返回 `{ close(): Promise<void> }`。
- `buildPage(options)` / `buildComponent(options)`：单独编译单个页面或原生组件入口。
- `compileModule(source, options?)`：将单个 `.tsx` 源码转换为 ESM 与 WXML 模板片段。

---

## 4. 常见编译与构建报错速查

| 报错关键词 / 现象 | 触发原因 | 修复方式 |
| --- | --- | --- |
| `A page/component must default-export a function component` | 页面或原生组件入口文件只有具名导出，或默认导出了非函数表达式 | 改为 `export default function Page() { ... }` |
| `Unsupported native tag: div` / `slot` | 使用了 HTML 标签，或在非原生组件中使用了 `<slot>` | 改用微信内置原生标签（如 `view`、`text`）；`<slot>` 仅限 `components` 入口及其子树使用 |
| `Native attributes use lowercase names` / `Unsupported attribute` | 写了 `className`、`ref`、`key`、`children` 或未注册的 `onXxx` 事件 | 改用小写连字符属性（`class`、`data-*`）及受支持的事件名；自定义组件需先在 `usingComponents` 注册 |
| `Use JSX events and Solid control flow; native directives/internal datasets are reserved` | 原生标签上手写了 `wx:if`、`wx:for`、`bindtap`、`catchtap`、`capture-*` 或 `data-sm-*` | 条件与循环改用 `<Show>` / `<For>` / `<VirtualFor>`，事件改用 `onTap` / `catchTap` |
| `Native spread needs a finite typed property set` | `{...props}` 展开对象类型为 `any`、`unknown`、带索引签名 `Record<string, ...>` 或函数类型 | 声明明确的接口或使用 `Pick<ComponentProps<'view'>, ...>` 限定固定字段集 |
| `Duplicate event handler for tap: WXML cannot mix on* and catch*` | 展开的类型同时包含 `onTap` 与 `catchTap`（如完整 `ComponentProps<'button'>`） | 用 `Pick` 仅挑选需要的 `onTap`（或 `catchTap`），或在 `{...spread}` 后显式写 `onTap={...}` 覆盖 |
| `Literal WXML delimiters must be passed through a text expression` | JSX 文本或字符串字面量属性直接写了 `{{` | 改为 JSX 字符串表达式 `{'{{'}` |
| `Importing solid-js/internal is not supported` | 业务代码导入了 `solid-js/internal` | 统一从 `@solid-mini/solid-mini` 或 `solid-js` 导入，确保共享单份运行时 |
| 构建拒绝覆盖 `outdir` 文件 | 人工修改了 `miniprogram/` 内由上次构建生成的文件，导致与 `.solid-mini-build.json` 哈希不匹配 | 将改动迁回 `src/` 或 `solid-mini.config.mjs`，还原或清空受污染产物目录后重新构建 |

# solid-mini

使用 TSX 编写微信小程序页面与原生组件，由 Solid 2（`solid-js` / `@solidjs/signals@2.0.5`）驱动响应式更新。编译器在构建期生成原生 WXML、JSON 与 CJS 逻辑代码；运行时将状态变更汇总到单个共享桥接层，通过 `setData` 或 `groupSetData` 提交到微信视图层，不引入浏览器 DOM 或虚拟 DOM。


## 环境与依赖

- Node.js：`>=22.12.0`
- 锁定依赖：
  - `solid-js@2.0.5`、`@solidjs/signals@2.0.5`（响应式核心与控制流）
  - `rolldown@1.5.1`（单遍 CJS 打包、分包感知共享拆包与 OXC AST 运行时裁剪）
  - `typescript-compiler`（`npm:typescript@6.0.3`，编译器 TSX 转换与静态递归分析）
  - `typescript@7.0.2`（`devDependencies`，用于 `tsc` 类型检查与 `src/` 编译）

## 快速开始

### 业务项目安装使用

包发布在 GitHub Packages（`https://npm.pkg.github.com`），首次安装需在项目根目录写 `.npmrc`（`GITHUB_TOKEN` 需有 `read:packages` 权限）：

```ini
@solid-mini:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${GITHUB_TOKEN}
```

```sh
npm install @solid-mini/solid-mini
npx solid-mini build
npx solid-mini watch
```

项目 `tsconfig.json` 需设置 `"jsxImportSource": "@solid-mini/solid-mini"`。

### 本仓库开发验证

```sh
npm ci
npm run check
```

`npm run check` 依次执行 `src/` 编译、开发态与默认态双条件全量测试、`tsconfig.types.json` 类型检查以及全部 5 个示例项目的构建。

### 最小页面示例

```tsx
import { createMemo, createSignal, Show } from 'solid-js';
import { onShow } from '@solid-mini/solid-mini';

export default function Counter() {
  const [count, setCount] = createSignal(0);
  const double = createMemo(() => count() * 2);

  onShow(() => {
    console.log('page shown');
  });

  return (
    <view class="page">
      <text>计数：{count()}，两倍：{double()}</text>
      <button onTap={() => setCount(n => n + 1)}>加一</button>
      <Show when={count() > 0} fallback={<text>尚未点击</text>}>
        <button onTap={() => setCount(0)}>重置</button>
      </Show>
    </view>
  );
}
```

编写约定：

1. 页面和原生组件模块必须默认导出函数组件；组件函数只在挂载时执行一次，状态变化不重跑整段函数。
2. 标准响应式原语与控制流（`createSignal`、`createMemo`、`createStore`、`Show`、`For` 等）可从 `solid-js` 或 `@solid-mini/solid-mini` 导入；小程序生命周期、`createList`、`VirtualFor`、`useHostContext`、`createGlobalContext` 从 `@solid-mini/solid-mini` 导入。
3. 不要在组件顶层解构 `props`，应在 JSX、memo、effect 或事件回调里读取 `props.xxx`。
4. 原生标签必须使用微信小写或连字符标签名与属性名（如 `<view class="card">`、`onTap`、`catchTap`），不要手写 `wx:*`、`bind*`、`catch*` 指令。

## 常用脚本

| 命令 | 说明 |
| --- | --- |
| `npm run build` | 编译 `src/**/*.ts` 到 `dist/` |
| `npm test` | 编译并在 `--conditions=development` 与默认条件下各跑一遍 `tests/*.test.mjs` |
| `npm run check` | 运行 `npm test`、`tsconfig.types.json` 类型检查与全部示例构建 |
| `npm run build:tsx-example` | 构建单页计数器示例 `examples/tsx/miniprogram` |
| `npm run build:tsx-tasks` | 构建任务清单示例 `examples/tsx-tasks/miniprogram` |
| `npm run build:tsx-app` / `dev:tsx-app` | 构建或 watch 多页 + 原生组件示例 `examples/tsx-app` |
| `npm run build:tsx-workbench` / `dev:tsx-workbench` | 构建或 watch 综合工作台示例 `examples/tsx-workbench` |
| `npm run build:solid2-lab` / `dev:solid2-lab` | 构建或 watch Solid 2 特性实验室 `examples/solid2-lab` |
| `npm run benchmark:tsx` | 在 Node VM 中运行原生路径与 TSX 列表基准测试 |

构建完成后，用微信开发者工具导入对应示例目录。各示例的 `project.config.json` 已将 `miniprogramRoot` 指向生成的 `miniprogram/`。

## 示例项目

| 目录 | 覆盖能力 | 构建命令 |
| --- | --- | --- |
| `examples/tsx/` | 单页入口、逻辑子组件、响应式 props、`<Show>` | `npm run build:tsx-example` |
| `examples/tsx-tasks/` | `createList`、`<For>`、`<input>` 输入与增删重排 | `npm run build:tsx-tasks` |
| `examples/tsx-app/` | 多页面、`solid-mini.config.mjs`、原生自定义组件、具名/默认插槽、`triggerEvent`、watch | `npm run build:tsx-app` |
| `examples/tsx-workbench/` | 表单、筛选、递归子任务、`createContext`、异步请求竞态取消、跨页状态 | `npm run build:tsx-workbench` |
| `examples/solid2-lab/` | `Loading`、`Errored` 重试、`createOptimistic` + `action`、`createStore` + `keyed` `<For>`、`Reveal`、`lazy` | `npm run build:solid2-lab` |

## 导出入口

`package.json` 导出五个子路径：

- `@solid-mini/solid-mini`：响应式 API、Solid 2 边界适配、页面/组件宿主与生命周期 hooks、`createGlobalContext`、`createList`、`VirtualFor` 与核心类型。
- `@solid-mini/solid-mini/jsx-runtime`：TSX 类型定义（`JSX.IntrinsicElements`、`JSX.Attributes`、`NativeAttributes`），仅用于 TypeScript 类型检查。
- `@solid-mini/solid-mini/renderer`：供编译器生成代码调用的渲染辅助函数（`mountPage`、`mountComponent`、`template` 等）。
- `@solid-mini/solid-mini/compiler`：模块编译、单页/组件构建、多页应用构建与 watch 接口。
- `@solid-mini/solid-mini/tailwind`：可选的 Tailwind CSS v4 + `weapp-tailwindcss` v5 构建插件（按需从业务项目解析可选 peerDependencies）。

## 文档索引

- [开发指南](docs/guide.md)：组件写法、JSX 与事件、列表与虚拟滚动、生命周期、原生组件、全局 Context、Solid 2 异步边界与数据约束。

- [编译器与构建](docs/compiler.md)：CLI、`solid-mini.config.mjs` 配置项、分包、多页共享运行时、编译降级优化与编译期报错规则。

- [API 参考](docs/api.md)：`@solid-mini/solid-mini`、`@solid-mini/solid-mini/jsx-runtime`、`@solid-mini/solid-mini/renderer`、`@solid-mini/solid-mini/compiler` 的导出清单与类型签名。

- [架构与基准测试](docs/architecture.md)：桥接层、渲染器脏树、列表状态机、原生属性懒追踪、Solid 2 边界适配以及 `benchmark:tsx` 测量口径。

- [AI 开发 Skill](skills/solid-mini/SKILL.md)：面向 AI 编码助手的项目初始化、选型决策与防踩坑规范（安装 npm 包后位于 `node_modules/@solid-mini/solid-mini/skills/solid-mini/SKILL.md`）。

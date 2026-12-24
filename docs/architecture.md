# 架构与基准测试

以下按模块分层说明 `solid-mini` 运行时的更新链路与数据结构，并列出仓库测试范围及 `benchmark:tsx` 的测量口径。

## 1. 模块分层

```text
TSX 源码
  │  compiler/index.mjs (TypeScript 6 AST 转换 + WXML 生成 + rolldown)
  ▼
页面/组件 CJS + 原生 WXML/JSON + 裁剪后的 vendor/solid-mini.js
  │
  ├─ src/runtime.ts         Page / Component 宿主注册、生命周期、惰性属性 signal、HostContext
  ├─ src/global-context.ts  跨入口共享的信号 Context 注册表
  ├─ src/solid.ts           Solid 2 Loading / Errored / Reveal 边界上下文适配
  ├─ src/renderer.ts        模板挂载、脏路径树、列表/列投影增量 diff、事件派发
  ├─ src/list.ts            createList 镜像/提交双视图与多游标脏行追踪
  ├─ src/window.ts          visibleRange 与 bindVirtualWindow 视口切片
  ├─ src/binding.ts         observeBinding 与 trackDeep 包装
  ├─ src/bridge.ts          onSettled 批处理、单通道串行 setData、同页 groupSetData
  └─ src/json.ts            JSON 校验、结构共享 snapshot 与原型安全检查
```

## 2. 运行时核心机制

### 2.1 桥接层与 `groupSetData`（`src/bridge.ts`）

- 每个页面或原生组件实例拥有一个懒创建的 `Bridge`。若固定根原生组件完全由 WXML 绘制且无动态变更，运行时不会发起任何 `setData`。

- 数据路径变脏时，渲染通道调用 `bridge.submit(channel)`，桥接层通过 `@solidjs/signals` 的 `onSettled` 在微任务结算点统一排空，避免同一次响应式事务内多次调用 `setData`。

- 排空阶段按 `host.getPageId()` 对同一页面下的多个宿主分组。同一页面有多个宿主（例如页面与原生子组件）同时提交且宿主支持 `groupSetData` 时，桥接层自动将它们包裹在一次 `host.groupSetData(...)` 绘制边界内。

- 同一宿主同时只允许一个在途 `setData` 请求（`busy` 锁），待回调完成后再排空期间积攒的脏路径。若 `setData` 同步抛错，桥接层回滚帧状态并重新入队，将错误交给 `onError`（默认 `console.error`），且不自旋重试，仅在下次更新到来时再次尝试。

### 2.2 脏路径树与增量提交（`src/renderer.ts`）

渲染器不维护虚拟 DOM，而是在 `data.__sm` 下维护各模板槽位值，并用父子链接的脏节点树（`DNode`）追踪待发送路径：

- 祖先覆盖合并：若某节点的任意祖先已标脏，提交时跳过该子节点，只发送覆盖范围更大的祖先路径。

- 尾部追加优化（`sentLists`）：对已确认发送的 `items` 列表，若新数组前缀与之前逐项相同且仅尾部增长，取消整表脏标记，改为按索引仅发送新增尾项（`items[i]`）。

- 整表全量替换折叠：若某列表内所有行的全部动态槽位在同一帧均更新，折叠为单次 `items` 路径提交，减少补丁键数量；局部字段修改保留细粒度叶路径。

- 结构共享快照（`src/json.ts`）：`snapshot(value, seen, prev)` 在校验纯 JSON 与防循环引用的同时复用未变化子树引用；纯标量扁平对象或数组走单遍无 `Set` 快速路径 `snapshotFlat`。

### 2.3 原生组件属性追踪（`src/runtime.ts`）

- 标量属性（声明类型仅包含 `String`/`Number`/`Boolean`）只注册顶层微信 `observers: { [key]: observe }`；对象、数组或混合类型注册深度通配 `observers: { [key.**]: observe }`。

- 组件 `props` 上的每个属性在首次被响应式计算读取（`getObserver()` 非空）前不创建 signal，无追踪读取直接透传 `this.properties[key]`。

- 微信在父级更新时会重新传入对象属性，运行时用 `sameData` 做结构相等比较并跳过值未变化的对象，避免无效重算。

- 固定根原生组件下沉到 WXML 的原生文本与属性槽位默认不建响应式监听，在原生属性变更时通过 `onNativeProps` 做轻量校验；一旦遇到数组拼接文本或非法值，再按需升级为独立 `observeBinding` 接管兜底文本与错误上报。

### 2.4 `createList` 双视图与变更游标（`src/list.ts`）

- 每条记录维护 `mirror`（同步写入视图）与 `committed`（已提交视图）两份隔离对象。

- 调用 `update` / `updateAll` 时先校验并写入 `mirror`，同时将记录入队，等待 Solid effect（有 owner）或 `onSettled`（无 owner）排空到 `committed` 并触发该行对应字段的惰性 signal。因此，连续多次函数式更新基于最新 `mirror` 叠加；在 flush 前，外部读取仍看到一致的 `committed` 状态。

- 对于列投影与 `<VirtualFor>`，每个订阅方通过 `subscribeChanges()` 或按 owner 绑定的 `takeChanges()` 维护独立变更游标，避免多个消费者互相消耗脏行下标。

### 2.5 Solid 2 边界适配（`src/solid.ts`）

Solid 2 的 `Loading`、`Errored`、`Reveal` 只能追踪可调用的 accessor，无法直接读取不透明的 `Template` 对象。`src/solid.ts` 在边界内提供 `BoundaryRead` 上下文，并维护 `activeBoundaries` 引用计数（无活跃边界时跳过 context 查询）：

- 处于边界内时，`template(...)` 返回惰性 `createMemo`，在把模板交给渲染器之前主动读取其 `bindings`、`events`、`nativeText`、`nativeAttrs`、`state` 与 `children`，使异步挂起和错误冒泡到最近的 `Loading` / `Errored` 边界。

- 为避免 `tupleLists` 中有状态的变更游标被边界 memo 和渲染器绑定消费两次，边界内用惰性 memo 缓存 `tupleLists` 槽位。

## 3. 测试与验证矩阵

`npm test` 与 `npm run check` 在无 DOM 的 Node VM（`tests/helpers/tsx-guest.mjs`、`tests/helpers/app-guest.mjs`）中加载编译器实际生成的 CJS 产物和 WXML，并分别在 `--conditions=development` 与默认条件下验证：

- 响应式基础、宿主生命周期、`PageConfig` 开关、原生组件选项透传、`useHostContext` 与 `createGlobalContext`（`tests/runtime.test.mjs`、`tests/rezor-enhancements.test.mjs`、`tests/bridge-group.test.mjs`）
- `createList` 与 `VirtualFor` 行为及类型检查（`tests/list.test.mjs`、`tests/window.test.mjs`、`tests/virtual-for.test.mjs`、`tsconfig.types.json`）
- Solid 2 异步边界、乐观更新、store/projection、lazy 与原生组件懒属性（`tests/solid2.test.mjs`、`tests/solid2-surface.test.mjs`、`tests/solid2-lab.test.mjs`）
- 编译器降级路径、运行时裁剪、多页应用构建、watch 与示例回归（`tests/tsx*.test.mjs`）
- 依赖版本锁定、包导出布局与约束检查（`tests/constraints.test.mjs`、`tests/package-layout.test.mjs`）

## 4. 基准测试

运行方式：

```sh
npm run benchmark:tsx
```

脚本 `benchmarks/run-tsx.mjs` 的执行流程与口径：

1. 使用生产压缩配置（`minify: true`）构建两份工作负载（`benchmarks/tsx/native.ts` 手写原生路径，以及 `benchmarks/tsx/list.tsx` 的 TSX `<For>` + `createList` 路径）和 `examples/tsx-app` 多页示例应用。

2. 连续执行两次独立 `buildApp`，断言所有产物字节级一致（SHA-256 相等）。

3. 针对 `100` 行和 `1000` 行，在独立子进程中运行 `benchmarks/shared/tsx-worker.mjs`：每组 4 次预热 + 16 个全新 Node VM，每个 VM 执行首帧挂载（验证仅 1 次 `setData`）及 30 次中间行单行更新（每次验证仅 1 次稀疏 `setData` 且行值准确）。

4. 将原始样本、p10/中位数/p90、产物原始字节与 gzip（level 9）体积、源码及产物 SHA-256 写入 `benchmarks/results/tsx-runs/<runId>/`（目录已加入 `.gitignore`，包含 `tsx.json`、`run.json`、`README.md` 与产物副本）。

口径说明：该基准仅测量 Node VM 中的 JS 模块求值、响应式计算、JSON 编解码与内存宿主路径重放耗时，不包含微信 WXML 渲染、跨线程通信或真机冷启动开销。

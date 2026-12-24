# AGENTS.md

## 1. 场景路由

- 使用 `solid-mini` 开发业务微信小程序：直接读取 `skills/solid-mini/SKILL.md`，按需查阅 `skills/solid-mini/references/config-and-cli.md` 与 `skills/solid-mini/references/api-cheatsheet.md`。

- 维护或修改 `solid-mini` 框架源码：遵循下方目录分工、架构红线与验证流程，按需查阅 `docs/architecture.md`、`docs/compiler.md`、`docs/api.md`、`docs/guide.md`。

## 2. 仓库结构

- `src/`：运行时源码（TypeScript 7 编译到 `dist/`），包含宿主注册与生命周期（`runtime.ts`）、脏路径树与列投影渲染器（`renderer.ts`）、`onSettled` 批处理与 `groupSetData` 桥接层（`bridge.ts`）、双视图列表状态机（`list.ts`）、虚拟窗口（`window.ts`）、跨入口全局 Context（`global-context.ts`）、Solid 2 异步边界适配（`solid.ts`）与 JSON 快照校验（`json.ts`）。

- `compiler/`：构建期编译器与 CLI（`index.mjs` 使用 `typescript-compiler@6.0.3` 做 TSX AST 转换与类型收窄，`recursion.mjs` 做严格 fail-closed 静态递归分析，`bundler.mjs` 基于 Rolldown/OXC 负责打包、chunk 分配与 `vendor/solid-mini.js` 按需导出裁剪，`wxml-optimize.mjs` 负责叶子模板提取、去重、短 ID 与 WXML 压缩，`tailwind.mjs` 提供可选 Tailwind 插件，`app.mjs` 负责多入口隔离构建与 `watchApp`，`cli.mjs` 提供 `solid-mini` 命令）。

- `skills/solid-mini/`：随 npm 包发布的业务开发 AI Skill。

- `tests/`：基于 Node VM 的双条件（`--conditions=development` 与默认生产条件）测试套件及类型检查夹具。

- `examples/`：5 个端到端示例工程（`tsx`、`tsx-tasks`、`tsx-app`、`tsx-workbench`、`solid2-lab`）。

- `benchmarks/`：原生手写路径与 TSX 列表路径的 Node VM 基准测试（`npm run benchmark:tsx`）。

## 3. 框架修改红线

1. 严禁放宽或改动 `package.json` 中锁定的精确依赖版本（`solid-js@2.0.5`、`@solidjs/signals@2.0.5`、`rolldown@1.5.1`、`typescript-compiler` `npm:typescript@6.0.3`、`typescript@7.0.2`），严禁引入任何 DOM、React 或 Vue 依赖。

2. 编译器（`compiler/*.mjs`）解析 AST 必须从 `'typescript-compiler'` 导入，不得改为从 `'typescript'` 导入。

3. 运行时所有深度订阅遍历统一走 `src/binding.ts` 的 `trackDeep`，不得在业务运行时模块中直接调用内部 `deep(`。

4. 保持纯 TSX 公开接口，不恢复已移除的手写 WXML 桥接原型（如 `bindList`、`ListOptions.fields`）。

5. 改动 `src/`、`compiler/`、`package.json` 或 `examples/` 后，提交前必须在仓库根目录运行完整门禁：

```sh
npm run check
```

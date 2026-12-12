# 安装与激活证据（t6 E2E，2026-12-12）

## 1. plugin_manager install_bundle 返回值（原文摘要）

```json
{"stage":"enable","target":"dsh-x-studio","enabled":true,"changed":true,"application":"failed",
 "bundle":"dsh-x-studio","version":"0.1.0",
 "error":{"code":"operation-error","diagnostic":"dsh: warning: 1 entry did not activate\nx-studio (dsh-x-studio): pending (waiting for services: required, optional)"},
 "nextStep":"Report the diagnostic to the user; retry only after its cause is addressed."}
```

包安装成功（`dsh-x-studio <- ../../../dsh-work/x-studio`，pnpm exit 0），但 Host 条目 **pending**，
缺的服务名是字面量 `required` 与 `optional`。

## 2. 根因（cordis inject 语义）

`/opt/dsh/node_modules/@deepseek-ai/cordis/src/registry.ts:19`
```ts
export type Inject<M = Dict> = (keyof M)[] | { [K in keyof M]?: M[K] }
```
`registry.ts:71-87` 的 `Inject.resolve`：数组 → 每个元素当服务名；对象 → **每个 key 当服务名**，
value 只当 intercept 配置（`result[name] = inject[name] ?? null`）。没有 `required`/`optional` 这种字段。

`/home/node/dsh-work/x-studio/src/service.ts:149`
```ts
static inject = { required: ['tools'], optional: ['approval', 'remoteAccess', 'typert'] }
```
→ 解析成服务名 `required`、`optional`，两者永远不存在 → fiber 永久 PENDING。

## 3. 复现探针（不改产品代码）

`/tmp/xs-probe/probe.mjs`：`new Context()` → `ctx.provide('tools', {register(){}})` → `ctx.plugin(default, {mock:true,...})` → 读 `fiber.state` 与 `ctx.get('xStudio')`。

原样 lib/index.js：
```
state 0 xStudio false      # 0 = FiberState.PENDING
entries 1
```
把 inject 改成 `["tools"]` 的同一份字节副本（/tmp/xs-probe/index-patched.js，仅此一处改动）：
```
state 2 xStudio true       # 2 = FiberState.ACTIVE
entries 1
```

## 4. 运行时面证据

- 宿主工具目录 `cordis_inspect_query host Tool.listTools`：共 89 个工具，**0 个 `xst_*`**（grep 命中 0）。
- 浏览器 boot 图（GET / 的 `__DSH_BOOT__`）已包含客户端包：
  `{"id":"dsh-x-studio","url":"plugins/??dsh-x-studio/client.js&rev=be515dc6329d","inject":["@deepseek-ai/dsh-client-ui-primitives"],"immediately":true,...}`
- `plugins/??dsh-x-studio/client.js&rev=be515dc6329d` → 200，69,539 字节，`__ModuleLoader__.load({id:'dsh-x-studio'...})`，内含 `main`、`sidebar.panellist`、`settings.section`。
- 面板截图见 `gui-03-bread-panel.png` / `gui-04-bread-panel-20s.png`；DOM 见 `gui-panel.html`（`<section class="xst-panel" aria-label="Bread">`，在 `[data-slot="main"]` 内）。

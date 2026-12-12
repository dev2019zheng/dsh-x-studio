# dsh-x-studio 设计（方案与架构）

> 状态：**契约候选（待 t2 验收）**
> 目标运行环境：DeepSeek Harness **0.2.2-rc.5**（checkout `/opt/dsh`），Profile `web`，`DSH_HOME=/home/node/.dsh`
> 关联文档：[`docs/research.md`](./research.md)（t1 调研）、[`docs/api-contract.md`](./api-contract.md)（本方案的接口契约，冻结后为唯一事实源）
>
> 本文中所有关于 DSH 行为的断言都在本机源码/运行时上实测过，格式为 `路径:行号`；未能实测的一律标注 **open**，不写成假设。

---

## 1. 结论摘要

1. **自研 bundle `dsh-x-studio`，不 fork `dsh-x-connect`**。x-connect 0.1.0 面向 0.1.1-rc.2 编写，在 0.2.2-rc.5 上 import 级断链（`dsh-settings` 无 `installSettingsSection`/`settingsNamespace`；`@deepseek-ai/dsh-client-runtime` 已不存在；其客户端挂的 `settings.plugin.item` 不在 116 个官方槽内）。它只作为**参考实现**，我们在源码头部与 README 保留 MIT 归属声明（见 §13）。
2. **一个 Host Service + 一个 `main` 面板**：Host 侧 `XStudioService extends TypertRemoteService`，`super(ctx, 'xStudio')`，用 `@Remote` 暴露 7 个方法；Client 侧注册 `main`（key `x-studio`）+ `sidebar.panellist`（id `x-studio`）+ `sidebar.panel.icon`，导航用 `ctx.layout.selectPanel('x-studio')`。
3. **成本闸门是一等公民**：自己时间线/自己帖子强制走 owned 端点（$0.001/resource），发帖含 URL 从 $0.015 变 $0.200（13.3×），两者都在工具返回、面板卡片、设置卡三处明示；含 URL 发帖默认要求二次确认（`costConfirm=true`），月度读上限按官方 **3,000,000**（不抄 x-connect 的 2,000,000）。
4. **凭据自管**：`~/.dsh/x-studio/auth.json`（0600、原子写、单飞刷新、刷新失败保留旧 refreshToken），**不用** `ctx.credentials`（那是「配置引用→值」接缝）；UI 必须提示「同一 (app,user) 只保留一条活跃授权，第二端登录会吊销第一端」。
5. **事件存储**：`~/.dsh/x-studio/events.json`（环形上限 2000 条，0600 + 原子重写）。偏离基线的 `ctx.storage`，理由与证据见 §4.5 —— 不是偏好，是 `StorageForms` 里**没有**通用 JSON/KV 表单可用。
6. **Mock 是一等公民**：Host 侧 `XDK.baseUrl` 可配，`DSH_X_STUDIO_MOCK=1` 指向 `mock/server.mjs`（本地进程内起 HTTP），工具/审批/事件落盘全链路不触网；契约里每个 Remote 方法都有 mock 用例（§10 覆盖矩阵）。
7. **D5 五项未实测项已闭环**（§12）：4 项 resolved 并给出证据，1 项（owned 单价适用范围）保留为可配置常数 + open 复查点。

### 1.1 与任务基线的偏离（逐条理由）

| 基线 | 本方案 | 理由 / 证据 |
| --- | --- | --- |
| 事件存储用 `ctx.storage` | 自建 `events.json` 存储 | `dsh-storage/src/index.ts:41` 的 `interface StorageForms {}` 只被 `dsh-storage-domain` 扩了 `domain`；`ctx.storageDomain.open()` 要 zod record schema + 已配置 backend route（`dsh-storage-domain/src/index.ts:30`），无通用 JSON 表单。用 domain 会把数据写进 `~/.dsh/storages/`，与基线「落 `~/.dsh/x-studio`（JSON）」冲突；且 domain 单实例 open + schema 耦合，mock/测试成本高。改为自管 JSON，schema 仍用 zod 定义，将来可零成本加 domain adapter。 |
| x-connect 9 工具 | 同名同义重写 9 个 | 名字沿用 `xst_*`；`x_connect` 等的参数形状不兼容 0.2.2（其 Host 侧依赖已不存在），只能重写。 |
| 「OAuth 回调默认 56131 可配」 | 已定 `callbackPort` 默认 56131，须为 `127.0.0.1` | X 只接受 `127.0.0.1`（非 `localhost`）——research §4.2；端口可配，配置里对非 `127.0.0.1` 的 host 直接报 `XST_INVALID_INPUT`。 |
| 面板「刷新」按钮 | 保留，但语义为「本地重读 + 可选拉取」 | 拉取要花钱，刷新按钮默认只重读本地事件；「拉取新帖」单独按钮并显示成本（§7.3）。 |

---

## 2. 运行时地图：0.2.2-rc.5 上真实存在的扩展点

### 2.1 槽位（Slot）

| 槽 | 形态 | 证据 | 我们怎么用 |
| --- | --- | --- | --- |
| `main` | keyed / scope root，**key 必填且唯一**，`conversation` 为保留 key | `dsh-client-ui-slots` slot-catalog `slot-catalog.ts:2667`；`dsh-client-ui-layout/src/client/AppFrame.tsx:49` `renderSlot('main', {}, { entryKey: panelId ?? 'conversation' })` | `ctx.slots.register({ name:'main', key:'x-studio', locale:'xStudio', inject, store }, XStudioPanel)` |
| `sidebar.panellist` | list / scope root，每个 list id 对应一个 main 面板 | `slot-catalog.ts:4320`；sidebar 契约注释「Each list id addresses the matching main panel」 | `ctx.slots.register({ name:'sidebar.panellist', id:'x-studio', order: 60, label: () => t('panel.title') }, XStudioEntry)` |
| `sidebar.panel.icon` | SlotFactoryMap scope root，props `{ id }` | `dsh-client-ui-sidebar/src/client/contract/slots.ts:23` | 图标组件按 `id === 'x-studio'` 命中 |
| `settings.section` | list，owner props `{ close }` | `slot-catalog.ts:3803`；`dsh-client-ui-settings/src/client/contract/slots.ts:134` `interface SettingsSectionOwnerProps { close: () => void }` | 设置卡 `id:'x-studio'`、`order: 55` |

**面板 key 唯一性（D5-5，resolved）**：`main` 的 registerOptions 要求 `key`；文档注释写明「Registering an already-occupied key replaces that occupant」——即**不会报错，会替换**。所以我们用常量 `PANEL_ID = 'x-studio'`，并在 register 前用 `ctx.slots.entries('main').some(e => e.options.key === PANEL_ID)` 做防重，避免和别的插件抢 key。

### 2.2 布局导航

`dsh-client-ui-layout/src/client/service.ts:36` `selectPanel(panelId: MainPanelId | null): void`；`:72-77` 实现里对未注册面板 **throw** `layout.selectPanel: main panel "<id>" is not registered`。→ 入口按钮的点击处理要先确保面板已注册（同一次 `ctx.slots.inject` 里注册，同步完成），再 `selectPanel`。

### 2.3 Typert Remote（D5-4，resolved）

- **Host**：`bindTypertRemote<Service>(service, serviceKey, options = {}): TypertGatewayBinding<Service>`（`dsh-typert-protocol/src/index.ts:236`），`namespace = options.namespace ?? serviceKey`；`TypertRemoteService` 的构造函数内部就调它（`super(ctx, 'xStudio')`）。
- **方法发现只认装饰器标记**：`remoteMethods(service)`（`:404`）读原型上的 `Symbol/@deepseek-ai/dsh-typert-protocol/remote-methods`，该标记只由 `@Remote()` / `@Remote('name')` / `@Remote({ mode:'stream'|'name'|'resources' })` 的 initializer 写入（`:450-461`）。名字/资源不合法在**类定义期**就抛（`addMarkerInitializer` 拒绝 private/static）。
- **回退路径**：Host gateway 对未标记方法会走 SRC 描述符（`dsh-api-gateway/src/index.ts:891 resolveSrcDescriptor`，`source:'json'`, `codec.mode:'src-json'`），但**客户端不接受** `src-json`：`dsh-api-gateway/src/client/index.ts` 的 `requireStrictInputs` 对 `codec.mode !== 'strict'` 直接抛 `client api: generated Remote <endpoint> field "<wire>" has no strict codec`。所以客户端必须自带 strict codec。
- **客户端挂载**：`ctx.remote.$mount(contribution)`（`dsh-api-gateway/src/client/index.ts:258`）→ `validateContribution` → 按 namespace 分组 `installNamespace`。挂完才有 `ctx.remote.xStudio`。
- **名字**：endpoint 字符串是 `${namespace}/${method}`（`dsh-api-gateway/src/index.ts:1535 endpointOf`），客户端按 `namespace` 挂服务对象、按方法名取值。**嵌套命名空间（`namespace` 里带点）不被支持** → 基线的 `connection.state` / `feed.list` / `post.create` 落成一个 namespace `xStudio` 的 `state` / `feedList` / `postCreate`，映射表见 §5.2。理由：一个 Service 类、一份 contribution、一份 mock，可测性最好。
- **实际落地形态（与初稿不同）**：Host 侧不手写 spec，也不 import `createTypertRemoteInfo`——`src/service.ts` 的 `XStudio extends TypertRemoteService`，构造函数 `super(ctx, 'xStudio')`，7 个方法各挂 `@Remote('name')`，标记即契约（`bindTypertRemote` 在基类构造函数里完成）。客户端侧只需要类型：`src/client/contract.ts` 手写 `XStudioRemote` 接口 + `xstErrorOf` + `DEFAULT_PRICES`，没有生成器、没有 `src/remote/` 目录。初稿里的 `src/remote/spec.ts` / `TYPERT_REMOTE` / `$mount` 三件套已不存在。

### 2.4 工具注册

`ctx.tools.register(definition, options?)`（`dsh-tools/src/index.ts:128`）强制要求：

- `definition.output` 必须是对象，且 `render(args, value)` 是函数（`:131-135`）；
- `name` 不能是 `run_code`（`:145`，保留给 PTC）；
- 形状（`dsh-tool-cordis/src/api-catalog.ts` 中的声明）：`ToolSchema { name, description, parameters }` + `ToolDefinition{ output: { schema: JsonSchemaNode, render, presentationMeta? }, execute(args, exec), projectContent?, finalizeContent?, timeoutMs?, isConcurrencySafe?, presentCall?, presentResult? }`。

### 2.5 审批

`ctx.approval.request({ agent, toolName, callId?, reason?, displayReason?, signal? })` → `ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'`（`api-catalog` 声明 + `dsh-user-approval`）。**`unavailable` 不是放行**：默认按拒绝处理（fail-closed），除非 `Config.postApproval=false`。

### 2.6 设置（Config）

`ctx.settings: SettingsForms`（`dsh-settings/src/index.ts:41`）是「Config schema 投影 + 表单编辑」；客户端已有 `ctx.remote.settings.describe() / mutate(ns, ops, expectedRevision) / update(ns, values, expectedRevision) / openSettingsDocument()`（见 `dsh-client-ui-settings/src/client/settings-mirror.ts:175`、`dsh-client-ui-settings-models/src/client/operations.ts:87`）。写冲突抛 `SettingsConflictError`（`code: 'SETTINGS_CONFLICT'`，`dsh-settings/src/index.ts:52`）。

→ **决策**：x-studio 的运行期开关（`postApproval`、`mock`、`clientId`、`callbackPort`、`baseUrl`）就是插件自己的 **Cordis Config**，由 Loader 以 id `x-studio` 装载，表单读写走**现成的** `ctx.remote.settings`，我们不新造 config 通道、不落第二份配置文件。token 单独进 `auth.json`（§8）。

### 2.7 客户端模块表（zod 可用性，resolved）

客户端 bundle 跑在 `window.__ModuleLoader__` 里，例如 `dsh-client-ui-action-cards/lib/client.js` 开头：

```js
window.__ModuleLoader__.load({ id:`@deepseek-ai/dsh-client-ui-action-cards`, factory:require=>{ ... let zod=require("zod"); let react_jsx_runtime=require("react/jsx-runtime"); let react=require("react"); let _primitives=require("@deepseek-ai/dsh-client-ui-primitives"); ...}})
```

→ `zod`、`react`、`react/jsx-runtime`、`@deepseek-ai/dsh-client-ui-primitives` 都是**模块表内建**，客户端可以直接 `import { z } from 'zod'`（构建时 external，运行期由 module loader 解析）。这解决了「strict codec 要不要自带 zod」的问题：不用，直接复用宿主那份。

### 2.8 存储栈（现状，供 §4.5 决策依据）

`dsh-base/cordis.patch.yml:179-190` 在**基础 bundle**里固定挂了三行，任何标准安装都具备：

```yaml
- id: storage      name: '@deepseek-ai/dsh-storage'
- id: storage-json name: '@deepseek-ai/dsh-storage-json'  config: { root: !!js dshHomePath('storages') }
- id: storage-domain name: '@deepseek-ai/dsh-storage-domain' config: { backend: json }
```

但 `StorageForms` 只声明了 `domain`，没有通用 JSON 表单；`storageDomain.open(spec)` 需要 zod record + 单实例 open + 调用方负责 close。故 §4.5 的选择是自管文件。

---

## 3. 包结构与构建

```
x-studio/                       # 仓库根（/home/node/dsh-work/x-studio）
├─ package.json                 # name: dsh-x-studio；dsh.bundle.patch；dsh.client(platform web, entry ./client)
├─ cordis.patch.yml             # - insert: [{ id: x-studio, name: dsh-x-studio, config: {...} }]
├─ LICENSE-MIT-x-connect        # x-connect 的 MIT 原文 + 我们的改动说明
├─ README.md                    # 安装 / 配置 / 成本提示 / 归属声明
├─ src/
│  ├─ index.ts                  # Host 入口：export name, inject, Config, 默认导出 XStudioService
│  ├─ service.ts                # XStudioService extends TypertRemoteService（@Remote 7 个方法）
│  ├─ tools.ts                  # 9 个工具定义（parameters + output.render）
│  ├─ config.ts                 # Config schemastery + 默认值 + 归一化（mock/baseUrl/端口校验）
│  ├─ x/
│  │  ├─ http.ts                # fetch 封装：base URL、Bearer、超时、AbortSignal、错误映射
│  │  ├─ oauth.ts               # PKCE(S256)、authorize URL、token exchange、单飞 refresh
│  │  ├─ api.ts                 # 端点包装：me / timeline / userTweets / search / post / delete / tweetById
│  │  ├─ cost.ts                # 单价常数、URL 检测、估算、月度读计数
│  │  └─ ratelimit.ts           # 响应头解析、等待时间、重试策略
│  ├─ store/
│  │  ├─ atomic.ts              # writeFile 0600 + tmp + rename
│  │  ├─ auth.ts                # auth.json 读写 + 单飞锁
│  │  └─ events.ts              # events.json 环形存储 + 查询/分页
│  ├─ shared/                    # 双端共用：types.ts / errors.ts / pricing.ts / redact.ts
│  ├─ client/
│  │  ├─ index.ts               # Client 入口：inject、$mount、slots 注册、locale
│  │  ├─ panel.tsx              # 「面包」聚合面板
│  │  ├─ settings.tsx           # settings.section 卡片
│  │  ├─ entry.tsx              # sidebar 入口按钮 + 图标
│  │  ├─ store.ts               # 面板视图状态（筛选、游标、选中）
│  │  └─ locales.ts             # en / zh（含日/其他可选）
│  └─ shared/
│     ├─ errors.ts              # 错误码枚举 + 文案 key
│     └─ types.ts               # 跨端类型
├─ mock/
│  ├─ server.mjs                # 本地 X API mock（HTTP）
│  └─ fixtures/*.json           # 账号、时间线、搜索结果、429/402 剧本
├─ test/                        # node:test + 契约测试
└─ lib/                         # 构建产物（index.js, client.js, types/**）
```

**构建**：

- Host：esbuild → `lib/index.js`（ESM，`node:*` 与 `@deepseek-ai/*` external）。
- Client：esbuild bundle（format `iife`）→ 包一层 `window.__ModuleLoader__.load({ id:'dsh-x-studio', factory: require => { ... } })`，`react`/`react/jsx-runtime`/`zod`/`@deepseek-ai/dsh-client-ui-primitives` external（运行期由 module loader 提供，§2.7）。**不能** `require('@deepseek-ai/dsh-client-ui-primitives')` 的假设要靠实测：`dsh-client-ui-action-cards` 正是这么用的（§2.7 证据），但我们仍只 import 其**图标/基础控件**并自写其余 UI，且样式只吃 `--dsw-alias-*` token。
- `package.json` 的 `dsh.client`：`{ "platform": "web", "immediately": true, "inject": ["@deepseek-ai/dsh-client-ui-layout", "@deepseek-ai/dsh-client-ui-sidebar", "@deepseek-ai/dsh-client-ui-settings"], "external": ["react","react/jsx-runtime","zod"] }`；`exports` 增加 `"./client": { "types": "...", "default": "./lib/client.js" }`；`files` 显式列出 `lib/**`、`cordis.patch.yml`、`LICENSE-MIT-x-connect`、`README.md`。

---

## 4. 分层设计

### 4.1 Host Service（`src/service.ts`）

```ts
export const name = 'x-studio'
export const inject = ['tools', 'approval', 'settings', 'timer']

export class XStudioService extends TypertRemoteService {
  static inject = inject
  constructor(ctx: Context) { super(ctx, 'xStudio') }   // namespace = 'xStudio'
  protected [Service.init](): void {
    registerTools(this.ctx, this)        // 9 个工具
    this.ctx.effect(() => () => this.close())  // 卸装时取消 pending OAuth、停 mock
  }

  @Remote async state(): Promise<ConnectionState> { ... }
  @Remote async connect(): Promise<ConnectResult> { ... }
  @Remote async disconnect(): Promise<ConnectionState> { ... }
  @Remote async account(): Promise<AccountSummary | null> { ... }
  @Remote async feedList(request: FeedListRequest): Promise<FeedListResult> { ... }
  @Remote async feedRefresh(request: FeedRefreshRequest): Promise<FeedRefreshResult> { ... }
  @Remote async postCreate(request: PostCreateRequest, signal: AbortSignal): Promise<PostCreateResult> { ... }
}
```

规则（与官方包一致的写法，参考 `dsh-plugin-recommendations/src/index.ts:1-60`）：

- 构造函数只做 `super(ctx, 'xStudio')` + 保存 `ctx.fiber`；**任何注册都放 `[Service.init]`**。
- 所有 `@Remote` 方法必须是 public 实例方法、名字为合法标识符；取消参数放最后且名为 `signal`。
- 卸载可等待：内部 `Set<Promise>` 记录进行中操作，`close()` 时等方法收敛。
- 日志用 `this.ctx.logger.warn(...)`（同类项目用法：`dsh-plugin-recommendations/src/index.ts:146`），**不打印 token/refreshToken/client_secret**（§8.4）。

### 4.2 X API 客户端（`src/x/`）

- `http.ts`：`baseUrl` 默认 `https://api.x.com`（mock 时 `http://127.0.0.1:56132`）；统一 10s 连接 / 30s 总超时；`Authorization: Bearer <access_token>`；`User-Agent: dsh-x-studio/<version>`；记录 `x-request-id` 到事件；把 HTTP 状态 + X 的 `{title,detail,type}` problem body 映射为 `XstError`（§9）。
- `oauth.ts`：
  - 授权：`GET https://x.com/i/oauth2/authorize?response_type=code&client_id=…&redirect_uri=http%3A%2F%2F127.0.0.1%3A56131%2Fcallback&scope=tweet.read%20tweet.write%20users.read%20offline.access&state=<32B base64url>&code_challenge=<S256>&code_challenge_method=S256`。
  - 回调：临时 HTTP server 只监听 `127.0.0.1`，只接受路径 `/callback`，校验 `state`（常量时间比较），取 `code` 后**立即返回 HTML 并关服务**（30s 超时）。
  - 换 token：`POST {baseUrl}/2/oauth2/token`，`application/x-www-form-urlencoded`，`grant_type=authorization_code`，`code_verifier`（43–128 字符 base64url），`client_id`；public client（`token_endpoint_auth_method=none`），可选 `client_secret_basic`（配置了 `clientSecret` 时）。
  - 刷新：`grant_type=refresh_token`；**单飞**（同一时刻只有一个 refresh in-flight，其余 await 同一 promise）；成功后只在拿到新 `refresh_token` 时替换，否则保留旧值（X 会轮换，但网络失败时不要清空）。
  - `invalid_grant` → 标记 `XST_TOKEN_REVOKED` 并**闩住**（`refreshRejected`：不再自动重试，直到用户重新连接或断开），保留文件供诊断（不清空 `auth.json`），状态转 `expired`。
  - 其它失败（5xx / 超时 / 429）→ `XST_X_API_ERROR`，**保留 grant 并可重试**，状态仍是 `connected`（直到 token 真的过期）。

### 4.3 工具层（`src/tools.ts`）

9 个工具，名字与语义（完整参数/输出见 `api-contract.md §2`）：

| 工具 | 花钱 | 审批 | 说明 |
| --- | --- | --- | --- |
| `xst_status` | 否 | 否 | 连接状态、账号、本月读用量、mock 标记、成本表快照 |
| `xst_connect` | 否 | 否（但要用户浏览器） | 生成授权 URL 并起回环监听，返回 URL + 过期时间 |
| `xst_disconnect` | 否 | 否 | 删 token（保留事件），返回新状态 |
| `xst_me` | 是（User Read $0.010，可缓存 10min） | 否 | 账号信息 |
| `xst_search` | 是（$0.005/资源） | 否 | `GET /2/tweets/search/recent`，`max_results` 与 `query` 校验 |
| `xst_user_tweets` | 是（$0.005/资源；`me=true` 时 $0.001） | 否 | 他人时间线 / 自己帖子 |
| `xst_post` | 是（$0.015；含 URL $0.200） | **是**（默认） | 发帖；含 URL 且 `costConfirm` 开启时**还需二次确认** |
| `xst_timeline` | 是（$0.001/资源，强制 owned） | 否 | 只拉**自己**的 reverse chronological 时间线 |
| `xst_activity` | 否 | 否 | 读本地事件（kind/query/分页），面板与它同源 |

基线里没有删帖，我们**不加**（YAGNI，且 $0.010 会污染成本口径）；`xst_post` 只做 create。

工具实现要点：

- `parameters` 用 JSON Schema（`type: object, properties, required, additionalProperties: false`），`ctx.tools.register` 会走 `assertSupportedJsonSchema`。
- `output.schema` 描述结果；`output.render(args, value)` 返回 `[{ type:'text', text }]`（成本与 ID 要出现在**工具结果文本**里，契约要求「工具返回明示」）。
- 每个写/读动作结束都调 `events.append()`；`execute` 内只做**短**等待：`retry-after` 有值就按它等（不截断），退避上限 `MAX_WAIT_MS = 45_000`；等不起的一律 `XST_RATE_LIMITED` + `retry_after_ms`（`x-rate-limit-reset` 的等待上限是 `RESET_WINDOW_MS = 900_000`，即一个 15 分钟窗口）。
- 审批：`xst_post` 在**真正发网络请求之前**调 `ctx.approval.request({ agent: exec.agent, toolName: 'xst_post', callId, reason, signal })`；`outcome !== 'allowed-once'` → `XST_APPROVAL_REJECTED`。无人可问（没有 `exec.agent` 或没有 `ctx.approval`）同样拒绝：只有 Remote 侧面板带 `confirmed: true` 才走 `panel-confirmed`，否则 `XST_APPROVAL_REQUIRED`；`post_approval: false` 时状态是 `disabled`。

### 4.4 Remote 层（`src/service.ts` + `src/client/contract.ts`）

- Host：`XStudio extends TypertRemoteService`，`super(ctx, 'xStudio')`；7 个 `@Remote(...)` 方法（`state/connect/disconnect/account/feedList/feedRefresh/postCreate`）就是全部契约，没有单独的 spec 文件。
- Client：`src/client/contract.ts` 手写 `XStudioRemote` 接口（同一批方法名，参数与结果类型引用 `src/shared/types.ts`），并提供 `xstErrorOf()` 把传输错误归一成 `{ code, message, retryable }`。
- 参数顺序：Remote 实参按装饰器方法的形参顺序传，`@Remote` 不限可空参数；`feedRefresh` 用 `request?.pull === true` 判定花钱。

### 4.5 事件存储（`src/store/events.ts`）

```ts
interface EventRecord {
  id: string                 // `${Date.now().toString(36)}-${randomUUID().slice(0,8)}`
  kind: 'post' | 'search' | 'read' | 'error'
  created_at: string         // ISO8601 UTC
  ok: boolean
  status: 'ok' | 'failed' | 'pending'
  query?: string             // search 词 / 读的用户句柄
  tweet_ids?: string[]
  user_ids?: string[]
  summary: string            // ≤200 字符，纯文本，绝不含 token
  cost_estimate: { usd: number; breakdown: CostLine[] }
  error?: { code: string; message: string }
  request_id?: string        // x-request-id
  mock?: boolean
  meta?: Record<string, JsonValue>
}
interface StoreFile { version: 1; next_seq: number; events: EventRecord[] }  // 倒序追加，events[0] 最新
```

- 路径：`$DSH_HOME/x-studio/events.json`（目录 `0700`，文件 `0600`），可用 `Config.store_dir` 覆盖。
- 写：`atomic.ts` 统一实现 `mkdir -p` → `writeFile(tmp, data, {mode:0o600})` → `rename` → （Linux 上 rename 会保留 tmp 的 0600）。串行化：模块级 promise 链（`this.tail = this.tail.then(write)`）。
- 读：启动时懒加载一次，之后内存为准；环形上限 `MAX_EVENTS = 2000`（超出丢最旧并记 `dropped` 计数，进 `xst_status` 输出）。
- 查询：`list({ kind?, before?, limit = 20, q? })` → `{ items, next_cursor, total }`；游标就是 `id`（单调，前缀含时间戳）。
- 为什么不用 `ctx.storage`：§2.8 证据（无通用 JSON form；domain 会改写路径且单实例 open 与 schema 耦合）。将来要接 domain，只需实现同一个 `EventStore` 接口。

### 4.6 Client 插件（`src/client/`）

```ts
export const inject = ['slots', 'locale', 'configForms']

export function apply(ctx: ClientContext): void {
  // The Remote namespace is a **nested** inject, not part of the module-level
  // list: with the Host half missing the browser still mounts and the panel
  // renders "Host absent" instead of the whole client plugin never applying.
  ctx.inject(['remote'], (scope) => {
    scope.inject(['remote.xStudio'], (inner) => {
      scope.effect(() => { controller.attach(inner.remote.xStudio); return () => controller.detach() })
    })
  })
  // three seats: settings.section / sidebar.panellist / main(key), one controller
}
```

`registerUi`：

1. `ctx.locale.register('xStudio', { en, zh })`。
2. `main`：`ctx.slots.inject('main', () => ctx.slots.register({ name:'main', key:'x-studio', locale:'xStudio', store: createPanelStore(), inject: () => ({...}) }, XStudioPanel))`；注册前防重（§2.1）。
3. `sidebar.panellist`：`ctx.slots.register({ name:'sidebar.panellist', id:'x-studio', order: 60, locale:'xStudio', label: () => t('panel.title') }, XStudioEntry)`；点击 → `ctx.layout.selectPanel('x-studio')`。
4. `sidebar.panel.icon`：按 props `{ id }` 渲染图标（复用 x-studio 的 mark）。
5. `settings.section`：`ctx.slots.register({ name:'settings.section', id:'x-studio', order: 55, locale:'xStudio', label: () => t('settings.title') }, XStudioSettings)`。

---

## 5. 数据模型与状态机

### 5.1 连接状态

```
disconnected ──connect()──> pending(有 authorize_url, expires_at) ──回调成功──> connected
      ^                            │ 超时/拒绝/state 不匹配                │
      └────────────────────────────┴──────────────────────────────────────┘
connected ──refresh 失败(invalid_grant)──> expired ──connect()──> pending
expired   ──disconnect()──> disconnected（删 token）
```

`ConnectionState`（Remote `xStudio/state` 返回，也是 `xst_status` 的主干）：

```ts
type ConnectionState =
  | { status:'disconnected'; reason: 'never'|'user'|'revoked'|'missing_client_id'; mock: boolean }
  | { status:'pending'; authorize_url: string; redirect_uri: string; expires_at: string; mock: boolean }
  | { status:'connected'; mock: boolean; account?: AccountSummary; token: TokenSummary }
  | { status:'expired'; mock: boolean; reason: 'refresh_rejected'|'scope_missing'; account?: AccountSummary }
```

`TokenSummary = { expires_at: string; scopes: string[]; has_refresh_token: boolean }` ——**永不包含** access/refresh token 明文。

`AccountSummary = { id: string; username: string; name: string; avatar_url?: string; protected?: boolean }`。

### 5.2 基线名字 → 契约 endpoint

| 基线 | endpoint | 客户端调用 | 工具 |
| --- | --- | --- | --- |
| `connection.state` | `xStudio/state` | `ctx.remote.xStudio.state()` | `xst_status` |
| `feed.list` | `xStudio/feedList` | `ctx.remote.xStudio.feedList(req)` | `xst_activity` |
| `feed.refresh` | `xStudio/feedRefresh` | `ctx.remote.xStudio.feedRefresh(req)` | （面板按钮） |
| `post.create` | `xStudio/postCreate` | `ctx.remote.xStudio.postCreate(req, signal)` | `xst_post` |
| —（补充） | `xStudio/connect` `xStudio/disconnect` `xStudio/account` | 设置卡 / `xst_connect` / `xst_me` | |

### 5.3 事件 kind 取值规则

| 动作 | kind | ok |
| --- | --- | --- |
| 发帖成功 | `post` | true |
| 发帖失败/被拒 | `error`（`meta.tool='xst_post'`） | false |
| 搜索 | `search`（`query` 必填） | 视结果 |
| 拉时间线 / 读用户 / 读单帖 | `read` | 视结果 |
| 任何 4xx/5xx/成本确认未过/未连接 | `error` | false |

面板筛选「全部/发帖/搜索」= `kind` 三选（`error` 归入「全部」，可在设置卡开「显示错误」）。

---

## 6. 面板信息架构（「面包」）

```
┌──────────────────────────────────────────────────────────────┐
│ 面包 · X Studio            [MOCK] [● @handle]   [⟳] [筛选 ▾] │  header
├──────────────────────────────────────────────────────────────┤
│ ┌ 卡片 ────────────────────────────────────────────────────┐ │
│ │ [发帖] 刚刚    成本 $0.015  (含 URL → $0.200 时高亮红)    │ │
│ │ 文本摘要（≤200 字，单行省略，点击展开）                  │ │
│ │ 3 个引用帖 · 打开 X ↗                                    │ │
│ └──────────────────────────────────────────────────────────┘ │
│ ┌ 卡片 ────────────────────────────────────────────────────┐ │
│ │ [搜索] 12:01   "dsh plugin" · 命中 18 · 成本 $0.090       │ │
│ └──────────────────────────────────────────────────────────┘ │
│ …（骨架屏 / 空态 / 错误态 / 加载更多）                        │
├──────────────────────────────────────────────────────────────┤
│ 本月读 12,340 / 3,000,000   成本 ≈ $18.42    模式 LIVE       │  footer
└──────────────────────────────────────────────────────────────┘
```

- **入口**：`sidebar.panellist` 一行（图标 + 「面包」），点击 `selectPanel('x-studio')`。
- **header**：
  - `MOCK` / `LIVE` chip（mock 时整卡加浅色描边，避免误以为是真实数据）。
  - 账号 chip：未连接显示「未连接」按钮 → 直接 `connect()`；已连接显示 `@username`，点击跳到 X 个人页。
  - `⟳` 刷新：默认**只重读本地事件**（`feedList`）；旁边下拉 `拉取最新（约 $0.01）` → `feedRefresh({ pull: true, max_results: 10 })`，执行前用 footer 显示预估成本（> $0.05 时二次确认）。
  - 筛选：`全部 / 发帖 / 搜索`（segmented，本地状态，立即重查 `feedList`）。
- **卡片**：`kind` 徽标 + 时间（相对，hover 绝对）+ 成本 chip（`$0.015`，含 URL 用红字并带 `!`）+ 文本摘要 + `tweet_ids` 前 3 个可点（`https://x.com/i/web/status/<id>`）+ 错误时显示错误码与 `retry_after_ms` 倒计时。
- **状态**：
  - 未连接空态：一段说明 + 「去设置填 Client ID」按钮（`ctx.layout.selectPanel` 无法跨到设置，按钮改为 `window` 内导航到设置页的既有能力：`ctx.settings` 提供的打开方式由 UI 服务决定 → **若不可用则退化为纯文案提示**，这条在实现时确认，见 §12 open-3）。
  - 已连接无事件：文案「用 `xst_timeline` 或 `xst_post` 开始，事件会出现在这里」。
  - 限流：卡片显示 `已限流，X 秒后重试`，按钮禁用。
  - 余额阻断（402）：顶部黄条「X 账号余额不足，所有请求被阻断」，附 X 开发者后台链接。
- **分页**：滚到底自动 `feedList({ before: last.id, limit: 20 })`；`has_more=false` 时显示「没有更早的了」。
- **无障碍**：所有按钮有 `aria-label`；成本 chip 有 `title` 说明来源；不依赖颜色单独传达信息（红字同时加 `!`）。

### 6.1 设置卡（`settings.section` id `x-studio`）

| 区块 | 控件 | 行为 |
| --- | --- | --- |
| 应用 | `Client ID` 文本框 + 保存 | 写 Config（`ctx.remote.settings.mutate('x-studio', [...], revision)`）；未填时 `state()` 返回 `disconnected/missing_client_id` |
| | `回调端口` 数字（默认 56131）+ 只读提示 `http://127.0.0.1:<port>/callback` | 需在 X 应用里登记完全一致的回调 |
| | `Mock 模式` 开关 | 写 Config；切换后提示「需重新连接」 |
| 连接 | `连接 X` / `断开` 按钮 | `connect()` / `disconnect()`；连接中显示等待回调与「取消」 |
| | 账号信息 | `@username · id · scopes · token 到期时间` |
| | **警告块**（常驻） | 「同一 X 应用 + 同一账号只保留一条活跃授权：在第二处登录会吊销这里的授权，之后需要重新连接。」 |
| 发帖 | `发帖需审批` 开关（默认开） | 写 Config |
| | `含 URL 的帖子需二次确认` 开关（默认开） | 写 Config |
| 成本 | 只读表 | `own read $0.001/资源（时间线强制走这条）`、`post read $0.005`、`user read $0.010`、`post create $0.015`、`含 URL $0.200`、`月度读上限 3,000,000` |
| 数据 | `清空事件` 按钮 | 二次确认后清空 `events.json`（不动 auth.json）；显示当前条数与文件路径 |

---

## 7. 成本模型与闸门

### 7.1 常数（`src/x/cost.ts`，全部可被 Config 覆盖，便于定价变更时热修）

| 名称 | 值（USD/资源） | 说明 |
| --- | --- | --- |
| `OWNED_POST_READ` | 0.001 | 读自己帖子/自己时间线（5× 便宜） |
| `POST_READ` | 0.005 | 读他人帖子、搜索结果里的帖子 |
| `USER_READ` | 0.010 | `GET /2/users/me`、`/2/users/by/username/:u` |
| `POST_CREATE` | 0.015 | `POST /2/tweets` |
| `POST_CREATE_WITH_URL` | 0.200 | 同上但正文含 URL（13.3×） |
| `POST_DELETE` | 0.010 | 本版不使用，仅列在成本表供 UI 展示 |
| `MEDIA_METADATA` | 0.005 | 图片上传（本版只用图片单请求） |
| `MONTHLY_POST_READ_CAP` | 3_000_000 | 官方月度 Post reads 上限 |

### 7.2 估算规则

```
estimateRead(kind, resourceCount) = resourceCount × unit(kind)
estimatePost(text) = 含 URL ? 0.200 : 0.015
```

- `resourceCount` 取**实际返回的帖子/用户数**（不是 `max_results`）；请求前给上限预估值（`max_results`），请求后用实际值覆盖 `cost_estimate.usd`，字段 `estimated_before` / `usd` 都写进事件。
- URL 检测：`/\bhttps?:\/\/|\bwww\./i`（**保守**：命中即按 $0.200 估，宁可高估）。发帖后如果 X 返回了 `entities.urls`，按实际再校正一次并记 `cost_estimate.corrected=true`。
- **24h UTC 去重**：同一条帖子在同一个 UTC 自然日内被读取不计费。我们维护 `readDedupe: Map<tweetId, 'YYYY-MM-DD'>`（内存 + `events.json` 里最近 7 天可重建），命中时该资源按 $0 计，事件里标 `meta.deduped: [ids]`。这是**估算**，不是官方账单。
- **月度读计数**：`usage.json`（同目录，0600）记 `{ month: 'YYYY-MM', post_reads: n, usd: x }`，跨月自动归零；达到 3,000,000 时 `xst_*` 读工具返回 `XST_MONTHLY_CAP_REACHED`（除非 `Config.overrideMonthlyCap=true`，默认 false）。

### 7.3 闸门行为（写进契约，不是建议）

1. **时间线强制 owned**：`xst_timeline` 只用 `GET /2/users/:me/timelines/reverse_chronological`，单价 `OWNED_POST_READ`；参数里**没有** `user_id`（想读别人用 `xst_user_tweets`，那里按 $0.005 计并显式提示价格差）。
2. **`xst_user_tweets(me: true)`** 等价于读自己的帖子，走 `owned` 计价；`me: true` 时忽略 `username`/`user_id` 参数并返回 warning。
3. **发帖成本提示三处齐全**：工具结果文本（`cost: $0.200 (含 URL，13.3×)`）、事件记录、面板卡片。
4. **二次确认**：`Config.costConfirm=true`（默认）且检测到 URL 且未传 `confirm_cost: true` → 不请求、返回错误码 `XST_COST_CONFIRMATION_REQUIRED`，payload 带 `estimate_usd`、`reason: 'url_surcharge'`、`retry_with: { confirm_cost: true }`。客户端面板发帖同样先弹确认。
5. **审批**：`Config.postApproval=true`（默认）→ `ctx.approval.request`；拒绝 → `XST_APPROVAL_REJECTED`，不请求。
6. **断连/欠费/限流**都不扣任何额度，但会写 `kind:'error'` 事件（便于面板解释为什么没结果）。

### 7.4 面板与工具的成本文案口径

- 一律用 `$0.015` 形式（三位小数），不写「1.5 美分」；`≈` 只用于聚合（footer）。
- 聚合口径：`本月成本 ≈ Σ event.cost_estimate.usd`（含失败请求的 0），并注明「本地估算，非 X 账单」。
- 超过 `$0.100` 的单条事件在列表里标红；超过 `$1.00` 的会话（同一天）在 footer 出现提示条。

---

## 8. 限流、重试与退避

### 8.1 官方限流（写进契约的常量）

| 端点 | 用户级 | 应用级 |
| --- | --- | --- |
| `POST /2/tweets` | 100 / 15min | 10,000 / 24h |
| `DELETE /2/tweets/:id` | 50 / 15min | — |
| `GET /2/tweets/search/recent` | 300 / 15min | — |
| `GET /2/users/:id/timelines/reverse_chronological` | 900 / 15min | — |
| `GET /2/users/:id/tweets` | 900 / 15min | — |
| `GET /2/users/me` | 75 / 15min | — |
| `GET /2/users/by/username/:u` | 900 / 15min | — |
| `GET /2/tweets/:id` | 900 / 15min | — |
| `POST /2/media/upload`（简单） | 500 / 15min | — |

### 8.2 解析与等待

- 读 `x-rate-limit-limit / -remaining / -reset`（epoch 秒）。`remaining === 0` → `waitMs = reset*1000 - Date.now() + 1000`，夹在 `[1000, 900_000]`。
- 429 且无 reset 头 → 指数退避 `1s, 2s, 4s`（最多 2 次，带 ±20% 抖动）。
- **写请求（POST/DELETE）永不自动重试**：429 直接返回 `XST_RATE_LIMITED` + `retry_after_ms`，由调用方决定；避免重复发帖。
- **幂等 GET**：429/5xx 自动重试 ≤2 次；`4xx`（除 429）不重试。
- 本地镜像桶：每个端点维护 `{ remaining, resetAt }`，在 `state()` 与 footer 暴露最近一次的余量（只做提示，不预扣）。
- 长等待不进 `execute`：若 `waitMs > 15_000`，立即返回错误而不睡（会话不该被挂住）。

### 8.3 402 / 403

- 402（余额不足/负余额阻断）→ `XST_BALANCE_BLOCKED`，面板黄条，工具建议去开发者后台充值。
- 403 且 body 含 `client-not-enrolled` / `usage-capped` → `XST_ACCESS_DENIED`，`meta.hint` 指向 X 后台。

---

## 9. 错误码

| code | 触发 | 返回字段 | 面板表现 |
| --- | --- | --- | --- |
| `XST_NOT_CONNECTED` | 无 token | `hint:'call xst_connect'` | 空态引导 |
| `XST_CONFIG_MISSING` | 无 `clientId` | `field:'clientId'` | 设置卡高亮 |
| `XST_AUTH_PENDING` | 已有 pending 授权 | `authorize_url, expires_at` | 显示等待 |
| `XST_AUTH_DENIED` | 用户在 X 页面拒绝 | — | toast |
| `XST_AUTH_STATE_MISMATCH` | 回调 state 不符 | — | toast + 日志 |
| `XST_AUTH_TIMEOUT` | 120s 没回调 | — | toast |
| `XST_TOKEN_REVOKED` | refresh `invalid_grant` | — | 状态 expired |
| `XST_SCOPE_MISSING` | 必需 scope 缺失 | `missing:[...]` | 提示重连 |
| `XST_RATE_LIMITED` | 429 | `retry_after_ms, endpoint` | 倒计时禁用 |
| `XST_BALANCE_BLOCKED` | 402 | — | 黄条 |
| `XST_ACCESS_DENIED` | 403 | `detail` | 黄条 |
| `XST_MONTHLY_CAP_REACHED` | 本地估算触顶 | `cap, used` | footer 提示 |
| `XST_COST_CONFIRMATION_REQUIRED` | 含 URL 未确认 | `estimate_usd, reason, retry_with` | 确认弹窗 |
| `XST_APPROVAL_REJECTED` | 审批拒绝/不可用 | `outcome` | toast |
| `XST_INVALID_INPUT` | 参数校验 | `field, detail` | 表单内联 |
| `XST_NOT_FOUND` | 404 | `resource` | 卡片灰显 |
| `XST_X_API_ERROR` | 其他 4xx/5xx | `status, detail, request_id` | 卡片错误态 |
| `XST_NETWORK` | 连接/DNS/超时 | `cause` | 卡片错误态 + 重试 |
| `XST_STORE_IO` | 写盘失败 | `path` | toast（不阻断网络动作） |
| `XST_MOCK_UNSUPPORTED` | mock 不支持的端点 | `endpoint` | 仅开发期 |

统一结构：`{ code, message, retryable, retry_after_ms?, detail?, field?, request_id? }`，工具结果里 `ok:false` 时放在 `error` 字段；Remote 方法**抛** `XstRemoteError`（序列化后就是上面的形状）。

---

## 10. Mock（一等公民）

- 触发：`DSH_X_STUDIO_MOCK=1`（环境变量）**或** `Config.mock=true`。生效时 `baseUrl` 被强制为 `Config.mock_base_url`（默认 `http://127.0.0.1:56132`），并在 `state()` 里 `mock: true`。
- 进程模型：`mock/server.mjs` 是个 `node:http` 服务，由测试/开发用 `node mock/server.mjs --port 56132` 起；插件自身**不**在生产路径起它（避免隐藏副作用），但如果 `DSH_X_STUDIO_MOCK=1` 且 `mock_autostart=true`（默认 false，测试里开），Host 会在 `[Service.init]` 里拉起子进程并在卸载时杀掉。
- 覆盖范围：`/2/oauth2/token`（code & refresh）、`/i/oauth2/authorize`（返回 302 到 callback 带 code）、`/2/users/me`、`/2/users/by/username/:u`、`/2/users/:id/tweets`、`/2/users/:id/timelines/reverse_chronological`、`/2/tweets/search/recent`、`POST /2/tweets`、`GET /2/tweets/:id`、`/2/media/upload`。
- 剧本：`XST_MOCK_SCENARIO=ok|rate-limited|balance-blocked|server-error|slow|dedupe`，控制 429（带 reset 头）、402、500、延迟 2s、重复帖子 id。
- **Remote 覆盖矩阵**（验收口径：mock 模式下每个方法都能跑通且不触网）：

| Remote | mock 断言 |
| --- | --- |
| `xStudio/state` | `mock:true`；未连接 → `disconnected` |
| `xStudio/connect` | 返回 `authorize_url` 指向 mock；`await` 回调后 `state` 变 `connected` |
| `xStudio/disconnect` | 文件被删，状态回 `disconnected` |
| `xStudio/account` | 返回固定 fixture 账号 |
| `xStudio/feedList` | 读 `events.json`，分页游标正确 |
| `xStudio/feedRefresh` | 走 mock timeline，新增 `read` 事件，`cost_estimate.usd === 0.001×n` |
| `xStudio/postCreate` | 审批被调用、事件 `kind:'post'`、含 URL 时先 `XST_COST_CONFIRMATION_REQUIRED` |

同样 9 个工具在 mock 下逐个有测试（含 429 剧本、402 剧本、审批拒绝路径）。

---

## 11. 隐私与安全

1. **文件权限**：`~/.dsh/x-studio/` 目录 `0700`；`auth.json`、`events.json`、`usage.json` 均 `0600`；写用「tmp + rename」，权限在创建 tmp 时给定（`writeFile({mode:0o600})`）。
2. **token 永不外泄**：`auth.json` 是唯一落盘处；`state()`/`xst_status`/事件/日志/错误 detail 都不含明文 token；错误映射层对 `Authorization` 与 body 里的 `access_token` 做替换 `[redacted]`。
3. **日志**：`ctx.logger` 只打事件 id、端点、状态码、`x-request-id`、耗时；不打 query 全文（搜索词可能敏感），只打长度与前 32 字符可选（`Config.log_query=false` 默认）。
4. **回调服务器**：只绑 `127.0.0.1`；只处理 `/callback`；校验 `state`（`crypto.timingSafeEqual`）；响应页不含任何 token；120s 后自动关闭。
5. **CSP/同源**：面板只渲染文本与链接，不注入 HTML（摘要做文本转义），链接统一 `target="_blank" rel="noreferrer"`。
6. **单授权提示**（D4）：设置卡常驻警告；`connect()` 成功时若检测到已有 `auth.json` 且账号不同 → 返回 `warning: 'single_grant_replaces_previous'`，UI 显示。
7. **不记录**：任何 token、PKCE verifier、client_secret 不写入事件/日志/测试快照。

---

## 12. D5 未实测项：结论与证据

| # | 问题 | 结论 | 证据 |
| --- | --- | --- | --- |
| 1 | X 官方 MCP 是否支持**普通发帖**？ | **不支持**（resolved）。`https://api.x.com/mcp` 确为 MCP 资源服务器：未认证 `initialize` → `HTTP/2 401` + `content-type: application/problem+json` + `www-authenticate: Bearer resource_metadata="https://api.x.com/.well-known/oauth-protected-resource"`；该 RFC 9728 文档回 `resource:"https://api.x.com/mcp"`，故需 OAuth 才能列工具（本文未带用户 token 探测其 tools/list）。公开能力表：Posts 只列「Fetch posts, see likers / reposters / quoters, recent counts」；只有 **Articles** 类别能「Create draft Articles and publish them」，那是 X Articles 而非普通 Post。另有一个 `https://docs.x.com/mcp` 文档服务器（3 个工具：`search_x`、`query_docs_filesystem_x`、`submit_feedback`，instructions 明示除 `submit_feedback` 外只读）。→ 我们的 `xst_post` 必须直连 `POST /2/tweets`，不依赖 MCP；MCP 只作为**未来可选读取后端**（不在本期）。 | 实测（2026-12-12，复现命令见 §12.1）：`POST https://api.x.com/mcp` → 401 + 上述头；`GET https://api.x.com/.well-known/oauth-protected-resource` → `{"authorization_servers":["https://api.x.com"],"bearer_methods_supported":["header"],"resource":"https://api.x.com/mcp","scopes_supported":[…]}`；`https://docs.x.com/tools/mcp#capabilities-at-a-glance`（抓取正文，含 "Create draft Articles and publish them"）；`POST https://docs.x.com/mcp` initialize → `serverInfo {name:"X", version:"1.0.0"}` + 只读 instructions。 |
| 2 | `SettingsSectionOwnerProps` 形状 | **`{ close: () => void }`**（resolved）。 | `/opt/dsh/node_modules/@deepseek-ai/dsh-client-ui-settings/src/client/contract/slots.ts:134` |
| 3 | `dsh-storage-json` 的表单名 | **没有通用 JSON/KV 表单**（resolved；唯一表单是 `domain`）。 | `dsh-storage/src/index.ts:41` `interface StorageForms {}`；`dsh-storage-domain/src/index.ts:30` 只扩 `domain: DomainFacility`；`dsh-base/cordis.patch.yml:179-190` 三行（storage / storage-json root=`dshHomePath('storages')` / storage-domain backend=`json`）。 |
| 4 | `bindTypertRemote` 完整参数 | **`(service, serviceKey, options?: { namespace?: string })`**；`super(ctx, 'xStudio')` 即 `namespace='xStudio'`；方法标记只来自 `@Remote` 装饰器；endpoint = `${namespace}/${method}`；客户端 `$mount` 要求 strict codec。 | `dsh-typert-protocol/src/index.ts:236,404,450`；`remote-info.ts:31`；`dsh-api-gateway/src/index.ts:891,1535`；`dsh-api-gateway/src/client/index.ts:258,802` |
| 5 | `main` 面板 key 唯一性 | **key 必填、唯一、重复会替换既有 occupant（不报错）**；`conversation` 保留。用常量 `x-studio` 并在注册前自检。 | slot-catalog `slot-catalog.ts:2667`；`dsh-client-ui-layout/src/client/AppFrame.tsx:49`；`service.ts:72-77`（未注册 key 会 throw） |

**仍 open（不写成契约的一部分，标为可配置 + 复查点）**

- **open-1 owned 单价适用范围**：$0.001 是否同样适用于 `GET /2/users/:id/tweets`（自己）而不只是 timeline 端点。当前实现：`xst_user_tweets(me:true)` 按 `OWNED_POST_READ` 估，`Config.pricing.owned_read_usd` 可覆盖；上线后用第一张账单校正并在 README 记录。
- **open-2 含 URL 附加费的判定口径**：$0.200 是按「帖子含 URL」计。我们按正文正则保守判定；若 X 只对 `entities.urls` 命中的**非媒体链接**收费，需按实际账单把 `POST_CREATE_WITH_URL` 调整为分档（`Config.pricing.post_with_url_usd` 已留口）。
- **open-3 面板「去设置」的跨面板导航**：`ctx.layout.selectPanel` 只能切 `main` 面板，设置是另一套路由。实现时若找不到公开 API（如 settings 服务提供的 open），退化为文案提示，不做 hack。
- **open-4 `dsh-web-tools`**：本机安装树中不存在，无法核实其能力与是否与 x-studio 重叠 → 对比表里标「未核实」，不引用其行为。

### 12.1 复现命令（MCP 探测，2026-12-12 实测）

```bash
# 1) 官方 X API MCP：存在、需 OAuth（实测输出见行内注释）
curl -sS -i --max-time 25 -X POST https://api.x.com/mcp -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"0"}}}' | head -12
# → HTTP/2 401; content-type: application/problem+json
#   www-authenticate: Bearer resource_metadata="https://api.x.com/.well-known/oauth-protected-resource"
#   body: {"title":"Unauthorized","type":"about:blank","status":401,"detail":"Unauthorized"}

# 2) 它的保护资源元数据（RFC 9728）：resource 明确指向 /mcp
curl -sS https://api.x.com/.well-known/oauth-protected-resource
# → {"authorization_servers":["https://api.x.com"],"bearer_methods_supported":["header"],
#    "resource":"https://api.x.com/mcp","scopes_supported":["tweet.read","tweet.write",…,"media","offline.access"]}

# 3) 授权服务器元数据（RFC 8414）——本契约的 OAuth 参数以这条为准
curl -sS https://api.x.com/.well-known/oauth-authorization-server
# → authorization_endpoint=https://x.com/i/oauth2/authorize
#    token_endpoint=https://api.x.com/2/oauth2/token
#    code_challenge_methods_supported=["S256"]
#    grant_types_supported=["authorization_code","refresh_token"]
#    token_endpoint_auth_methods_supported=["none","client_secret_basic"]   ← 无 client_secret_post

# 4) 文档 MCP：只读三工具
curl -sS -X POST https://docs.x.com/mcp -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"0"}}}'
```

> 第 3 条把 OAuth 口径从「调研文档的二手结论」升级为**本机在线实测**：`token_endpoint_auth_methods_supported` 只有 `none` 与 `client_secret_basic`，印证 design §11 与 api-contract §2.2 的「绝不使用 `client_secret_post`」。

---

## 13. 归属与许可

- 本仓库为 **MIT**。`dsh-x-connect`（MIT, v0.1.0）仅作参考：我们保留 `LICENSE-MIT-x-connect`（原文 + 上游链接 + 上游 commit），并在**每个直接借鉴的文件头部**写明：

```
Portions derived from dsh-x-connect (MIT). Copyright (c) the dsh-x-connect authors.
Original: <upstream URL> @ <commit>. Modified for dsh-x-studio on DSH 0.2.2-rc.5.
```

- 直接借鉴的点（会标注）：PKCE + 回环回调流程、0600 原子写、单飞刷新、成本估算表结构、审批门位置。
- 不借鉴：其槽位挂载方式、`SettingsSection` 安装 API、`cost.ts` 的 2,000,000 上限、其工具参数形状。

---

## 14. 实施顺序（给 t3 的分步计划）

1. **骨架**（0.5h）：`package.json`（含 `dsh.bundle.patch` + `dsh.client`）、`cordis.patch.yml`、`src/index.ts` 空 Service + Config、构建脚本（host/client 两条 esbuild）。
2. **存储与契约**（1h）：`store/atomic.ts` → `store/auth.ts` → `store/events.ts`；`remote/contract.ts`（zod）+ `shared/errors.ts`。**先写 Zod，再写实现**（契约优先）。
3. **X 客户端 + 成本/限流**（1.5h）：`x/http.ts`、`x/cost.ts`（含 URL 检测、去重、月度计数）、`x/ratelimit.ts`、`x/oauth.ts`（含单飞 refresh）。
4. **Mock**（1h）：`mock/server.mjs` + fixtures + 剧本；此时可先跑契约测试（不需要真账号）。
5. **Remote + 工具**（1.5h）：`remote/spec.ts`、`service.ts`（7 方法）、`tools.ts`（9 工具，含审批与成本确认）。
6. **Client**（2h）：`client/index.ts` 挂载 + 3 个槽注册；`panel.tsx`、`settings.tsx`、`entry.tsx`、`locales.ts`。
7. **自测**：单测（cost/url/backoff/atomic/dedupe）、mock 契约测试、面板手测清单（未连接/已连接/空态/限流/402/含 URL 确认/分页）。
8. **打包**：`pnpm pack` 产物 + 安装说明（`dsh plugin install ./dsh-x-studio-0.1.0.tgz` 类路径按 0.2.2 实际命令，见 dsh-doc）。

**验收锚点**（t4 用）：mock 模式下 9 工具 + 7 Remote 全绿；`grep -r "access_token" lib/` 无明文；`ls -l ~/.dsh/x-studio` 权限正确；面板四态截图；含 URL 发帖两次调用（先报错后成功）的日志。

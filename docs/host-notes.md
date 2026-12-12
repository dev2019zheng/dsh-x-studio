# Host 侧实现说明（t3）

本文件是 **Host 半**（Node / Cordis）的交接说明：每个文件负责什么、怎么手工验证、与契约的偏离在哪里、以及和 Client 半、Mock 半之间的衔接点。

契约正文看 `docs/api-contract.md`，设计取舍看 `docs/design.md`。本文件只写「代码实际长什么样」。

---

## 1. 目录与文件职责

### 1.1 构建与配置（仓库根）

| 文件 | 职责 |
| --- | --- |
| `package.json` | 插件清单。`dsh.bundle.patch` 指向 `cordis.patch.yml`，`exports` 暴露 `.`→`lib/index.js`、`./client`→`lib/client.js`、`./icon`、`./DETAIL.md`，`dsh.client` 声明 web 平台与三个外部模块。脚本：`build` / `typecheck` / `test` / `smoke` / `smoke:client`。 |
| `cordis.patch.yml` | bundle 补丁：`insert` 一条 `{ id: x-studio, name: dsh-x-studio }`。注释里给了 `DSH_X_STUDIO_MOCK=1` 与 config 片段。 |
| `build.mjs` | 双端构建。Host：esbuild 打 `src/index.ts`→`lib/index.js`（ESM、node 平台、`external: ['node:*','@deepseek-ai/*','zod','schemastery']`）。Client：`src/client/index.ts`→`lib/client.js`（CJS，包进 `__ModuleLoader__.load`）。随后跑 `tsc -p tsconfig.build.json` 产出 `.d.ts`、重写 `.d.ts` 里的 `.ts` 后缀、把 mock 服务器复制进 `lib/mock/`。 |
| `tsconfig.json` | Host + 测试的类型检查（`noEmit`，`strict`，`paths` 指向 `/opt/dsh/node_modules`）。 |
| `tsconfig.client.json` | Client 半（DOM lib + `jsx: react-jsx`），`types: []`，只含 `src/client/**` 与 `src/shared/**`。 |
| `tsconfig.build.json` | 只做声明文件：`emitDeclarationOnly`、`outDir: lib`、排除 client 与 test。 |
| `mock/server.mjs` | 契约里的路径，三行 re-export 到 `test/mock-x-server.mjs`（实现归 mock 工作流所有）。 |

### 1.2 插件入口与配置

| 文件 | 职责 |
| --- | --- |
| `src/index.ts` | 唯一入口。`export { default } from './service.ts'`，并再导出 `Config`、`SERVICE_KEY`、`USER_AGENT`、`XStudio`、错误工具与全部公开类型。**不写业务逻辑**，只决定「包对外是什么」。 |
| `src/config.ts` | Schemastery 配置 schema（snake_case：`client_id`、`client_secret`、`callback_port`、`base_url`、`mock`、`mock_base_url`、`mock_autostart`、`post_approval`、`cost_confirm`、`store_dir`、`log_query`、`override_monthly_cap`、`pricing`）+ `resolveConfig()`（把原始 config 归一成运行期值：解析 store 目录、决定 mock 端点、放宽/收紧默认值）。`DEFAULT_PRICING` 与文件名常量也在这里。 |

### 1.3 业务层

| 文件 | 职责 |
| --- | --- |
| `src/service.ts` | `class XStudio extends TypertRemoteService`。`static inject = { required: ['tools'], optional: ['approval','remoteAccess','typert'] }`；`[Service.init]` 里注册 9 个工具、按需拉起 mock、恢复已有凭据。业务方法：`status/connect/disconnect/me/search/userTweets/timeline/post/activity`。7 个 `@Remote` 方法：`state/connect/disconnect/account/feedList/feedRefresh/postCreate`。私有：连接状态机、单飞刷新、成本闸门、审批闸门、限流退避接线、mock 启动。 |
| `src/tools.ts` | 9 个 `defineTool` 的注册函数 `registerTools(ctx, studio, config)` 与渲染辅助（`renderValue`/`renderRead`/`payload`/`describeFailure`）。description 写明「什么时候用」「花多少钱」「要不要审批」。 |
| `src/shared/types.ts` | 全部跨端共享类型（`CostEstimate`/`CostLine`/`EventRecord`/`FeedPage`/`TweetSummary`/`ConnectionState`/`Pricing`…）。Client 半直接从这里取，**改字段名等于改契约**。 |
| `src/shared/errors.ts` | `XstError`（`code`/`retryable`/`details`/`toJSON()`）、`asXstError`、`isXstError`、`xstError`、19 个错误码。 |

### 1.4 X API 客户端

| 文件 | 职责 |
| --- | --- |
| `src/x/http.ts` | `XHttp`：Bearer 注入、超时（`AbortSignal`）、429/5xx 退避重试（**只重试读**）、错误归一（`mapHttpError`）、`x-request-id`/限流头透出、`form()` 走 `application/x-www-form-urlencoded`（token 端点，`client_secret_basic` 可选，永不重试）。 |
| `src/x/api.ts` | `XApi`：`me` / `userByUsername` / `searchRecent` / `userTweets` / `homeTimeline` / `tweet` / `createPost` / `deletePost` / 媒体。请求固定带 `tweet.fields=created_at,public_metrics,entities,author_id`、`user.fields=username,name`、`expansions=author_id`；`mapTweet`/`mapPage`/`asArray` 负责归一（单条与列表两种形状都吃）。 |
| `src/x/oauth.ts` | OAuth2 PKCE：`createPkce`（S256，43 字符 base64url）、`createState`、`stateMatches`（timingSafeEqual）、`buildAuthorizeUrl`（只带 `code_challenge_method=S256`、绝不带 secret）、`redirectUri(port)`（强制 `127.0.0.1`）、回环回调服务器、`exchangeCode`/`refreshToken` 的参数构造。 |
| `src/x/ratelimit.ts` | 限流策略：`parseRateLimitHeaders`、`waitUntilReset`、`backoffDelay`（±20% 抖动）、`retryWait`（`retry-after` 原样不截断 > `x-rate-limit-reset` > 退避）、`isRetryableStatus`、`shouldWait`。`MAX_READ_RETRIES = 2`、`MAX_WAIT_MS = 45_000`（肯等多久）、`RESET_WINDOW_MS = 900_000`（一个 15 分钟窗口，`waitUntilReset` 的上限）。 |
| `src/x/cost.ts` | 计价：`costLine`/`estimateFrom`/`readEstimate`/`postEstimate`/`settlePostEstimate`/`dedupedReadEstimate`/`withinMonthlyCap`/`formatUsd`。含「链接附加费」与「24h UTC 去重」两条关键规则。 |

### 1.5 存储

| 文件 | 职责 |
| --- | --- |
| `src/store/atomic.ts` | 原子写（临时文件 + rename + `fsync`）、`readJsonFile`（带缓存与 `invalidate`）、0600 目录/文件权限。 |
| `src/store/auth.ts` | `auth.json`：`{ client_id, access_token, refresh_token, expires_at, scope, user }`，0600；`summary()` 只给面板安全的字段（**不含 token**）。 |
| `src/store/events.ts` | `events.json`：`{ version, seq, dropped, items }`，`MAX_EVENTS = 2000`；`append`（seq 单调，串行化以抗并发）、`patch`（pending→终态）、`list({kind,q,limit,before})`（最新在前、游标分页、`cost_total_usd`）、`stats`、`clear`。0644。 |
| `src/store/usage.ts` | `usage.json`：月度读用量 + 当日已计费 id（去重用的 `seen`），`record` 自动清理非今日/昨日的记录。 |

### 1.6 测试

| 文件 | 覆盖 |
| --- | --- |
| `test/pkce.test.ts` | PKCE/state/authorize URL/回环地址（8 条）。 |
| `test/events.test.ts` | 事件存储：序号、游标、过滤、并发、保留上限、文件形状、patch（8 条）。 |
| `test/backoff.test.ts` | 退避与限流：抖动上限、`retryWait` 优先级、读重试/写不重试、401/402 映射、网络错误不泄漏 URL（10 条）。 |
| `test/tools.test.ts` | 9 个工具的形状：名称与顺序、description 的成本与 mock 提示、编译后的参数 schema（required/enum）、`output.render`、审批上下文透传、错误上抛（9 条）。 |
| `test/mock-x-api.test.ts` | 真 socket 打 mock：字段与 `includes.users`、分页、发帖、链接附加费、去重、月度上限、401/402/429/5xx/常态限流（15 条）。 |
| `test/mock-contract.test.mjs` | **mock 工作流所有**（39 条），本任务不修改。 |
| `test/smoke.mjs` | `npm run smoke`：加载 `lib/index.js` + 用真 HTTP 验证 mock 的 8 个关键形状。 |
| `test/mock-x-server.d.mts` | 给 `test/mock-x-server.mjs` 的类型声明（Host 测试用；实现归 mock 工作流）。 |

---

## 2. 手工验证

```bash
cd /home/node/dsh-work/x-studio
npm run typecheck      # host + client 两个 tsconfig
npm run build          # lib/index.js + lib/client.js + .d.ts + lib/mock/
npm test               # 89 条：8 pkce + 8 events + 10 backoff + 9 tools + 15 mock-api + 39 mock-contract
npm run smoke          # 8 步真 socket 冒烟（需先 build）
```

单跑一个文件：

```bash
node --experimental-transform-types --test test/backoff.test.ts
```

> 为什么需要 `--experimental-transform-types`：仓库用了 TypeScript 参数属性（`constructor(private readonly x: T)`），Node 24 的 strip-only 类型擦除不支持，只有 transform 模式支持。

### 2.1 单独跑 mock

```bash
node test/mock-x-server.mjs --port 56132 --scenario ok
# 或
node test/mock-x-server.mjs -p 56132 -s rate-limited --slow-ms 200

curl -s -H 'authorization: Bearer mock-access' \
  'http://127.0.0.1:56132/2/users/me?user.fields=username,name' | jq .
curl -s -H 'authorization: Bearer mock-access' \
  'http://127.0.0.1:56132/2/tweets/search/recent?query=mock&max_results=10&tweet.fields=created_at,public_metrics,entities,author_id&user.fields=username,name&expansions=author_id' | jq '.data[0], .includes'
curl -s -X POST -H 'authorization: Bearer mock-access' -H 'content-type: application/json' \
  -d '{"text":"hello https://example.test/x"}' http://127.0.0.1:56132/2/tweets | jq .data
curl -s http://127.0.0.1:56132/__mock/state | jq .counts
```

### 2.2 以 mock 模式拉起插件

```bash
DSH_X_STUDIO_MOCK=1 dsh web        # 或在 profile 里配 mock: true / mock_autostart: true
```

此时 `resolveConfig()` 把 `base_url` 指到 `http://127.0.0.1:56131`（`callback_port` 56131 + 1 的 mock 端口约定见 §4.2），`mock_autostart` 会在 `Service.init` 里 `spawn` `lib/mock/x-server.mjs`；面板发帖/搜索全部落到 mock，不触碰真实 X。

### 2.3 手工验证存储

```bash
ls -l ~/.dsh/x-studio/            # auth.json 0600，events.json / usage.json 0644
jq . ~/.dsh/x-studio/auth.json    # 只在本地看；任何工具/Remote 结果里都不应出现 access_token
jq '.items[0], .seq, .dropped' ~/.dsh/x-studio/events.json
```

---

## 3. 与契约的偏离（均为有意，已在代码注释标注）

1. **没有 `src/remote/contract.ts`**。契约 §5 建议手写一份 typert 方法规格；实际做法是删掉它，改由 `src/service.ts` 上的 `@Remote('state')` 等装饰器 + `.ts` 源码本身充当 wire 规格（SRC 模式）。理由：两份规格必然漂移，且手写版在 `0.2.2-rc.5` 的 `TypertRemoteMethodSpec` 上直接类型不过（`invocation` 必填且被模板重复注入）。
2. **审批两条路径都关死，且 fail-closed**（原稿写的「面板记为已知缺口」已被 review H1 推翻并修掉）。`xst_post`：`ctx.approval.request(...)`，非 `allowed-once` 一律 `XST_APPROVAL_REJECTED`。`postCreate`（面板，没有 agent turn）：只有 `confirmed: true` 且 `remoteAccess` 放行才走，结果记 `approval: 'panel-confirmed'`；否则 `XST_APPROVAL_REQUIRED`。**没有人可问 ≠ 放行**：没有 `exec.agent` 或没有 `ctx.approval` 时同样拒绝。
3. **`lib/*.d.ts` 由两步生成**：`tsc -p tsconfig.build.json` 出声明，`build.mjs` 再重写 `.d.ts` 里的 `.ts` 后缀。`rewriteRelativeImportExtensions` 在 TS 5.9 + `module: NodeNext` 下对 `.d.ts` 不生效（实测 `lib/service.d.ts` 仍写 `from './config.ts'`），所以用后处理兜住。
4. **mock 复制进产物**：`build.mjs` 把 `test/mock-x-server.mjs` 复制为 `lib/mock/x-server.mjs`，这样安装后的包在 `mock_autostart` 模式下不依赖 `test/` 目录。
5. **`GET /2/tweets/:id` 同时接受对象与数组**（`asArray`）。X 单条返回对象、列表返回数组；早期实现只吃列表，mock 一测就炸。这是实现 bug 修正，不是契约变更。
6. **工具参数不写 `minimum`/`maximum`**。`defineTool` 的 author DSL 只接受 `type/title/description/default/examples/required/enum/const/oneOf/properties/items/additionalProperties`，出现 `minimum` 会在**注册时**抛 `JsonSchemaError`（等于插件加载失败）。因此边界写在 description 里（`xst_search (10–100)`、`xst_user_tweets (5–100)`、`xst_timeline (1–100)`），由 `src/tools.ts` 的 `bounded()` 在 execute 内夹紧；`xst_connect` 的 30–300 秒由 `service.connect()` 自己夹紧。
7. **`createPost` 额外请求 `tweet.fields`**。不请求时响应里没有 `entities.urls`，`settlePostEstimate` 永远无法把「链接附加费」退回；加上它以后，无卡的发帖会被标 `corrected: true`。

---

## 4. 衔接点

### 4.1 与 Client 半（`src/client/**`，t4）

- 7 个 Remote 方法名与参数/返回形状以 `src/shared/types.ts` 为准，`src/client/contract.ts` 直接 re-export 共享类型。
- **真值提醒**：`ConnectionState.status` 的集合是 `disconnected | pending | connected | expired`（**不是 `error`**）；`EventRecord.kind` 是 `read | post | search | error`（面板若只画 `post|search|error`，会把读操作漏掉）；`FeedPage` 是 `{ items, next_cursor, total, cost_total_usd }`（`next_cursor` 在 Remote 层，`TweetPage.nextToken` 是 X 客户端的原始分页 token）。
- `feedRefresh({ pull: true })` 的返回里多了 `pulled` 字段（向后兼容的可选字段），面板不用它也没关系。
- 任何 Remote 结果都**不含 token**：`account()`/`state()` 只回 `TokenSummary`（是否有 access/refresh、过期时间、scope）。

### 4.2 与 Mock 半（`test/mock-x-server.mjs`，t5）

- Host 只按 `mock_base_url` 访问，不硬编码文件路径；`mock/server.mjs` 只是契约路径的 re-export。
- mock 默认只回最小字段，**必须显式请求** `tweet.fields`（含 `author_id`）、`user.fields`、`expansions=author_id` 才能拿到 `includes.users`、`created_at` 与作者；缺 `author_id` 时 `TweetSummary.author` 为空。
- 链接判定**只看 mock 回的 `entities.urls`**（`XApi.urlCount`），不用正则猜文本——正则只用于发帖前的预估价（`postEstimate`），执行后一律以响应为准（`settlePostEstimate`）。
- 端口约定：插件 `callback_port` 默认 56131，mock 默认 `56132`（`resolveConfig` 在 mock 模式下不再推导端口，直接用 `mock_base_url`）。
- 场景开关：`ok | unauthorized | balance-blocked | rate-limited | rate-limited-always | server-error | slow | dedupe`，可通过 `--scenario`、`/__mock/scenario` 或请求头 `x-mock-scenario` 切换；`x-mock-force-status` 可强制单次状态码。

### 4.3 与打包/安装

`lib/` 是唯一产物目录；`files` 字段已包含 `lib`、`cordis.patch.yml`、`DETAIL.md`、`icon.svg`、`README.md`、`LICENSE`；翻译词典由 `src/client/locales.ts` 打进 client bundle 并在运行时 `ctx.locale.register` 注册，`locale/*.json` 只是给译者的镜像，不参与打包。安装后在 profile 里出现 `x-studio` 服务、9 个 `xst_*` 工具、一个设置分区和一个「面包」面板。

### 4.4 待决（E2E 之后再定，别提前做）

- ~~**`dropped` 是否进声明类型**~~ **已决定并落地（t8）**：`FeedPage` 现在带 `dropped: number`（`src/shared/types.ts`），`activity()`/`feedListRemote()`/`feedRefreshRemote()` 一并返回，契约 §3.5/§3.6 同步。原决策规则如下（保留供追溯）。`activity()` / `feedListRemote()` / `feedRefreshRemote()` 运行时额外返回 `dropped: number`（被 2000 条上限挤掉的累计条数），但声明类型只写到 `FeedPage & { usage }`。Client 是逐字段显式搬的，未声明的键搬不过去（且拒绝 `as` 一个契约里没有的字段）。
  决策规则（t4 与 t3 一致）：**只有当 t6 的 E2E 真的把 2000 条上限顶到、用户看到「记录少了却不知道为什么」时**，才做一行类型放宽 + footer 一条文案（`panel.footer.dropped: '已丢弃 {n} 条（上限 2000）'`，中英各一）；没顶到时这个数字只是噪音，不做。
- **`last_error` 明确不加**。错误可见性已经由两条通道覆盖：error 事件（`kind:'error'` + `error:{code,message,retry_after_ms?}`）与 Remote 抛出的 `XstError`（`retryable` 决定是否给「重试」）。面板取「上一次失败原因」用 `feedList({kind:'error', limit:1})`，走 store 层过滤、不触网、不花钱。新增 `last_error` 属于契约变更，收益仅是省这一次本地调用，不做。
- **Client 的 `cordis_inspect` 运行时可见性**由 t6 安装后再复核（本会话页面未连会话，探测超时，不是产物问题）。

---

## 5. 本轮（t8）修复与复测

审查报告是 `docs/verify/review.md`，E2E 报告是 `docs/verify/e2e-report.md`。下表逐条给「改前 / 改后 / 复测」（测试文件名 + 用例名，或命令）。

### 5.1 阻断级

| id | 改前 | 改后 | 复测 |
| --- | --- | --- | --- |
| **F1** | `static inject = { required: ['tools'], optional: ['remoteAccess','approval'] }`。Cordis 的 `Inject` 只有两种形状：服务名数组，或「服务名 → 拦截配置」的对象（`cordis/src/registry.ts:19`、`Inject.resolve`）。写成 `{required, optional}` 等于等两个叫 `required`/`optional` 的服务 → 安装后 `pending (waiting for services)`，插件永不激活，`lib/index.js` 也从不 import 执行。 | `static inject = ['tools']`（注释写明上面这段原因）；`remoteAccess`/`approval` 改 `ctx.get()` 惰性读取，缺了只降级功能。 | `test/inject.test.ts`：断言 `inject === ['tools']`、`fiber.state === 2`、`ctx.get('xStudio')` 非空、9 个 `xst_*` 工具名齐全。真机命令（本轮实跑）：`plugin_manager install_bundle link:...` → `"application":"applied"`，随后 `xst_status` 工具**可调用**并返回 `user_reads`/`pricing`；验完 `remove_bundle`。 |

### 5.2 安全/正确性

| id | 改前 | 改后 | 复测 |
| --- | --- | --- | --- |
| **H1** | `postCreate`（面板路径）不带 `exec`，`askApproval` 直接返回 `'skipped'` → `post_approval: true` 时面板仍能直接发帖。 | `PostApproval = 'allowed-once' \| 'panel-confirmed' \| 'disabled'`，`skipped` 删除。Remote 必须带 `confirmed: true`（面板内人已确认）；否则写 `error` 事件并抛 `XST_APPROVAL_REQUIRED`（`retry_with:{confirmed:true}`）。可问审批面时非 `allowed-once` 抛 `XST_APPROVAL_REJECTED`。 | `test/approval.test.ts`：`sends when the approval surface answers allowed-once`、`refuses a tool write when no approval surface can answer`、`refuses when the approval surface rejects`、`refuses a panel write that carries no confirmation`。 |
| **H2** | `assertAccess()` 在 `remoteAccess` 缺失时直接 `return`（放行）。 | 缺服务即 `XST_ACCESS_DENIED`（`reason: 'no_access_service'`），服务在但 `allows()` 为 false 也拒绝。 | `test/approval.test.ts`：`refuses a Remote write when the service is absent`（并断言 `created_posts` 没涨）、`lets a Remote write through…`、`refuses when the service denies`。 |
| **H4** | `/callback` 收到任何请求就 `settle()`，`state` 之后才比对 → 一个错 state 的回调能结束正在进行的授权。 | 先 `stateMatches`：错 state → `400` + `cache-control: no-store`、**不 settle**；state 对但没有 `code`/`error` → 同样不 settle；只有「state 对 + 有 code 或 error」才 settle。 | `test/callback.test.ts`（4 条）：错 state 不 settle、裸回调不 settle、`error=access_denied` 先 400 再 settle 出 error、其它路径 404。 |
| **H5** | `client_secret` 是 profile 字段 → 随 `config.value` 下发浏览器。 | schema 删掉该键，改为 `client_secret_env`（默认 `DSH_X_STUDIO_CLIENT_SECRET`），密钥只从环境读；`resolveConfig` 的 `client_secret` 仅保留程序化/测试入口。 | `test/config.test.ts`（`is not a profile key`、`is read from the environment`、`honours a custom variable name`）+ `test/approval.test.ts`（`keeps the resolved secret out of every Remote payload`：`state/status/feedList/activity` 序列化后不含密钥）。 |
| **M7** | `base_url` 无校验，`api.x.com` 这种漏写 scheme 的配置会把 Bearer 发到非 https。 | `checkBaseUrl()`：只收 `https:`，`http:` 仅回环（`127.0.0.1`/`localhost`/`[::1]`），否则 `XST_INVALID_INPUT`。 | `test/config.test.ts`（`refuses a scheme-less origin and plain http elsewhere`）。 |

### 5.3 计费与限流口径

| id | 改前 | 改后 | 复测 |
| --- | --- | --- | --- |
| **M1** | `disconnect()` 无条件 `usage.reset()`，重连后本月账目归零。 | `disconnect(keepEvents = true, resetUsage = false)`，返回 `{ state, events_kept, usage_kept }`；`xst_disconnect` 新增 `reset_usage`（默认 false）并回显 `usage_kept`；Remote `disconnect` 支持 `{ keep_events, reset_usage }`。 | `test/billing.test.ts`：`keeps usage by default and only clears it on request`。 |
| **M2** | 月度计数按「返回的帖子数」累加，与 24h 去重后的实际计费脱钩。 | `chargeReads` 记 `billableIds.length`（去重后），并把 `mergeEstimates` 合进上报的 `cost_estimate`。 | `test/billing.test.ts`：`counts the posts it bills, not every post it saw`（重复搜索：`post_reads` 与 `usd` 都不涨，`cost_estimate.usd === 0`）。 |
| **M3/M4** | `/2/users/by/username` 花的 $0.010 没进月度 `user_reads`，`userTweets` 上报的成本里也没有这行。 | `UsageFile/UsageDelta/UsageSnapshot` 增 `user_reads`；`me()` 记 1 次 user read（不走 post read 预算）；`lookupUser()` 返回 `{account, cost}`，`userTweets` 用 `mergeEstimates` 把 lookup 行合进返回与事件。 | `test/billing.test.ts`：`charges an account lookup to the month and into the reported cost`（breakdown 含 `user_read`、总额 = 各行之和）。 |
| **M6** | `retry-after` 被 `MAX_WAIT_MS` 截断；`x-rate-limit-reset` 的等待上限写成 45 s 的倍数。 | `retryWait` 不再截断 `retry-after`，由 `shouldWait()` 判断是否值得等；`MAX_WAIT_MS = 45_000`；`waitUntilReset` clamp 到 `RESET_WINDOW_MS = 900_000`；等不起时 details 带 `retry_after_ms`/`retry_after_s`/`reset_at`。 | `test/backoff.test.ts`（10 条，含 `a read retries a 429 and then succeeds`、`a transport failure becomes XST_NETWORK and leaks no URL`、`waitUntilReset clamps to a window`）。 |
| **M8** | 超时也归成 `XST_NETWORK` 的普通分支，看不出是超时。 | `AbortError` → `XST_NETWORK` 但 `cause: 'timeout'`、消息 `timed out after Nms (timeout)`、details 带 `timeout_ms`。 | `test/backoff.test.ts` 的超时用例。 |
| **M15** | 刷新失败一律 `XST_TOKEN_REVOKED`：一次 5xx 就让用户「重新连接」，并闩死 grant。 | 只有 `invalid_grant` → `XST_TOKEN_REVOKED` 且**闩住**（`refreshRejected`：不再自动重试，直到 reconnect/disconnect）；其余失败 → `XST_X_API_ERROR`，保留 grant、事件 summary 写「kept and will be retried」，状态仍 `connected`。 | `test/refresh.test.ts`（本地 token 端点桩）：`keeps the grant and stays retryable after a 5xx`（5xx 后换成功桩，`state()` 自动回到 `connected`）、`reports revocation only for invalid_grant, and latches it`（`invalid_grant` 后即使桩恢复也保持 `expired`）。 |

### 5.4 契约与打包

| id | 处理 |
| --- | --- |
| **M5** | `user.fields` 加 `profile_image_url,protected`，`TweetSummary`/`AccountSummary.avatar_url` 才有值（mock 未加该字段，以免动 t5 的 39 条契约测试）。 |
| **M9/M10** | 契约与 design 里「`src/remote/spec.ts` + `TYPERT_REMOTE` + `$mount` + `ctx.typert` 版本门」的转述已按实现改写：Host 用 `@Remote` 装饰器 + `super(ctx,'xStudio')`，客户端只有 `src/client/contract.ts` 的类型；`peerDependencies` 全 optional。 |
| **M11/M12** | `package.json` 的 `files` 补回 `README.md`/`LICENSE`（本轮新建，MIT + dsh-x-connect 归属段），`peerDependencies` 只声明包名（不钉版本），并加 `pretest: node build.mjs`（测试读 `lib/`）。 |
| **M13** | 工具页大小与 X 的硬性下限对齐：`xst_search` 10–100、`xst_user_tweets` 5–100、`xst_timeline` 1–100（description 与 `bounded()` 同步）。 |
| **M14** | 一次点击就花钱拉时间线 → 改为两步：`pull` 只「上膛」（`armedPull`，8 s 内有效），`confirmPull` 才调 `feedRefresh({pull:true})`。 |
| **B1** | 授权轮询每一跳都 `window.open` → 现在 `connect` 只开一次，轮询只 `readState()` 跟随结果（`controller.ts` 的 `watchAuth` 注释「Follow the grant, never re-open the page」）。`openExternal` 改读 `globalThis.window`，于是控制器能在宿主（无 DOM lib）下被单测。 |
| — | `FeedPage.dropped` 落进声明类型（见 §4.4）；`XST_APPROVAL_REQUIRED` 进错误码表（现 20 个码）。 |

### 5.5 本轮全量校验（`/home/node/dsh-work/x-studio`）

```bash
npm run typecheck   # tsc -p tsconfig.json + tsconfig.client.json：0 error
npm run build       # lib/index.js + lib/client.js
npm test            # 119 passed / 0 failed（13 个 suite，含 mock 契约测试 39 条）
npm run smoke       # smoke: PASS (8/8)
npm run smoke:client# client smoke: 3 seats (main, sidebar.panellist, settings.section) — ok
```

新增测试文件：`test/inject.test.ts`（F1）、`test/approval.test.ts`（H1/H2/H5）、`test/callback.test.ts`（H4）、`test/config.test.ts`（H5/M7）、`test/refresh.test.ts`（M15）、`test/billing.test.ts`（M1–M4）、`test/client.test.ts`（B1/M14，headless 驱动 `createPanelController`）。

写测试时踩到的三件事（避免下一个人重踩）：
1. `src/service.ts` 用 legacy decorators，`node --experimental-transform-types` 会在 `*/ @Remote(...)` 处直接 `SyntaxError`。因此服务级测试一律 `import { XStudio } from '../lib/index.js'`（`pretest` 先 build）。
2. Remote 抛回客户端的是传输信封，`instanceof XstError` 不成立；断言错误码要读 `error.code`。
3. 同一 `Context` 里不能对同名服务 `provide` 两次（`service "x" has been registered at <root>`）；测试用**可变闭包 + 单次 provide** 切换放行/拒绝，并且 `after()` 里必须 `await mock.close()`，否则 `node --test` 会挂在监听句柄上。

## 6. 打包（t10）

`npm run check:package`（`scripts/check-package.mjs`，也挂在 `prepack` 上）是交给 profile 之前的自检：66 条断言，
逐项核对产物、`package.json` 的 `files`/`exports`/`dsh` 字段、`cordis.patch.yml` 条目、`icon.svg` 与
`src/client/icon.tsx` 的几何一致性（含 bundle 里内联的那份）、客户端 bundle 的 `__ModuleLoader__` 形状与三个座位、
Host bundle 的九个工具名，以及「客户端 bundle 不含凭据形字符串」这条 H5 回归护栏。任一项失败到 `exit 1`。

### 6.1 本轮修掉的一个打包缺陷

`mock_autostart` 会 spawn `lib/mock/x-server.mjs`，而该文件用 `<自身目录>/../fixtures` 定位 fixtures，也就是
**`lib/fixtures`**。`build.mjs` 原来只拷 `x-server.mjs` 不拷 fixtures，于是装好之后 Mock 会在第一次请求时崩，
而 Host 是用 `stdio: 'ignore'` 拉起来的 —— **失败完全静默**，`npm run build` 全绿也证明不了 Mock 可用。

改法：`build.mjs` 把顶层 `fixtures/*.json` 一并拷进 `lib/fixtures/`（`files: ["lib"]` 自然覆盖）；
新增 `test/package.test.ts` 直接启动 `lib/` 里那份、走 `token → users/me → owned timeline` 断言 200 且
`username` / `id` 来自出厂 fixtures。这个测试是行为护栏：谁再删掉 fixtures 拷贝，它会红。

### 6.2 交付文档

`README.md`（安装、X 应用创建与 scope、配置、成本、工具、Mock、隐私）、`DETAIL.md`（插件详情页，含
「Mock 默认关」与九个工具名）、`CHANGELOG.md`（0.1.0 首发 + 首发前修复清单）、`docs/install.md`
（三条安装路径、验收、排错表、回滚、X 侧吊销）。全部不含真实 token，示例一律占位。

# dsh-x-studio 接口契约 v1（冻结候选）

> 配套：[`design.md`](./design.md)。本文是 **t3 实现的唯一事实源**：凡本文写死的名字、字段、错误码、成本口径，实现必须逐字一致；实现中发现必须改，先改本文再改代码。
> 运行环境：DSH 0.2.2-rc.5。客户端 `ctx.remote`、Host `bindTypertRemote`、槽位与工具注册的形状均已在 design.md §2 附证据。

约定：

- 命名：工具 `xst_*`；Remote namespace `xStudio`；配置命名空间（Loader id）`x-studio`；槽位 id/key `x-studio`；locale 命名空间 `xStudio`。
- 字段：**线上字段一律 snake_case**（与 X API 和事件文件一致）；TypeScript 内部也保持 snake_case，避免两端映射出错。协议层方法名用 camelCase（`feedList`），这是唯一的例外。
- 金额：`usd` 为 number，单位美元，展示保留 3 位小数；`cost_estimate.usd` 允许 0。
- 时间：一律 ISO-8601 UTC 字符串（`2026-12-12T06:30:00.000Z`）；`retry_after_ms`、`expires_at` 除外（前者毫秒数，后者 ISO）。
- 所有 `parameters` 都是 `additionalProperties: false`，未知字段报 `XST_INVALID_INPUT`。

---

## 1. 配置（Cordis Config，命名空间 `x-studio`）

Loader 行：`- id: x-studio, name: dsh-x-studio, config: {...}`。表单读写走宿主已有 `ctx.remote.settings.*`（design.md §2.6）。

```ts
interface XStudioConfig {
  client_id?: string              // X OAuth2 Client ID（Native App / public client）
  client_secret_env: string       // 默认 'DSH_X_STUDIO_CLIENT_SECRET'：**变量名**而不是密钥本身
  // 机密客户端密钥只从该环境变量读取（绝不用 client_secret_post，也不落 profile：
  // profile 配置会随 `config.value` 下发浏览器，密钥不能在那里，见 review H5）
  callback_port: number           // 默认 56131；host 固定 127.0.0.1
  base_url: string                // 默认 'https://api.x.com'
  mock: boolean                   // 默认 false；DSH_X_STUDIO_MOCK=1 时强制 true
  mock_base_url: string           // 默认 'http://127.0.0.1:56132'
  mock_autostart: boolean         // 默认 false（测试里开）；mock=true 且为 true 时由 Host 拉起 mock 子进程
  post_approval: boolean          // 默认 true：xst_post / postCreate 前走 ctx.approval
  cost_confirm: boolean           // 默认 true：含 URL 发帖需 confirm_cost=true
  store_dir?: string              // 默认 $DSH_HOME/x-studio
  log_query: boolean              // 默认 false：日志里是否记录搜索词前 32 字符
  override_monthly_cap: boolean   // 默认 false
  pricing: {                      // 全部可覆盖，便于定价变更热修
    owned_post_read_usd: number   // 0.001
    post_read_usd: number         // 0.005
    user_read_usd: number         // 0.010
    post_create_usd: number       // 0.015
    post_create_with_url_usd: number // 0.200
    post_delete_usd: number       // 0.010（仅展示）
    media_metadata_usd: number    // 0.005
    monthly_post_read_cap: number // 3000000
  }
}
```

**归一化规则**（`src/config.ts`）：

1. `DSH_X_STUDIO_MOCK === '1'` → `mock = true`。
2. `mock === true` → 生效 `base_url = mock_base_url`（不回写 Config，只在运行时解析）。
3. `callback_port` 不在 `1024..65535` → 启动即 `XST_INVALID_INPUT`（`field: 'callback_port'`）。
4. `client_id` 缺失不算启动错误：`state()` 返回 `{status:'disconnected', reason:'missing_client_id'}`，只有 `connect()` / `xst_connect` 报 `XST_CONFIG_MISSING`。

---

## 2. 工具契约（9 个）

通用：错误以 `ok:false` + `error` 返回（不抛异常给模型）；`output.render` 至少包含：动作行、成本行（含单价）、关键 id；成功时 `ok:true`。

### 2.1 `xst_status`

**description**：`Show X Studio connection state, account, monthly read usage, mock flag and the cost table. Free: reads local files only.`

```json
{ "type": "object", "properties": {}, "required": [], "additionalProperties": false }
```

结果：

```json
{
  "ok": true,
  "state": { "status": "connected", "mock": false,
             "account": { "id": "123", "username": "alice", "name": "Alice" },
             "token": { "expires_at": "2026-12-12T07:30:00.000Z", "scopes": ["tweet.read","tweet.write","users.read","offline.access"], "has_refresh_token": true } },
  "usage": { "month": "2026-12", "post_reads": 12340, "user_reads": 7, "usd": 18.42, "cap": 3000000 },
  "events": { "count": 87, "dropped": 0, "path": "/home/node/.dsh/x-studio/events.json" },
  "pricing": { "owned_post_read_usd": 0.001, "post_read_usd": 0.005, "user_read_usd": 0.01, "post_create_usd": 0.015, "post_create_with_url_usd": 0.2, "monthly_post_read_cap": 3000000 },
  "warnings": []
}
```

成本：0。审批：无。事件：不写。

### 2.2 `xst_connect`

**description**：`Start X OAuth2 (PKCE) authorization. Returns a URL to open in a browser and waits for the loopback callback on 127.0.0.1:<port>/callback. Free.`

```json
{ "type": "object",
  "properties": { "timeout_s": { "type": "integer", "minimum": 30, "maximum": 300, "default": 120 } },
  "required": [], "additionalProperties": false }
```

结果（已授权时也返回 `connected`）：

```json
{ "ok": true, "status": "pending",
  "authorize_url": "https://x.com/i/oauth2/authorize?response_type=code&client_id=...&state=...&code_challenge=...&code_challenge_method=S256",
  "redirect_uri": "http://127.0.0.1:56131/callback",
  "expires_at": "2026-12-12T06:32:00.000Z",
  "notice": "同一 (app,user) 只保留一条活跃授权：在第二处登录会吊销这里的授权。" }
```

或 `{ "ok": true, "status": "connected", "account": {...} }`（若已有有效 token）。

错误：`XST_CONFIG_MISSING`、`XST_AUTH_PENDING`（附已有 `authorize_url`）、`XST_AUTH_TIMEOUT`、`XST_AUTH_DENIED`、`XST_AUTH_STATE_MISMATCH`、`XST_NETWORK`。

行为：起回环监听 → 返回 URL（**不阻塞到完成**，`timeout_s` 是监听存活时长；调用方用 `xst_status` 轮询，或面板直接 `state()`）。

**端点常量（以 2026-12-12 实测的 RFC 8414 元数据为准，见 design.md §12.1）**：

| 用途 | URL | 说明 |
| --- | --- | --- |
| authorize | `https://x.com/i/oauth2/authorize` | 固定；不走 `base_url`（mock 时改指 `${mock_base_url}/i/oauth2/authorize`） |
| token | `${base_url}/2/oauth2/token` | 默认 `https://api.x.com/2/oauth2/token`；mock 时 `${mock_base_url}/2/oauth2/token` |
| redirect_uri | `http://127.0.0.1:<callback_port>/callback` | **必须是 `127.0.0.1`，不能用 `localhost`**；需在 X App 后台登记 |

授权参数：`response_type=code`、`code_challenge_method=S256`（**仅 S256**）、`scope=tweet.read tweet.write users.read offline.access`、`state=<32B base64url 随机>`。
换 token：`grant_type=authorization_code` + `code` + `code_verifier`；`token_endpoint_auth_methods_supported = ["none","client_secret_basic"]` ⇒ **public client 用 `none`；配了 `client_secret` 才用 `client_secret_basic`（HTTP Basic 头）；绝不使用 `client_secret_post`**。
刷新：`grant_type=refresh_token`，单飞（同一时刻只有一个刷新在飞），成功后**保留旧 `refresh_token` 作为兜底**（X 可能不回新 refresh_token）。
成本：0（token 端点不计费）。事件：成功后写 `kind:'read'`, `query:'oauth'`, `ok:true`。

### 2.3 `xst_disconnect`

```json
{ "type": "object", "properties": { "keep_events": { "type": "boolean", "default": true } }, "required": [], "additionalProperties": false }
```

结果：`{ "ok": true, "state": { "status": "disconnected", "reason": "user" }, "events_kept": true }`。
行为：删 `auth.json`（若 `keep_events=false` 也清 `events.json`）。成本 0，无审批。事件：写 `kind:'read'`, `query:'disconnect'`。

### 2.4 `xst_me`

```json
{ "type": "object",
  "properties": { "refresh": { "type": "boolean", "default": false }, "user_fields": { "type": "array", "items": { "type": "string" } } },
  "required": [], "additionalProperties": false }
```

结果：`{ "ok": true, "account": { "id", "username", "name", "avatar_url?", "protected?" }, "cost_estimate": { "usd": 0.01, "breakdown": [{ "unit": "user_read", "count": 1, "unit_usd": 0.01 }] }, "cached": false }`。
行为：`GET /2/users/me?user.fields=...`；10 分钟内 `refresh=false` 且已有账号信息 → `cached:true`，`usd:0`，不请求。
错误：`XST_NOT_CONNECTED`、`XST_RATE_LIMITED`(75/15min)、`XST_BALANCE_BLOCKED`、`XST_TOKEN_REVOKED`。
事件：`kind:'read'`, `query:'users/me'`。

### 2.5 `xst_search`

**description**：`Search recent posts (last 7 days) with X API v2. Cost $0.005 per returned post.`

```json
{ "type": "object",
  "properties": {
    "query": { "type": "string", "minLength": 1, "maxLength": 512 },
    "max_results": { "type": "integer", "minimum": 10, "maximum": 100, "default": 10 },
    "sort_order": { "type": "string", "enum": ["recency", "relevancy"], "default": "recency" },
    "next_token": { "type": "string" }
  },
  "required": ["query"], "additionalProperties": false }
```

结果：

```json
{ "ok": true, "query": "\"dsh\" plugin", "count": 18,
  "tweets": [{ "id": "…", "text": "…", "created_at": "…", "author": { "id": "…", "username": "…" }, "url": "https://x.com/i/web/status/…" }],
  "next_token": "…",
  "cost_estimate": { "usd": 0.09, "breakdown": [{ "unit": "post_read", "count": 18, "unit_usd": 0.005 }],
                     "estimated_before": 0.05, "corrected": false, "deduped": ["…"] } }
```

错误：`XST_INVALID_INPUT`（query 长度/`max_results` 越界/`next_token` 形状）、`XST_NOT_CONNECTED`、`XST_RATE_LIMITED`(300/15min)、`XST_MONTHLY_CAP_REACHED`、`XST_BALANCE_BLOCKED`、`XST_X_API_ERROR`。
事件：`kind:'search'`, `query`, `tweet_ids`（全部返回 id，最多 100），`summary` = 前 200 字符拼接。

### 2.6 `xst_user_tweets`

```json
{ "type": "object",
  "properties": {
    "username": { "type": "string" },
    "user_id": { "type": "string" },
    "me": { "type": "boolean", "default": false },
    "max_results": { "type": "integer", "minimum": 5, "maximum": 100, "default": 20 },
    "exclude_replies": { "type": "boolean", "default": true },
    "exclude_reposts": { "type": "boolean", "default": true },
    "pagination_token": { "type": "string" }
  },
  "required": [], "additionalProperties": false }
```

互斥：`me:true` 优先；否则 `username` 与 `user_id` 二选一（都给 → `XST_INVALID_INPUT`，`field:'username'`；都不给 → `XST_INVALID_INPUT`，`field:'me'`）。

结果：同上结构 + `"pricing_tier": "owned" | "standard"`、`"user": { "id", "username" }`。

成本：`me:true` → `owned_post_read_usd`（$0.001/资源）；否则 `post_read_usd`（$0.005/资源）。若 `username` 解析需要 `GET /2/users/by/username`，另计 `user_read_usd`（$0.010，一次）。
事件：`kind:'read'`, `query:'users/<handle|id>/tweets'`。

### 2.7 `xst_post`

**description**：`Create a post on X. Costs $0.015, or $0.200 when the text contains a URL (13.3x). Requires approval by default.`

```json
{ "type": "object",
  "properties": {
    "text": { "type": "string", "minLength": 1, "maxLength": 4000 },
    "reply_to": { "type": "string" },
    "quote_of": { "type": "string" },
    "confirm_cost": { "type": "boolean", "default": false }
  },
  "required": ["text"], "additionalProperties": false }
```

结果：

```json
{ "ok": true, "tweet": { "id": "1900000000000000001", "url": "https://x.com/i/web/status/1900000000000000001", "text": "…" },
  "cost_estimate": { "usd": 0.2, "breakdown": [{ "unit": "post_create_with_url", "count": 1, "unit_usd": 0.2 }],
                     "reason": "url_surcharge", "multiplier": 13.33, "corrected": false },
  "approval": "allowed-once" }
```

**必须实现的闸门顺序**（顺序错了即为 bug）：

1. 未连接 → `XST_NOT_CONNECTED`。
2. `cost_confirm && URL匹配 && !confirm_cost` → `XST_COST_CONFIRMATION_REQUIRED`，payload：
   `{ code, estimate_usd: 0.2, reason: 'url_surcharge', multiplier: 13.33, retry_with: { confirm_cost: true } }`（**不请求网络、不写事件**；但可以记一条 `kind:'error'` 便于面板解释 → 本契约选择：**记**，`error.code` 同上）。
3. `post_approval` → `ctx.approval.request({ agent, toolName:'xst_post', callId, reason, signal })`；`outcome !== 'allowed-once'` → `XST_APPROVAL_REJECTED`。**无人可问时也拒绝**：没有 `exec.agent` 或没有 `ctx.approval` 时，只有 `confirmed === true`（面板内人已确认）才通过，否则 `XST_APPROVAL_REQUIRED`。审批理由文本必须含金额。
4. `POST /2/tweets`。
5. 事件 `kind:'post'`，`tweet_ids:[id]`，`summary` = 文本前 200 字符，`cost_estimate` 按实际（若响应 `entities.urls` 为空则降为 $0.015 并 `corrected:true`）。

URL 检测正则：`/\bhttps?:\/\/|\bwww\./i`。
写请求**不自动重试**（429 → `XST_RATE_LIMITED`，`retry_after_ms`）。
错误：`XST_INVALID_INPUT`（text 超长/`reply_to`+`quote_of` 同时给）、`XST_RATE_LIMITED`(100/15min 用户级, 10000/24h 应用级)、`XST_BALANCE_BLOCKED`、`XST_ACCESS_DENIED`、`XST_X_API_ERROR`。

### 2.8 `xst_timeline`

**description**：`Read YOUR OWN home timeline using X's owned-read endpoint ($0.001 per post, 5x cheaper than a normal read). Cannot read other users — use xst_user_tweets.`

```json
{ "type": "object",
  "properties": {
    "max_results": { "type": "integer", "minimum": 1, "maximum": 100, "default": 20 },
    "exclude_replies": { "type": "boolean", "default": false },
    "exclude_reposts": { "type": "boolean", "default": false },
    "pagination_token": { "type": "string" }
  },
  "required": [], "additionalProperties": false }
```

结果：`{ ok, count, tweets:[…], next_token?, cost_estimate: { usd, breakdown:[{unit:'owned_post_read', count, unit_usd:0.001}], estimated_before, corrected, deduped }, pricing_tier:'owned' }`。

行为：`GET /2/users/:me/timelines/reverse_chronological`（`user.fields` 默认 `id,username,name`；`tweet.fields` 默认 `created_at,public_metrics`）。
事件：`kind:'read'`, `query:'timeline/own'`, `user_ids:[me]`。
错误：必带 `XST_NOT_CONNECTED`；900/15min → `XST_RATE_LIMITED`。

### 2.9 `xst_activity`

**description**：`Read the local X Studio activity log (posts, searches, reads, errors) with filters and paging. Free: local file only.`

```json
{ "type": "object",
  "properties": {
    "kind": { "type": "string", "enum": ["post", "search", "read", "error", "all"], "default": "all" },
    "limit": { "type": "integer", "minimum": 1, "maximum": 100, "default": 20 },
    "before": { "type": "string" },
    "q": { "type": "string", "maxLength": 200 }
  },
  "required": [], "additionalProperties": false }
```

结果：`{ ok:true, items:[EventRecord…], next_cursor: string|null, total: number, cost_total_usd: number, dropped: number }`。
`q` 只做 `summary` / `query` 的子串匹配（大小写不敏感）。
成本 0，无审批，不写事件。

---

## 3. Remote 契约（namespace `xStudio`）

挂载：Host 侧继承 `TypertRemoteService`、`super(ctx, 'xStudio')`，方法用 `@Remote('name')` 标记，由 `bindTypertRemote(service, key, { namespace })` 注册（`src/service.ts`）；客户端读 `ctx.remote.xStudio`，类型来自 `src/remote/contract.ts` 的 `createTypertRemoteInfo`（`src/client/contract.ts` 再转出手写类型）。
调用：`ctx.remote.xStudio.<method>(...)`。**方法名与 endpoint 一致**：`xStudio/state`、`xStudio/connect`、`xStudio/disconnect`、`xStudio/account`、`xStudio/feedList`、`xStudio/feedRefresh`、`xStudio/postCreate`。
错误：抛 `XstRemoteError`，序列化形状见 §4。

### 3.1 `xStudio/state`

参数：无。
结果 `ConnectionState`（判别联合，`status` 为判别键）：

```ts
type ConnectionState =
  | { status:'disconnected'; reason:'never'|'user'|'revoked'|'missing_client_id'; mock: boolean }
  | { status:'pending'; authorize_url: string; redirect_uri: string; expires_at: string; mock: boolean }
  | { status:'connected'; mock: boolean; account?: AccountSummary; token: TokenSummary }
  | { status:'expired'; mock: boolean; reason:'refresh_rejected'|'scope_missing'; account?: AccountSummary }
```

`AccountSummary = { id: string; username: string; name: string; avatar_url?: string; protected?: boolean }`
`TokenSummary = { expires_at: string; scopes: string[]; has_refresh_token: boolean }`

**禁止**：结果里出现 `access_token` / `refresh_token` 明文（契约测试断言）。

### 3.2 `xStudio/connect`

参数：`{ timeout_s?: number }`（默认 120，范围 30–300）。
结果：`{ status:'pending'; authorize_url; redirect_uri; expires_at } | { status:'connected'; account: AccountSummary; token: TokenSummary }`。
错误：`XST_CONFIG_MISSING`、`XST_AUTH_PENDING`、`XST_NETWORK`。

### 3.3 `xStudio/disconnect`

参数：`{ keep_events?: boolean }`（默认 true）。
结果：`ConnectionState`（必为 `disconnected/reason:'user'`）。

### 3.4 `xStudio/account`

参数：`{ refresh?: boolean }`（默认 false）。
结果：`AccountSummary | null`（未连接返回 `null`，不抛）。成本同 `xst_me`（10 分钟缓存）。

### 3.5 `xStudio/feedList`

参数：

```ts
{ kind?: 'post'|'search'|'read'|'error'|'all'; limit?: number /*1..100, default 20*/; before?: string; q?: string }
```

结果：

```ts
{ items: EventRecord[]; next_cursor: string | null; total: number; cost_total_usd: number; dropped: number; usage: { month: string; post_reads: number; user_reads: number; usd: number; cap: number } }
```

### 3.6 `xStudio/feedRefresh`

参数：

```ts
{ pull?: boolean /*default false*/; max_results?: number /*1..100, default 10*/ }
```

- `pull !== true`：**不触网**，只重读 `events.json` 并返回新的 `feedList` 形状（面板 `⟳` 默认路径）。
- `pull === true`：走 `xst_timeline` 同一路径（owned 计价）拉取并写 `read` 事件，然后返回 `{ items, next_cursor, total, cost_total_usd, usage, pulled: { count: number; cost_estimate: CostEstimate } }`。

错误：`XST_NOT_CONNECTED`（仅在 `pull:true` 时）、`XST_RATE_LIMITED`、`XST_BALANCE_BLOCKED`。

### 3.7 `xStudio/postCreate`

请求体：`{ text: string; reply_to?: string; quote_of?: string; confirm_cost?: boolean; confirmed?: boolean }`。
结果：`{ tweet: { id, url, text }; cost_estimate: CostEstimate; approval: 'allowed-once'|'panel-confirmed'|'disabled' }`。
审批三态：`disabled`（`post_approval:false`）、`allowed-once`（有 agent 回合、审批面放行）、`panel-confirmed`（无 agent 回合，面板带 `confirmed:true` 且访问控制放行）。`skipped` 已删除——它就是 H1 那个「面板写绕过审批」的漏洞。
错误：同 `xst_post`（含 `XST_COST_CONFIRMATION_REQUIRED`、`XST_APPROVAL_REJECTED`）。**面板必须自己先弹确认**（含 URL 时），再把 `confirm_cost:true` 传下来。

### 3.8 初稿的 spec 形状（**已作废**，仅存档对照）

> 实现改用装饰器：Host `@Remote('name')` + `super(ctx, 'xStudio')`，客户端只留 `XStudioRemote` 类型。下面这段 `createTypertRemoteInfo(...)` 是设计阶段的推演，仓库里没有 `src/remote/` 目录，也没有 `TYPERT_REMOTE`/`$mount`。

```ts
export const TYPERT_REMOTE = createTypertRemoteInfo({
  package: 'dsh-x-studio',
  methods: {
    'xStudio/state': {
      parameters: [],
      result: { mode: 'strict', typeSymbol: 'dsh-x-studio/contract#ConnectionState',
                create: () => ConnectionStateSchema, description: 'connection state' },
      invocation: { kind: 'direct' },
      sourceLocation: { file: 'x-studio/src/service.ts', line: 1, column: 3 },
    },
    'xStudio/feedList': {
      parameters: [{ name: 'request', description: 'filter and paging', source: 'json',
                     codec:   { mode: 'strict', typeSymbol: 'dsh-x-studio/contract#FeedListRequest', create: () => FeedListRequestSchema, jsonSchema: FeedListRequestJsonSchema },
                     strictCodec: { mode: 'strict', typeSymbol: 'dsh-x-studio/contract#FeedListRequest', create: () => FeedListRequestSchema, jsonSchema: FeedListRequestJsonSchema } }],
      result: { mode: 'strict', typeSymbol: 'dsh-x-studio/contract#FeedListResult', create: () => FeedListResultSchema },
      invocation: { kind: 'direct' },
    },
    'xStudio/postCreate': {
      parameters: [
        { name: 'request', source: 'json', codec: {...}, strictCodec: {...} },
      ],
      cancellation: 'signal',
      result: { mode: 'strict', typeSymbol: 'dsh-x-studio/contract#PostCreateResult', create: () => PostCreateResultSchema },
      invocation: { kind: 'direct' },
    },
    // connect / disconnect / account / feedRefresh 同构
  },
}, z)
```

要点：`codec.mode` 与 `strictCodec.mode` **都必须是 `'strict'`**，否则客户端 `$mount` 抛 `has no strict codec`；`jsonSchema` 可给可省（省了投影时算）。

### 3.9 `xStudio/disconnect` 的返回
`{ state: ConnectionState; events_kept: boolean; usage_kept: boolean }`。请求体 `{ keep_events?: boolean; reset_usage?: boolean }`，两者都默认 `false`/保留——**月度账目默认不清零**（review M1）。

---

## 4. 错误契约

```ts
interface XstErrorShape {
  code: XstErrorCode
  message: string            // 人类可读，英文，不含 token
  retryable: boolean
  retry_after_ms?: number
  field?: string             // 参数类错误
  endpoint?: string          // 'GET /2/tweets/search/recent'
  request_id?: string        // x-request-id
  detail?: JsonValue         // 上游 problem body 的 title/detail（已脱敏）
}
```

| code | retryable | 触发 | 附加字段 |
| --- | --- | --- | --- |
| `XST_NOT_CONNECTED` | false | 无有效 token | `hint` |
| `XST_CONFIG_MISSING` | false | `client_id` 为空 | `field:'client_id'` |
| `XST_AUTH_PENDING` | false | 已有 pending 流程 | `authorize_url`, `expires_at` |
| `XST_AUTH_DENIED` | false | 用户拒绝 | — |
| `XST_AUTH_STATE_MISMATCH` | false | `state` 不符 | — |
| `XST_AUTH_TIMEOUT` | true | 回调超时 | — |
| `XST_TOKEN_REVOKED` | false | refresh `invalid_grant` | — |
| `XST_APPROVAL_REQUIRED` | true | 写操作需要审批但无人可问（Remote 未带 `confirmed`、工具无 approval 面） | `retry_with` |
| `XST_SCOPE_MISSING` | false | scope 缺失 | `missing: string[]` |
| `XST_RATE_LIMITED` | true | 429 | `retry_after_ms`, `endpoint` |
| `XST_BALANCE_BLOCKED` | false | 402 | — |
| `XST_ACCESS_DENIED` | false | 403 / usage-capped | `detail` |
| `XST_MONTHLY_CAP_REACHED` | false | 本地估算触顶 | `cap`, `used` |
| `XST_COST_CONFIRMATION_REQUIRED` | true | 含 URL 未确认 | `estimate_usd`, `reason:'url_surcharge'`, `multiplier:13.33`, `retry_with:{confirm_cost:true}` |
| `XST_APPROVAL_REJECTED` | false | 审批拒绝/不可用 | `outcome` |
| `XST_INVALID_INPUT` | false | 参数校验 | `field`, `detail` |
| `XST_NOT_FOUND` | false | 404 | `resource` |
| `XST_X_API_ERROR` | 视 status | 其他 4xx/5xx | `status`, `detail`, `request_id` |
| `XST_NETWORK` | true | 连接/DNS/超时 | `cause` |
| `XST_STORE_IO` | true | 写盘失败 | `path` |
| `XST_MOCK_UNSUPPORTED` | false | mock 未覆盖的端点 | `endpoint` |

Remote 侧：方法 reject 一个 `Error`，其 `toJSON()` 返回 `XstErrorShape`，`name = 'XstRemoteError'`，`code` 是上表枚举。客户端 `store` 统一 `catch` 成 `{ code, message, retry_after_ms }` 喂 UI。

---

## 5. 成本契约（数值 + 语义）

```ts
interface CostLine { unit: 'owned_post_read'|'post_read'|'user_read'|'post_create'|'post_create_with_url'|'post_delete'|'media_metadata'; count: number; unit_usd: number }

interface CostEstimate {
  usd: number                 // 结算值（实际资源数）
  breakdown: CostLine[]
  estimated_before?: number   // 请求前上限估算
  corrected?: boolean         // 响应后按实际修正过
  deduped?: string[]          // 24h UTC 去重而未计费的 tweet id
  reason?: 'url_surcharge'    // 成本跳变的解释键
  multiplier?: number         // 相对基准的倍数（含 URL 时 13.33）
}
```

规则（实现必须照做）：

1. 读类按**实际返回资源数**计；`max_results` 只用于 `estimated_before`。
2. 同一条帖子在同一 UTC 自然日内重复读取 → 该资源计 0，id 进 `deduped`。
3. 月度上限 3,000,000 Post reads，本地累计（`usage.json`），触顶后读工具报 `XST_MONTHLY_CAP_REACHED`（`override_monthly_cap` 可越）。
4. 含 URL 的发帖：$0.200；检测正则 `/\bhttps?:\/\/|\bwww\./i`；响应 `entities.urls` 为空则回落 $0.015 + `corrected:true`。
5. 金额展示 3 位小数；`multiplier` 保留 2 位（13.33）。

---

## 6. 事件契约（唯一存储格式）

文件：`$store_dir/events.json`（默认 `~/.dsh/x-studio/events.json`，`0600`，目录 `0700`）。

```json
{ "version": 1,
  "next_seq": 88,
  "dropped": 0,
  "events": [ { "...EventRecord": "最新在前" } ] }
```

`EventRecord`：

```ts
interface EventRecord {
  id: string               // `${base36(Date.now())}-${hex8}`
  seq: number              // 单调递增，越大越新
  kind: 'post'|'search'|'read'|'error'
  created_at: string       // ISO UTC
  ok: boolean
  status: 'ok'|'failed'|'pending'
  query?: string           // search 词 / 读的目标（'users/me'、'timeline/own'、'users/<handle>/tweets'）
  tweet_ids?: string[]
  user_ids?: string[]
  summary: string          // ≤200 字符；纯文本；不含 token；含 URL 发帖时附带 'cost:$0.200'
  cost_estimate: CostEstimate
  error?: { code: XstErrorCode; message: string; retry_after_ms?: number }
  request_id?: string
  mock?: boolean
  meta?: Record<string, JsonValue>   // 例：{ deduped:[], approval:'panel-confirmed', pricing_tier:'owned' }
}
```

约束：`MAX_EVENTS = 2000`（超出丢最旧，`dropped++`）；写入串行（promise 链）；`seq` 单调，用来做游标与排序（**不依赖 `created_at` 排序**，避免时钟回拨）。
查询：`kind` 过滤 → `q` 子串 → 按 `seq` 降序 → `before` 取 `seq < before` 的第一页 → `limit`；`next_cursor` 为下一页的 `before`（最后一页返回 `null`）。

---

## 7. UI 契约（槽位与注入）

| 槽 | 注册参数 | 组件必须消费的注入 |
| --- | --- | --- |
| `main` | `{ name:'main', key:'x-studio', locale:'xStudio', store: PanelStore, inject }` | `{ state, feed, usage, busy, error, actions:{ refresh(kind), pull(), connect(), disconnect(), openOnX(id), setFilter(k) , loadMore()} }` |
| `sidebar.panellist` | `{ name:'sidebar.panellist', id:'x-studio', order: 60, locale:'xStudio', label: () => t('panel.title') }` | 点击 → `ctx.layout.selectPanel('x-studio')` |
| `sidebar.panel.icon` | factory，props `{ id: string }` | `id === 'x-studio'` 时渲染图标 |
| `settings.section` | `{ name:'settings.section', id:'x-studio', order: 55, locale:'xStudio', label: () => t('settings.title') }` | `{ close, config, state, actions:{ saveConfig(), connect(), disconnect(), clearEvents() } }` |

locale 键（`xStudio`，中英必须齐全）：`panel.title`(面包 / X Studio)、`panel.filter.all|post|search`、`panel.refresh`、`panel.pull`、`panel.empty.disconnected`、`panel.empty.connected`、`panel.loading`、`panel.more`、`panel.noMore`、`panel.error.rateLimited`(带 `{s}`)、`panel.footer.usage`(带 `{used}/{cap}`)、`panel.footer.cost`、`panel.badge.post|search|read|error`、`panel.mock`、`panel.live`、`panel.openOnX`、`settings.title`、`settings.clientId`、`settings.callback`、`settings.mock`、`settings.connect`、`settings.disconnect`、`settings.account`、`settings.approval`、`settings.costConfirm`、`settings.costTable`、`settings.clearEvents`、`settings.singleGrantWarning`、`settings.costNote`。

成本三处明示（验收会逐条查）：工具结果文本、事件 `cost_estimate`、面板卡片与 footer。

---

## 8. Mock 契约

`mock/server.mjs` 必须实现的端点与响应（严格按 X 形状，字段名一致）：

| 方法 路径 | 说明 |
| --- | --- |
| `POST /2/oauth2/token` | `authorization_code` → `{ access_token:'mock-access', refresh_token:'mock-refresh', token_type:'bearer', expires_in:7200, scope:'tweet.read tweet.write users.read offline.access' }`；`refresh_token` 同构；`grant_type=authorization_code` 且 `code_verifier` 缺失 → 400 `{error:'invalid_request'}` |
| `GET /i/oauth2/authorize` | 302 到 `redirect_uri?code=mock-code&state=<state>` |
| `GET /2/users/me` | fixture 账号；带 `x-rate-limit-*` 头 |
| `GET /2/users/by/username/:u` | `u==='unknown'` → 404 problem body |
| `GET /2/users/:id/tweets` | 3–5 条 fixture |
| `GET /2/users/:id/timelines/reverse_chronological` | 3–5 条 fixture |
| `GET /2/tweets/search/recent` | 按 `query` 返回固定集合；`max_results` 越界 → 400 |
| `POST /2/tweets` | 返回新 id（`1900000000000000${n}`）；正文含 URL 时回 `entities.urls:[{url}]` |
| `GET /2/tweets/:id` | 单条 |
| `POST /2/media/upload` | `{ data: { id:'mock-media', media_key:'7_1' } }` |

控制：`XST_MOCK_SCENARIO` 环境变量（`ok` 默认）：`rate-limited` → 第一次 429 带 `x-rate-limit-reset = now+30s`；`balance-blocked` → 402；`server-error` → 500 两次；`slow` → 每个响应延迟 2s；`dedupe` → 两次 search 返回同一批 id（用于验证 $0 去重）。
mock 必须打 `x-request-id: mock-<n>`。

**验收断言（t4 会跑）**：`DSH_X_STUDIO_MOCK=1` 下 9 工具 × 7 Remote 全链路通过；进程内无对外 DNS/连接（用 `mock_autostart` 起子进程后检查只连 127.0.0.1）；`grep -R "access_token" lib/ | grep -v mock` 空。

---

## 9. 兼容性与降级

- 面板 API 用到的宿主能力，按此顺序降级：`ctx.layout.selectPanel` → 若无则隐藏「打开面板」按钮；`ctx.remote.settings.*` → 若无则设置卡只显示只读值并提示手动改 profile；`ctx.approval` → 若无则视为拒绝（fail-closed）。
- 所有宿主 API 都在 `inject` 里声明，缺依赖时插件的 `apply` 不执行（Cordis 语义），不抛错到启动日志之外。
- 版本门：`peerDependencies` 只声明包名、全为 optional（不钉死 DSH 版本）。Host 端 `static inject = ['tools']`，`remoteAccess` / `approval` 用 `ctx.get()` 惰性读取：缺 `tools` 就不激活（避免 0.1.x 那种 import 级断链），缺可选服务只降级功能。

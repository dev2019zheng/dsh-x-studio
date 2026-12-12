# dsh-x-studio / Mock X API 与测试夹具

离线、零依赖、完全确定可断言的 X（Twitter）API v2 替身，用于在 **不接触真实 X、不消耗额度** 的前提下验证
`dsh-x-studio` 的 Host 适配层、9 个 `xst_*` 工具、7 个 Remote 方法与面板数据流。

- 服务实现：`test/mock-x-server.mjs`（`node:http`，无第三方依赖）
- 固定数据：`fixtures/*.json`
- 契约测试：`test/mock-contract.test.mjs`（39 项断言，全绿）
- 契约来源：`docs/api-contract.md` §8、`docs/design.md` §10

> 路径说明：契约文档里写作 `mock/server.mjs`，本任务交付为 `test/mock-x-server.mjs`。
> Host 只通过 `mock_base_url`（默认 `http://127.0.0.1:56132`）访问，**不依赖文件路径**；
> 若 t3 希望包内路径与契约逐字一致，可 `ln -s ../test/mock-x-server.mjs mock/server.mjs`，本任务不改产品代码。

---

## 1. 快速开始

```bash
cd /home/node/dsh-work/x-studio

# 默认 127.0.0.1:56132，剧本 ok
node test/mock-x-server.mjs

# 指定端口 / 剧本
node test/mock-x-server.mjs --port 56132 --scenario rate-limited

# 契约测试（自起临时端口，跑完即退，不占 56132）
node --test test/mock-contract.test.mjs
```

启动后 stdout 第一行固定为机器可读的就绪标记，便于测试脚本用管道等待：

```
MOCK_X_READY http://127.0.0.1:56132
```

服务只绑定 `127.0.0.1`（不监听 `0.0.0.0`，也不会主动出站），已用 `ss -ltnp` 验证：

```
LISTEN 0 511 127.0.0.1:56132 0.0.0.0:* users:(("MainThread",pid=...,fd=21))
```

### 作为库使用（t4 的 E2E 推荐这样用）

```js
import { startMockServer } from './test/mock-x-server.mjs'

const mock = await startMockServer({ port: 0, scenario: 'ok', slowMs: 0 })
console.log(mock.url)                 // http://127.0.0.1:<临时端口>
mock.setScenario('rate-limited')      // 运行中切剧本
mock.reset()                          // 清计数、发帖序号、剧本一次性状态
await mock.close()
```

`startMockServer` 返回：`{ url, host, port, server, app, state, fixtures, reset, setScenario, snapshot, close }`。

### 环境变量

| 变量 | 默认 | 作用 |
| --- | --- | --- |
| `XST_MOCK_PORT` | `56132` | 监听端口（`0` = 临时端口） |
| `XST_MOCK_HOST` | `127.0.0.1` | 绑定地址（不建议改） |
| `XST_MOCK_SCENARIO` | `ok` | 全局剧本，见 §5 |
| `XST_MOCK_SLOW_MS` | `2000` | `slow` 剧本的延迟毫秒数 |
| `XST_MOCK_ROTATE_REFRESH` | 未设 | `=1` 时 refresh grant 轮换出 `mock-refresh-2`（用来验证「保留旧 refresh_token 兜底」） |
| `XST_MOCK_ALWAYS_ALL_FIELDS` | 未设 | `=1` 时忽略 `tweet.fields`/`user.fields`，永远返回全字段（调试用，默认关闭以保持 X 行为） |

---

## 2. 固定夹具（全部可逐字断言）

### 2.1 账号

| 字段 | 值 |
| --- | --- |
| `id` | `1234567890` |
| `username` | `mockdev` |
| `name` | `Mock Dev` |
| `profile_image_url` | `https://pbs.twimg.com/profile_images/mock/avatar_normal.png` |
| `protected` | `false` |

其他用户：`alice` / `id=1001`，`bob` / `id=1002`（`fixtures/users.json`）。

### 2.2 帖子（`fixtures/posts.json`，共 10 条）

| id 末三位 | 作者 | 文本 | `created_at`（UTC） | 备注 |
| --- | --- | --- | --- | --- |
| `101` | alice | Building a dsh plugin today. #dsh | 2026-12-11T08:00:00Z | |
| `102` | bob | dsh plugin tips: keep it stateless | 09:00 | |
| `103` | alice | Random thoughts about coffee | 10:00 | 搜索 `dsh` 不命中 |
| `104` | mockdev | Shipping my dsh timeline panel: https://example.com/x-studio | 11:00 | **含 URL**，`entities.urls` 非空 |
| `105` | bob | Repost of the dsh release notes | 12:00 | `referenced_tweets: retweeted` |
| `106` | mockdev | @alice great work on the dsh plugin | 13:00 | `referenced_tweets: replied_to` |
| `107` | mockdev | Weekend note: reading more source code | 14:00 | |
| `108` | alice | Another dsh experiment with caching | 15:00 | |
| `109` | mockdev | Cost notes: owned read is five times cheaper | 16:00 | |
| `110` | mockdev | Mock mode is a first-class citizen | 17:00 | 最新 |

id 全量形如 `19000000000000001NN`（`1900000000000000` + 3 位序号）。

- `GET /2/users/1234567890/tweets` → mockdev 的 5 条：`110, 109, 107, 106, 104`（倒序）
- 加 `exclude=retweets,replies` → 4 条（`106` 被排除）
- `GET /2/users/1234567890/timelines/reverse_chronological` → `fixtures/timeline.json` 固定顺序：
  `110, 108, 107, 106, 105`

### 2.3 搜索固定用例（`fixtures/search-cases.json`，query 整串小写精确匹配）

| query | 行为 | 结果 |
| --- | --- | --- |
| `dsh` | 普通分词（对 text + keywords 做 AND 子串匹配） | 6 条：`108,106,105,104,102,101`（recency） |
| `dsh plugin` | 多词交集 | 3 条：`106,102,101` |
| `has:links` | 只回含 URL 的帖子 | 1 条：`104` |
| `from:alice` | 指定作者 | alice 的 `108,103,101` |
| `from:bob` | 指定作者 | bob 的 `105,102` |
| `mock-all` | 忽略过滤，回全部 10 条 | 10 条 |
| `mock-empty` | 空结果 | `{"meta":{"result_count":0}}`，**无 `data` 键**（X 真实行为） |
| `mock-many` | 生成 25 条合成帖（id `…201`–`…225`） | 用于分页断言 |
| `mock-error` | 强制 400 | 用于 Host 错误映射 |

非固定用例按「空格分词、忽略带 `:` 的算子、每个词都要出现在 text/封装的 keywords 里」匹配；
无命中时返回 `result_count: 0`。

### 2.4 分页

游标是**可读、可断言**的偏移量，不是不透明串：

| 端点 | 前缀 | 示例 |
| --- | --- | --- |
| `search/recent` | `st-` | 第 2 页 `next_token=st-10` |
| `users/:id/tweets` | `ut-` | `ut-5` |
| `timelines/reverse_chronological` | `tl-` | `tl-5` |

非法游标（前缀不符/非数字/越界）→ 400 `Invalid Request`，`errors[0].parameters.next_token`。

---

## 3. 端点矩阵

所有响应都带 `x-request-id: mock-<n>`（`n` 全局单调，跨剧本不减；`/__mock/reset` 不重置它，便于串联日志）。
所有数据端点带 `x-rate-limit-limit|remaining|reset`，并且 **401 在限流/剧本之前判定**（与 X 一致）。

| 方法 路径 | 鉴权 | limit/15min | 成功响应 | 可断言失败 |
| --- | --- | --- | --- | --- |
| `POST /2/oauth2/token` | 无 | — | `authorization_code` → `{token_type:"bearer",expires_in:7200,access_token:"mock-access",refresh_token:"mock-refresh",scope:"tweet.read tweet.write users.read offline.access"}` | 缺 `code_verifier` → 400 `invalid_request`；错 code → 400 `invalid_grant`；body 里带 `client_secret` → 400 `invalid_client`（**client_secret_post 不被支持**）；`refresh_token=revoked` → 400 `invalid_grant` |
| `GET /i/oauth2/authorize` | 无 | — | 302 → `redirect_uri?code=mock-code&state=<state>` | `deny=1` → 302 `error=access_denied`；`redirect_uri` 非 `127.0.0.1` → 400；`code_challenge_method≠S256` → 400；缺 `state`/`code_challenge` → 400 |
| `GET /2/users/me` | Bearer | 75 | `{data:{id,name,username,…}}`（扩展字段需 `user.fields`） | 无/错 Bearer → 401 + `www-authenticate` |
| `GET /2/users/by/username/:u` | Bearer | 300 | `{data:{…}}`；`unknown` → 404 | 404 `Not Found Error` |
| `GET /2/users/:id/tweets` | Bearer | 900 | `{data:[…],meta:{result_count,newest_id,oldest_id,next_token?},includes?}` | `max_results∉[5,100]` → 400；未知 id → 404 |
| `GET /2/users/:id/timelines/reverse_chronological` | Bearer | 900 | 同上（id 允许 `me` 或 `1234567890`） | 其他 id → 404（owned 端点只读自己） |
| `GET /2/tweets/search/recent` | Bearer | 300 | 同上 | `query` 缺失/超 512 → 400；`max_results∉[10,100]` → 400；`sort_order` 非 recency/relevancy → 400 |
| `POST /2/tweets` | Bearer | 100 | 201 `{data:{id,text,edit_history_tweet_ids:[id],entities?,referenced_tweets?}}` | 空 text → 400；body 非 JSON 对象 → 400 |
| `GET /2/tweets/:id` | Bearer | 300 | `{data:{…}}`；`expansions=author_id` → `includes.users` | 未知 id → 404 |
| `POST /2/media/upload` | Bearer | 415 | `{data:{id:"mock-media",media_key:"7_1"}}`（契约 §8 原样） | — |

字段行为与 X 对齐：默认只回 `id/text/edit_history_tweet_ids`（tweet）与 `id/name/username`（user），
其余字段要通过 `tweet.fields=` / `user.fields=` 请求才出现；`expansions=author_id` 才带 `includes.users`。
**唯一例外**：正文含 URL 时**无条件**返回 `data.entities.urls`——契约要求 Host 用它判定「URL 附加费是否成立」。

### 新建帖子的确定性

- id：`1900000000000000` + 3 位零填充序号，从 `…0001` 起；
- `created_at`：`2026-12-12T06:30:00.000Z` 起每条 +1s；
- 序号是**进程内计数器**，`POST /__mock/reset` 归零；因此「新进程第一条 = `…0001`」是稳定断言。

---

## 4. 管理端点（非 X 形状，仅测试用）

| 方法 路径 | 作用 |
| --- | --- |
| `GET /__health` | 存活、剧本、计数（`requests`/`data_requests`/`created_posts`/`server_errors_left`/`rate_limited_fired`）、fixtures 版本 |
| `GET /__mock/state` | 同 `__health` |
| `POST /__mock/reset` | 清计数、发帖序号、一次性剧本状态；body 可带 `{ "scenario": "ok" }` 同时切剧本 |
| `POST /__mock/scenario` | `{ "scenario": "..." }`，返回 `{ok:true,scenario}` 或 400 + `allowed` |

`/__health` 与 `/__mock/*` 不受 `slow` 剧本延迟影响，避免测试启动被 2s 拖慢。

---

## 5. 剧本（故障注入）

设置方式优先级：**单请求头 `x-mock-scenario` > 单请求 `?scenario=` > 全局 `XST_MOCK_SCENARIO`**。
单请求覆盖不会改变全局状态，适合并行用例。

| 剧本 | 行为 |
| --- | --- |
| `ok`（默认） | 全部正常 |
| `rate-limited` | **第一个数据请求**返回 429，`x-rate-limit-reset = now+30`、`retry-after: 30`；之后正常 |
| `rate-limited-always` | 每个数据请求都 429（验证退避上限/禁用按钮；契约未要求，属扩展） |
| `balance-blocked` | 所有数据端点 402 `Account Access Blocked`；token 端点仍 200（保证能先连上再看到黄条） |
| `server-error` | 前 **2 个**数据请求 500，第 3 个起正常 |
| `slow` | 除管理端点外每个响应延迟 `XST_MOCK_SLOW_MS`（默认 2000ms），含 token/authorize |
| `dedupe` | search 不论文本查询都返回同一批 10 条 id，用于验证 Host 的 24h UTC 去重计价 |
| `unauthorized` | 所有数据端点 401（扩展，用于纯错误态 UI） |

额外的请求级故障注入（扩展）：

```bash
# 单个请求强制 500，不改全局
curl -s http://127.0.0.1:56132/2/users/me \
  -H 'authorization: Bearer mock-access' -H 'x-mock-force-status: 500'

# 单个请求走 402
curl -s http://127.0.0.1:56132/2/users/me \
  -H 'authorization: Bearer mock-access' -H 'x-mock-scenario: balance-blocked'
```

`x-mock-force-status` 支持 `400/401/402/403/404/429/500/503`，429 同样带 reset 与 `retry-after`。

---

## 6. curl 断言样例（已实跑，输出可直接对照）

```bash
B=http://127.0.0.1:56132
```

### 6.1 token 交换

```bash
curl -s -X POST "$B/2/oauth2/token" \
  -H 'content-type: application/x-www-form-urlencoded' \
  --data 'grant_type=authorization_code&code=mock-code&code_verifier=demo&client_id=mock-client&redirect_uri=http%3A%2F%2F127.0.0.1%3A56131%2Fcallback'
```

实际输出：

```json
{"token_type":"bearer","expires_in":7200,"access_token":"mock-access","scope":"tweet.read tweet.write users.read offline.access","refresh_token":"mock-refresh"}
```

### 6.2 账号（含扩展字段）

```bash
curl -s "$B/2/users/me?user.fields=profile_image_url,protected" -H 'authorization: Bearer mock-access'
```

```json
{"data":{"id":"1234567890","name":"Mock Dev","username":"mockdev","profile_image_url":"https://pbs.twimg.com/profile_images/mock/avatar_normal.png","protected":false}}
```

### 6.3 搜索（决定性 id 顺序）

```bash
curl -s "$B/2/tweets/search/recent?query=dsh&max_results=10&tweet.fields=created_at&expansions=author_id&user.fields=username" \
  -H 'authorization: Bearer mock-access' \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const b=JSON.parse(s);console.log(b.meta.result_count, b.data.map(t=>t.id.slice(-3)).join(","), b.includes.users.map(u=>u.username).sort().join(","))})'
```

期望：`6 108,106,105,104,102,101 alice,bob,mockdev`

### 6.4 含 URL 发帖（成本闸门判定依据）

```bash
curl -s -X POST "$B/2/tweets" \
  -H 'authorization: Bearer mock-access' -H 'content-type: application/json' \
  --data '{"text":"ship it https://example.com/x-studio"}'
```

```json
{"data":{"id":"1900000000000000002","text":"ship it https://example.com/x-studio","edit_history_tweet_ids":["1900000000000000002"],"entities":{"urls":[{"start":8,"end":36,"url":"https://example.com/x-studio","expanded_url":"https://example.com/x-studio","display_url":"example.com/x-studio"}]}}}
```

> id 末位取决于进程内已发帖计数；新进程第一条恒为 `…0001`，或在断言前 `POST /__mock/reset`。

### 6.5 401（无 Bearer）

```bash
curl -s -i "$B/2/users/me" | sed -n '1,10p'
```

```
HTTP/1.1 401 Unauthorized
x-request-id: mock-5
www-authenticate: Bearer realm="mock-x", error="invalid_token"
content-type: application/json; charset=utf-8
...
```

body：`{"title":"Unauthorized","type":"https://api.x.com/2/problems/unauthorized","detail":"Unauthorized"}`

### 6.6 429（`rate-limited` 剧本第一次请求）

```bash
XST_MOCK_SCENARIO=rate-limited node test/mock-x-server.mjs --port 56133 --quiet &
curl -s -i http://127.0.0.1:56133/2/users/me -H 'authorization: Bearer mock-access' | sed -n '1,12p'
```

```
HTTP/1.1 429 Too Many Requests
x-request-id: mock-1
x-mock-scenario: rate-limited
x-rate-limit-limit: 75
x-rate-limit-remaining: 74
x-rate-limit-reset: 1797057804
retry-after: 30
```

同端口第二次请求 → `200`（一次性剧本）。

### 6.7 402（余额阻断）

```bash
curl -s -i "$B/2/users/me" -H 'authorization: Bearer mock-access' -H 'x-mock-scenario: balance-blocked' | sed -n '1,8p'
```

```
HTTP/1.1 402 Payment Required
x-mock-scenario: balance-blocked
```

body：`{"title":"Account Access Blocked","type":"https://api.x.com/2/problems/account-access-blocked","detail":"Your account balance is exhausted; all API requests are blocked until the balance is cleared."}`

### 6.8 分页

```bash
curl -s "$B/2/tweets/search/recent?query=mock-many&max_results=10" -H 'authorization: Bearer mock-access' \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const b=JSON.parse(s);console.log(b.data.length, b.meta.next_token)})'
# → 10 st-10

curl -s "$B/2/tweets/search/recent?query=mock-many&max_results=10&next_token=st-10" -H 'authorization: Bearer mock-access' \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const b=JSON.parse(s);console.log(b.data.length, b.meta.next_token)})'
# → 10 st-20
```

---

## 7. 自动化断言（首选）

```bash
node --test test/mock-contract.test.mjs
# 或
node test/mock-contract.test.mjs
```

当前：**39 tests / 39 pass / 0 fail**（约 1.9s，全部走 `127.0.0.1` 临时端口）。

覆盖清单：

1. health 与 fixtures 版本/计数、`x-request-id` 格式与单调递增；
2. token：缺 verifier、成功、错 code、`client_secret_post` 拒绝、refresh 成功/`revoked`；
3. authorize：302 正常、`deny=1`、`localhost` 拒绝（S256 与 state 校验）；
4. users/me：401、固定账号、X 形状限流头、`user.fields` 才返回扩展字段；
5. users/by/username：`unknown` 404、`alice` 固定用户；
6. users/:id/tweets：5 条与倒序、`exclude` 生效、`max_results` 越界 400；
7. timeline：5 条固定 id 顺序；
8. search：`dsh` 6 条固定顺序、多词交集、`mock-empty` 无 `data` 键、`has:links`、参数越界、`mock-many` 三页 10/10/5 无重叠、`expansions` 用户；
9. 发帖：固定 id、纯文本无 entities、URL 有 entities、空文本 400、匿名 401、GET 单条、未知 id 404；
10. 剧本：429（reset≈now+30、retry-after）、500×2、402（token 不受影响）、unauthorized、dedupe 两次同批、请求级覆盖、未知端点 `x-mock-unsupported`、405 + `allow`、slow 延迟、reset 归零。

---

## 8. 与 Host 适配层（t3）的接入约定

| Host 侧 | 值 |
| --- | --- |
| 触发 | `DSH_X_STUDIO_MOCK=1`（或 `Config.mock=true`） |
| `base_url` | 运行时强制为 `mock_base_url`，默认 `http://127.0.0.1:56132`（不回写 Config） |
| token 端点 | `${mock_base_url}/2/oauth2/token` |
| authorize 端点 | mock 时 `${mock_base_url}/i/oauth2/authorize` |
| 回调 | `http://127.0.0.1:56131/callback`（**不能用 localhost**，mock 会 400） |
| 自动拉起 | 测试里 `mock_autostart=true`；生产默认 false，由测试/开发手动起 |
| `state()` | 必须回 `mock: true`（面板显示 MOCK chip） |

最小手工链路：

```bash
node test/mock-x-server.mjs --port 56132 &
# 插件内：xst_connect 拿 authorize_url → 浏览器打开（mock 302 回 56131）→ token 交换
# 或直接注入：把这行 curl 的响应当作 token 端结果
curl -s -X POST http://127.0.0.1:56132/2/oauth2/token \
  -H 'content-type: application/x-www-form-urlencoded' \
  --data 'grant_type=authorization_code&code=mock-code&code_verifier=v&client_id=mock-client'
```

---

## 9. 与契约的差异（只增不改）

1. **路径**：`test/mock-x-server.mjs` 对应契约里的 `mock/server.mjs`（见文首说明）。
2. **新增剧本** `rate-limited-always`、`unauthorized`；新增请求级 `x-mock-scenario` / `x-mock-force-status` / `?scenario=`；新增 `/__health`、`/__mock/state|reset|scenario`。均为扩展，默认路径与契约一致，不影响验收断言。
3. **字段过滤默认开启**（X 行为）：Host 必须显式请求 `tweet.fields`/`user.fields`，否则拿不到 `created_at` 等。若调试时想全字段返回，用 `XST_MOCK_ALWAYS_ALL_FIELDS=1`。
4. **entities 无条件返回**：契约 §8 要求「正文含 URL 时回 `entities.urls`」，因此即使未请求 `tweet.fields=entities` 也返回。
5. **`mock-empty` 无 `data` 键**：与真实 X 一致；Host 取 `tweets` 时需 `data ?? []`。
6. **401 先于限流/剧本**：与 X 的鉴权顺序一致，保证未连接态可被单测。
7. **`retry-after` 头**：429 除 `x-rate-limit-reset` 外额外给 `retry-after: 30`（X 也常见），便于 Host 兜底。

---

## 10. 已知限制（有意不做）

- **视频分片上传**（`/2/media/upload/initialize|append|finalize`）未实现 → 命中未知路径，返回 404 + `x-mock-unsupported: 1`，Host 应映射为 `XST_MOCK_UNSUPPORTED`。图片单请求 `/2/media/upload` 已覆盖。
- **无用量/账单端点**（`/2/usage/tweets` 等）：成本与月度上限由 Host 本地估算（契约 §5），mock 不参与。
- **无 24h 去重服务端逻辑**：去重是 Host 侧记账（契约 §5 规则 2），mock 只用 `dedupe` 剧本提供同一批 id 供其判定。
- **状态在内存**：进程重启即复位；`/__mock/reset` 只复位计数与一次性剧本状态，不改 fixtures。
- **不支持 HTTPS / 多实例共享**：单进程、单测试用；`startMockServer({port:0})` 可并行起多实例。
- **`created_at` 用固定基准**而非真实时钟：保证快照断言稳定；需要「现在」的场景（如 429 reset）用真实时钟。

---

## 11. 文件清单

```
fixtures/
├── account.json        固定账号 mockdev
├── users.json          alice / bob
├── posts.json          10 条固定帖子（含回复/转推/URL 帖）
├── timeline.json       reverse_chronological 的 5 条固定顺序
├── search-cases.json   固定搜索用例（mock-empty/many/…、has:links、from:alice）
└── problems.json       X 形状 problem body（401/402/404/429/500/…）
test/
├── mock-x-server.mjs   服务实现（CLI + 可 import）
├── mock-contract.test.mjs  39 项断言
└── README.md           本文件
```

# dsh-x-studio 调研报告

> 目标：为 DSH 构建 X（Twitter）连接插件 `dsh-x-studio`（含聚合时间线「面板」）。本报告只做只读调研与事实核实，不含实现代码。
> 采集时间：2026-12-12；采集方式：本地源码/安装件直读 + 官方文档抓取；每条结论标注证据来源（文件路径:行号 或 URL）。

## 0. 基线环境（先固定事实，后文所有"兼容/不兼容"判断以此为准）

| 项 | 值 | 证据 |
| :- | :- | :- |
| DSH 版本 | `@deepseek-ai/dsh` **0.2.2-rc.5** | `/opt/dsh/package.json` |
| DSH checkout | `/opt/dsh/` | 运行上下文 |
| DSH_HOME / profile | `/home/node/.dsh`，`DSH_PROFILE=web` | 运行上下文 |
| 工作目录 | `/home/node/dsh-work` | `pwd` |
| web profile 树 | `/home/node/.dsh/profiles/web/cordis.yml` 为空数组 `[]`，实际树由 `cordis.patch.yml` 组合 | 直读两个文件 |
| `@deepseek-ai` 包数 | 93 个已安装包 | `ls /opt/dsh/node_modules/@deepseek-ai` |

web profile 关键配置（节选自 `/home/node/.dsh/profiles/web/cordis.patch.yml`）：`permission.defaultPreset: danger-full-access`、默认模型 `opencode-go/deepseek-v4.1-flash`、`dsh-browser-cdp`（`cdpMode: local`、`localHeadless: true`、`chromePath: /usr/local/bin/dsh-chromium`）、`dsh-memory`（`scopedMemory: true`、`injectTokens: 2000`、`maxBytes: 12000`）、`llm-deepseek`/`llm-deepseek-account` 已 `disabled: true`、`michengai-pua` `alwaysOn: true`。

**已装第三方 bundle**：`dshmarket`、`dsh-context`、`dsh-better-sidebar`、`billion-context`、`dsh-browser-cdp`、`dsh-remote`、`dsh-web-mobile`、`@haitang/dsh-memory`、`@michengai/dsh-pua`、`@nanmicoder/dsh-agent-teams`、`dsh-usage-meter`、`dsh-mobile-composer`。

**关键否定事实**：
1. `dsh-x-connect` **未安装**（`/opt/dsh/node_modules` 与 profile 的 node_modules 均无 x-connect / twitter 相关包）。
2. `dsh-web-tools` **未安装**，且安装树中不存在同名包 —— 任务书里"其他 DSH 插件（dsh-web-tools 等）"这一参照物在本机无法核实；下文改用**本机真实存在**的第三方插件做同构对比（`dsh-better-sidebar`、`@haitang/dsh-memory`、`dsh-usage-meter`、`dsh-mobile-composer`）。

---

## 1. dsh-x-connect（zmh2000829/dsh-x-connect）源码级核实

来源：`git clone --depth 1 https://github.com/zmh2000829/dsh-x-connect.git` → `/tmp/dsh-x-connect`（最新 commit `397aec4 docs: add cost-conscious X usage examples`）。全部结论基于克隆到的源码，非记忆。

### 1.1 身份、许可证、构建

| 项 | 值 |
| :- | :- |
| name / version | `dsh-x-connect` / `0.1.0` |
| license | **MIT** |
| author | zmh2000829 |
| type / main / exports | `module`；`lib/index.js`；`"."`、`"./client"`、`"./cordis.patch.yml"` |
| bundle 声明 | `dsh.bundle.patch = ./cordis.patch.yml` |
| client 声明 | `dsh.client.inject = ["@deepseek-ai/dsh-client-locale", "@deepseek-ai/dsh-client-ui-settings-plugins"]`，`dsh.client.platform = "web"` |
| engines | node `^22.19 || >=24` |
| **peerDependencies** | 全部钉 `@deepseek-ai/dsh-*@0.1.1-rc.2`（client-locale / **client-runtime** / client-ui-settings-plugins / client-ui-slots / host-webserver / settings / tools / user-approval）+ `@deepseek-ai/cordis ^4.0.1` + `react ^18.2.0` + `@deepseek-ai/schemastery ^3.18.1` |
| 运行时依赖 | **零**（HTTP 用内置 `fetch`） |
| cordis.patch.yml | 仅一项：`- insert: [{ id: x-connect, name: dsh-x-connect }]` |

源码树：`src/index.ts`、`src/config.ts`、`src/settings-route.ts`、`src/types.ts`、`src/auth/{auth-manager,callback,oauth,store}.ts`、`src/client/{api.ts,index.tsx,locales.ts}`、`src/tools/{connect,deps,log,post,read}.ts`、`src/util/{action-log,cost}.ts`；`tests/{action-log,api,cost,oauth,smoke}.test.ts`。

### 1.2 工具清单（9 个，`defineTool` 注册）

`src/index.ts` 中逐个 `ctx.effect(() => ctx.tools.register(tool), 'x-connect: ' + tool.name)`。

| 工具名 | 参数要点 | 行为 |
| :- | :- | :- |
| `x_status` | 无 | 返回 bound/account/tokenExpiresAtMs/grantedScopes/requestedScopes/postScopeIncluded/clientIdMasked/redirectUri/callbackListening/lastAuthEvent/stats/meteredPricing |
| `x_connect` | `manualCallbackUrl?` | 起 PKCE 登录；支持粘贴回调 URL 完成 |
| `x_disconnect` | 无 | 先 `deps.approve`，再清凭据 |
| `x_me` | 无 | `GET /2/users/me`，记 read 日志（$0.01） |
| `x_user_tweets` | `username?`/`userId?`/`maxResults 1–100`(默认20)/`exclude: retweets\|replies\|both\|none`/`sinceId`/`startTime`/`endTime`；`timeoutMs 90000` | 用户时间线 |
| `x_tweet` | `id`（URL 正则 `/\/status\/(\d+)/` 提取） | 单帖；404 → `null` |
| `x_search` | `query`(必填)/`maxResults 10–100`(默认10)/`startTime`/`endTime` | `GET /2/tweets/search/recent`；描述里明确"需按量付费套餐，否则 403" |
| `x_post` | `text ≤280`/`replyToTweetId?`；`postConfirm` 时 `deps.approve`；`timeoutMs 60000` | 发帖；先校验 granted scope 含 `tweet.write` |
| `x_activity_log` | `limit 1–100`(默认20)/`clear:boolean` | 本地 JSONL 动作日志；`clear` 需 approve |

### 1.3 OAuth 流程（`src/auth/oauth.ts` + `auth-manager.ts` + `callback.ts`）

- 授权端点 `https://x.com/i/oauth2/authorize`，令牌端点 `https://api.x.com/2/oauth2/token`，API base `https://api.x.com/2`，默认回调 `http://127.0.0.1:56130/callback`（`src/config.ts`）。
- **PKCE S256**：`newCodeVerifier = base64url(randomBytes(32))`，`newState = base64url(randomBytes(16))`。
- 换码：`POST` form `{grant_type=authorization_code, code, redirect_uri, client_id, code_verifier}`；刷新：`{grant_type=refresh_token, refresh_token, client_id}`。
- **Public client**（无 client_secret）——与 X 官方 MCP 文档一致（`none` 即 PKCE-only）。
- 回调：`listenForCallback(redirectUri, expectedState, timeoutMs)` 用 `node:http` 仅在授权期间监听，校验 `state`，命中后返回 200 HTML「授权完成」并 `server.close()`；超时 `error='timeout'`；`callbackTimeoutSec` 默认 600（30–3600）。
- 刷新：`ensureTokens` 在距过期 `<60s` 时**单飞(single-flight)** refresh；`mergeTokens` 保留旧 `refreshToken`（X 每次刷新会轮换）；`reconfigure(config)` 在 clientId/redirectUri/scopes 变化时关闭在飞监听；`dispose()` 清资源。
- scope：默认 `['tweet.read','users.read','offline.access','tweet.write']`，`POST_SCOPE='tweet.write'`；`validateConfig` 强制 redirect 为 **http + 回环主机 + 显式端口**，且必含 read/users/offline 三个基础 scope。

### 1.4 凭据存储

- 目录 `~/.dsh/x-connect`（`DEFAULT_TOKEN_DIR`），文件 `credentials.json` + `pending-oauth.json` + `action-log.jsonl`。
- `auth/store.ts`：**单 JSON 文件**，`writeFile` **mode 0o600**，tmp+rename **原子写**，内存 memoize；字段 `accessToken/refreshToken/expiresAtMs/userId/username/name/scope` 全必填，否则抛「X 凭证文件格式无效」。
- 设置面 `POST /x-connect/settings` 的 snapshot **绝不含令牌**（`src/settings-route.ts`）。

### 1.5 是否暴露可复用 service —— **否**

grep 全仓：无 `ctx.provide(`、无 `extends Service`、无对 `Context` 接口的 `declare module` 合并（唯一的 `declare module` 是 client 侧 `LocaleNamespaceMap`）。
因此 dsh-x-studio 无法在运行时复用它的鉴权/客户端，只能：**fork 源码** 或 **vendor 一份 `XApiClient`**。
对比：`dsh-better-sidebar@0.33.0` README 明说"exposes a service other plugins use to register sidebar tabs and file viewers"，是"暴露 service"的正面样例 —— 这说明 DSH 生态里这件事是被鼓励的，dsh-x-connect 只是没做。

### 1.6 ⚠️ 与本机 DSH 0.2.2-rc.5 的兼容性：**import 级断链（不可直接安装使用）**

这是本次调研最重要的发现，实测而非推断：

| 检查 | 命令 | 结果 |
| :- | :- | :- |
| `@deepseek-ai/dsh-settings` 导出集合 | `node -e "import('@deepseek-ai/dsh-settings').then(m=>console.log(Object.keys(m)))"`（cwd `/opt/dsh`） | `SettingsConflictError, SettingsForms, default, redactSecrets`（4 个） |
| `installSettingsSection` | `'installSettingsSection' in m` | **false** |
| `settingsNamespace` | `'settingsNamespace' in m` | **false** |
| 全树 grep | `grep -rln installSettingsSection /opt/dsh/node_modules/@deepseek-ai` | 无结果；`dsh-settings/lib/index.js:666` 的 export 语句只有上述 4 项 |
| `@deepseek-ai/dsh-client-runtime` | `import('@deepseek-ai/dsh-client-runtime')` | **ERR_MODULE_NOT_FOUND**（包不存在；DSH 已改为 `dsh-client-modules`） |

而 `src/index.ts` 第 1 行级别就 `import { installSettingsSection, settingsNamespace } from '@deepseek-ai/dsh-settings'` —— 在 0.2.2-rc.5 上**主机侧加载即失败**。

第二处断链（客户端）：`src/client/index.tsx` 用 `ctx.slots.inject('settings.plugin.item', …)` 挂设置卡片。但：

- `dsh-client-ui-settings/src/client/contract/slots.ts` 声明的设置槽是 `settings.section`、`settings.section.icon`、`settings.plugins.tab`、`settings.general.item` 等，**没有 `settings.plugin.item`**；
- 官方槽位目录 `dsh-cordis-client-runner/src/client/slot-catalog.ts`（116 个槽）里**也没有** `settings.plugin.item`；
- 全 `@deepseek-ai` 树中该字符串**仅出现在一句注释**（`dsh-client-ui-settings-models/src/client/slot-contract.ts:11`）与第三方插件（`@haitang/dsh-memory`、`@michengai/dsh-pua`）的引用中。

结论：`0.1.0` 是面向 `0.1.1-rc.2` 的旧契约写成的；作为**参考实现**价值很高（OAuth/PKCE/回调/单飞刷新/0600 存储/审批门/成本估算都写得干净），但**不能作为依赖，也不能直接安装**。

### 1.7 其成本常量已过期（事实核对）

- `src/util/cost.ts`：`READ_COST_PER_TWEET_USD=0.005`、`POST_COST_PLAIN_USD=0.015`、`POST_COST_WITH_URL_USD=0.2`、**`MONTHLY_READ_CAP=2_000_000`**。
- 官方当前口径：pay-per-use 上限是 **3,000,000 Post reads / 每月计费周期**（见 §3.3）。`2e6` 偏低，需更新。

---

## 2. 其他实现与 MCP 的能力差异

### 2.1 本机可核实的 DSH 插件（同构参照）

| 插件 | 与本项目相关的可借鉴点 | 证据 |
| :- | :- | :- |
| `dsh-better-sidebar@0.33.0` | 暴露 service 供他人注册侧栏 tab / 文件查看器；`engines.dsh: ">=0.2.2-rc.3 <0.3.0"`、`dsh.manifestVersion: 1` | 该包 `package.json` + README |
| `@haitang/dsh-memory` | 在 `settings.plugin.item` 槽挂设置卡片（与 dsh-x-connect 同款写法） | `@haitang/dsh-memory/lib/types/client.d.ts:5` 注释 |
| `dsh-client-ui-schedule`（官方内置） | **注册 `main` 面板 + 侧栏图标的完整范式**；客户端远程调用写法 `await ctx.remote.schedule.create(request)` | `.../dsh-client-ui-schedule/src/client/index.ts:218,241` |
| `dsh-usage-meter`、`dsh-mobile-composer` | 本机 `link:` 安装的自研插件，改造/热更新路径最短 | profile `package.json` 与 workspace |

### 2.2 通用 MCP 实现对比

| 方案 | 形态 | 工具面 | 认证 | 成本模型 | 与需求匹配度 |
| :- | :- | :- | :- | :- | :- |
| **X 官方 MCP** `https://api.x.com/mcp` | 托管 **Streamable HTTP**（协议 `2025-06-18`，`serverInfo: xmcp`） | Posts 取/赞/转/引；Search（含**全档**搜索、用户搜索、新闻搜索）；Users（me / by id / by handle、时间线、mentions）；Bookmarks 读写 + 文件夹；News & Trends（WOEID）；**Articles 起草与发布** | OAuth 2.0 PKCE（RFC 9728 + 8414 发现）；**无动态客户端注册**，必须自带 X app 的 Client ID；或 App-only Bearer（只读） | 走你的 X API 额度，按 §3.3 计费 | 读能力最强（唯一有全档搜索）；**能力表未列出"创建普通 Post"**，只列 Articles 发布 → 发帖需求存疑，需实测 |
| `x-mcp-server`（PyPI 1.4.0） | Python，stdio | **27 个工具**：tweets/search/users/DM/bookmarks/lists/threads，全部列表操作支持游标分页 | X API v2 凭据 | 同上（第三方包，规避开销由你自己担） | 覆盖面广；需 Python 运行时 |
| `twscrape-twitter-mcp`（PyPI 0.1.5） | Python，stdio + Streamable HTTP | 只读为主：`read_tweet`/`read_thread`/`read_replies`/`read_quotes`/`user_timeline`/`search`，返回面向 agent 的 markdown（含图片/视频/GIF URL 与外链） | **复用你自己登录的浏览器会话**（twscrape），**无官方 API、无开发者账号** | **$0 API 费用** | 拿时间线最省钱；但**非官方私有端点**，账号风险 + 不可用于合规发帖 |
| `twitter-mcp`（`@muhammadsiddiq/twitter-mcp` 0.3.10 等分支） | Node，stdio | 发帖、传图、搜索、回复、看主页、拉会话、提 mention、串推、引用推、抽媒体、点赞（约 10 工具） | **OAuth 1.0a** | 同上 | 工具面最贴近"发帖+图片"；OAuth1.0a 与我们的 OAuth2 路线不同 |

**对 dsh-x-studio 的直接含义**：
- DSH 已有 `dsh-mcp-client` / `dsh-mcp-manager`（`/opt/dsh/node_modules/@deepseek-ai/` 下存在），故"接官方 MCP"是**零自研**路径，但它给的是**松散工具集 + 无面板**，且**发帖能力存疑**，与我们"发帖/搜索 + 聚合面板"的产品形态不匹配。
- twscrape 路线能省掉全部 API 费用，但**凭据是账号会话**、**违反 X 对自动化访问的定位**、且**只读**——只能作为"时间线抓取"的可选降级，不能作为主链路。

---

## 3. X API v2：端点、限额、价格、scope

### 3.1 我们要用到的端点与限流（官方表，单位：Per App / Per User）

来源：`https://docs.x.com/x-api/fundamentals/rate-limits.md`

| 用途 | 端点 | Per App | Per User | 备注 |
| :- | :- | :- | :- | :- |
| 发帖 | `POST /2/tweets` | 10,000/24h | **100/15min** | |
| 删帖 | `DELETE /2/tweets/:id` | — | **50/15min** | |
| 最近搜索 | `GET /2/tweets/search/recent` | 450/15min | **300/15min** | 默认 10、最大 100 条；query ≤ **512** 字符 |
| 全档搜索 | `GET /2/tweets/search/all` | 1/sec, 300/15min | 1/sec | 最大 500 条；query ≤ 1024 |
| 用户时间线 | `GET /2/users/:id/tweets` | 10,000/15min | **900/15min** | |
| 我的信息 | `GET /2/users/me` | — | **75/15min** | |
| 按 handle 查用户 | `GET /2/users/by/username/:username` | 300/15min | 900/15min | |
| 单帖 | `GET /2/tweets/:id` | 450/15min | 900/15min | |
| 简单上传（图/小文件） | `POST /2/media/upload` | 50,000/24h | 500/15min | |
| 分片上传 | `POST /2/media/upload/initialize`、`/2/media/upload/:id/append`、`/2/media/upload/:id/finalize` | 各 180,000/24h | 各 1,875/15min | |

**媒体规则**（`https://docs.x.com/x-api/media/introduction`）：
- 简单 `POST /2/media/upload` 只适合图片与小文件；**视频必须分片**。
- 分片：`append` 单段 ≤ **8 MB**（JSON body 里 base64 后建议 ≤4 MB），`segment_index` 0–9999，`initialize` 的 `total_bytes` 上限 16 GB。
- 视频上限：默认（无 Premium）**512 MB / 20 分钟**；X Premium **16 GB / 6 小时**；`dm_video` 默认 140 秒。最小 0.5 秒。
- 视频 `finalize` 后返回 `processing_info`，必须轮询状态到 `succeeded` 才能挂到 Post 上。

### 3.2 OAuth 2.0 PKCE 与 scope

来源：`https://docs.x.com/fundamentals/authentication/oauth-2-0/authorization-code.md`、`https://docs.x.com/tools/mcp.md`

- 授权：`https://x.com/i/oauth2/authorize`；令牌：`https://api.x.com/2/oauth2/token`。
- `code_challenge_methods_supported: ["S256"]`；`grant_types_supported: ["authorization_code","refresh_token"]`；`token_endpoint_auth_methods_supported: ["none","client_secret_basic"]` —— **不支持 `client_secret_post`**。
- 客户端类型：Native App（public，纯 PKCE）或 Confidential（`client_secret_basic`）。
- 回调：本机回环（Grok CLI 用 `http://127.0.0.1:8080/callback`，注意**必须 127.0.0.1 而非 localhost**）。
- **同一 `(app, user)` 只保留一个活跃授权**：第二个客户端用同一 app 登录会吊销第一个的 token。→ 多端共存要给不同端各建一个 app。
- scope 全表（节选，均来自官方 scope 表）：`tweet.read`、`tweet.write`、`tweet.moderate.write`、`users.read`、`users.email`、`follows.read/write`、`offline.access`、`space.read`、`mute.read/write`、`like.read/write`、`list.read/write`、`block.read/write`、`bookmark.read/write`、`dm.read/write`。
- 本项目最小集：`tweet.read` + `tweet.write` + `users.read` + `offline.access`；发图再加 media 上传（媒体上传本身在 `tweet.write` 下，无需额外 scope）。

### 3.3 价格与免费额度（现状：**没有免费层，纯 pay-per-use 信用点**）

来源：`https://docs.x.com/x-api/getting-started/pricing.md`

**读（按返回资源计费）**

| 资源 | 单价 |
| :- | :- |
| Posts: Read | **$0.005 / resource** |
| User: Read | **$0.010 / resource** |
| DM Event / Following-Followers Read | $0.010 |
| List / Space / Community / Note / Profile Update Read | $0.005 |
| Like / Mute / Block Read | $0.001 |

**写（按请求计费）**

| 动作 | 单价 |
| :- | :- |
| Post: Create | **$0.015 / request** |
| **Post: Create (含 URL)** | **$0.200 / request** |
| Post: Create (summoned) | $0.010 |
| **Interaction: Delete**（删帖/取消点赞等） | **$0.010** |
| Content: Manage | $0.005 |
| **Media Metadata** | **$0.005** |
| Bookmark | $0.005 |
| Trends | $0.010 |

**规则要点**
- 上限：pay-per-use 套餐 **3,000,000 Post reads / 每月计费周期**；超出需 Enterprise。
- **24 小时 UTC 去重**：同一资源当日重复请求不再计费（官方标注为"soft guarantee"）。
- **Owned Reads $0.001/resource**：当 `{id}` 就是 token 本人且是 app owner 时，`GET /2/users/{id}/tweets`、`/mentions`、`/liked_tweets`、`/bookmarks`、`/followers`、`/following`、`/blocking`、`/muting`、`/owned_lists`… 全部降到 $0.001。→ **聚合面板读自己的时间线，走 Owned Read 是 5 倍差价**，这是本项目最重要的成本优化点。
- 免费额度：新用户首次绑卡并完成首笔购买送 **$20**；首次 auto-recharge 再 match **最多 $50**；购买 X API 信用点可按累计消费返 xAI API 信用点 0/10/15/20%（$200/$500/$1000 档）。
- 监控：`GET https://api.x.com/2/usage/tweets`（返回每日 Post 消费计数）。
- 运行时约束：余额可为负，负余额直接**阻断所有请求**；auto-recharge 每 5 分钟最多触发 1 次。

**给面板的成本估算（按 §3.3 实价，Owned Read 档）**
- 拉自己 100 条时间线 = 100 × $0.001 = **$0.10**（若走普通 Post Read 则 $0.50）。
- 发 1 条纯文本 = **$0.015**；同一条**带链接瞬间变 $0.200（13.3 倍）** → 插件必须在发帖前做 URL 检测并显式告警。
- 发图 = Post Create $0.015 + Media Metadata $0.005 ≈ **$0.02/条**。
- 删帖 = **$0.010**。

---

## 4. DSH 扩展点核实（附真实签名与文件路径）

### 4.1 槽位（客户端 `ctx.slots`）

契约来源：`/opt/dsh/node_modules/@deepseek-ai/dsh-client-ui-slots/src/index.ts`（纯核心：`SlotMap`/`SlotFactoryMap`/`LocaleNamespaceMap` 用 **declaration merging** 扩展）；权威目录：`/opt/dsh/node_modules/@deepseek-ai/dsh-cordis-client-runner/src/client/slot-catalog.ts`（**116 个槽**）。

任务点名的四个槽，逐一核实：

| 槽 | 是否存在 | 形态 | 证据 |
| :- | :- | :- | :- |
| `main` | ✅ | keyed / root，`'conversation'` 键被会话占用，其它键自由 | `slot-catalog.ts:2667`；`dsh-client-ui-layout/src/client/index.ts` |
| `sidebar.panellist` | ✅ | **list**，root，owner props `SidebarPanelIconOwnerProps = { size: number; active: boolean }` | `dsh-client-ui-sidebar/src/client/contract/slots.ts`；`slot-catalog.ts:4320` |
| `sidebar.panel.icon` | ✅ | **SlotFactoryMap**（工厂），scope root，props `SidebarPanelIconOwnerProps & { id }`，children 指向 `sidebar.panellist` list | **`dsh-client-ui-sidebar/src/client/contract/slots.ts:23`**（实测 grep 命中） |
| `settings.section` | ✅ | list，owner props `SettingsSectionOwnerProps`；配套 `settings.section.icon`(list, inline) | `dsh-client-ui-settings/src/client/contract/slots.ts`；`slot-catalog.ts:3803,3860` |

**注意**：`dsh-x-connect` 用的 `settings.plugin.item` **不在 116 个官方槽内**（详见 §1.6），新插件应改用 `settings.section` + `settings.section.icon`。

**"面板"（面包）落地方式（官方现成范式）** — 抄 `dsh-client-ui-schedule`：

```ts
// 主面板：/opt/dsh/node_modules/@deepseek-ai/dsh-client-ui-schedule/src/client/index.ts:218
yield ctx.slots.inject('main', () => ctx.slots.register({
  name: 'main', key: PANEL_ID, locale: MANAGER_NS,
  store: createEditorStore(), inject: () => ({ /* ... */ }),
}, TaskManagerPage))

// 侧栏图标：同文件 :241
ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
  name: 'sidebar.panellist', id: PANEL_ID, order: 10,
  locale: MANAGER_NS, label: () => t('panel'),
}, TaskManagerIcon))
```

### 4.2 layout service（切换/打开面板）

路径：`/opt/dsh/node_modules/@deepseek-ai/dsh-client-ui-layout/src/client/service.ts`

```ts
export type MainPanelId = Branded<'MainPanelId'>
interface ILayout {
  panelInfo: HostObservable<PanelInfo>
  selectPanel(panelId: MainPanelId | null): void
  beginNavigation(): AbortSignal
  toggleSidebar(): void
  openRightbar(track: boolean, fullscreen: boolean): void
  closeRightbar(): void
}
class LayoutController implements ILayout
```

未注册的 id 会抛 `layout.selectPanel: main panel "<id>" is not registered` —— 面板注册与切换的时序要在同一 effect 内保证。

### 4.3 "Remote 方法"（客户端 → Host 的 RPC）

**这不是 `dsh-remote` 包**。`dsh-remote@1.6.7` 是 **SSH 远程工作区**插件（多主机项目、远程文件编辑、终端、端口隧道），exports `"."→lib/boot.js`、`"client"`、`"./deck-bridge"`。团队里说的"Remote 方法"指客户端的 **Typert Gateway**：

- 客户端 `ctx.remote` 的类型：`ClientRemote & TypertRemoteScopeApi<'agent'>`（`dsh-cordis-client-runner/src/client/api-catalog.ts:484`）。
- 调用形态：`ctx.remote.<scope>.<method>(args)`，事件用 `ctx.remote.$on('ns/event', fn)`；样例 `await ctx.remote.schedule.create(request)`（`dsh-client-ui-schedule/src/client/index.ts`）。
- Host 侧注册：`bindTypertRemote<Service>(...)`（`/opt/dsh/node_modules/@deepseek-ai/dsh-typert-protocol/src/types.ts:236`），配套 `createTypertRemoteInfo` / `isTypertRemoteMethod`（`remote-info.ts`）、`RemoteInvocationMarker`/`RemoteMethodMarker`/`RemoteScopeOptions`。

→ 面板要"刷新时间线 / 发帖"，走 **`ctx.remote.<scope>.<method>`**；这是与 Host 工具面并列的第二条通路，比让模型调工具更省 token。

### 4.4 工具注册（Host）

- `ctx.tools.register(definition: ToolDefinition, options?: ToolRegistrationOptions): () => void` — `/opt/dsh/node_modules/@deepseek-ai/dsh-tools/src/index.ts:128`。
- 定义器：`defineTool(options: DefineToolOptions<S,O>)` — `dsh-tools/src/schema.ts:555`；字段 `name/description/parameters(ParameterSchemaSpec)/output.schema/output.render(args,value)=>ContentBlock[]/presentationMeta?/presentCall?/presentResult?/deferLoading?/timeoutMs?/execute(args, exec: ToolRunContext)`；`timeoutMs` 必须为正有限数。
- 执行上下文：`ToolExecution`（`dsh-tools/src/contracts.ts:220`，extends `ToolExecutionInput`，含 `rootCallId`/`token`）→ `ToolRunContext`（`:245`，另有 `deferContext`/`concludeTurn`）；`ToolDispatchExecution` 必有 `signal: AbortSignal`。

### 4.5 approval service（写操作必须过审批）

路径：`/opt/dsh/node_modules/@deepseek-ai/dsh-user-approval/src/index.ts:242`

```ts
async request(req: ApprovalRequest): Promise<ApprovalOutcome>
interface ApprovalRequest {
  agent: Agent
  toolName: string
  callId?: ToolCallId
  reason?: string
  signal?: AbortSignal
}
```

- 必须在**已打开的 turn** 内调用，否则抛 `approval.request() outside an open turn...`。
- `'allowed-once'` 是唯一放行值；其它一律视为不放行（fail closed）。→ 发帖、删帖、清日志都要过这道门。

### 4.6 storage service

路径：`/opt/dsh/node_modules/@deepseek-ai/dsh-storage/src/index.ts`

- `class Storage extends Service`（能力枢纽，本身不做 IO）；持有 `readonly backend: BackendRegistry`。
- `storageBackendServiceKey(name): string` → 派生 `storage.backend.<name>`，用于消除"后端注册 vs 使用"竞态。
- 数据形态（forms）通过 `StorageForms` 声明合并挂载，以 `ctx.storage.<form>` 访问；`mount` 返回 disposer（属 effect）。
- 本机可用后端：`@deepseek-ai/dsh-storage-json`。

→ 面板的本地缓存（时间线快照、动作日志）适合走 `dsh-storage-json`，而不是自己 `fs.writeFile`。

### 4.7 credentials service（**不能用来存 OAuth 令牌**）

路径：`/opt/dsh/node_modules/@deepseek-ai/dsh-credentials/src/index.ts`

- 设计意图（文件头注释原文）：settings 与编排文件里只放**引用**（环境变量名），provider 持有真实值；消费者**每次操作解析一次**，所以换值无需重启插件。
- 导出：`credentialRef(value)`（校验 `/^[A-Za-z_][A-Za-z0-9_]*$/`）、`isCredentialRefName`、`isCredentialKeySegment`（`/^[a-z][a-z0-9-]*$/`）、`credentialKey(scope, id)`、类型 `CredentialRef/CredentialKey/CredentialRecord/CredentialInfo/ApiKeyRecord/GrantRecord`。
- 实际存储由 `@deepseek-ai/dsh-credentials-local` 提供。

→ 结论：`ctx.credentials` 是"**引用 → 值**"的接缝，语义是"配置里的 `DEEPSEEK_API_KEY` 这种 env 名"。X 的 access/refresh token 是**可变、会轮换、按用户维度**的凭据，塞进 credentials 是语义误用；`dsh-x-connect` 自己写 `~/.dsh/x-connect/credentials.json`（0600 + 原子写）反而是更贴合的做法。**建议**：新建 `~/.dsh/x-studio/auth.json`，0600 原子写，令牌永不进 settings/日志/HTTP snapshot。

### 4.8 webServer（设置面 / 回调路由）

路径：`/opt/dsh/node_modules/@deepseek-ai/dsh-host-webserver/src/index.ts`

```ts
export type WebRouteKind = 'exact' | 'prefix'          // :49
register(route: WebRoute | WebResourceRoute): () => void // :445
registerUpgrade(route: WebUpgradeRoute): () => void      // :460
registerFallback(...): () => void                        // :477
```

`dsh-x-connect` 用 `{ kind: 'exact', path: '/x-connect/settings', handler }` —— 形态合法。同源校验它做得很严（Host 必须回环、`sec-fetch-site !== 'cross-site'`、变更类请求必须有同源 `Origin`、body ≤64 KiB），值得照抄。

### 4.9 settings service（设置面在 0.2.2-rc.5 的正确写法）

路径：`/opt/dsh/node_modules/@deepseek-ai/dsh-settings/src/index.ts`（`lib/index.js:666` 的 export 语句为准）

```ts
class SettingsForms extends Service {          // default export
  static inject = ['configEditor', 'profileContext']
  get writable
  get documentPath
  prepareDocument()
  describe(options?): SettingsDescriptor[]     // {ns, autoGenerate, schema, value, revision, base?, user?, applies:'live', secrets?}
  update(ns, values)
  configure(presentation: { auto?: boolean }, owner?)
}
```

- `installSettingsSection(...)` / `settingsNamespace(...)` **不存在**（§1.6 已实测）。
- 正确做法：Host 侧用 `ctx.settings.configure({auto:true})` + `describe/update`；UI 侧注册 `settings.section` 槽（或像 x-connect 那样自建 `webServer` 路由 + 卡片，但槽位要换成合法名字）。
- 并发冲突用 `SettingsConflictError`（`code === 'SETTINGS_CONFLICT'`）。

---

## 5. 结论：三条路线对比与推荐

| 维度 | A. 自研新 bundle `dsh-x-studio` | B. 复用/扩展 `dsh-x-connect` | C. 直接接官方 X MCP |
| :- | :- | :- | :- |
| 与 DSH 0.2.2-rc.5 兼容 | ✅ 按现契约写 | ❌ **import 级断链**（缺 2 个导出 + 缺 `dsh-client-runtime` + 槽位名不合法）→ 必须先重写再谈复用 | ✅ 已有 `dsh-mcp-client`/`dsh-mcp-manager` |
| 聚合面板（"面包"） | ✅ `main` + `sidebar.panellist` + `sidebar.panel.icon` + `ctx.layout` | ⚠️ 其客户端无面板，只有设置卡片 | ❌ MCP 无 UI 面 |
| 发帖 | ✅ 可控（含 URL 成本拦截、审批门） | ⚠️ 有 `x_post`，但要先把包救活 | ⚠️ **官方 MCP 工具表未列"创建普通 Post"**，只列 Articles 发布 → 需实测 |
| 搜索 | ✅ 最近搜索（512 字符 / 100 条） | ✅ 同 | ✅ 唯一支持**全档搜索**（`/2/tweets/search/all`） |
| 媒体上传 | 需自研（分片 + 轮询） | ❌ 无媒体能力 | 部分（文档未列 media 工具） |
| 凭据模型 | 自持 0600 文件（可换 credentials 引用） | 同（0660 JSON） | X app Client ID + OAuth 发现；**同 app 第二端登录会吊销第一端** |
| 成本可见性 | 可做"发帖前预估 + 面板余额" | 已有 `cost.ts`（但 cap 2M 过期） | 无 |
| 工程成本 | 高（但一次性） | 中（等于重写，参考价值 > 复用价值） | **最低** |

### 推荐：**A（自研 `dsh-x-studio` bundle），以 dsh-x-connect 为"参考实现"而非依赖；MCP 作为可选旁路**

理由：
1. B 路线在 0.2.2-rc.5 上**装不起来**（不是"要不要改"的问题，是 `import` 就崩），"扩展"实际等于 fork + 全量重写，那不如按新契约干净地写。
2. 产品形态要求"发帖/搜索 + 聚合时间线面板"，只有 A 能同时满足：面板需要 `main`/`sidebar.panellist`/`ctx.layout`/`ctx.remote` 这一整套客户端能力，MCP 完全不提供。
3. 成本可控性只有自研能做到：**Owned Read $0.001 vs Post Read $0.005**、**含 URL 发帖 $0.200 vs $0.015（13.3×）** 这两个杠杆必须在 UI/工具层拦住，第三方方案不给这个控制点。
4. 可复用资产：`dsh-x-connect` 的 PKCE/回调/单飞刷新/0600 存储/同源校验/审批门/成本估算逻辑质量高，直接按 MIT 许可借鉴（**保留许可证声明**）。
5. 官方 MCP 建议**并存**为可选连接器：它的**全档搜索**和 **Bookmarks/Trends/Articles** 是自研短期没有的；用 `?read_only=true` 挂只读实例最安全。

### 风险清单（含事实依据）

| 风险 | 事实 | 缓解 |
| :- | :- | :- |
| **成本失控** | 含 URL 发帖 $0.200/条（13.3×）；删帖 $0.010；余额为负则**全量阻断** | 发帖前 URL 检测 + 显式二次确认；接 `/2/usage/tweets` 显示当日消费；文档明确"不要把链接塞进自动发帖" |
| **额度天花板** | pay-per-use 3,000,000 Post reads/月；`/2/users/me` 仅 75/15min；发帖 100/15min | 面板轮询走 Owned Read + 缓存 + 24h 去重窗口（同资源当日不重复计费）；默认 60s 以上轮询间隔 |
| **凭据** | access/refresh token 会轮换；同一 `(app,user)` 只有一条活跃授权 | 0600 + 原子写 + 单飞刷新 + 保留旧 refreshToken；多端各用一个 app；令牌不进 settings/日志/HTTP |
| **OAuth 实现坑** | `client_secret_post` 被拒；回调必须 `127.0.0.1`（非 localhost）；无动态客户端注册 | 只用 S256 + `none`/`client_secret_basic`；固定 127.0.0.1:PORT；要求用户自建 app 填 Client ID |
| **ToS / 平台规则（事实）** | 官方提供 MCP 与 REST 两条合规通路；twscrape 类方案依赖私有端点与登录会话，官方定位为自动化访问之外 | 主链路只用官方 API v2 + OAuth2；不做大规模自动关注/私信/DM 群发；面板只读自己的数据（Owned Read 也正好最便宜） |
| **契约漂移** | x-connect 因 `0.1.1-rc.2 → 0.2.2-rc.5` 断链；官方槽位有 116 个且以 `slot-catalog.ts` 为准 | 只用 `slot-catalog.ts` 内的槽名；`engines.dsh` 写明区间；CI 加一条"导出存在性"冒烟测试（正是本次抓到问题的手段） |
| **设置面误用** | `installSettingsSection`/`settingsNamespace` 在 rc.5 不存在 | 用 `SettingsForms.describe/update/configure` + `settings.section` 槽 |
| **面板时序** | `layout.selectPanel` 对未注册 id 抛错 | 面板注册与 `selectPanel` 放在同一 effect，注册先于切换 |

---

## 6. 交付给下游（接口契约/实现阶段）的"待实测/待决"清单

1. **官方 MCP 是否支持创建普通 Post**：文档能力表只列 Articles 发布，未列 `create post` —— 需用 `POST https://api.x.com/mcp` 的 `tools/list` 实测（App-only Bearer 即可读工具表，免登录）。
2. **`settings.section` 槽的 owner props 精确形状**：需读 `SettingsSectionOwnerProps` 定义，决定设置卡片 props 契约。
3. **`dsh-storage-json` 的 form 名与 API**：决定时间线缓存存放位置（vs 自建 0600 JSON）。
4. **Host↔Client 的 `ctx.remote` scope 注册方式**：`bindTypertRemote` 的完整参数（`RemoteScopeOptions`/`RemoteMethodMarker`），决定 `xStudio.timeline()` / `xStudio.post()` 的远端方法签名。
5. **确认 `main` 面板键名唯一性**：`'conversation'` 被占用，需选定 `x-studio` 之类的 key 并验证 `panelInfo` 同步。
6. **成本常量用官方口径**：`3_000_000` reads/月（不是 x-connect 的 `2_000_000`）、`$0.001` Owned Read、`$0.200` 含 URL。

## 7. 参考来源

- dsh-x-connect 源码：`https://github.com/zmh2000829/dsh-x-connect`（MIT，v0.1.0，commit `397aec4`）
- X API 价格与信用点：`https://docs.x.com/x-api/getting-started/pricing.md`
- X API 限流表：`https://docs.x.com/x-api/fundamentals/rate-limits.md`
- X API OAuth2（Authorization Code + PKCE）与 scope：`https://docs.x.com/fundamentals/authentication/oauth-2-0/authorization-code.md`
- 媒体上传与视频上限：`https://docs.x.com/x-api/media/introduction`
- X 官方 MCP / Docs MCP：`https://docs.x.com/tools/mcp.md`
- X API OpenAPI 规范：`https://api.x.com/2/openapi.json`
- 本地 DSH 证据：`/opt/dsh/node_modules/@deepseek-ai/{dsh-settings,dsh-tools,dsh-user-approval,dsh-storage,dsh-credentials,dsh-host-webserver,dsh-client-ui-slots,dsh-client-ui-sidebar,dsh-client-ui-layout,dsh-client-ui-settings,dsh-cordis-client-runner,dsh-typert-protocol}/src/...`

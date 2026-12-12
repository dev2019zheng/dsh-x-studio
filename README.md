# dsh-x-studio

把 X（Twitter）接进 DSH：发帖、搜索、读自己的时间线，外加一块聚合活动面板（「面包」/ Bread）。

- **Host 半** `lib/index.js`：Cordis 插件，提供 `xStudio` 服务、9 个 `xst_*` 工具、7 个 Remote 方法、自管存储（凭据 / 事件 / 用量）。
- **Client 半** `lib/client.js`：浏览器 bundle，占三个座位 `sidebar.panellist`（导航行）、`main`（面板本体）、`settings.section`（设置卡片）。
- **离线可测** `mock: true`：所有请求改打本地 Mock X（`lib/mock/x-server.mjs` + `fixtures/`），不联网、不接触真实账号、不花钱。

契约与实现文档：`docs/api-contract.md`（Host/Client 接口契约）、`docs/design.md`（设计）、`docs/host-notes.md`（文件职责与手工验证）、`docs/install.md`（安装与回滚）、`CHANGELOG.md`。

---

## 1. 安装

前置：DSH `0.2.2-rc.5`（web profile）、Node ≥ 22。以下构建命令在装有 DSH 的容器中执行，宿主依赖位于 `/opt/dsh/node_modules`。客户端自行注册 7 个远程方法，无需额外补丁。

### 0. 取源码并构建

```bash
git clone https://github.com/dev2019zheng/dsh-x-studio.git
cd dsh-x-studio
npm ci --ignore-scripts
# 在 DSH 容器中使用宿主提供的 rc.5 类型和服务接口
test -d node_modules/@deepseek-ai || ln -s /opt/dsh/node_modules/@deepseek-ai node_modules/@deepseek-ai
npm run build     # 产出 lib/index.js、lib/client.js、lib/mock/*
```

`lib/` 不入库，必须先本地构建，否则 `link:` 安装会找不到入口。

### 方式 A：插件管理器（推荐，GUI 或 agent 工具）

```text
plugin_manager install_bundle  target="link:/path/to/dsh-x-studio"
```

把 `/path/to/dsh-x-studio` 换成本机克隆目录。返回 `"application":"applied"` 即装好并已激活；返回 `failed` 或 `pending (waiting for services: …)` 说明依赖没满足，看第 6 节。

### 方式 B：CLI

```bash
dsh plugin --profile web add link:/path/to/dsh-x-studio
```

随后确认 `~/.dsh/profiles/web/package.json` 里两处都出现了 `dsh-x-studio`：

```json
{ "dsh": { "profile": { "bundles": ["…", "dsh-x-studio"] } },
  "dependencies": { "dsh-x-studio": "link:/path/to/dsh-x-studio" } }
```

`bundles` 是**有序的 patch 层列表**，没有它 Host 条目不会实例化。

### 方式 C：手工写 profile 用户层

`~/.dsh/profiles/web/cordis.patch.yml`：

```yaml
- insert:
    - id: x-studio
      name: dsh-x-studio
```

包本身自带 `cordis.patch.yml`（`dsh.bundle.patch`），装成 bundle 时会自动叠加这一层；手写这条是同等效果的显式版本。

### 验证

```bash
xst_status          # 工具可见并返回 ok:true（含义见 §5）
```

侧栏出现「X Studio」行、设置 → 插件 → X Studio 出现设置卡片，即 Client 半也到位。

详细步骤、生效判定与**回滚**见 [`docs/install.md`](docs/install.md)。

---

## 2. X 开发者应用（真账号才需要）

Mock 模式什么都不用准备。要连真账号，先建一个自己的 OAuth 2.0 应用：

1. 打开 <https://developer.x.com/> → 登录 → **Projects & Apps** → 建 Project + App（免费档即可，本插件走 pay-per-use 计费，不要求订阅）。
2. 进入 App → **User authentication settings** → *Set up*：
   - **OAuth 2.0**：开启
   - **Type of App**：`Web App / Automated App`
   - **Callback URI / Redirect URL**：`http://127.0.0.1:56131/callback`
   - **Website URL**：必填，填任意 `https://` 地址即可（回环回调不要求可外网访问）
   - **Permissions**：勾 **Read and write**
3. 记下 **OAuth 2.0 Client ID**（以及需要机密客户端时才用的 Client Secret）。
4. 填进 DSH：设置 → 插件 → X Studio → `client_id` 填 Client ID；**关掉 Mock**；点「连接」。

### 回调硬要求

- 必须是 `127.0.0.1`，**不能写 `localhost`**（X 会拒绝注册/授权）。
- 端口要三处一致：门户里的 Callback URI、插件配置 `callback_port`、授权时实际监听的回环端口。默认都是 `56131`。
- 端口被占用时会话直接失败并给出 `XST_OAUTH_FAILED`，换端口要同时改门户。

### Scope

```
tweet.read  tweet.write  users.read  offline.access
```

`offline.access` 是刷新令牌（`refresh_token`）的前提。改了应用权限或 scope 之后，**旧令牌不会就地升级**，要断开再连一次。

### 机密客户端（可选）

public client + PKCE S256 就够用（`token_endpoint_auth_methods_supported` = `none` / `client_secret_basic`，**X 不支持 `client_secret_post`**）。若你的应用是机密客户端，把 secret 放进**环境变量**而不是 profile：

```bash
export DSH_X_STUDIO_CLIENT_SECRET='…'   # 变量名由 client_secret_env 指定
```

profile 配置（`config.value`）会被下发到浏览器，所以 secret 永远不进配置：插件 schema 里根本没有这个键，只留变量名。

---

## 3. 配置

命名空间 `x-studio`，全部可选：

| 键 | 默认 | 说明 |
|---|---|---|
| `client_id` | `''` | X OAuth2 public client id。空值可用，只是连接会报 `missing_client_id` |
| `client_secret_env` | `DSH_X_STUDIO_CLIENT_SECRET` | 机密客户端密钥的**环境变量名**（不是密钥本身） |
| `callback_port` | `56131` | 回环回调 `http://127.0.0.1:<port>/callback`，范围 1024–65535 |
| `base_url` | `https://api.x.com` | X API origin。只接受 `https`，或回环 `http`（给 Mock 用） |
| `mock` | `false` | 走本地 Mock X |
| `mock_base_url` | `http://127.0.0.1:56132` | Mock X 的 origin（同样只接受 `https` 或回环 `http`） |
| `mock_autostart` | `false` | 插件挂载时把 Mock 服务拉起来（`lib/mock/x-server.mjs`） |
| `post_approval` | `true` | 发帖必须先获批：工具走宿主审批通道，面板由人二次确认后带 `confirmed: true` |
| `cost_confirm` | `true` | 含链接的帖子（$0.200，13.3×）需要显式 `confirm_cost: true` |
| `store_dir` | `$DSH_HOME/x-studio` | 状态目录；相对路径按 `$DSH_HOME` 解析 |
| `log_query` | `false` | 是否把搜索词原文写进日志（事件落盘不受此项控制） |
| `override_monthly_cap` | `false` | 允许突破月度 Post-read 上限（默认到顶即拒） |
| `pricing` | 见 §4 | 单价与月度上限覆盖，仅用于对账，不影响真实账单 |

环境变量 `DSH_X_STUDIO_MOCK=1` 等价于 `mock: true`（优先级：二者任一为真即 Mock）。

---

## 4. 成本与闸门

无订阅的 pay-per-use 口径（2026-12 公开价，写在 `src/x/cost.ts`，可被 `pricing` 覆盖）：

| 计价单位 | 单价（USD/次） | 出现在哪 |
|---|---|---|
| Owned read（读自己的时间线） | **0.001** | `xst_timeline`、面板刷新 |
| Post read | 0.005 | `xst_search`、`xst_user_tweets` |
| User read | 0.010 | 按用户名查用户（`xst_user_tweets` 首跳） |
| Post create | 0.015 | `xst_post`（纯文本/引用/回复/带媒体） |
| **含 URL 的 Post create** | **0.200** | 同上，正文里有链接时 **13.3×** |
| Delete | 0.010 | 未对外暴露 |
| Media metadata | 0.005 | 媒体上传 |

另外三条口径：

- **月度 Post reads 上限 3,000,000**，到顶后读类调用直接拒绝（要放行得显式开 `override_monthly_cap`）。
- **24 小时 UTC 去重**：同一条帖子在窗口内不重复计费，所以「同一天再搜同一个词」比想象中便宜；`xst_status` 与 `xst_activity` 里能看到实际计费条数。
- **余额为负时 X 拒绝全部请求**，插件在本地先拦（`XST_BUDGET_EXCEEDED` / `XST_QUOTA_EXCEEDED`），不会把原始 402 抛给用户。

闸门顺序（写类）：**成本估算 → `confirm_cost`（含链接时）→ 审批 → 发请求**。三关都过不去就一个字节都不发。

---

## 5. 工具（9 个）

| 工具 | 做什么 | 何时用 | 成本 |
|---|---|---|---|
| `xst_status` | 连接状态、账号、本月用量与配额 | 任何操作前确认「连没连、还剩多少」 | 免费 |
| `xst_connect` | 启动 OAuth2 PKCE 授权，返回待打开 URL | 首次连接、断开后重连、换端口/scope 后 | 免费 |
| `xst_disconnect` | 删除本地凭据（默认保留事件与当月账目） | 换账号、怀疑令牌泄漏、交还机器 | 免费 |
| `xst_me` | 当前账号资料 | 确认授权到的是哪个账号 | $0.010 |
| `xst_search` | recent search（近 7 天） | 找话题、看讨论 | $0.005/条 |
| `xst_user_tweets` | 某个用户的帖子 | 跟特定人 | $0.005/条（+ 首跳 $0.010 user read） |
| `xst_post` | 发帖 / 回复 / 引用 / 带图 | 真正发布内容 | $0.015，含链接 $0.200 |
| `xst_timeline` | 自己的 home timeline（owned 端点） | 读自己那一侧，最便宜的路 | **$0.001/条** |
| `xst_activity` | 插件自己的活动日志（发了什么、搜了什么、花了多少、错在哪） | 对账与排错，不碰 X | 免费 |

写类工具（`xst_post`）默认过审批；读类不设门。Mock 下每个工具的描述都会明说「这次走的是 Mock」。

---

## 6. 面板（面包）

三个座位共享一份 controller 与一套词条：

- **`sidebar.panellist`**：导航行，图标是自带内联 SVG（与 `icon.svg` 同几何，`currentColor` 跟主题）。
- **`main`**：面板本体。发帖 / 搜索 / 报错的卡片按时间倒序排列，带作者、时间、跳转原文链接；顶部五档来源筛选（全部 / 发帖 / 搜索 / 时间线 / 错误）、分页、手动刷新；空态 / 未连接 / 加载中各有骨架；读失败渲染**可重试的错误卡**而不是无限转圈。
- **`settings.section`**：配置卡片，能改的只有五个键（`client_id`、`callback_port`、`mock`、`post_approval`、`cost_confirm`），凭据字段根本不在这个 surface 上。

几处刻意的行为：

- **刷新是两击**：第一击只武装并标价（20 条 owned 读 ≈ **$0.02**），8 秒内再击才真花钱；不点就自动解除。
- **授权只开一个标签页**：点「连接」恰好打开一次授权页；之后的轮询只回读状态，不会再开页。待授权时给的是真实 `<a target="_blank" rel="noopener">` 链接，避开弹窗拦截。
- **没有 Host 就直接说**：Host 半没装/没激活时，面板给 4 秒探针后显示「未连接宿主」，不会假装在加载。
- `dropped > 0` 时页脚提示「已丢弃 N 条（本地记录上限 2000）」。

---

## 7. Mock 模式（不联网）

两种开启方式，任选：

```yaml
# profile 用户层 cordis.patch.yml
- id: x-studio
  config:
    mock: true
    mock_autostart: true      # 顺带把 Mock 服务拉起来
```

```bash
DSH_X_STUDIO_MOCK=1 dsh web
```

Mock 覆盖的端点：`/2/oauth2/token`、`/i/oauth2/authorize`、`/2/users/me`、`/2/users/by/username/:name`、`/2/users/:id/tweets`、`/2/users/:id/timelines/reverse_chronological`、`/2/tweets/search/recent`、`/2/tweets`(POST/GET)、`/2/media/upload`；并内置 `401 / 402 / 404 / 429 / 500 / slow / dedupe` 等故障场景开关（见 `test/mock-contract.test.mjs`）。

数据来源是 `fixtures/`（账号、用户、帖子、时间线、搜索用例、故障用例），发帖 ID 从 `1900000000000000001` 起、`created_at` 固定，便于断言。Mock **不改变**任何真实账号状态，也不产生账单。

Mock 与真实 API 的字段对齐（`tweet.fields=created_at,public_metrics`、`user.fields=username`、`expansions=author_id` 才会带回 `includes.users` 与时间字段），但真实 API 的边界情况（限流头、部分失败、媒体超时）不会全被复现——那些只在真账号下看得到。

---

## 8. 隐私与安全

- **令牌不出宿主**：任何 Remote 返回值与面板快照里都不会出现 access / refresh token，只有 `connected / pending / disconnected / expired` 与账号名。
- **落盘 0600 + 原子替换**：`$DSH_HOME/x-studio/auth.json`（凭据）、`events.json`（活动，单调 `seq`，上限 2000 条）、`usage.json`（当月账目）。刷新是单飞的，旧 refresh token 留到新的拿到为止。
- **回调做 state 校验**：`/callback` 只有在 `state` 匹配时才结束当前授权，错 state / 裸请求回 `400` 且 `cache-control: no-store`，不会把进行中的授权搅黄。
- **写操作过审批**：面板的写路径要求 `confirmed: true`，工具路径走宿主审批；没有审批服务时**拒绝**（fail-closed），不是放行。
- **`https` 之外只放行回环**：`base_url` / `mock_base_url` 若非 `https` 只接受 `127.0.0.1` / `localhost`，防止配错把 Bearer 发到明文 HTTP。

---

## 9. 开发与验证

```bash
npm run typecheck    # Host + Client 两份 tsconfig
npm run build        # lib/index.js + lib/client.js + lib/mock/*
npm test             # 单测 + Mock 契约测试（含 t5 的 39 条）
npm run smoke        # 端到端冒烟：自带 Mock、真回环回调、真发帖
npm run smoke:client # 三个座位的客户端冒烟
npm run test:timeout # 客户端超时/探针/两击确认行为
npm run check:package# 打包自检：产物齐全、exports 可解析、icon 与源码同几何
```

当前基线：`typecheck` 0 error、`build` 通过、`npm test` 119 passed / 0 failed、`smoke` 8/8、`smoke:client` 3 seats、`test:timeout` 16/16。

---

## 10. 已知限制

- 面板跨到「设置」的导航要自己切（宿主 panel → settings 的跳转尚未核实）。
- owned 读单价是否覆盖 `/2/users/:id/tweets` 这个具体端点，X 文档写得不够死；插件按 owned 价计并留了复查点（`docs/design.md` D5 表）。
- 代码审查里 Low 级条目（`docs/verify/review.md` 的 L1–L9、L11）本版未逐条处理，其中 L10 已修（回环响应补 `cache-control: no-store`）。
- 同一 (app, user) 只保留一条活跃授权，在别处登录会吊销这里——这是 X 的行为，不是缺陷。

## License

MIT，见 [`LICENSE`](LICENSE)。OAuth2 PKCE 流程、单飞刷新、0600 原子写凭据这些设计取自 MIT 许可的 `dsh-x-connect`（未复制源码，按 DSH 0.2.2 的 API 重写），归属声明在 LICENSE 末段。

# Changelog

本文件记录 dsh-x-studio 的变更。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [SemVer](https://semver.org/lang/zh-CN/)。

## 未发布

- 修复 DSH 0.2.2-rc.5 下活动面板一直加载的问题。客户端挂载 7 个远程方法后再读取连接状态，未连接时可重试。
- 将客户端构建所需的 zod 固定为开发依赖，客户端不再依赖宿主提供 zod。

## [0.1.0] — 2026-12-12

首发。目标是「装得上、连得通、花了多少看得见」，并自带一个不联网的 Mock X 以便先看效果。

### 新增

**Host 半**

- Cordis 插件与 `xStudio` 服务；9 个工具：`xst_status`、`xst_connect`、`xst_disconnect`、`xst_me`、
  `xst_search`、`xst_user_tweets`、`xst_post`、`xst_timeline`、`xst_activity`。
- OAuth 2.0 PKCE（S256、public client）授权：`127.0.0.1` 回环回调、`state` 校验、单飞刷新、
  凭据 0600 原子写；机密客户端走 `client_secret_basic`（secret 只从环境变量读）。
- X API v2 客户端：`429`/`5xx` 退避（`Retry-After` 优先、`X-RateLimit-Reset` 兜底、15 分钟窗口上限、
  超 `MAX_WAIT_MS` 不硬等）、超时与取消区分、错误归一为 19 个 `XST_*` 码。
- 成本模型：owned read $0.001、post read $0.005、user read $0.010、create $0.015、含链接 create $0.200、
  delete $0.010、media metadata $0.005；月度 3,000,000 Post reads 上限、24h UTC 去重、余额/配额本地先拦。
- 本地存储：`auth.json` / `events.json`（单调 `seq`、上限 2000、`next_cursor` 分页）/ `usage.json`（当月账目）。
- 7 个 Remote 方法：`state`、`connect`、`disconnect`、`account`、`feedList`、`feedRefresh`、`postCreate`。
- 插件配置 schema（命名空间 `x-studio`，13 个键，全部可选）与 `pricing` 覆盖。
- Mock X 适配层：`mock` / `mock_autostart` / `mock_base_url` + `DSH_X_STUDIO_MOCK=1`；不发真实请求。

**Client 半**

- 三个座位：`sidebar.panellist`（导航行 + 内联图标）、`main`（「面包」面板）、`settings.section`（设置卡片）。
- 面板：五档来源筛选、分页、空态/未连接/加载中骨架、可重试错误卡、`dropped` 页脚提示。
- 刷新两击确认（先标价 ≈$0.02 再执行，8 秒自动解除）；授权只开一个标签页，待授权期给真实
  `<a target="_blank" rel="noopener">` 链接。
- 只用 `--dsw-*` token 与既有控件，不引入自有配色、不改宿主侧栏。

**交付**

- `mock/server.mjs` 按契约路径 re-export `test/mock-x-server.mjs`；Mock 契约测试 39 条。
- `npm run check:package`：产物齐全性、`exports` 可解析、`dsh` 字段、icon 与源码同几何的自检。
- 文档：`README.md`、`DETAIL.md`、`docs/install.md`、`docs/api-contract.md`、`docs/design.md`、
  `docs/host-notes.md`。

### 修复（首发前的端到端与代码审查阶段，已并入本版）

按严重度，逐条对应 `docs/verify/review.md` 与 `docs/verify/e2e-report.md`：

- **激活失败（阻断）**：`static inject` 由 `{ required, optional }` 改为服务名数组 `['tools']`。
  Cordis 的 `Inject` 只认「服务名数组」或「服务名→拦截配置」，原写法等于等两个名为
  `required`/`optional` 的服务，Host 条目永久 `pending`。真机复现：修前 `application: failed
  (pending, waiting for services: required, optional)`，修后 `applied` 且 `xst_status` 可调用。
- **授权页刷屏（阻断）**：面板轮询不再调用 `window.open`，只在点「连接」时开一次。
- **审批可绕过（高）**：Remote 写路径的审批恒定失效 → 面板发帖必须 `confirmed: true`，
  否则 `XST_APPROVAL_REQUIRED`（`retryable`，带 `retry_with`）。
- **鉴权空操作（高）**：未挂 `remoteAccess` 时原本视为放行 → 改为 fail-closed（`XST_ACCESS_DENIED`）。
- **回调可被抢注（高）**：`/callback` 先验 `state` 再结束授权；错 state / 裸请求回 `400` 且
  `cache-control: no-store`。
- **secret 下发浏览器（高）**：`client_secret` 从配置 schema 删除，只留 `client_secret_env`。
- **计费口径（中）**：月度读按实际计费条数计（去重后）；`user_reads` 进用量与 `cost_estimate`；
  `disconnect` 默认保留当月账目与事件。
- **令牌刷新分类（中）**：仅 `invalid_grant` 判吊销并闩住重试；5xx / 超时 / 429 保持可重连。
- **媒体与资料字段（中）**：用户字段补 `profile_image_url`、`protected`，面板头像不再是永久占位。
- **契约与实现漂移（中）**：Remote 改按 `@Remote` 装饰器 SRC 模式描述；`FeedPage.dropped` 进声明类型；
  工具页大小下限与契约对齐（`xst_search` 10–100、`xst_user_tweets` 5–100、`xst_timeline` 1–100）。
- **打包（中）**：`files` 补回 `README.md`/`LICENSE`（MIT + 归属段），`peerDependencies` 全 optional，
  `pretest` 先 build，`exports` 补 `./package.json`。

### 已知限制

- 面板跨到「设置」的导航需手动切换（宿主 panel → settings 跳转未核实）。
- owned 读单价是否覆盖 `/2/users/:id/tweets`，X 文档未写死；按 owned 价计并留复查点。
- 审查 Low 级条目（L1–L9、L11）未逐条处理；L10 已修。
- Mock 不保证复现真实 API 的全部边界情况（限流头、部分失败、媒体处理超时）。
- 同一 (app, user) 只保留一条活跃授权，别处登录会吊销此处（X 行为）。

# X Studio

把 X（Twitter）接进 DSH。九个工具做事（发帖、搜索、读自己的时间线、对账、诊断），一块面板收拢结果，一张设置卡片管凭据。

面板叫「面包」——它把你自己发的、和与你相关的帖子摊在同一张时间线上，像把一天的面包切片摆好，从上往下吃。

## 它做什么

- **发帖**：`xst_post`。支持纯文本、引用、回复、图片/视频附件（视频走 `initialize → append → finalize` 轮询）。
- **搜索**：`xst_search`，X 的 recent search，附常规的查询语法。
- **读自己的时间线**：`xst_timeline`，走 owned 读端点（比通用读便宜 5 倍）。
- **对账与诊断**：`xst_status`（连没连、这个月花了多少、配额还剩多少）、`xst_activity`（发了什么、搜过什么、哪一步错了），都不碰 X、不花钱。
- **面板（面包）**：发帖、搜索、报错的卡片按时间倒序排列，带头像、时间、跳转原文的链接、按来源筛选、下拉分页、手动刷新，以及空态/未连接/加载中三种骨架。
- **成本可见**：每次调用前给出估算，命中上限或余额不足时拒绝而不是硬发。

## 你需要准备什么

| 路径 | 需要 | 花不花钱 |
| --- | --- | --- |
| Mock（`mock: true` 或 `DSH_X_STUDIO_MOCK=1`） | 什么都不需要 | 不花钱，不联网，不打你账号 |
| 真账号 | 自己的 X 开发者应用（OAuth 2.0，public client，回调 `http://127.0.0.1:56131/callback`） | pay-per-use，见下 |

Mock 是一等公民：面板、工具、错误、成本估算都跑同一套契约，只是数据来自 `fixtures/`。想先看看长什么样，把 `mock` 打开（设置卡片里的开关，或 `mock_autostart: true` 顺带把 Mock 服务拉起来）——Mock 默认是**关**的，因为它只是给你试看用的。

## 真账号怎么连

1. 在 X 开发者门户（<https://developer.x.com/>）建应用，类型选 **Web App / Automated App**，权限勾 **Read and write**，回调地址填 `http://127.0.0.1:56131/callback`（必须是 `127.0.0.1`，X 不接受 `localhost`；端口要和 `callback_port` 一致）。
2. 把 **Client ID** 填进设置卡片（`设置 → 插件 → X Studio`）。
3. 关掉 Mock，点「连接」；浏览器会打开授权页，同意后回到本机回调。
4. 凭据写入 `~/.dsh/x-studio/auth.json`，权限 `0600`，原子替换；刷新是单飞的，旧 refresh token 留到新的拿到为止。

两点必须知道：

- **同一 (app, user) 只保留一条活跃授权**。在另一台机器或另一处登录会吊销这一处的令牌，这是 X 的行为，不是这里的 bug。
- **没有 client_secret** 也能连（public client + PKCE S256）。如果你的应用是机密客户端，可以额外配 secret，走 `client_secret_basic`；`client_secret_post` X 不支持，这里也就不提供。

## 花多少钱

按量计费，价格写在 `src/x/cost.ts`，可被配置覆盖：

| 计价单位 | 单价（USD/次） |
| --- | --- |
| Owned read（读自己） | 0.001 |
| Post read | 0.005 |
| User read | 0.010 |
| Post create | 0.015 |
| 含 URL 的 Post create | 0.200 |
| Delete | 0.010 |
| Media metadata | 0.005 |

**含链接的帖子贵 13 倍。** 面板的时间线刻意走 owned 读（比通用读便宜 5 倍），刷新前会告诉你这一次大概多少钱。月度 Post reads 上限按 3,000,000 计；余额为负时 X 会直接拒绝全部请求，所以这里在余额不足时先拦。

## 设计边界

- **不碰宿主的侧栏**。入口是往 `sidebar.panellist` 里加一行，图标是自带的内联 SVG（`icon.svg` 同源几何），用 `currentColor` 跟着主题走，不读兄弟节点的 DOM。
- **不自造设计系统**。面板和卡片只用 `--dsw-*` token 与既有控件（Button / SegmentedControl / Switch / Tag / SettingsForm），深浅色、字号、圆角都随宿主。
- **密钥不出宿主**。任何 Remote 返回值里都不会出现 access/refresh token；面板只看到「已连接/未连接/待授权」这类状态。
- **审批门**。发帖类写操作默认要过审批，可在设置卡片里关；搜索和读不设门。

## 装在哪儿

插件目录、配置文件、凭据三处都在本机：

- 插件：DSH profile 的 `node_modules/dsh-x-studio`
- 配置：profile 的插件配置（命名空间 `x-studio`）
- 凭据：`~/.dsh/x-studio/auth.json`（0600）

## 已知限制

- 面板跨到「设置」的导航目前要自己切（宿主的 panel → settings 跳转还没核实，见 `docs/design.md` D5 表里那条 open）。
- owned 读单价是否覆盖 `/2/users/:id/tweets` 这个具体端点，X 文档写得不够死，这里按 owned 价算并留了复查点。
- Mock 与真实响应在字段上对齐，但**不保证**真实 API 的边界情况（限流头、部分失败、媒体处理超时）都能被 Mock 复现；这些只在真账号下才看得到。

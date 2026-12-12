# x-studio 回归验证报告（第二轮）

- 日期：2026-12-12
- 验证对象：`/home/node/dsh-work/x-studio` v0.1.0（安装形态：`link:/home/node/dsh-work/x-studio`）
- 母版本：DSH `0.2.2-rc.5`；Node v24.22.3
- 环境：容器内 loopback（`http://127.0.0.1:3083`，`Host: dsh.cationapp.com`）；**全程未访问 api.x.com**，所有 X 调用走 `test/mock-x-server.mjs`
- 结论：**通过**。0 个阻断缺陷（R 列表为空），4 条非阻断观察见 §6。

## 1. 验证范围

第一轮报告（`docs/verify/e2e-report.md`）标出 2 个缺陷（F1 inject 阻断、F2 面板永挂骨架），并列出未覆盖项 H1/H2/H4/H5/M14/M1–M4/B1。本轮针对修复点与未覆盖项做回归：

| 项 | 内容 | 用例 |
| --- | --- | --- |
| F1 | Host 端 `inject` 形状 | 安装后 Host 进入 `applied`，9 个 `xst_*` 工具注册 |
| F2 | 面板超时不再永挂 | `npm run test:timeout`（16/16）+ 真浏览器面板渲染 |
| H1 | 审批闸门四种组合 | H1a–H1c |
| H2 | Remote 写入口的访问闸门 | H2a–H2d |
| H4 | OAuth 回调负路径 | H4a–H4c |
| H5 | `client_secret_env` 走 Basic，不进 body | H5 |
| M1 | 过期令牌刷新 | M1 |
| M2 | `disconnect(keep_events)` | M2 |
| M3 | 月度读上限与 override | M3a–M3b |
| M4 | 存储文件权限 | M4 |
| B1/M14 | 客户端控制器行为 | `test:timeout`、`smoke:client` |
| 三座位 | main / sidebar.panellist / settings.section | §5 |

## 2. 静态与单元基线（未改产品代码）

| 命令 | 结果 |
| --- | --- |
| `npm run typecheck` | exit 0 |
| `npm run build` | exit 0 |
| `npm test` | **119 tests / 119 pass / 0 fail** |
| `npm run smoke` | 8/8 |
| `npm run smoke:client` | `3 seats (main, sidebar.panellist, settings.section) — ok` |
| `npm run test:timeout` | **16/16**（含「Host 沉默 9s 后报可重试错误，不是永挂骨架」） |

## 3. 安装后 Host 行为（`test/e2e/run-round2.mjs`，16/16）

```
# x-studio host regression round 2 — 2026-12-12T09:08:57Z
PASS H1a askable approval + denied ⇒ XST_APPROVAL_REJECTED and no post
PASS H1b askable approval + allowed-once ⇒ post is created — id 1900000000000000001
PASS H1c non-askable (no agent) + no confirmation ⇒ XST_APPROVAL_REQUIRED, nothing sent
PASS H2a remote postCreate without a confirmation ⇒ XST_APPROVAL_REQUIRED
PASS H2b remote postCreate with confirmed ⇒ posted (panel path) — id 1900000000000000002
PASS H2c remoteAccess.allows=false ⇒ XST_ACCESS_DENIED, nothing sent
PASS H2d no remoteAccess service ⇒ XST_ACCESS_DENIED (no_access_service), nothing sent
PASS H4a callback with a wrong state ⇒ 400 and the grant is not stored
PASS H4b bare callback (no code, no error) ⇒ 400 and no settlement
PASS H4c a valid round trip still completes after the negatives — connected as @mockdev
PASS M4 auth.json is 0600; non-secret state stays 0644; the directory is 0700
PASS M1 an expired access token refreshes without losing the refresh token — refresh event seq 8
PASS M2 disconnect(keep_events) keeps the log, then reconnect works — 9 → 10 events
PASS M3a monthly Post-read cap refuses a page that would cross it — XST_MONTHLY_CAP_REACHED
PASS M3b override_monthly_cap=true lets the same read through — 10 posts read past a cap of 3
PASS H5 client_secret_env is sent as Basic auth on the token request, never in the body
# 16/16 cases passed
```

要点：

- **H1c**（无人可问、未确认）抛 `XST_APPROVAL_REQUIRED`，同时写 `kind=error` 事件，X 侧 `created_posts` 不变——写请求在网络前被拦。
- **H2d**：`remoteAccess` 服务不存在时 fail-closed（`no_access_service`），不因缺服务而放行。
- **H4a/H4b**：坏 state 与裸回调都返回 400 且**不落 auth.json**；随后 H4c 正常完成握手，说明负路径不会把监听器弄坏。
- **M1**：把 `expires_at` 改到过去后调用 `me(true)`，`oauth/refresh` 作为独立事件记录（$0），`refresh_token` 保留（`rotate_refresh=false` 时不轮换），新记录的 `expires_at` 在未来。
- **M3**：`monthly_post_read_cap=3` 时 `mock-all`（10 条）在计价前被拒；`override_monthly_cap=true` 放行 10 条。
- **M4**：`auth.json` 0600、`events.json`/`usage.json` 0644（非机密状态，按设计）、目录 0700。
- 产物：`docs/verify/e2e-host-round2.json`；脚本 `test/e2e/run-round2.mjs`（属测试夹具，不改产品代码）。

## 4. 安装与 Host 注册

| 检查 | 结果 |
| --- | --- |
| `plugin_manager install_bundle link:/home/node/dsh-work/x-studio` | `application: applied`，`bundle: dsh-x-studio@0.1.0`（仅 pnpm peer-deps 警告，exit 0） |
| `cordis_inspect_query host Tool.listTools` | 9 个 `xst_*`：activity/connect/disconnect/me/post/search/status/timeline/user_tweets |
| `GET /`（带会话 cookie） | boot graph 含 `"id":"dsh-x-studio"`，bundle 行 `plugins/??dsh-x-studio/client.js&rev=…` |
| 已服务 bundle | 浏览器实际拉取的 bundle（9.9 MB 合成包）中含 `settings.section`、`sidebar.panellist`、`main`、`Bread` |

## 5. 三座位与界面（真浏览器，headless Chromium + CDP，一次性 profile）

- **sidebar.panellist**：侧栏出现 `span.hHd-Xa_panelTitle` 文本 `Bread`（真实 PointerEvent 可点开）。
- **main**：点开后 `section.xst-panel`（`aria-label="Bread"`）渲染出完整面板文本：
  `Bread / X Studio / Pull from X / All / Posts / Searches / Reads / Errors / $0.000 spent / showing 0 / 0`
  ——**不是骨架、不是 20 秒后仍在转圈**（F2 已消除）。
- **settings.section**：`smoke:client` 三座位断言通过；线上 bundle 内含 `settings.section` 槽名。GUI 侧未通过菜单点进设置页（本环境菜单入口为「Plugins / Plugin Market」，未暴露设置面板入口），见 N3。
- 截图：`docs/verify/r2-gui-01-panel.png`（面板）、`r2-gui-02-settings.png`（设置入口未打开时的页面，仅留证）、DOM 快照 `r2-gui-dom.json`。
- 控制台：0 个未捕获异常（`Runtime.exceptionThrown` 与 `Log.entryAdded(level=error)` 均为空）。

## 6. 非阻断观察（不构成失败项）

- **N1**：`events.json`/`usage.json` 为 0644，仅 `auth.json` 0600。符合「机密才收紧」的设计；若下游要求整目录机密，需要产品方决定（本轮按现状断言）。
- **N2**：Mock 的 `access_token` 在刷新前后是同一常量（`mock-access`），因此 M1 只能断言「刷新事件 + 新 expires_at + refresh_token 保留」，不能断言 access token 字符串变化；真实 X 会换 token。
- **N3**：本环境 GUI 没有可点到的「设置」入口（只有 Plugins / Plugin Market），settings.section 因此用「线上 bundle 含槽名 + client-smoke 三座位」双重证据，未做人工点选截图。
- **N4**：`cordis_inspect_query` 的 `input` 只接受对象；以 JSON 字符串传入会被拒（`"input" must be an object`），本轮改用目录模式（`listService` / `listTools` 不带 input）。

## 7. 清理

验证结束后执行 `remove_bundle dsh-x-studio`，profile 回到安装前形态；`docs/verify/`、`test/e2e/` 与截图保留在仓库内作为证据。

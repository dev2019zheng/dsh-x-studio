# dsh-x-studio E2E 验证报告（t6）

- 日期：2026-12-12（Asia/Shanghai）
- 环境：Node v24.22.3 / DSH **0.2.2-rc.5**（`/opt/dsh/node_modules/@deepseek-ai/dsh`）/ Linux
- 运行中的宿主：pid 48 `node --expose-internals /opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js web --host 127.0.0.1 --port 3083 --trusted-host localhost 127.0.0.1 dsh.cationapp.com --no-open --public-url https://dsh.cationapp.com/`，日志 `/tmp/dsh-web.log`
- 被测包：`/home/node/dsh-work/x-studio`（host `lib/index.js`、client `lib/client.js`，均 `npm run build` 产物）
- 证据目录：`/home/node/dsh-work/x-studio/docs/verify/`
- 结论：**Host 侧功能链在 mock 下全部通过（19/19）**；**安装后 Client 注册与面板渲染通过**；**Host 条目因 `inject` 声明形状错误永久 pending（F1，阻塞级）**，面板因此只有骨架（F2）。

---

## 0. 命令总览

| # | 命令 | 退出码 | 结果 |
|---|---|---|---|
| C1 | `npm run build`（x-studio） | 0 | host 118,498B / client 69,539B |
| C2 | `npm test` | 0 | 89 tests / 89 pass / 0 fail |
| C3 | `npm run smoke` | 0 | mock + client 注册契约 8/8 |
| C4 | `node test/e2e/run-host-e2e.mjs` | 0 | 19/19 PASS（E01–E19） |
| C5 | `plugin_manager install_bundle target=link:/home/node/dsh-work/x-studio` | — | 包已装，宿主条目 pending（F1） |
| C6 | `cordis_inspect_query(host, Tool, listTools)` | — | 89 个工具，`xst_*` = 0 |
| C7 | 自建 headless Chromium + CDP 打开面板 | — | 面板渲染 OK，骨架无超时（F2） |
| C8 | 令牌泄漏 grep | — | 无令牌（仅布尔字段） |

日志：`/tmp/xs-build.log`、`/tmp/xs-test.log`、`/tmp/xs-smoke.log`；E2E 输出 `docs/verify/e2e-host-run.log`、`docs/verify/e2e-host-run.json`。

---

## 1. 工具调用链（mock OAuth → me / search / post / 限流退避）

驱动：`test/e2e/run-host-e2e.mjs`（真实 `XStudio` 实例 + 真实 `Context` + `Mock X` 子进程，`store_dir` 为 `mkdtemp`，回调走真实 127.0.0.1 回环）。

```
PASS E01 bundle exports and registers the nine tools — xst_activity xst_connect xst_disconnect xst_me xst_post xst_search xst_status xst_timeline xst_user_tweets
PASS E02 initial status is disconnected in mock mode — disconnected, warnings=1
PASS E03 connect returns a pending authorization against the Mock authorize endpoint — http://127.0.0.1:33163/callback
PASS E04 the loopback callback completes the OAuth round trip and stores a grant — connected; callback "<!doctype html>…Authorization received…"
PASS E05 xst_me reports the mock account and bills one user read ($0.010) — @mockdev id=1234567890 $0.01
PASS E06 xst_search returns a fixed page and charges $0.005 per post — 1 posts, $0.005
PASS E07 xst_timeline uses the owned-price endpoint ($0.001 per post) — 5 posts, $0.004
PASS E08 xst_user_tweets me=true stays on the owned tier — 4 posts, $0.002 (same-day dedupe: 2)
PASS E09 xst_post blocked by approval sends nothing and logs an error event — created_posts unchanged at 0; event 7
PASS E10 xst_post with approval creates one post and bills $0.015 — tweet 1900000000000000001 $0.015
PASS E11 a URL post hits the $0.200 surcharge gate, then settles at $0.200 when confirmed — gated then sent at $0.2
PASS E12 5xx responses are retried and the read still succeeds — succeeded after two 500s in 3187ms
PASS E13 429 with x-rate-limit-reset is honoured: wait, then the retry succeeds — 429 handled, retry after 15050ms (retry-after 30s capped at 15s)
```

要点：
- **连接**：`connect` 只返回 `authorize_url`（指向 Mock `/i/oauth2/authorize`），回调监听真实绑定 127.0.0.1；`E04` 证明 PKCE 交换、state 校验、`auth.json` 落盘、`me(true)` 回填账号全链路可用。
- **审批两路**：`E09` 拒绝路径下 Mock `created_posts` 仍为 0，且写入 `kind=error` 事件（费用未计）；`E10` 放行路径落 201 + `kind=post` + $0.015。
- **限流退避**：`E12` 两次 500 后成功；`E13` 429 按 `x-rate-limit-reset` 等待（Mock 给 30s，实施侧上限 15s，实测 15050ms 后重试成功）。
- `E11` 证实 URL 附加费闸门在**请求之前**拦截并按确认后按 $0.200 结算，与 `docs/api-contract.md` §CostEstimate 一致。

---

## 2. 事件文件（顺序 / 分页 / 过滤）

现场文件已复制：`docs/verify/events.sample.json`（本次运行 `store_dir` 原文）、`docs/verify/usage.sample.json`。

```
seq 13 dropped 0 items 13
order 13,12,11,10,9,8,7,6,5,4,3,2,1     # 存储按 seq 倒序，seq 严格单调无重复
kinds read,search,search,post,error,post,error,read,read,search,read,read,read
```

```
PASS E14 events.json keeps a strictly increasing sequence and the expected kinds — 12 events, kinds=search/post/error/read
PASS E15 activity paginates by cursor without overlap — total=12, page2=3, cursor=10
PASS E16 activity filters by kind — posts=2, errors=2
PASS E17 xst_activity renders the same page the panel reads — 5/12, first "Searched X for "mock" and read 1 posts."
```

- 文件结构：`{version, seq, dropped, items[]}`，`items[0]` 是最新事件（`seq` 递减），`dropped: 0`。
- 分页：`activity(maxResults)` 返回 `next_cursor`，第二页 3 条且与第一页无交集；面板消费同一 Remote 结果（`E17`）。
- 过滤：`kind=post` 2 条、`kind=error` 2 条，与 E09/E10 的审批两路一一对应。
- `E19` 证明 `disconnect` 清凭据但保留历史（events 12 → 13）。

---

## 3. 构建产物被 DSH 加载 / Client 注册

### 3.1 安装

`plugin_manager install_bundle`（`target=link:/home/node/dsh-work/x-studio`）返回：

```json
{"stage":"enable","target":"dsh-x-studio","enabled":true,"changed":true,"application":"failed",
 "bundle":"dsh-x-studio","version":"0.1.0",
 "error":{"code":"operation-error","diagnostic":"dsh: warning: 1 entry did not activate\nx-studio (dsh-x-studio): pending (waiting for services: required, optional)"}}
```

包本身装成功（pnpm exit 0，`dsh-x-studio <- ../../../dsh-work/x-studio`），`~/.dsh/profiles/web/package.json` 的 `dsh.profile.bundles` 与 `dependencies` 均已写入；宿主重启后该条目仍是 **pending**。

验证取证完成后已执行 `plugin_manager remove_bundle target=dsh-x-studio`（返回 `{"stage":"remove","changed":true,"application":"applied"}`），`~/.dsh/profiles/web/package.json` 已无 `x-studio` 痕迹（`grep -n x-studio package.json` → 空），以免用户每次启动都看到 pending 警告。**t10 修复 F1 后重装即可复现第 3、4 节证据。**

### 3.2 F1（阻塞级）：`inject` 声明形状错误 → Host 永不 ACTIVE

- `src/service.ts:149`
  ```ts
  static inject = { required: ['tools'], optional: ['approval', 'remoteAccess', 'typert'] }
  ```
- cordis 的对象形 inject **不是** `{required, optional}` 语义：`/opt/dsh/node_modules/@deepseek-ai/cordis/src/registry.ts:19` 定义为 `Inject<M> = (keyof M)[] | { [K in keyof M]?: M[K] }`，`registry.ts:71-87` 的 `Inject.resolve` 把对象**每个 key 当服务名**、value 只当 intercept 配置。于是解析出两个不存在的服务：`required`、`optional`。
- app-boot 的 pending 诊断（`/opt/dsh/node_modules/@deepseek-ai/dsh-app-boot/src/index.ts:1147-1152`）如实打印 `waiting for services: required, optional`。
- 复现探针（不动产品代码）：`/tmp/xs-probe/probe.mjs` = `new Context()` + `ctx.provide('tools', …)` + `ctx.plugin(default, {mock:true,…})`，读 `fiber.state`：
  - 原样 `lib/index.js` → `state 0 xStudio false`（0=PENDING）
  - 同一字节副本仅把 inject 改为 `["tools"]` → `state 2 xStudio true`（2=ACTIVE）
  - 输出：`docs/verify/inject-probe-original.txt`、`inject-probe-patched.txt`
- 后果：插件加载即失败，**9 个 `xst_*` 工具全部不注册**（`cordis_inspect` 的 `Tool.listTools` 共 89 项，grep `xst_` = 0），Remote 方法不可调用。

### 3.3 Client 侧：注册与渲染均正常

- 宿主 boot 图（GET `/` 的 `__DSH_BOOT__`）已包含客户端包：
  `{"id":"dsh-x-studio","url":"plugins/??dsh-x-studio/client.js&rev=be515dc6329d","inject":["@deepseek-ai/dsh-client-ui-primitives"],"immediately":true,…}`
- 该 URL 200、69,539 字节，`__ModuleLoader__.load({id:'dsh-x-studio'…})` 内声明 `main`、`sidebar.panellist`、`settings.section` 三个座位。
- 侧栏出现条目 **Bread**（`sidebar.panellist` 生效）；主区可渲染
  `<section class="xst-panel" aria-label="Bread">`（位于 `<div data-slot="main">`），见 `docs/verify/gui-panel.html`。
- 说明：源码里的座位名 `main` / `sidebar.panellist` / `settings.section` 与宿主 slot-catalog 一致，**运行时注册成功**，不是"源码声称"。

---

## 4. 浏览器可用性（可视化证据）

工具：本机 `/usr/lib/chromium/chromium` headless（`--remote-debugging-port=9444`，一次性 `--user-data-dir=/tmp/xs-gui-profile`），驱动脚本 `/tmp/xs-probe/gui-check6.mjs`（CDP：`Page.navigate` → `Runtime.evaluate` 派发 PointerEvent → `Page.captureScreenshot`）。

步骤与观察：
1. 打开 `http://127.0.0.1:3083/?token=…`（回环直连；`dsh.cationapp.com` 在容器内无解析/无 Host 映射，直接 https 会 401）。
2. 先关闭 dsh-purge 的 "User notice" 弹窗（勾选 + `I understand — continue`），否则它盖住整个界面（`gui-01-home.png`、`gui-02-panel.png`）。
3. 侧栏点击 **Bread**：`element.click()` 不够，需向 `span.hHd-Xa_panelTitle` 派发完整 `pointerdown→mousedown→pointerup→mouseup→click`。
4. 主区渲染面板：标题 `Bread` / `X Studio`；右上 `Refresh` 与 `Pull from X`（均 disabled，`title="Reading new activity from X costs money"`）；筛选 tab `All / Posts / Searches / Reads / Errors`；三张骨架卡；底部 `$0.000 spent  showing 0 / 0`。

截图：
- ![](gui-03-bread-panel.png) `docs/verify/gui-03-bread-panel.png`（面板已打开）
- `docs/verify/gui-04-bread-panel-20s.png`（20s 后仍为骨架）
- `docs/verify/gui-dom.txt`、`docs/verify/gui-panel.html`（DOM 原文）

### F2（中）：Host 不可用时面板无错误态/超时

等待 20s 后仍是 3 条骨架、无 error 卡、无 console error、无未捕获异常（`Log.entryAdded` + `Runtime.exceptionThrown` 均空）。原因是 Remote 调用永挂（Host 条目 pending），而面板只有 loading/empty/error 三态中的 loading，没有超时兜底 → 用户看到的是"永远在加载"。
建议：`feedList`/`state` 调用加 8–10s 超时，失败后落到 error 卡并提示"Host 插件未激活（见 pending 诊断）"。这是 UI 侧健壮性问题，**不是 F1 的替代**——F1 修好后本不会触发。

---

## 5. 令牌泄漏检查

```
$ grep -cE "access_token|refresh_token|Bearer [A-Za-z0-9._-]{10,}" /tmp/dsh-web.log docs/verify/e2e-host-run.log docs/verify/e2e-host-run.json
0
0
1        # 唯一命中：字段名 "has_refresh_token": true（布尔）
```

- `test/e2e/run-host-e2e.mjs:439` 起对 `events.json`、`usage.json`、`state`、`activity` 全量扫描两个 secret，`E18` 通过；`auth.json` 权限 0600。
- 面板 DOM（`gui-panel.html`）与截图均无令牌/密钥字段。
- 本次全部使用 Mock 令牌（`mock-access-…`），**未接触真实 X 账户**。

---

## 6. 结论

| 项 | 结论 | 证据 |
|---|---|---|
| 1 工具链（连接/me/search/post/审批/退避） | **通过** | E01–E13 |
| 2 事件文件（顺序/分页/过滤） | **通过** | E14–E17、`events.sample.json` |
| 3 安装 + Client 注册 | **部分通过**：Client 侧 OK，Host 侧 pending | F1、boot 图、`gui-panel.html` |
| 4 浏览器面板 | **部分通过**：渲染 OK，数据不可用（F1 连坐）+ F2 | 截图 03/04 |
| 5 令牌泄漏 | **通过** | grep、E18 |

阻断项：**F1**（`static inject` 形状，一行改动即可，建议 `static inject = ['tools']` 并把可选服务在 `apply` 内用 `ctx.inject([...], cb)` 或 `ctx.get()` 惰性获取）。**修 F1 前不得进入打包/交付**。

非阻断：**F2**（面板缺超时/错误态）、备注 F3（`dsh.cationapp.com` 在容器内需回环 + Host 头访问，验证脚本应走 `127.0.0.1:3083`）。

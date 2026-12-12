# t9 客户端修复记录（F2 / B1 / H5 / M14）

修复范围：`src/client/**`、`test/client-timeout.mjs`、`package.json`（新增 `test:timeout`）。Host 侧未改动。

## F2 — Remote 不可用时面板永挂骨架（审查=e2e-report「20s 后仍三张骨架」）

**根因**：`feedList` / `state` 直接 `await`，Host 半天不回也没有任何兜底，`phase` 停在 `loading`，面板只能画骨架；`host === 'unknown'` 时同样没有出口。

**修法**（`src/client/controller.ts`）：

- `REMOTE_TIMEOUT_MS = 9_000`，新增 `bounded()`（`Promise.race` + `clearTimeout` in `finally`），所有 Remote 读（`state`、`feedList`、`feedRefresh`、`connect`）都过它；超时给 `XST_NETWORK` + `retryable: true` 的形状，unshelved 定时器在成功分支清掉，不会泄漏。
- 新增 `snapshot.feedError`，读失败落成"可重试卡片"（`panel.tsx` 在 `items.length === 0 && feedError !== null` 分支渲染 `panel.error.title` + `panel.error.stopped` + 重试按钮），不再退化成「空列表 + 拉取邀请」。
- `HOST_PROBE_MS = 4_000`：`start()` 在 `remote` 缺失时起一个一次性探针，到点仍无绑定就 `host:'absent'`（渲染 noHost 空态），骨架不再是终态。
- 顺带修掉一处真实延迟：`start()` / `refresh()` 原本 `await readState()` 再 `readFeed()`，串行把首屏等待翻倍；两个读互不依赖，改为并发（否则超时预算要 18s 才轮到 feed）。
- `refresh()` 入口清 `feedError`，重试不会带着旧错误。

**证据**：`npm run test:timeout` → 6 项针对性断言（见下）；E2E 复现路径：Host 未装/被 kill → 9s 内 `XST_NETWORK` 卡片，不再无限骨架。

## B1 — 授权页最多开一次（Blocker）

**根因**：`watchAuth` 每 `AUTH_POLL_MS = 1500` 读到 `pending` 就 `openExternal(state.authorize_url)`，`AUTH_WATCH_MS = 5min` → 最多 200 次 `window.open`；且 `connect()` 自己还会开一次，同一轮双开。

**修法**：

- `watchAuth` 改为**只读状态、绝不开页**：只处理 `connected`（清 `pendingAuth`、刷 feed）与 `disconnected|expired`（停表、清 `pendingAuth`），`pending` 继续静默轮询。
- `connect()` 拿到 `pending` 后：`emit({pendingAuth:{url,expiresAt}})` + 恰好一次 `openExternal()`，随后 `readState()` 回读（顺带取回 `mock` 标记，`ConnectResult` 的 pending 臂不带该字段）。
- 面板 `pending` 态不再只有「重试」：渲染真实 `<a href={pendingAuth.url} target="_blank" rel="noopener noreferrer">`（`panel.empty.openAuth`，样式 `.xst-linkbutton`），弹窗被浏览器拦掉时用户按一次链接即可，不会触发自动开页。

**证据**：`test/client-timeout.mjs` 断言 `connect` 后 `opens=1`、轮询 5s 后仍 `opens=1`、`pendingAuth.url` 保留。

## H5 — 设置卡不得回填/展示 client_secret（High）

**核对**：`grep -rn "client_secret\|clientSecret\|access_token\|refresh_token\|code_verifier" src/client/` → 0 命中；`grep -c` 同一组词在 `lib/client.js` → `0`。卡片只渲染 `client_id / callback_port / mock / post_approval / cost_confirm` 五个控件（`settings.tsx:99-101` 起）。

**加固**：新增 `EDITABLE_FIELDS` 白名单（`settings.tsx:93`），`set()` 先判白名单再 `form.set()`（`:121-122`）——即使将来有人给卡片加控件，凭据字段也无法经由这个 surface 写回或双向绑定；`config.value` 里的其余键一律不读不渲染。

**残余**：secret 是否会出现在 `config.value` 的**载荷**里属于 Host 侧（`src/config.ts` schema 投影），已由 host-dev 认领；客户端到此为止没有任何读取点。

## M14 — 面板拉取 $0.02 需显式确认（Medium）

**根因**：`pull()` 直接 `feedRefresh({pull:true,max_results:20})` = 20 × owned $0.001 = $0.02/次，一次误点即花钱。

**修法**：两段式。

- `snapshot.armedPull` + `pullCostUsd`（`PAGE_SIZE × DEFAULT_PRICES.owned_post_read_usd`）+ `pullRows`；`pull()` 只武装并起 8s 自动解除计时器（`PULL_CONFIRM_MS`），`confirmPull()` 才真正调用，`cancelPull()`/超时/`detach`/`dispose` 都清计时器。
- UI：武装后按钮变 `variant="solid"` 且文案为 `panel.pullConfirm`（含 `$0.02`），旁边出现 `panel.pullCancel`；头部下方多一条 `role="status"` 的 `panel.pullArmed`（「再点一次确认：本次从 X 读取 20 条，约 $0.02」）。

**证据**：`test/client-timeout.mjs` 断言首点 `calls=0 armed=true`、价格 `0.02`、取消 `calls=0`、确认后 `calls=[{pull:true,max_results:20}]` 且仅一次、无视 8s 后自动解除。

## dropped 口径落地（底部「已丢弃 N 条」）

**t8 后已按声明类型直读**：`FeedPage.dropped` 进了契约（`src/shared/types.ts:97`），`controller.ts:254/362` 直接搬 `page.dropped` / `result.dropped`，先前的 `droppedOf()` 防御式取值与其 `as` 收窄已删除。footer 仅 `dropped > 0` 时渲染 `panel.footer.dropped`（`LOCAL_LOG_LIMIT = 2000` 来自契约常量，不硬编码），0 时整行不出现。

## t8 的另外两处契约变更（客户端跟改）

- `PostCreateResult.approval` 由两态改为三态 `'allowed-once' | 'panel-confirmed' | 'disabled'`，`PostCreateRequest` 增补 `confirmed?: boolean`（`src/client/contract.ts:118-136`）。客户端自身不发帖（`postCreate` 仅工具路径使用），此处只保证契约镜像不漂移。
- `openExternal` 改为读 `globalThis.window`（host-dev 改，为无 DOM 单测）；`test/client.test.ts` 新增 B1/M14 两条用例，与本文件的 `test/client-timeout.mjs` 互补：本文件 16 条覆盖超时/无宿主/单次开页/两段式/重开一致，host-dev 的 2 条锁住同一规则。

## 保持项（回归）

- `expired` 两种 reason 文案仍在：`panel.expired.refresh_rejected` / `panel.expired.scope_missing`，由 `panel.tsx:290` 的 `t(\`panel.expired.${reason}\`)` 选取。
- 五档筛选未动：`all | post | search | read | error`。
- 主题全部走既有 `--dsw-alias-*` token；新增样式仅 `.xst-armed`、`.xst-linkbutton`、`.xst-foot-warn`，无新色值。
- 重开一致：controller 由 `apply()` 创建一次（`src/client/index.ts:44`），`dispose` 只在插件卸载时触发，面板卸载只解订阅 → 重开读回同一快照（测试断言 `after === before`）。

## 命令与结果

| 命令 | 结果 |
| --- | --- |
| `npm run typecheck` | 通过（宿主 + 客户端两套 tsconfig） |
| `npm run build` | `lib/index.js + lib/client.js` |
| `npm run smoke:client` | 3 seats（main / sidebar.panellist / settings.section） |
| `npm run test:timeout` | 16/16 |
| `npm test`（宿主 89 项） | 88 pass / 1 fail：`test/backoff.test.ts:69`「a far reset is clamped to fifteen minutes」期望 2700000 实得 900000 —— Host 侧 backoff 上限改动中间态，与本次客户端改动无交集，未触碰 |

## 遗留

- `dropped` 仍缺声明：若 Host 后续把 `feedListRemote`/`feedRefreshRemote` 返回类型写成 `FeedPage & {usage; dropped}`，可删掉 `droppedOf()` 里的防御式取值（纯类型放宽，行为不变）。

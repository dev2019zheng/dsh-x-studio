# t11 — 客户端对齐 Host 终版契约

对照 t8 之后的契约真值逐条复核。结论：**三处需要改（其中一处是真实 UX 缺陷），一处只需记录无需改**。

## 1) `FeedPage.dropped` —— 已删防御式读取

**改了什么**：`droppedOf()`（`typeof === 'number'` 守卫 + `as` 收窄）整段删除；`src/client/controller.ts:254/362` 直读契约字段 `dropped: page.dropped` / `dropped: result.dropped`。

**没改什么**：隐藏规则不变 —— `snapshot.dropped` 仍只在 `> 0` 时由 footer 渲染 `panel.footer.dropped`（「已丢弃 N 条（本地记录上限 2000）」），`0` 时整行不出现。

**证据**：`grep -c droppedOf src/client/controller.ts` → `0`；`grep -n "dropped:" src/client/controller.ts` → `49/144/254/362`（类型、初值、feedList、feedRefresh）；`FeedPage.dropped` 声明在 `src/shared/types.ts:97`。

## 2) `PostOutcome.approval` 三态 —— 客户端无渲染点，仅契约镜像

**核对**：`grep -rn "approval|skipped" src/client/` 除 `post_approval` 配置项与 `settings.approval` 文案外，只有 `contract.ts` 的类型声明。客户端**不发帖**（`postCreate` 只走工具路径），面板与事件卡没有任何 approval 渲染，所以没有「按三态显示」的展示层要改。

**改了**：`src/client/contract.ts:133-137` 的镜像类型由过期两态 `'allowed-once' | 'skipped'` 换成 `'allowed-once' | 'panel-confirmed' | 'disabled'`，并给 `PostCreateRequest` 补 `confirmed?: boolean`（`:118-126`）。这不是功能改动，是为了让这份 `XStudioRemote` 声明与 `src/service.ts:122` 的 `PostApproval` 一致 —— 上一个人若照旧声明写面板发帖，会在 `'skipped'` 上踩空。

**证据**：三态声明与 Host `src/service.ts:122` 逐字一致；`'skipped'` 在 `src/client/` 零命中（上面的 grep 只剩两处文档字符串）。

## 3) `client_secret` → `client_secret_env` —— 卡片不报错，且把新字段讲清楚

**核对**：Host `src/config.ts` 的 zod schema 里已无 `client_secret`（只在原始 `Config` 接口与解析兜底里保留回读），新键是 `client_secret_env`（`:78`）。客户端此前的 `XStudioConfig` 只有五个可编辑键 + `pricing`，渲染时逐个 `values?.<key>` 取值 —— 字段消失不会抛错、也不会渲染空行（没有遍历 key 的渲染逻辑）。

**改了两处**：

- `XStudioConfig` 增补只读键 `client_secret_env?: string`（`contract.ts:160-166`，注明"只读，密钥本身不出 Host"）。
- 设置卡片在 Client ID 下方按条件渲染一行提示（`settings.tsx:156-162`）：仅当 `client_secret_env` 非空时显示「客户端密钥从环境变量 `{env}` 读取（不在浏览器与本卡片中出现）」。这行只暴露**变量名**，不暴露值，也让"密钥从哪来"从隐性变显性。

**证据**：`grep -rn "client_secret" src/client/` → 只有 `client_secret_env` 三处（`settings.tsx:156/160`、`contract.ts:166`），**没有裸 `client_secret`**；`EDITABLE_FIELDS` 白名单仍为五键，`client_secret_env` 不在其中，卡片写不回去。

## 4) M15 闩锁 —— 面板曾给出**无法奏效的"重试"**，已修

**Host 事实**（读码，非推测）：`src/service.ts:851` 只在 `failure.code === 'XST_TOKEN_REVOKED'` 时置 `refreshRejected = true`（`:850-851`），闩锁后 `:787/:800` 直接返回旧记录/null 不再打 X；**只有成功重新授权（`:903`）或主动 disconnect（`:322`）会清除闩锁**。

**原本的误导态**：`panel.tsx` 的 `expired` 分支把 action 给成了 `retry`（`actions.refresh()` → 只是重读 state/feed）。闩锁下这条路永远不可能恢复，文案还写着「点「刷新」重试，或到设置重新连接」—— 把唯一有效的动作藏在另一个页面。

**修法**：

- `expired`（两种 reason 都算）与 `disconnected{reason:'revoked'}` 的主按钮改为 **`actions.connect()`**，文案 `panel.reconnect`（重新授权 / Reconnect，`variant="solid"`）。
- `panel.empty.expiredHint` 改写为「授权一旦失效只能重新授权才能恢复；点下面的按钮会重新打开授权页，本地时间线记录不受影响」—— 去掉"刷新可重试"的错误暗示，并明确记录不会丢（与 Host 的 `keep_events` 行为一致）。
- 只读失败（`feedError`）仍走原来的「重试」按钮，两类动作不再混用。

**不是"无法恢复"态的证据**：`expired` 只由 `refresh_rejected`（invalid_grant 闩锁）与 `scope_missing` 触发，两者都能被 `connect()` 解除；按钮就在当前空态上，用户不需要猜路径。

## 没改的东西（有意保留）

- 五档筛选、`expired` 两种 reason 的 `panel.expired.*` 文案键、`settings.reason.*` 全表。
- B1 单次开页、M14 两段式、F2 9s 超时/无宿主 4s 探测：本任务未触碰（`test/client.test.ts` 2/2、`test/client-timeout.mjs` 16/16 复跑均绿）。
- 主题仍只用 `--dsw-alias-*`；本轮未新增样式规则。

## 命令与结果

| 命令 | 结果 |
| --- | --- |
| `npm run typecheck` | exit 0（宿主 + 客户端） |
| `npm run build` | exit 0，`lib/index.js + lib/client.js` |
| `npm run smoke:client` | exit 0，3 seats |
| `npm run test:timeout` | exit 0，16/16 |
| `node --experimental-transform-types --test test/client.test.ts` | exit 0，2/2 |
| `npm test`（整仓） | exit 0，**119 passed / 0 failed** |

## 遗留

- `PostOutcome` 的三态目前只有工具路径会产生；若将来做面板内 composer，`XST_APPROVAL_REQUIRED` 的 `retry_with = { confirmed: true }` 要当一等字段接（现在 Notice 只渲染 `code/message/retry_after_ms`）。
- 设置卡只命名 `client_secret_env`，不校验该变量是否真有值；要校验得由 Host 暴露"secret 已解析"的只读标志，属契约扩张，未做。

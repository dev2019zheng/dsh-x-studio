# dsh-x-studio 代码审查（t7，独立审查，未修改源码）

| 项 | 值 |
|---|---|
| 审查对象 | `/home/node/dsh-work/x-studio`（`src/` 26 文件 / `test/` 8 文件 / `mock/` 2 文件 / `lib/` 构建产物） |
| 审查范围 | Host 半（config / service / tools / store / x.* / shared）+ Client 半（index / contract / controller / panel / settings / locales / style）+ 打包元数据 + 文档契约一致性 |
| 方法 | 逐文件读源码 → 与 `docs/api-contract.md` / `docs/design.md` 对表 → 跑全部脚本与测试 → 静态核验座位、externals、构建产物 |
| 结论 | **不可作为「已验证通过」放行**：1 个 blocker + 4 个 high 必须修；medium 里 M1/M2/M9/M13/M15 属契约、计费或错误分类偏差，建议同轮修 |
| 未覆盖 | 真实 X 端点（无凭据，按 D6 不触网）、浏览器实渲染视觉、安装后座位可见性、Windows 平台、>2000 事件压力 |

统计：blocker 1 / high 4 / medium 15 / low 11 / 已验证通过 12 组。

> 修订记录：初判的 H3（刷新失败锁死）在核对 `service.ts:297/721/791/848` 后降级为 M15——`connect()`/成功刷新/新授权都会复位 `refreshRejected`，不是「永久」，但错误分类与恢复路径仍有缺陷，见 M15。

---

## 0. 本轮已跑通的验证（基线）

| 命令 | 结果 |
|---|---|
| `npm run build` | exit 0；`lib/client.js` 69,518 B、`lib/index.js` 101,615 B、`lib/mock/x-server.mjs` 47,686 B |
| `npm run typecheck` | exit 0 |
| `npm test` | `tests 89 / pass 89 / fail 0`（2624 ms） |
| `npm run smoke` | `smoke: PASS (8/8)`（mock 起于 127.0.0.1 临时端口；`GET /2/users/me`→@mockdev；search 1 帖且作者已展开；无链接发帖 id `1900000000000000001`；带链接发帖 `$0.200 gate, urls=1`；`GET /2/tweets/:id` 单对象含 author_id；坏 token→401+`www-authenticate`；`__mock/state` created_posts=2） |
| `npm run smoke:client` | `client smoke: 3 seats (main, sidebar.panellist, settings.section) — ok` |
| `grep -c "access_token\|refresh_token\|client_secret\|code_verifier" lib/client.js` | `0` |

这六条说明：**构建、端到端 mock 全链路、座位注册、类型、单元测试都是绿的**。下面的问题不是「跑不起来」，而是「跑起来之后语义不对」。

---

## 1. Blocker

### B1 授权流程会打开成百上千个标签页
`src/client/controller.ts:219-243`（`watchAuth`）+ `:302-303`（`connect`）

```ts
// connect()
await this.startWatch(token)                      // 302
this.watchAuth(token, Date.now() + AUTH_WATCH_MS) // 297
...
if (state.status === 'pending') this.openExternal(state.authorize_url)  // 303

// watchAuth(): 每 AUTH_POLL_MS=1500ms 读一次 state
if (state.status === 'pending') { this.openExternal(state.authorize_url); continue }  // 231
```

`watchAuth` 的轮询目的是「等用户在浏览器里授权完，好把状态切成 connected」，但它在 `pending` 期间**每 1.5 秒又调一次 `window.open`**。`AUTH_WATCH_MS = 5 * 60 * 1000` → 最长 **200 次** `window.open`。浏览器要么弹 200 个标签，要么弹「允许弹出窗口？」拦截框——用户看到的是「点了连接，弹窗被拦了」，而授权其实已经发起。

**影响**：连接是面板的第一个动作，这一步坏等于插件不可用。
**修法**：轮询分支只读 state 不触发跳转；跳转只在 `connect()` 里做一次（或用 `openedFor` token 去重）。另外 303 与轮询并发时也存在双开，去重后一并解决。

---

## 2. High

### H1 Remote 路径的发帖审批闸门恒定失效
`src/service.ts:671-684`（`postCreateRemote`）→ `:993-1006`（`askApproval`）

```ts
// postCreateRemote
this.assertAccess()
return await this.post({ text, replyTo, quoteOf, confirmCost })   // 没传 exec
// askApproval
if (exec === undefined || exec.agent === undefined || approval === undefined) return 'skipped'  // 994
```

工具侧（`src/tools.ts:405-412`）会把 `exec` 传下来，所以 `xst_post` 的审批是有效的；但同一业务动作的 Remote 入口 (`xStudio/postCreate`) 不传 `exec`，`post_approval: true` 被静默绕过，返回的 `approval` 字段还写 `'skipped'`。契约 §3.7 明确「走 approval 开关」。

**影响**：任何客户端（面板以外的 UI、未来的桌面壳）经 Remote 发帖都没有二次确认；`$0.200` 的链接帖尤其危险。
**修法**：`post()` 内部自己做「必须审批」的判定，而不是依赖调用方传 `exec`；`postCreateRemote` 传 `{ agent: exec?… }` 或新增 `alwaysApprove` 形参。审批不可用时应当是「拒绝」而不是「跳过」。

### H2 没有挂 `remoteAccess` 时鉴权是空操作
`src/service.ts:1027-1033`

```ts
private assertAccess(): void {
  const access = this.ctx.get('remoteAccess')
  if (access === undefined) return            // ← 没有就放行
  if (!access.allows({ kind: 'global' })) throw new XstError('XST_ACCESS_DENIED', …)
}
```

语义上是「没有鉴权服务就不鉴权」。DSH web 档位通常挂了它，所以现在看起来没事；但这是一条**默认放行**的鉴权路径，一旦 profile 变化或依赖注入顺序变化，7 个 `@Remote` 方法全部裸奔。

**修法**：`undefined` 时 `throw new XstError('XST_ACCESS_DENIED', …)`（契约 §3 也应写明「依赖缺失 → 拒绝」）。

### H3 → 已降级为 M15

见 §3 表格 M15（核对 `service.ts:297/721/791/848/803` 后判定：可复位，不是「永久锁死」）。

### H4 回环回调收到任何 `/callback` 请求就结束授权
`src/x/oauth.ts:142-166`（`settle(result)` 在 165 行）

```ts
if (url.pathname !== CALLBACK_PATH) { 404; return }   // 非 /callback 安全
const result = { …code/state/error… }
response…(ok ? 200 : 400)
settle(result)                                        // ← 165 行，先 settle
```

`/callback` 上**只要没有 `code` 也没有 `error`** 也会 `settle({error: undefined, code: undefined})`：浏览器预取、安全软件探活、本机其它进程对 56131 的一次 GET，都会让授权提前以「拿不到 code」结束。`state` 是在 `settle` 之后的 `settleAuthorization` 里才比对的（`service.ts` 的 `finishAuthorization`），所以**校验顺序也反了**。

**影响**：授权随机失败且报错方向误导（用户看到「授权未获准」但其实没人点过拒绝）。
**修法**：`/callback` 上要求 `state` 存在且匹配 → 不匹配回 400 且**不 settle**；只有 `state` 匹配且 (`code` 或 `error`) 存在才 settle。响应头补 `Cache-Control: no-store`。

### H5 `client_secret` 随配置快照下发到浏览器
`src/config.ts:71`（schema 里有 `client_secret`）+ `src/client/settings.tsx:99-101`

```ts
const form = useForm(…)        // 99
const values = config.value    // 101 ← 整个命名空间配置对象
```

客户端只渲染了 `client_id / callback_port / mock / post_approval / cost_confirm` 五个字段，但 `config.value` 是**完整解析后的配置**，`client_secret` 在对象里，随 `configForms` 的 value 一起到了浏览器进程。契约 §3.1 只承诺「token 不出现在 Remote 结果」，对配置面没提；而 `client_secret_basic` 是允许的认证方式之一，所以这条路径上「机密客户端」等于把 secret 交给前端。

**影响**：devtools / 内存里能拿到 secret；多用户共享一台 DSH web 的部署下尤其糟。
**修法**（任一）：① 从 `ConfigSchema` 移除 `client_secret`，改读 `DSH_X_STUDIO_CLIENT_SECRET`；② 或在交给 `configForms` 前做投影，把 `client_secret` 从 value 中剔除（Host 侧内部仍用）。

---

## 3. Medium

| ID | 位置 | 问题 | 修法 |
|---|---|---|---|
| M1 | `src/service.ts:300` | `disconnect()` 无条件 `usage.reset()`，即使 `keepEvents=true`；`XST` 面板文案也没提示「断开连接会清空当月用量统计」 | 拆 `keepUsage` 参数（默认 true），或移出 `disconnect` 由显式动作触发；面板断开确认文案补一句 |
| M2 | `src/service.ts:944` | `chargeReads` 用 `page.ids.length` 计月度读上限，去重后实际只计 `charged.billableReads`（`billableIds` 解构后未使用） | `postReads: charged.billableReads` |
| M3 | `src/service.ts:334` | `me()` 一次用户读（$0.010）按 1 个 **post read** 计入配额；`UsageSnapshot` 里没有 user_read 维度 | 加 `userReads` 计数与展示，或契约明确「配额按资源读计，不分类型」 |
| M4 | `src/service.ts:423→449`、`lookupUser:917-923` | `userTweets` 的 `user_read` $0.010 既没出现在返回的 `cost_estimate` 里，也没写事件；`lookupUser` 用 `postReads: 0` 记账 | `chargeReads` 接受额外 `CostLine[]`，把 user_read 合进 estimate 与事件 |
| M5 | `src/x/api.ts:18` | `USER_FIELDS='username,name'`，从不请求 `profile_image_url` → `AccountSummary.avatar_url` 永远空，面板永远显示首字母占位（`panel.tsx` 头像分支） | `USER_FIELDS` 加 `profile_image_url`（user_read 计费不变） |
| M6 | `src/x/ratelimit.ts:84` | `retry-after` 被 `MAX_WAIT_MS=15s` 截断：服务端说 60s，客户端 15s 后重试 → 连环 429 | `retry-after` 原样遵守（上限由调用方的总预算控制，不在这里压） |
| M7 | `src/config.ts:157` + `src/x/http.ts:265,216` | `base_url` 无 scheme 校验，`Bearer` 直发：配成 `http://任意主机` 就把 access token 发出去（mock 场景需要 http，但应只允许回环） | 非 `https:` 只放行 `127.0.0.1`/`localhost`，否则 `XST_INVALID_INPUT` |
| M8 | `src/x/http.ts:179` | 网络/abort 错误原样 `new Error(String(err))` 上抛 → `XST_NETWORK` 文案可能夹带内部地址，且不区分超时/取消 | 规范化消息（不带 URL），区分 `aborted`/`timeout` |
| M9 | `docs/api-contract.md:278,349-352,382`；`docs/design.md:54-56,125,127,223` | 契约与设计仍写「手写 `src/remote/spec.ts` + `createTypertRemoteInfo` + 客户端 `$mount`」，实现已改 `@Remote` 装饰器 SRC 模式（`docs/host-notes.md:127` 已改口），`src/remote/` 目录**不存在** | 契约 §3/§3.8、design §2/§3 与目录树同步为 SRC 模式；删掉 `$mount`/`TYPERT_REMOTE` 段落 |
| M10 | `docs/api-contract.md:535` vs `src/index.ts`、`src/service.ts:149` | 契约承诺「apply 里检查 `ctx.typert`/`ctx.remote.$mount`，缺失则 warn 并静默不激活」，实际无任何版本/能力门，`typert` 只是 optional inject 且从不读 | 要么实现该门（`try{…}catch` 懒加载或启动自检），要么把契约改成「不做运行时门，靠 peerDependencies 兜底」 |
| M11 | `package.json` | 无 `dependencies` 也无 `peerDependencies`，但 `@deepseek-ai/schemastery`（`src/config.ts:13`）、`@deepseek-ai/dsh-typert-protocol`（`src/service.ts:19`）是 import 级依赖，仅靠 host 提供 | 补 `peerDependencies`（`"*"` 或 `>=0.2.2-rc.5`），让安装器在缺依赖时给出可读错误而不是 `ERR_MODULE_NOT_FOUND` |
| M12 | `package.json` `files` | `files` 列了 `README.md` 与 `LICENSE`，仓库根**都不存在**（`ls` exit 2）→ tarball 缺 MIT 归属文件，与 D1「保留归属声明」直接冲突 | 补 `LICENSE`（MIT + dsh-x-connect 归属段）与 `README.md` |
| M13 | `src/tools.ts:266`、`:330` vs `docs/api-contract.md:154,182` | `xst_search` 本地放行 `1..100`，契约写 `minimum:10`；`xst_user_tweets` 本地 `1..100 def 10`，契约写 `minimum:5, default:20`。0–9 / 0–4 条会本地通过、远端 400，用户看到原始 X 错误而非 `XST_INVALID_INPUT` | 工具 schema 与契约对齐（改一边，别两边都留） |
| M14 | `src/client/controller.ts:261` | 面板「刷新」直接 `feedRefresh({pull:true, max_results:20})`，20 条 owned 读 = $0.02/次，无确认；工具侧的 `cost_confirm` 管不到它 | `pull` 前走与 `xst_timeline` 同一口径的确认（或按钮文案标价 + 二次点击） |
| M15 | `src/service.ts:803`（置位）+ `:721`（`state()` 早退）+ `:297/791/848`（复位点） | **任何**刷新失败都被 `asXstError(error,'XST_TOKEN_REVOKED')` 归类成「授权被吊销」并置 `refreshRejected`，`state()` 随即返回 `expired/refresh_rejected`：5xx、超时、429 与真正的 `invalid_grant` 在 UI 上无法区分，且不点「重连」不会复位（`connect()` 才会清）。不是永久锁死，但错误分类与恢复路径都不对 | `runRefresh` 的 catch 按状态码分类：`400/invalid_grant`→`XST_TOKEN_REVOKED` 且置位；网络/超时/429/5xx→**不置位**、保持 `connected`、只写 `kind:'error'` 事件 + 横幅；`expired` 的 `reason` 在 UI 上分文案（`refresh_rejected` vs `scope_missing`） |

---

## 4. Low

| ID | 位置 | 问题 | 修法 |
|---|---|---|---|
| L1 | `src/client/settings.tsx:162` | 端口校验 `> 1024 && < 65_536` 与 host 的 `1024..65535` 含端点不一致（off-by-one），且输入过程值被丢弃 | 两端统一含端点；输入用 `onBlur` 提交 |
| L2 | `src/store/events.ts:168` | `q` 也匹配 `error.message`，契约 §2.9 只承诺 `summary`/`query` | 改契约或收窄匹配 |
| L3 | `src/tools.ts:477` 附近 | `xst_activity.q` 无长度上限，契约 §2.9 写 `maxLength:200` | 加 `q: z.string().max(200)` |
| L4 | `src/store/events.ts:176` + `src/client/panel.tsx:460` | `cost_total_usd` 是**当页**合计，footer 文案「本页成本」——若契约意图是全局合计则不符 | 契约写明「page subtotal」或返回全局 |
| L5 | `src/x/api.ts` `deletePost`、`XApi.tweet()`；`src/store/events.ts` `dirty`；`src/client/controller.ts:194` | 死代码/死守卫：`deletePost` 无调用方、`tweet()` 仅测试用、`dirty` 从未置 true（`if (this.dirty) return` 永不早退）、`{...(cond ? {} : {})}` 空展开 | 删或补调用与测试 |
| L6 | `src/service.ts:363` + `src/store/events.ts` | `log_query:false` 只作用于 logger，`events.query` 仍逐条落盘（含搜索原文） | 契约写明「落盘不受 log_query 控制」，或同步门控 |
| L7 | `src/client/settings.tsx:251-260` | 价格表无 `<caption>`/`<thead>`/`scope` | 补语义化表头 |
| L8 | `src/client/settings.tsx:201-217` | 断开按钮未披露「会清空当月用量」（与 M1 同源） | 文案补一句 |
| L9 | `src/client/controller.ts:391-394` | `openExternal` 无 scheme 白名单（`authorize_url` 来自 Host，风险低） | 只放行 `https:` |
| L10 | `src/x/oauth.ts:164` | 回环响应无 `Cache-Control: no-store` | 补头 |
| L11 | `docs/verify/` | 该目录为本轮新建；`docs/README` 类索引若存在需登记 | t8 决定是否登记 |

---

## 5. 已验证通过（结论：这些不要再改坏）

1. **PKCE/state**（`src/x/oauth.ts`，`test/pkce.test.ts`）：S256、43 字符 base64url verifier、`stateMatches` 用 `timingSafeEqual`、authorize URL **不含 secret**、`redirectUri` 强制 `127.0.0.1`。
2. **回调路径**：非 `/callback` 一律 404（`oauth.ts:143-147`），不误 settle。
3. **凭据落盘**（`src/store/atomic.ts`、`test/events.test.ts`）：`0600` 权限、写前 `reset()`/`chmod`、`rename` 原子替换、严格读（坏 JSON 不静默吞）。
4. **单飞刷新**（`src/service.ts:801-905`）：并发 401 共享同一个 refresh promise；一起 401 的请求不会各刷一次；rotating refresh token 保留旧值兜底。
5. **事件存储**（`src/store/events.ts`）：上限 2000、`seq` 单调、溢出 `dropped` 计数、`before` 游标分页、`kind` 过滤，`test/events.test.ts` 覆盖。
6. **成本口径**（`src/x/cost.ts`、`test/tools.test.ts`）：读/写单价与官方一致；URL 加价 13.33× 有测试；`settlePostEstimate` 在 `urlCount===0` 时退款并置 `corrected`；`withinMonthlyCap` 3,000,000。
7. **脱敏**（`src/shared/errors.ts:88-119`）：`k=v` 与 JSON token 字段双路掩码；`AccessSnapshot` 只有 `has_*`/`expires_at`/`scopes`。
8. **客户端不含机密**：`lib/client.js` 里 token/secret/verifier 标识符计数 0。
9. **工具面**：9 个 `xst_*` 工具名与顺序与契约一致（`src/tools.ts:116/140/173/196/228/275/340/395/440`），`additionalProperties:false` 全覆盖。
10. **座位**（见 §7）：三个 seat 的 `name/key/id/locale/label` 与 `dsh.client.external` 三条都自洽，smoke 能挡住 externals 漂移。
11. **无障碍与主题**（`src/client/panel.tsx`、`icon.tsx`、`style.ts`）：`aria-label`/`role="status"`/`aria-busy`/`role="article"` 齐；图标 `aria-hidden` + `currentColor`；`style.ts` 无硬编码颜色；有 `prefers-reduced-motion`。
12. **Mock 全链路**（`test/mock-x-server.mjs` 1433 行 + `smoke`）：OAuth/搜索/发帖/带链接加价/单帖查询/坏 token/状态端点全走通，`DSH_X_STUDIO_MOCK=1` 完全离线。

---

## 6. 队长指定判定（两条，给结论）

### 6.1 「没有持久化 `last_error`」是可接受的产品选择还是缺陷？

**结论：作为状态机设计是可接受的产品选择（不需要新增 `last_error` 字段）；但当前实现借由 M15 把瞬时故障标成了 `refresh_rejected`，那一部分是真缺陷，必须按 M15 修。**

`grep -rn "last_error" src/ docs/ test/ package.json` → **零命中**。`src/shared/types.ts:120-124` 的 `ConnectionState` 四臂只用 `reason`（`disconnected: never|user|revoked|missing_client_id`、`expired: refresh_rejected|scope_missing`），`state()` 返回 `Promise<ConnectionState>`。客户端确实已对齐源码：错误走 `feed` 的 `kind:'error'` 记录卡 + Remote 抛错横幅（`controller.ts` 的 `banner`/`actionError` 双 `Notice`），不是 UI 漏渲染。

为什么不建议为此加 `last_error`：`ConnectionState` 是判别联合，每个臂的字段是「该状态下必然存在的事实」；`last_error` 是正交的、跨臂的时间性信息（还带 TTL 问题：多久算旧？刷新成功后要清吗？）。把它塞进联合体会让每个臂多一个可空字段，客户端要处理 4×2 组合，而它表达的信息**已经在事件流里**——`kind:'error'` 记录带 `created_at`/`message`/`request_id`，面板能按时间读，比单一 `last_error` 更可审计。契约 §1 的「错误可见性」应明文写死这条口径：**瞬时错误只经横幅 + `kind:'error'` 事件暴露，不经 `ConnectionState`**。

但同一问题的另一半不是展示问题：M15 让「X 抖了一下」变成「授权被吊销」，用户看到的 `expired / refresh_rejected` 与事实（5xx/超时）不符，且必须手动点「重连」才恢复。所以要求的不是加字段，而是**修 M15（按状态码分类）+ `expired` 时把 `reason` 文案显示出来**（`refresh_rejected` 与 `scope_missing` 在 UI 上是两句话，不能合并成「授权过期」）。

### 6.2 host-dev 的交付说明与源码不一致

**结论：文档缺陷成立，要求 t8 在同一修复轮里改掉，并同步契约与 host-notes，避免下一轮按错口径改。**

证据：`last_error` 在 `src/`、`docs/`、`test/`、`package.json` 全无命中；`docs/api-contract.md:278` 的 §3.1 判别联合也没有它。真正会误导下一轮的漂移点是 **M9 与 M10**：
- M9：契约 §3（278 行）与 §3.8（349-352 行）、design §目录树（125/127 行）仍写手写 `src/remote/spec.ts` + `createTypertRemoteInfo` + 客户端 `$mount`；实现是 `@Remote` 装饰器（`service.ts:594/604/614/624/635/645/670`），`src/remote/` 不存在。`docs/host-notes.md:127` 已经改口成 SRC 模式，但契约与设计没跟上——**两份文档互相矛盾**，这比单一字段笔误危险。
- M10：契约 535 行承诺的启动自检不存在。

t8 的动作清单（并入 M15/M9/M10）：
1. `docs/host-notes.md` 增「错误可见性」小节：瞬时错误只走 banner + `kind:'error'` 事件，不进 `ConnectionState`（含 M15 的状态码分类规则）。
2. `docs/api-contract.md` §3/§3.8 与 `docs/design.md` §2/§3 改成 SRC 模式，删 `$mount`/`TYPERT_REMOTE`/`src/remote/spec.ts` 段落；§3 补「`state()` 之外的错误如何暴露」。
3. §3 或 §3.1 写明「`remoteAccess` 缺失 → 拒绝」（配合 H2）。
4. 删掉或实现 535 行的版本门（配合 M10）。

---

## 7. 静态证据：三个座位与 `main` key（本轮 inspect 通道不可用，以源码结案）

> 环境备忘：本会话 `cordis_inspect_query` 两个问题——页面未连会话时 10s 超时；query 通道把对象型 `input` 序列化成字符串后被拒（`"input" must be an object`）。故动态「运行中三座可见」无法在本会话结案，改静态取证，动态留安装后复核。

### 7.1 `apply()` 里的 `slots.register` 座位参数（`src/client/index.ts`）

| 行 | slot `name` | 标识 | 其他 | 组件 |
|---|---|---|---|---|
| 71-76 | `main` | `key: PANEL_ID`（`'x-studio'`） | `locale: LOCALE_NAMESPACE`（`'xStudio'`）、`inject: () => ({hooks:{panel:controller}, actions: controller.actions})` | `Panel` |
| 78-84 | `sidebar.panellist` | `id: PANEL_ID` | `order: 40`、`locale`、`label: () => t('nav')` | `XStudioIcon` |
| 92-99 | `settings.section` | `id: PANEL_ID` | `order: 60`、`label: () => t('nav')`、`locale`、`inject: () => ({hooks:{panel:controller}, actions, form})`；整体在 `ctx.configForms.whileServed(['x-studio','dsh-x-studio'], …)` 内 | `Settings` |

要点：`main` 用 `key`，另外两座用 `id`；三者的值都是常量 `PANEL_ID`（`contract.ts:170`），所以「同一面板的三个入口指向同一 key」是**结构上成立**的，不是巧合。`settings.section` 在 `whileServed` 内部，配置命名空间不可用时不会注册（正确的降级）。

### 7.2 `dsh.client.external` 三条

`package.json` `dsh.client.external` = `["react", "react/jsx-runtime", "@deepseek-ai/dsh-client-ui-primitives"]`，与 `build.mjs:26` 的 `CLIENT_EXTERNALS` **逐项一致**（client esbuild 用它当 `external`，`sourcemap:'external'`）。`test/client-smoke.mjs` 的 require 表就是这三条，并对任何未登记的 external 直接 `assert.ok(found, 'unexpected external require: '+specifier)` 失败——** externals 漂移会被 smoke 挡住**，这是本仓库最扎实的一条静态约束。

### 7.3 `main` key 唯一性自检

**没有运行时自检。** 唯一性目前靠三件事：
1. 单一注册点：`src/client/index.ts` 只有一处 `ctx.slots.register` 带 `main`（71-76），没有第二个 `main` 注册；
2. `test/client-smoke.mjs` 断言 `registered.length === 3`（多注册一个 seat 会炸）且 `panel.options.key === 'x-studio'`；
3. `PANEL_ID` 是模块常量，不存在动态 key。

风险：按 design D5，DSH 对重复 `key` 是「后者替换前者且不报错」，所以第 1 条只由「人不再加第二个注册」保证，没有机器守。建议一行成本：smoke 里加「`main` 注册个数 === 1」的显式断言（`registered.filter(r => r.name === 'main').length === 1`）；运行时 boot-time assert 可选。

---

## 8. 未覆盖与限制

- **真实 X 端点**：无凭据、按 D6 不触网，所以限流/计费/媒体上传的真实行为未验证；只验证了 mock 等价面。
- **浏览器实渲染**：主题 token 消费、暗色/亮色、侧栏图标视觉、`settings.section` 在真实壳里的位置——需安装后人工看。
- **动态座位可见性**：受 §7 环境问题限制，留安装后连着页面复核三座。
- **`dsh-web-tools`**：不在本机安装树，无法核实，维持「未核实」。
- **压力**：`>2000` 事件、并发写、大 `q` 扫描未压测；`store/atomic.ts` 的 `SerialQueue` 只在单测里串行验证过。
- **平台**：POSIX 权限语义（`0600`/`rename`）只在 Linux 上成立；Windows 未验。

---

## 9. 给 t8 的修复顺序建议

1. B1（授权只开一次）→ 2. M15（按状态码分类，别把 5xx 报成 revoked）+ 6.1 的 `reason` 文案 → 3. H1（审批入口统一）→ 4. H2（缺依赖即拒绝）→ 5. H4（回调先校验 state 再 settle）→ 6. H5（secret 不下发）→ 7. M1/M2/M3/M4（计费与用量口径，影响用户对账单的信任）→ 8. M9/M10/M11/M12/M13（文档与打包一致性）→ 9. 其余 medium/low。

修完请保持 §0 六条命令全绿，并在验收里逐条给「改前/改后」证据。

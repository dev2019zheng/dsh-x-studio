# 安装与回滚（dsh-x-studio 0.1.0）

面向本机（DSH web profile，`0.2.2-rc.5`）。全部步骤只动 profile 与仓库目录，**不需要也不包含任何真实 token**；
本文出现的凭据一律是占位符（`<client-id>`、`<client-secret>`）。

- 安装源：`/home/node/dsh-work/x-studio`（本仓库 / 本地包）
- profile：`~/.dsh/profiles/web`
- 运行时状态：`~/.dsh/x-studio`（`auth.json` / `events.json` / `usage.json`）

---

## 0. 前置检查

```bash
node -v                       # ≥ 22
ls ~/.dsh/profiles/web        # 存在 cordis.patch.yml、package.json、node_modules
cd /home/node/dsh-work/x-studio && npm run build && npm run check:package
```

`check:package` 必须全绿：`lib/index.js`、`lib/client.js`、`lib/mock/x-server.mjs` 齐全，
`cordis.patch.yml` 可读且含 `insert` 条目，`exports` 每个目标文件存在，`icon.svg` 与
`src/client/icon.tsx` 同几何。构建不通过就不要往下装。

---

## 1. 安装

### 1.1 agent / GUI 路径（推荐，一条命令）

```text
plugin_manager install_bundle  target="link:/home/node/dsh-work/x-studio"
```

成功的样子（本机实测原文摘要）：

```json
{"stage":"enable","target":"dsh-x-studio","enabled":true,"changed":true,
 "application":"applied","bundle":"dsh-x-studio","version":"0.1.0"}
```

- `"application":"applied"` = 包已装上**且** Host 条目已激活。
- `"application":"failed"` + `pending (waiting for services: …)` = 装上了但没激活，看 §5。
- 该调用会做三件事：`pnpm add link:<目录>` 写入 profile `dependencies`、把 `dsh-x-studio` 追加到
  `dsh.profile.bundles`、启用条目。任一步失败都会原样返回 `nextStep`。

GUI 等价路径：设置 → 插件 → 安装 → 填本地目录 `/home/node/dsh-work/x-studio`。

### 1.2 CLI 路径

```bash
dsh plugin --profile web add link:/home/node/dsh-work/x-studio
```

然后确认 `~/.dsh/profiles/web/package.json` 里**两处**都到位：

```json
{
  "dsh": { "profile": { "bundles": ["…", "dsh-x-studio"] } },
  "dependencies": { "dsh-x-studio": "link:/home/node/dsh-work/x-studio" }
}
```

`dsh.profile.bundles` 缺失时补上手写一行（`dsh plugin add` 只保证依赖，不保证层列表）。
`patchReload: "live"` 的 profile 改完即热重载，否则重启 `dsh web`。

### 1.3 手工 YAML 路径（不进 bundles）

`~/.dsh/profiles/web/cordis.patch.yml` 用户层追加：

```yaml
- insert:
    - id: x-studio
      name: dsh-x-studio
```

包自带 `cordis.patch.yml`（`dsh.bundle.patch`）。装成 bundle 时这一层会被自动叠加；直接手写条目
是同等效果的显式版本，适合临时试装。注意这条不写 `bundles`，升级时不会被包管理器跟踪。

---

## 2. 验收（装完必做）

```bash
xst_status
```

期望：`ok: true`，且带 `state`（`disconnected` / `pending` / `connected` / `expired`）、`usage`
（`post_reads` / `user_reads` / `usd`）、`pricing`。本机实测该工具在 `install_bundle` 返回 `applied`
后立即可调用。

再确认 Client 半：

1. 侧栏出现一行「X Studio」（图标是一片被 X 切开的吐司面包）。
2. 设置 → 插件 → X Studio 出现设置卡片。
3. 点开面板：Host 未连时显示「未连接」文案与连接按钮，**不是**无限骨架。
4. 浏览器 console 无 `Cannot find module` / `Failed to resolve` —— 若有，说明 `dsh.client.external`
   里的三个外部模块（`react`、`react/jsx-runtime`、`@deepseek-ai/dsh-client-ui-primitives`）被改动过。

配置侧检查（可选）：

```bash
dsh --profile web --dump-config | grep -A3 x-studio
```

---

## 3. 首次试跑（不碰真实账号）

Mock 默认**关**。开它，零成本看效果：

```yaml
# ~/.dsh/profiles/web/cordis.patch.yml
- id: x-studio
  config:
    mock: true
    mock_autostart: true      # 顺带把 Mock X 拉起来（127.0.0.1:56132）
```

或者只给一次环境变量：`DSH_X_STUDIO_MOCK=1 dsh web`。

然后 `xst_me` / `xst_search` / `xst_post` 都能跑通，数据来自 `fixtures/`，`xst_activity` 里能看到
每次调用的「花费」——那是模拟账单，真实账户不扣钱。

---

## 4. 连接真账号

1. 按 `README.md` §2 建 X 应用：OAuth 2.0、Web App、回调 `http://127.0.0.1:56131/callback`、勾 Read and write。
2. 设置卡片里填 `client_id`，**关掉 `mock`**。
3. 点「连接」→ 浏览器打开授权页 → 同意 → 回到本机 `/callback`。
4. `xst_status` 应为 `connected`；`xst_me` 返回你的账号。

机密客户端（可选）才需要 secret，且只从环境变量读：

```bash
export DSH_X_STUDIO_CLIENT_SECRET='<client-secret>'   # 变量名由 client_secret_env 指定
```

`auth.json` 落在 `~/.dsh/x-studio`，权限 `0600`、原子替换。**不要**把它贴进 issue、日志或配置文件。

---

## 5. 排错

| 现象 | 原因 | 处理 |
|---|---|---|
| `install_bundle` 返回 `failed` + `pending (waiting for services: …)` | Host 条目没激活（历史版本 `inject` 写错成 `{required, optional}`） | 升级到含修复的版本；本版 `static inject = ['tools']` |
| 工具列表里没有 `xst_*` | 条目未启用或包未进 `bundles` | 查 profile `package.json` 的 `bundles`；`dsh --profile web --dump-config` |
| 面板显示「未连接宿主」 | Client 半在、Host 半没激活 | 先修 Host（上一行），面板会在 4 秒后明确报出来 |
| 浏览器报模块解析失败 | `dsh.client.external` 被改窄 | 恢复 `react`、`react/jsx-runtime`、`@deepseek-ai/dsh-client-ui-primitives` 三项 |
| 连接报 `missing_client_id` | `client_id` 为空 | 填 Client ID（不是 API Key / Bearer Token） |
| 连接报 `XST_OAUTH_FAILED` + 端口占用 | 回调端口被占 | 换 `callback_port` 并**同步**改门户 Callback URI |
| 连接后立刻 `expired` / 在别处登录后失效 | X 对同一 (app,user) 只留一条活跃授权 | 在此处重新连接（会吊销另一端） |
| `xst_post` 报 `XST_APPROVAL_REQUIRED` | 审批门未放行 | 工具走宿主审批；面板需 `confirmed: true` |
| `xst_post` 报成本相关错误 | 正文含链接（$0.200）未确认 | 显式 `confirm_cost: true`，或去掉链接 |
| 读类报 `XST_QUOTA_EXCEEDED` | 月度 3,000,000 Post reads 到顶 | 等下月，或显式开 `override_monthly_cap`（自担账单） |

日志：`~/.dsh/profiles/web/.plugin-manager/logs/` 下按操作留痕（如本次安装的 `operation-*.log`）。

---

## 6. 升级

```bash
cd /home/node/dsh-work/x-studio && npm run build && npm run check:package
plugin_manager install_bundle  target="link:/home/node/dsh-work/x-studio"   # 重新应用即可
```

`link:` 安装是符号链接，改完源码只需 `npm run build`（产物是 `lib/`），再让 profile 重新加载；
`check:package` 通过再重启/热重载，避免半成品被当成已装好。

---

## 7. 回滚（完整卸载）

三步，缺一不可：

```bash
# 1) 从 profile 移除（GUI 或 agent 工具）
plugin_manager remove_bundle  target="dsh-x-studio"
#    或 CLI： dsh plugin --profile web remove dsh-x-studio

# 2) 清运行时状态（凭据、事件、用量）—— 含令牌，删前确认不再需要
rm -rf ~/.dsh/x-studio

# 3) 确认 profile 无残留
grep -n 'dsh-x-studio' ~/.dsh/profiles/web/package.json ~/.dsh/profiles/web/cordis.patch.yml
```

第 3 步应无输出（若你曾手写 §1.3 的 YAML 条目，手动删掉那三行）。仓库目录本身可以保留，
随时再装回来。

**关于 X 侧**：删本地文件**不等于**吊销授权。要真正撤销，去 X 设置 → Security and account access →
Apps and sessions → 移除该应用的访问权，或在开发者门户里重置 / 轮换凭据。

---

## 8. 本次验收证据

- 安装：`install_bundle link:/home/node/dsh-work/x-studio` → `"application":"applied"`，
  随后 `xst_status` 返回 `ok:true`，验完 `remove_bundle` 已还原（profile 的 `package.json` 与
  `cordis.patch.yml` 均无 `dsh-x-studio` 残留，`~/.dsh/x-studio` 不存在）。
  详见 `docs/verify/install-evidence.md`。
- 打包自检：`npm run check:package` → 全部通过（产物、exports、icon、`dsh` 字段）。
- 回归：`npm run typecheck` 0 error；`npm test` 119 passed / 0 failed；`npm run smoke` 8/8；
  `npm run smoke:client` 3 seats；`npm run test:timeout` 16/16。

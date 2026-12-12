# 打包验收证据（t10，2026-12-12）

对象：`/home/node/dsh-work/x-studio`，`dsh-x-studio@0.1.0`。以下命令均在包根目录执行。

## 1. 门禁

| 命令 | 结果 |
|---|---|
| `npm run typecheck` | exit 0（Host + Client 两份 tsconfig） |
| `npm run build` | `build: lib/index.js + lib/client.js (dsh-x-studio)` |
| `npm test` | **120 passed / 0 failed / 13 suites**（含新增 `test/package.test.ts`） |
| `npm run smoke` | PASS 8/8 |
| `npm run smoke:client` | 3 seats ok |
| `npm run test:timeout` | 16/16 |
| `npm run check:package` | **66 ok / 0 failed → PASS** |
| `npm pack --dry-run` | 34 files / 184.3 kB（unpacked 699.7 kB） |

## 2. `check:package` 覆盖（66 条）

- 产物 12 项：`lib/index.js`、`lib/index.d.ts`、`lib/client.js`、`lib/mock/x-server.mjs`、
  `lib/fixtures/{account,posts}.json`、`cordis.patch.yml`、`icon.svg`、`README.md`、`DETAIL.md`、
  `CHANGELOG.md`、`LICENSE` — 均存在且非空。
- manifest：name/version/license/type；`files` 每项存在；`exports` 五个目标可解析
  （`.`、`./client`、`./icon`、`./DETAIL.md`、`./package.json`）；`dsh.bundle.patch` 可解析；
  `dsh.client.platform=web`；`dsh.client.external` **恰好**三个模块表 specifier；`inject` 含 primitives。
- 客户端 bundle 只 require 那三个外部模块（`require()` 全量扫描）。
- `cordis.patch.yml`：有 `insert`、`name: dsh-x-studio`、`id: x-studio`。
- icon：路径数与 `src/client/icon.tsx` 的 `MARK_PATHS` 一致；5 段几何逐一同时出现在 `icon.svg` 与
  `lib/client.js`（三处不可能漂移）；`viewBox="0 0 24 24"`；`currentColor`；`role="img"` + `aria-labelledby`。
- 客户端 bundle 形状：`window.__ModuleLoader__.load({id:`dsh-x-studio`,factory:require=>{` 开头、工厂正确闭合、
  三个座位 `name: "main" / "sidebar.panellist" / "settings.section"` 均在。
- Host bundle：九个 `xst_*` 工具名均在。
- 凭据护栏：`accessToken` / `refreshToken` / 独立 `client_secret`（`client_secret_env` 除外）/
  `code_verifier` / `Bearer ` 在客户端 bundle 中 **0 命中**。

## 3. 本轮修掉的打包缺陷（Mock 静默不可用）

**现象**：`mock_autostart: true` 装好后点面板，Mock 端点连不上，但没有任何错误。

**根因**：`mock_autostart` spawn `lib/mock/x-server.mjs`（`src/service.ts:1156`），该文件用
`FIXTURE_DIR = <自身目录>/../fixtures`（`test/mock-x-server.mjs:26-27`）→ 解析成 `lib/fixtures`。
`build.mjs` 原先只 `copyFile` 服务本体，**没有拷 fixtures**；服务在首个请求/加载期抛错退出，
而 Host 用 `stdio: 'ignore'` 启动，失败静默。

**修法**：`build.mjs` 把顶层 `fixtures/*.json` 拷进 `lib/fixtures/`；`files: ["lib"]` 自动覆盖发布内容。
另加 `test/package.test.ts` 作行为护栏：启动 `lib/` 里那份 Mock，跑
`POST /2/oauth2/token → GET /2/users/me → GET /2/users/:id/timelines/reverse_chronological`。

**实测（修后，直接对 `lib/` 产物）**：

```
token=mock-access
me_http=200  {"data":{"id":"1234567890","name":"Mock Dev","username":"mockdev","profile_image_url":"..."}}
timeline_http=200 {"data":[{"id":"1900000000000000110","text":"Mock mode is a first-class citizen",
                            "created_at":"2026-12-11T17:00:00.000Z","public_metrics":{…}}, …]}
```

修前 `node lib/mock/x-server.mjs` 会在 `loadFixtures()` 抛 `fixtures/posts.json 必须是非空数组`。

## 4. 交付面

| 文件 | 内容 |
|---|---|
| `README.md` | 安装三条路径、X 应用创建（回调 `127.0.0.1:56131/callback`、scope 四项、Read+write）、13 个配置键、成本与三条闸门、9 工具表、Mock 用法、隐私、开发&验证、已知限制 |
| `DETAIL.md` | 插件详情页：修正了 `xst_home`/`xst_mentions` 两个不存在的工具名（实为 `xst_timeline`）、补 `xst_status`/`xst_activity`、把「Mock 默认开」改为「默认关」 |
| `CHANGELOG.md` | 0.1.0：新增（Host/Client/交付）+ 首发前修复（按 review/e2e 严重度）+ 已知限制 |
| `docs/install.md` | 前置检查、三条安装路径、验收（含本机 `applied` 原文）、Mock 试跑、真账号连接、排错表、回滚三步、X 侧吊销、证据索引 |
| `LICENSE` | MIT + `dsh-x-connect` 归属段 |
| `icon.svg` | 24×24、`currentColor`、与 `icon.tsx` 同几何（check:package 校验） |

## 5. 安装验收（留给 captain）

`plugin_manager install_bundle target="link:/home/node/dsh-work/x-studio"` → 期望 `"application":"applied"`，
随后 `xst_status` 返回 `ok:true`。t8 已用同一路径验过一次 `applied`（见 `docs/verify/install-evidence.md` §1），
本次产物与那次只差 fixtures 拷贝、文档和 `check:package`，Host/Client 逻辑未动。

回滚：`plugin_manager remove_bundle target="dsh-x-studio"` → `rm -rf ~/.dsh/x-studio` →
`grep -n 'dsh-x-studio' ~/.dsh/profiles/web/{package.json,cordis.patch.yml}` 应为空。

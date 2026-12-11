# 多人协作、密钥分工与企业发版指南

开发调试流程见[本地开发与调试工作流指南](local-workflow-dev-guide.md)。

> 文中 `<网关地址>` 形如 `https://gateway.company.example/ai-agent-node`。任何真实密钥、Cookie、账号 UID 都不进仓库、不进聊天，统一放团队密码库或 CI 密钥。

## 1. 两套非对称密钥：各管各的事

先消除一个常见误解：**企业 ZIP 本身是明文压缩包，并没有把插件代码加密。** 项目里用到两套完全独立的**非对称密钥（私钥 + 公钥）**，各自用途与存放位置不同：

- **两把私钥都绝对不要发给同事**，不进 git 仓库、不进聊天、不进打包脚本。
- **两把公钥也都不提交进 git 源码**（`extension/manifest.json` 不含 `key`，`extension/flow-release-defaults.json` 在 `.gitignore` 中被忽略），只在打企业 ZIP 或本机连网关时动态注入。

| | 工作流 Ed25519 签名密钥 | Chrome 固定 ID 公钥 `manifest.key`（RSA-2048） |
| --- | --- | --- |
| 作用 | 给下发的工作流 JSON **盖防伪章 & 验章**（防篡改、防伪造、防降级） | 在 ZIP 阶段按 Chrome 规则**写死扩展 ID**，保证覆盖解压升级不丢本地数据（不做代码加密或包验签） |
| 私钥在哪 | 只在 `ai-agent-node` 服务端环境变量 `PAGELENS_FLOW_SIGNING_PRIVATE_KEY`、`PAGELENS_FLOW_SIGNING_KEY_ID` | 本机/运维一次性生成后**离线存入密码库封存**；打 ZIP 完全不用，仅未来切企业受管 CRX3 自动更新时才用 |
| 公钥去向 | 服务端由私钥自动派生并入库，经 `POST /api/pagelens/flows/keys` 下发 | 存团队密码库 / CI 环境变量 `PAGELENS_MANIFEST_KEY`，打企业 ZIP 时写入包内 `manifest.json` |
| 谁持有 | 服务端运维（私钥）；打包与客户端仅自动拉取公钥 | 全体打包者 / CI（只读公钥） |
| 泄露后果 | 私钥泄露可伪造工作流，需立即轮换 | 公钥本身明文随包公开，共享安全；但**绝不可随意更换**，否则扩展 ID 变更 |

### 1.1 工作流 Ed25519 签名密钥（服务端生成、自动加签）

新环境由服务端运维一次性生成 Ed25519 私钥（PKCS#8 PEM）：

```bash
openssl genpkey -algorithm ED25519 -out pagelens-flow-signing.pem
```

将 PEM 内容和自定义标识注入 `ai-agent-node` 环境变量（K8s Secret / 配置中心）即可，临时 `.pem` 录入后从本机删除：

- `PAGELENS_FLOW_SIGNING_KEY_ID`：自定义密钥标识，如 `plf-prod-20261211`。
- `PAGELENS_FLOW_SIGNING_PRIVATE_KEY`：完整 PEM 私钥内容（单行环境变量可将换行写作 `\n`，服务端自动还原）。

**加签与验签流程：**

1. **服务端发布加签**：发布或同步工作流时，服务端先对声明式 JSON 载荷算 `SHA-256` 得到 `contentSha256`，再将 `channel`、`contentSha256`、`flowId`、`notAfter`、`schemaVersion`、`shellMaxVersion`、`shellMinVersion`、`version` 共 8 个字段按 key 升序拼成规范 JSON，用 **Ed25519 私钥**签出 64 字节 `signature` 入库（`dev` 提升到 `prod` 时因 `channel` 变化会重新签名）。
2. **插件获取公钥**：开发者**不持有私钥，也不手抄公钥**；`npm run dev:company -- --fetch-keys`、`npm run build:company -- --fetch-keys` 或设置页「授权并连接」都会向 `<网关地址>/api/pagelens/flows/keys` 拉取服务端活跃公钥。企业 ZIP 会将公钥与网关地址固化在包内 `flow-release-defaults.json` 并锁定（`locked: true`）。
3. **运行期两段拉取 + 本地验签**：每次启动工作流先调 `resolve` 核对权限与目标版本，仅当本地缓存摘要不一致时才调 `payload` 下载 JSON；随后本地依次校验字节上限（≤ 256 KiB）与 `SHA-256 === contentSha256` → 递归封杀 `code`/`script`/`eval`/`wasm`/`handler` 等可执行字段 → 核对有效期/壳版本/撤回 → 用壳内 Ed25519 公钥调用 WebCrypto `Ed25519` 验证 `signature` → 校验 `serial` 与 `rollbackEpoch` 防重放/防恶意降级。任一关失败直接拒绝执行且不回退旧缓存。
4. **密钥轮换**：由服务端完成，新旧 `keyId` 并存期间插件按信封里的 `signingKeyId` 选公钥；轮换后重新打包或在设置页重新「授权并连接」即可。

### 1.2 Chrome 固定 ID 公钥 `manifest.key`（RSA-2048）

Chrome 不支持在 `manifest.json` 中直接写 `"id"` 字符串，而是固定对 `manifest.key`（Base64 SPKI 公钥）做 SHA-256 取前 16 字节映射成 32 位扩展 ID。若每人各生成一把，会得到不同 ID，导致用户覆盖解压升级时本地配置与数据丢失。团队**一次性**生成一把共用：

```bash
openssl genrsa -out pagelens-ext.pem 2048
openssl rsa -in pagelens-ext.pem -pubout -outform DER | openssl base64 -A
```

第二条命令的输出（一行 Base64 SPKI）即 `PAGELENS_MANIFEST_KEY`：

1. 存入团队密码库，并配置为 CI 环境变量 `PAGELENS_MANIFEST_KEY`（需要本地打包的同事**只共享这串公钥**）。
2. 本机打包前 `export PAGELENS_MANIFEST_KEY='<base64-spki>'`，或写入文件后用 `--manifest-key-file`。
3. `pagelens-ext.pem` 私钥**离线封存进团队密码库**，不给普通开发者、不进仓库、不进 CI。同一把私钥永远对应唯一公钥和唯一扩展 ID；重新执行 `openssl genrsa` 会生成全新 ID，无法还原旧 ID。
4. 此后**禁止更换**；一旦更换，所有已安装用户的扩展 ID 改变。
5. **与 Chrome Web Store（谷歌市场）的区别**：上谷歌市场**不是把本地 `pagelens-ext.pem` 私钥传给 Google**，而是首次上传不带 `key` 的纯净 ZIP，由 Google 生成并托管商店私钥，再从商店后台 `Package → View public key` 复制商店公钥用于本地复现商店 ID。按安全方案，商店版与企业自托管版各自使用独立密钥与扩展 ID，互不混用。

## 2. 权限分工

| 变量 / 能力 | 管什么 | 建议给谁 |
| --- | --- | --- |
| `OPS_DASHBOARD_UIDS` | 访问 `/ops` 管理台（查看审计、授权白名单等） | 开发、运维、测试，按需 |
| `PAGELENS_FLOW_RELEASE_UIDS` | 发布操作：新建/提升到 `prod`、灰度、撤回、上传 ZIP、登记新壳 | 极少数发布负责人，或仅 CI 服务账号 |

> **安全提醒**：`ai-agent-node` 若未配置 `PAGELENS_FLOW_RELEASE_UIDS`，所有具备 `/ops` 权限的 `OPS_DASHBOARD_UIDS` 账号默认均可执行发布、提升 `prod` 与登记壳操作。正式环境务必显式配置该白名单。

推荐解耦：

- **开发自测（`dev`）**：开发者只推 `--channel dev`，授权自己的账号 `--max-channel dev`，不具备 `prod` 发布权限。
- **正式发布（`prod` + 打 ZIP）**：由发布负责人或 CI 完成，凭据存在 CI 密钥中。人员变动时只需改 `PAGELENS_FLOW_RELEASE_UIDS` 或 CI 配置。
- 评审：`prod` 提升前至少一名非作者复核 `dev` 联调清单与 PR。

## 3. 新同事 1 分钟接入

1. `git clone` 仓库，`npm install`。
2. 在 Chrome 加载 `extension/`（`chrome://extensions` → 开发者模式 → 加载已解压）。
3. 让管理员把你的账号加入 `/ops` 白名单，并授权 `maxChannel=dev`。
4. 在设置页打开「版本与远程工作流」，填 `<网关地址>`，登录后点「授权并连接」。
5. 如需命令行配置：`npm run dev:company -- --base-url <网关地址> --fetch-keys --cookie "<cookie>"`，再刷新扩展。
6. 想只用本地代码：点「断开连接」。

## 4. 常用命令速查

| 目的 | 命令 |
| --- | --- |
| 写本机开发配置并拉公钥 | `npm run dev:company -- --base-url <网关地址> --fetch-keys --cookie "<cookie>"` |
| 清除本机开发配置（回本地模式） | `npm run dev:company -- --reset` |
| 打企业包并拉公钥 | `npm run build:company -- --base-url <网关地址> --fetch-keys --cookie "<cookie>" --manifest-key "$PAGELENS_MANIFEST_KEY"` |
| 推单个流程到 dev | `node scripts/sync-flows-to-agent-node.mjs --base-url <网关地址> --cookie "<cookie>" --only-flows <flowId> --version <semver> --channel dev --grant-scope <tenant:user:identify:edition> --max-channel dev` |
| 上传 ZIP 并登记新壳 | `node scripts/sync-flows-to-agent-node.mjs --base-url <网关地址> --cookie "<cookie>" --upload-zip <zip路径>`（强制升级加 `--min-required-version <semver>`） |
| 批量授权 | 在 `/ops`「账号授权与白名单」批量导入四元组 `tenant:user:identify:edition` |
| 只看计划不写入 | 在 sync 命令末尾加 `--dry-run` |
| 全量测试 | `npm test` |

说明：

- `--cookie` 只用于本次请求，不会写入配置文件；也不要写进 shell 历史或脚本。
- 网关使用自签证书时可加 `--insecure`（仅限本机调试）。
- 发布步骤与回退见[发布决策矩阵](local-workflow-dev-guide.md#4-阶段-3prod-发布决策矩阵)。

## 5. 发版检查清单

- [ ] PR 合入 `main`，`npm test` 全绿。
- [ ] 改了插件代码时，`manifest.json` 与 `package.json` 版本同步升级。
- [ ] `PAGELENS_MANIFEST_KEY` 未变（扩展 ID 不变）。
- [ ] ZIP 已上传并登记，侧栏能展示下载链接与 SHA-256。
- [ ] 工作流先灰度 10%，审计日志无异常后再 100%。
- [ ] 需要强制升级时已设置 `--min-required-version`。

## 6. 常见协作误区 FAQ

**Q1：为什么同事没有拿到我的公钥，也能直接发布工作流？**

发布工作流**不需要任何公钥或私钥**——签名是在 `ai-agent-node` 服务端内部用 Ed25519 私钥自动完成的，同事只需网关地址、登录 Cookie 和发布权限即可执行 `sync-flows-to-agent-node.mjs` 或操作 `/ops`。只有**打企业 ZIP 壳**（`npm run build:company`）时，才需要共享 `PAGELENS_MANIFEST_KEY`（RSA 公钥）。

**Q2：需要把私钥发给一起开发的同事吗？**

**绝对不要。** 两把私钥（RSA `pagelens-ext.pem` 与服务端 Ed25519 私钥）都不发给同事。同事日常开发和发工作流什么 key 都不用领；如果同事也要打企业 ZIP，只共享 RSA 公钥 `PAGELENS_MANIFEST_KEY` 即可，Ed25519 公钥由 `--fetch-keys` 自动拉取。

**Q3：大家共用同一把 `PAGELENS_MANIFEST_KEY`，是不是打包就不会冲突了？**

共用 `PAGELENS_MANIFEST_KEY` 只保证**扩展 ID 永远一致**（用户覆盖升级不丢数据）。要彻底避免发布冲突，还必须遵守三条规矩：

1. **只从合入后的 `main` 打包，且发新版必升版本号**：服务端按 `(channel, extension_id, version)` 覆盖更新壳记录，多人在未合并分支用同一版本号上传会互相覆盖。
2. **始终带 `--base-url <目标网关> --fetch-keys`**：自动拉取目标环境的 Ed25519 公钥，不要把测试环境与正式环境的公钥混用。
3. **正式环境登记壳与强升线（`--min-required-version`）收口**：由 CI 或 1–2 名发布负责人统一操作。

**Q4：别人发布的工作流，我的插件能加载吗？**

- **外部伪造的工作流**：绝对加载不了——没有公司 `ai-agent-node` 私钥，Ed25519 验签直接拒绝。
- **团队同事推到同一服务端的合法工作流**：按通道、账号四元组授权与灰度隔离。`dev` 通道仅对授权了 `maxChannel=dev` 的开发账号可见；`prod` 通道仅对已授权四元组可见。

**Q5：两把公钥会提交进插件 git 仓库吗？**

不会。`extension/manifest.json` 不写 `key`，`extension/flow-release-defaults.json` 已被 `.gitignore` 忽略；两把公钥只在打包 ZIP 时动态写入产物，或由开发者本机连接网关时自动拉取。

## 7. 多浏览器 / 指纹浏览器接入与 Bot 定时遥控

同一台电脑安装多个 Chrome Profile 或指纹浏览器（AdsPower、BitBrowser、HubStudio、MoreLogin 等）时，可直接连接同一 `ai-agent-node` 网关接收 Bot 定时采集任务：

1. **各自独立命名**：在每个浏览器侧栏「设置 → 版本与远程工作流」填写唯一的「浏览器名称（`deviceName`）」与「账号槽位（`accountSlot`）」并保存，勾选「接收 Bot 远程定时任务」。
2. **指纹克隆防撞 ID**：插件在 `chrome.storage.session` 维护瞬态 `instanceId`。即使直接克隆指纹环境复制了旧 `deviceId`，服务端检测到同 `deviceId` 出现不同 `instanceId` 并发轮询后会返回 `deviceIdConflict: true`，插件自动重生成独立 `deviceId` 并重报，不会互相抢单。
3. **防拖死短轮询设计**：采用无长连接瞬时短轮询（`POST /api/pagelens/flows/tasks/poll`），空闲期按服务端 `nextPollAfterMs`（默认 60s，大池 >15 台自动拉长至 120s，高负载 180s 或 `429 Retry-After`）走 MV3 `chrome.alarms` 休眠唤醒并叠加 ±15% 随机抖动；服务端心跳落库按 120s 节流，仅在元数据变化或超窗时写库。
4. **Bot 定时调度与多浏览器路由**：在 `ai-agent-node` 新建普通 Bot 并配置 Cron 定时任务，直接调用内置工具 `pagelens_list_devices`（查在线浏览器）、`pagelens_dispatch_flow`（按 `targetDeviceId`/`deviceName`/`accountSlot` 定向派发，多台在线未指定时默认拒绝盲派除非显式 `routing: "any_online"`）和 `pagelens_query_task`（查采集结果与执行浏览器溯源）。插件执行远程任务前仍强制走完整 Ed25519 验签与 `paramsCap` 限流。

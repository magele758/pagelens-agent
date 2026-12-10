# 03 发布渠道、版本更新与 Native Host 分发研究

范围：PageLens（manifest 名 `chrome-auto-agent`，v0.12.1，MV3）对外发布时的渠道选择、更新机制、MV3 合规热更新边界、Native Host 分发。隐私合规与防逆向见同目录其他分册，此处只在与发布强相关处引用。

标注约定：**[仓库事实]** 来自当前代码；**[平台规则]** 来自 Chrome / Edge 官方政策的一般认知，上架前须按当时最新文档复核；**[待核实]** 需实测或查证。

## 1. 结论摘要

1. 对外主渠道：**Chrome Web Store（CWS）为主，Edge Add-ons 同包跟发**；CRX 自托管只作为企业/内测补充，不作为普通用户渠道（Chrome 在 Windows/macOS 上会拦截非商店安装的 CRX）。
2. 仓库**没有任何对外发布能力**：无打包脚本、无 release workflow、无 git tag、无更新清单。唯一的"更新工具" `tools/pagelens-dev-update.mjs` 只服务开发机上的解包扩展，**不能**迁移为用户更新通道（见 §5）。
3. 产品被拆成两半：**扩展（商店分发）+ Native Host（商店无法分发）**。这是对外发布最大的新增工程量：独立安装器、扩展 ID 白名单、版本偏差处理。
4. MV3 热更新结论：**可更新数据，不可更新可执行代码**。需要快速响应电商后台 DOM 变化，只能走"随包 + 加速审核 + 分阶段发布"，或把选择器等做成签名过的声明式数据，由包内固定解释器执行。
5. 发布前必须解决的阻塞项：打包排除清单、`debugger` 等安装期权限的合理性说明、Native Host 的无 Node 依赖分发、扩展 ID 固定。

## 2. 当前仓库的发布相关事实

| 项 | 现状 | 对发布的影响 |
| --- | --- | --- |
| 版本号 | `extension/manifest.json` 与 `package.json` 均为 `0.12.1`，Host 另有 `HOST_VERSION = "1.5.0"`（`native/pagelens-host.mjs`） | 三个版本号手工同步，无单一来源；无 git tag（`git tag` 为空），`CHANGELOG.md` 仍停在 `[Unreleased]` |
| 打包 | 无 pack / zip / crx 脚本；`.gitignore` 仅忽略 `dist/` | 需要新建构建脚本 |
| 包体 | `extension/` 约 21 MB；其中 `tools/`（约 134 个测试与工具文件）、各 flow 的 `tests/`、`*.test.js` 共约 232 个测试相关文件位于 `extension/` 内 | 直接 zip `extension/` 会把测试带进商店包，增大体积与审核面、暴露内部逻辑，必须过滤 |
| 本地私有文件 | `extension/local-development.json`、`extension/local-settings.json`、`extension/apply-local.html` 被 git 忽略，但物理上在 `extension/` 目录 | 从工作目录直接打包会泄露本机配置，须从干净 `git archive` 或白名单构建 |
| 扩展 ID | manifest 无 `key` 字段；解包扩展的 ID 由目录路径决定 | 开发 ID、商店 ID、自托管 ID 各不相同，Native Host 白名单需覆盖全部 |
| 更新监听 | `sw.js` 仅有 `chrome.runtime.onInstalled`；无 `onUpdateAvailable` / `requestUpdateCheck` | 没有"有新版本"提示与升级后迁移钩子的统一约定 |
| 权限 | 安装期：`activeTab, sidePanel, storage, scripting, debugger, contextMenus, unlimitedStorage, offscreen, alarms`；其余（`userScripts, downloads, cookies, nativeMessaging, tabs, history, <all_urls>` 等）为 `optional_permissions` / `optional_host_permissions` | 可选权限设计对审核与"升级即禁用"风险非常有利；但安装期 `debugger` 是高敏感权限，审核重点 |
| CI | `.github/workflows/test.yml`（push main / PR）与 `bombadil.yml`；只跑测试，且检查 `agent-loop-mini.mjs` 是否最新 | 可复用为发布前置门禁 |
| 第三方代码 | `extension/vendor/VERSIONS.json` 登记 marked、DOMPurify、mermaid、pdfjs、katex 的版本与许可证，并有 `test_vendor_versions` | 对商店"代码可读、无远程代码"与许可证合规是加分项，需补 NOTICE |

## 3. 发布渠道对比

### 3.1 Chrome Web Store

- **[平台规则]** 开发者后台需一次性注册费（约 5 美元）与身份/（对付费或敏感场景）验证；可选可见性：公开、不公开（unlisted，知道链接才可装）、私有（指定测试者/组织域）。
- 审核：新上架与带敏感权限（`debugger`、`nativeMessaging`、`<all_urls>`）的扩展通常人工复核更久，常见数天到两周；之后的更新多数几小时到数天，**权限或主机权限增加**会触发更严格复核，且已安装用户会被**暂时禁用扩展直到手动同意新权限**——这是把高敏感权限放在 `optional_*` 的决定性理由，现有设计应保持。
- **分阶段发布**：后台支持按百分比放量（可暂停/回退到上一版本继续放量），适合本产品"改动 DOM 适配易出回归"的特点。
- 单一用途政策：PageLens 定位"侧栏 Agent + 电商运营工作流"，描述需保持单一主旨（页面理解与自动化助手），避免把跨境运营、MCP 网关、Hub 派单罗列成多个独立产品。
- 与 Native Host 的关系：商店只托管扩展。`nativeMessaging` 需在隐私声明与商店描述中明确"本机组件为可选，另行下载"。

### 3.2 Microsoft Edge Add-ons

- **[平台规则]** Partner Center 注册免费；支持直接提交 Chrome MV3 包，API 基本兼容；审核通常数个工作日。侧栏用 `chrome.sidePanel`，Edge 对 `sidePanel` 的支持度与行为需实测 **[待核实]**；`debugger`、`offscreen`、`userScripts` 同样需逐项回归。
- Edge 的 Native Messaging 注册路径与 Chrome 不同（见 §6.3），现有安装脚本**未覆盖 Edge**。
- 建议：同一 zip 提交，用 `minimum_chrome_version` 之外增加 Edge 冒烟清单；若 `sidePanel` 行为有差异，在 Edge 做特性检测并降级。

### 3.3 自托管 CRX / 企业分发

- **[平台规则]** CRX3 由私钥签名，扩展 ID 来自公钥。Windows、macOS 上的 Chrome 稳定版**默认拒绝从商店之外安装 CRX**，仅在受管环境（Windows 域/注册表策略、macOS MDM 配置描述文件）下，通过 `ExtensionInstallForcelist` 或 `ExtensionSettings` 指定 `update_url`（指向 gupdate 格式 XML 更新清单，含 `appid`、`codebase`、`version`）可强制安装并自动更新；Linux 可通过 external extensions JSON。浏览器约每数小时轮询更新清单。
- 适用对象：有 IT 管理的跨境电商团队、私有化客户。优势是**不受商店审核延迟约束**，能当日热修；代价是要自管签名私钥、HTTPS 托管、版本清单，以及客户端必须受管。
- 私钥管理：与商店包使用的 ID 保持一致需让商店包带同一 `key`（或使用商店"上传密钥"）；否则企业版与商店版是两个不同 ID，Native Host `allowed_origins`、本机授权、`externally_connectable` 都需双份。**建议尽早决定**并在 manifest 固定 `key`，避免后续 ID 漂移。
- Edge 企业策略同理（`ExtensionInstallForcelist`，Edge 有独立注册表/配置路径）。

### 3.4 其他渠道评估

| 渠道 | 结论 |
| --- | --- |
| Firefox AMO | 不建议：依赖 `sidePanel`、`debugger`、`offscreen`、`userScripts` 等 Chrome 专有或行为不同的 API，移植成本高 |
| 国内浏览器商店（360、搜狗、各大第三方） | 可作为后续渠道，多数接受 Chrome 包；审核规则不透明且权限要求更严，**[待核实]** 后再排期 |
| 开发者模式加载 / GitHub Release zip | 作为开源用户与内测渠道保留（README 已有"加载已解压扩展"流程），但必须声明"无自动更新、需手动拉取" |
| 商店之外的 Windows/macOS 普通用户 CRX | 不可行（会被 Chrome 拦截并可能被标记为恶意） |

### 3.5 推荐分层

1. **公开用户**：CWS 公开（首发建议先 unlisted + 受邀测试者，跑通审核再公开）。
2. **同包跟发**：Edge Add-ons。
3. **企业客户**：同一版本号，自托管 CRX + 更新清单（可选，视客户需求）。
4. **开发者/开源**：GitHub Release + 解包加载 + `pagelens-dev-update.mjs`（保持现状）。

## 4. 版本与发布流程建议

### 4.1 版本号

- 以 `extension/manifest.json` 的 `version` 为单一来源，构建脚本校验 `package.json`、`CHANGELOG.md` 一致；CWS 要求版本严格递增，且仅支持 1–4 段数字，不能用 `-beta` 之类后缀（预发布用 `version_name`）。
- Host 单独版本（`HOST_VERSION`）保留，但在扩展内记录 **最小兼容 Host 版本**，并在 `ping` 握手后比较（见 §6.5）。
- 用 git tag `v0.12.x` 触发发布，tag 与商店包 SHA256 一并写入 Release 说明，便于出问题时回溯。

### 4.2 构建产物（需新增，不属本分册写入范围）

建议新增 `scripts/build-release.mjs`：

1. 从 `git archive HEAD extension/` 取干净树，避免 `local-*.json`、`apply-local.html`。
2. 白名单/黑名单过滤：排除 `extension/tools/`、`**/tests/`、`*.test.js`、`*.md`（视需要）、`sourcemap`。**注意**：排除前先用现有测试确认运行时没有 import 这些路径（`extension/tools` 中混有被运行时引用的文件的可能性须逐个核对 **[待核实]**）。
3. 校验 manifest：版本递增、无 `key` 泄露私钥、无 `update_url`（商店包不能自带非商店更新地址）。
4. 产出 `dist/pagelens-<version>.zip`，并生成 SHA256；可选再产出 CRX3 供企业渠道。
5. 门禁复用现有 `npm test`、`agent-loop-mini` 是否最新检查。

### 4.3 CI 发布流水线草图

```
tag v* → CI: npm ci → npm test → build-release → 上传 zip 为 workflow artifact
       → 人工批准环境 → Chrome Web Store API 上传并提交（可设 staged 百分比）
       → Edge Add-ons API 上传 → GitHub Release 附 zip + SHA256 + CHANGELOG 片段
```

商店 API 使用 OAuth 刷新令牌放在受保护的 CI secret 中；首版建议**不自动点"发布"**，由人确认。

### 4.4 灰度与回滚

- 商店：分阶段发布 → 观察错误率 → 放量；严重问题"回退"实质是提交一个更高版本号的旧代码，CWS 不允许降版本。因此**必须预留 hotfix 通道与快速审核预期**。
- 自托管：更新清单可回指旧 `codebase`，但 Chrome 不会降级已装的更高版本，同样只能向前发新版本号。
- 在扩展内保留**特性开关**（本地配置 + 可选远程数据开关，见 §5）作为无需发版的"止血"手段。

## 5. MV3 合规热更新

### 5.1 平台边界

**[平台规则]** MV3 禁止加载与执行远程托管代码（remotely hosted code）：不得从外部拉取 JS/WASM 并执行，包括 `eval`、`new Function`、动态 `import(url)`、`importScripts(url)`、向页面注入从服务器下发的脚本字符串。允许的是**数据**：JSON 配置、规则、文案、模型提示词，只要由包内固定逻辑解释，并且不借此改变扩展的用途或规避审核。商店审核与自动扫描会对上述模式告警。

### 5.2 仓库现有相关面（需在上架前逐项自查）

| 面 | 位置 | 风险判断 |
| --- | --- | --- |
| 用户脚本执行 | `extension/lib/chrome.js` 约 322 行：`chrome.userScripts.execute({ js: [{ code }] , world: "USER_SCRIPT" })`，且 `userScripts` 为可选权限、有 `requireOptionalFeature` 流程 | `userScripts` API 本意用于"用户自编脚本"；若 `code` 来自模型生成或外部下发，需要在隐私/权限说明中如实披露，并保证由用户触发、有人机确认（仓库已有 HITL 与 `egress.js` 对 `fetch/importScripts/import()` 的正则拦截）。**[待核实]** 审核对此的容忍度，建议将其放在"高级功能、默认关"并准备替代说明 |
| 本机下发的 PTC/Skill | `tools/*.ptc.js`、`extension/skills/*`、`~/.pagelens/` 下由 `tools/tiktok-mx-draft.mjs install` 装的工具；`.pagelens-flows/` 本地流程 | 由 Native Host/本机进程提供、不经过商店；但若扩展把其中的**代码串**注入网页执行，就等同远程代码。需审计"本机文件 → 页面执行"链路，确保只传结构化指令（数据）而非 JS 源码 **[待核实]** |
| 包内静态 flows | `extension/flows/**`（Temu/Shopee/SHEIN/TikTok 等 DOM 适配，约 5.8 MB） | 合规，因为随包；但站点改版时只能靠发版修复 |
| 网关/外部 Agent | `externally_connectable`、`bridge/*`、MCP 网关 | 不是代码下发，但是"外部可控"表面，隐私/安全分册覆盖 |

### 5.3 合规的"准热更新"方案

1. **加速商店路径**：保持小而频繁的发布；维护"电商适配补丁版"的快速清单，使用分阶段发布降低风险；预期每次 1–3 天。
2. **声明式选择器包**：把站点选择器、字段映射、文案阈值做成 **JSON**，由包内固定适配器读取。拉取方式：`fetch` HTTPS 数据端点，带版本号与**签名**（包内公钥验签，防篡改与回滚攻击），失败回落到包内版本。**不得**在 JSON 中携带可执行表达式或可被解释成图灵完备脚本的 DSL，否则审核可能视为变相远程代码。
3. **Feature flag / 熔断**：远程开关仅能"关闭"或调整限流阈值（与 `origin-pacer` 的思想一致），不能开启包内不存在的能力。
4. **模型提示词/技能文本**：属于数据，可远程更新；但 skill 若包含需执行的命令，要走现有 HITL 与 Native Host 白名单。
5. **本机一侧**：Native Host 与 `~/.pagelens` 工具位于浏览器沙箱之外，更新自由度大，但要自己承担签名、校验、回滚（见 §6）；不得借 Host 绕过商店政策向扩展注入代码。

### 5.4 扩展内更新体验

- 在 SW 注册 `chrome.runtime.onUpdateAvailable`，空闲时（无运行中的会话/委托，可复用 `inbox-development.js` 里 `busy()` 的判断思路）才调用 `chrome.runtime.reload()`，避免打断长任务；侧栏展示"新版本已就绪，空闲时将自动重启"。
- `onInstalled` 中按 `details.previousVersion` 做存储迁移，并将迁移结果写入日志（现有 `debug-log` 可复用）。
- 升级后若检测到 Host 版本过低，侧栏给出带下载链接的提示，而不是静默失败。

## 6. Native Host 分发

### 6.1 现状 **[仓库事实]**

- Host 名 `com.pagelens.host`，实现 `native/pagelens-host.mjs`（Node，`HOST_VERSION=1.5.0`）。
- `native/install-native-host.mjs`：仅支持 macOS 与 Linux（其他平台直接抛错）；写入 `NativeMessagingHosts/com.pagelens.host.json`，目录来自 Chrome、Chrome Canary/Dev/Beta、Chromium 的用户目录（**不含 Edge、Brave 等**）；`allowed_origins` 通过扫描各 Profile 的 `Preferences` 找到**以 `extension/` 绝对路径加载的解包扩展 ID**，或 `--extension-id` 手工指定，并**合并**已有条目。
- 通过 `~/.pagelens/pagelens-host` 包装脚本固化安装时的 `node` 绝对路径与 `PATH`，再 `exec node pagelens-host.mjs`（路径指向**仓库 checkout**）。
- 另有本机网关（`~/.pagelens/bridge.sock`，0600）、MCP 垫片、令牌文件、Hub 适配器等。

### 6.2 对外分发的核心缺口

1. **依赖仓库与 Node**：普通用户没有 git 仓库与 Node。需要把 Host 打成独立可执行文件（Node SEA、`pkg`/`nexe`、Bun compile 等，选型需验证原生模块/`node:` API 兼容 **[待核实]**）或随安装包带私有 Node 运行时。
2. **扩展 ID 白名单**：商店 ID ≠ 解包 ID。安装器需写入商店 ID（固定后写死）、可选企业 ID、开发 ID（仅开发构建）。**不要**使用通配；Chrome 要求完整 `chrome-extension://<id>/`。固定 manifest `key` 可让多渠道 ID 一致，是最省事的方案。
3. **平台与浏览器覆盖**：
   - macOS：用户级 `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/`，系统级 `/Library/Google/Chrome/NativeMessagingHosts/`；Edge 为 `.../Microsoft Edge/NativeMessagingHosts/`，Brave 等各有目录。
   - Windows：需**注册表**项 `HKCU\Software\Google\Chrome\NativeMessagingHosts\com.pagelens.host`（默认值指向 manifest JSON 路径），Edge 为 `HKCU\Software\Microsoft\Edge\NativeMessagingHosts\...`。当前脚本完全没有 Windows 支持。
   - Linux：`~/.config/google-chrome/NativeMessagingHosts/` 等，已覆盖主要路径。
4. **签名与公证**：macOS 需 Developer ID 签名 + notarization（pkg 或 dmg），否则 Gatekeeper 阻止；Windows 需代码签名证书避免 SmartScreen 警告；二进制需稳定哈希，便于 Release 校验。
5. **来源可信**：用户从官网下载安装包；官网页提供 SHA256，并在隐私文档说明 Host 能力（可执行本机命令、文件目录读写）及其开关位置。
6. **卸载**：现有 `--uninstall` 只删 manifest 与 wrapper，需补齐注册表、`~/.pagelens` 令牌与 socket 的清理说明（用户数据是否保留要询问）。

### 6.3 建议的安装形态

| 平台 | 形态 | 说明 |
| --- | --- | --- |
| macOS | 签名 + 公证 `.pkg`（或 Homebrew cask） | 安装二进制到 `/Library/Application Support/PageLens/` 或用户目录，写 Chrome/Edge/Brave 的 manifest；`allowed_origins` 只列商店 ID |
| Windows | 签名 `.msi`/`.exe`（WiX/Inno） | 写 HKCU 注册表项与 manifest，可选 HKLM 供企业 |
| Linux | `.deb` / tar + 安装脚本 | 同现有路径逻辑 |
| 开发者 | 保持 `node native/install-native-host.mjs` | 面向 checkout，仅供开发 |

扩展在设置页"测试 host"失败时，应给出**下载页链接与当前平台安装指引**，而不是仅显示错误（现有仅提示运行 `node native/install-native-host.mjs`，对普通用户不可用）。

### 6.4 Host 自身更新

- 商店无法更新 Host。方案：Host 内置"检查更新"（只检查，用户确认后下载安装包，避免静默替换可执行文件）；或随系统包管理器（Homebrew、winget）。
- 更新包必须签名并校验；Host 更新**不应**由网页或扩展消息直接触发下载执行。
- 如果 Host 自动更新，需考虑"更新期间正在被 Chrome 拉起的进程"与 socket 占用，采用"写入新版本 + 下次启动切换 + 保留上一版本回滚"。

### 6.5 版本偏差协议

扩展与 Host 分别发布后会出现四种组合。建议：

- Host `ping` 返回 `{ version, protocol }`；扩展内置 `MIN_HOST_PROTOCOL` 与 `MAX_TESTED`。
- 协议版本只在不兼容变更时递增；新增字段保持向后兼容；扩展对缺少字段降级。
- 扩展较新、Host 较旧：禁用依赖新能力的功能并提示更新 Host；Host 较新、扩展较旧：Host 对旧协议保持兼容至少两个小版本。
- `pagelens-dev-update.mjs` 现有的 `dev_status`（revision、bootId、version、host.version、host.repoRoot）是同类握手的雏形，可借鉴字段设计，但字段含 `repoRoot` 属开发专用，不应进入生产协议。

## 7. 仓库更新工具缺口分析：`pagelens-dev-update.mjs`

### 7.1 它做什么 **[仓库事实]**

`tools/pagelens-dev-update.mjs` 子命令 `test | prepare | update`：

- `prepare`：要求干净 git 工作树，运行 15 个回归脚本（inbox、MX approval、`native/test_host.mjs`、一系列 `tools/test-tiktok-mx-*.mjs`），写入被 git 忽略的 `extension/local-development.json`（`enabled / extensionId / revision`）。
- `update`：要求目标 ref 是当前 HEAD 的 **fast-forward**，通过**定向 inbox**（`~/.pagelens/agent-inbox/<extension-id>/`）向已加载的解包扩展发 `dev_status` / `dev_reload`；扩展侧 `extension/lib/agent/inbox-development.js` 读描述文件、检查 `installType === "development"`、检查无活动任务后调用 `chrome.runtime.reload()`，新 worker 回执同一请求后 CLI 才算成功；失败时在**重载尚未发出**前可自动 `git reset --keep` 回滚。
- 可选 PTC 冒烟：只读核对已登记草稿，或用日文源链接新建一个 TikTok MX 草稿。
- 带目录锁（`.git/pagelens-dev-update.lock`）与依赖变化时 `npm ci`。

### 7.2 为什么不能当作对外更新方案

| 维度 | 缺口 |
| --- | --- |
| 受众 | 只适用于有 git checkout、Node、解包扩展的开发者；`installType !== "development"` 时扩展端直接拒绝，商店安装版天然不响应 |
| 分发物 | 以 git revision 为更新单位，无打包、无签名、无哈希清单、无更新服务器 |
| 完整性 | 信任来源是本地 git 与本机 inbox 目录权限；无公钥验签，不能抵御"恶意更新源" |
| 业务耦合 | 测试清单与冒烟全绑定 TikTok MX 工作流；其他平台（Temu/Shopee/SHEIN）无同类验证 |
| 回滚 | 重载请求发出后无自动回滚，只留下"请核对 Chrome 回执"的错误；没有"更新后健康检查失败自动回退到上一已知良好版本" |
| Host 联动 | 因 Host 就在同一 checkout，扩展与 Host 同步更新；对外分发时两者分离，工具未涉及 Host 安装器 |
| 灰度 | 无百分比、无渠道（stable/beta）概念 |
| 可观测性 | 仅 CLI 输出与 inbox 回执，没有升级成功率/失败原因的汇总（对外发布需要在遵守隐私承诺下做最小化上报，或仅依赖商店后台指标） |
| 跨平台 | 依赖 `PAGELENS_HOME`、POSIX 路径与 `git`，Windows 未验证 **[待核实]** |

### 7.3 可复用的设计

- **重载回执握手**（请求 id + bootId + revision + previousBootId）可用于"升级后自检/确认"；
- **忙碌检测**（活动 prompt、窗口锁、委托任务）可用于 `onUpdateAvailable` 后的"空闲时重启"；
- **目录锁与干净树检查**可用于发布脚本避免并发与脏构建；
- **测试清单作为门禁**，可扩展成覆盖所有平台的发布前清单。

## 8. 风险清单与优先级

| 优先级 | 风险 | 缓解 |
| --- | --- | --- |
| P0 | 商店包混入 `extension/tools` 测试、`local-*.json`、私密文件 | 新增 `build-release` 白名单打包 + 包内容断言测试 |
| P0 | `debugger` 安装期权限与 `userScripts.execute` 触发审核拒绝 | 评估把 `debugger` 改为 `optional_permissions`（需验证侧栏核心流程是否强依赖）；编写权限用途说明与演示视频 |
| P0 | Native Host 依赖仓库与 Node，普通用户无法安装 | 独立二进制 + 签名安装器；扩展内引导 |
| P1 | 扩展 ID 漂移导致 Host 拒绝连接 | 固定 `key`；安装器白名单来自单一配置 |
| P1 | 电商后台改版需快速修复，商店审核延迟 | 签名选择器数据包 + 特性熔断 + 分阶段发布 |
| P1 | 权限升级使已装用户被禁用 | 新权限一律走 `optional_*` 与首次使用时请求（现有设计） |
| P2 | 扩展/Host 版本偏差 | 协议握手与最小版本检查 |
| P2 | Edge 行为差异（`sidePanel`、`debugger`） | Edge 冒烟清单与特性检测 |
| P2 | 无 tag、无 CHANGELOG 发布段落 | 引入 tag 流程与变更日志模板 |

## 9. 建议落地路线

1. **第 0 周（前置决策）**：确定固定扩展 ID（`key`）；决定 `debugger` 是否可选；确定 Host 打包技术。
2. **第 1 周**：`build-release` 脚本 + 包内容测试；CHANGELOG 发版流程；`onUpdateAvailable` 空闲重启。
3. **第 2–3 周**：Host 独立二进制与 macOS pkg / Windows 安装器 / 注册表写入；协议版本握手；扩展内下载引导。
4. **第 3–4 周**：CWS unlisted + 测试者首发，Edge 同步提交；准备权限说明、隐私政策、演示素材。
5. **随后**：签名数据包热更新通道；企业 CRX + 更新清单（按需）；国内渠道评估。

## 10. 待核实清单

- Edge 下 `chrome.sidePanel`、`debugger`、`offscreen` 的行为差异。
- `extension/tools` 下是否存在运行时被引用的文件，决定过滤规则。
- "本机文件/PTC → 页面执行"链路中是否有代码串注入，评估远程代码风险。
- `debugger` 改为可选权限对核心功能的影响。
- Node SEA / 其他打包方案对 Host 所用模块（socket、child_process、MCP 垫片）的兼容性。
- 国内商店审核规则。
- 各平台官方政策与审核时长以提交当时的官方文档为准。

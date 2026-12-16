# PageLens 真实 MV3 扩展 E2E 与原生权限专项验收清单

本文档定义 PageLens 扩展在真实 Chrome MV3 环境下的验收边界：

1. **自动化 MV3 E2E 套件**（`npm run test:e2e:mv3`）：在全新隔离临时 Chromium Profile 中加载真实解包扩展 `extension/`，所有测试网页均由本机 `127.0.0.1` 临时只读 HTTP 服务提供，覆盖 Service Worker 生命周期、消息路由、`chrome.storage.local` 持久化与跨页同步、原生侧栏单窗口活动标签上下文绑定/切换/清除后自动重挂载、独立专注模式（`?mode=tab`）显式页面绑定与冲突协调，以及跨窗口上下文与会话隔离。
2. **原生权限与系统窗口人工专项验收（本清单）**：系统覆盖隔离无头 Chromium 无法点击或无法模拟的 Chrome 原生授权对话框、浏览器外壳交互、操作系统文件选择器、Native Messaging Host 及商家登录/风控人工介入边界。

---

## 绝对安全红线（所有自动化与人工验收必须遵守）

- **严禁使用真实生产账号或访问真实外部商业站点执行私信、发布、上架、下单、改价、删品等任何写操作。**
- 自动化 E2E（`npm run test:e2e:mv3`）严格限制在 `http://127.0.0.1:<port>` 本地离线模拟页和全新临时 `userDataDir` 内执行，网络守卫会拦截并中止一切外网请求，且绝不挂载用户本机 Chrome Profile。
- 人工验收涉及站点权限或风控演示时，优先使用本地静态页（`http://127.0.0.1`）或内置离线风控沙盒（`npm run playground:risk-control`，仅对 `data-rc-playground=pagelens` 生效）；涉及商家官方登录窗口时，只验证“弹窗拉起、未登录熔断、验证码/风控暂停交由人工”状态，**不得在测试中提交真实交易或写操作**。

---

## 自动化覆盖 vs 人工原生验收边界对照

| 能力域 | 自动化覆盖（`npm run test:e2e:mv3`） | 人工专项验收（本文档清单） |
| --- | --- | --- |
| MV3 Service Worker、消息路由、`chrome.storage.local` 同步与最小权限基线 | 已自动覆盖（未改写原始 `extension/`） | 版本升级 / 扩展重载后异常恢复复查 |
| 原生侧栏单窗口活动标签识别、切换刷新、清除后切标签自动重挂载 | 已自动覆盖（临时副本仅向 `host_permissions` 提升已声明可选域内的回环 `http://127.0.0.1/*`） | 真实 Chrome 窗口工具栏点击开关、快捷键 `Alt+L`、窗口缩放 |
| 独立专注模式（`?mode=tab`）页面选择器、冲突条与跨窗口上下文/会话隔离 | 已自动覆盖（含跨窗口 `window-mail` 投递） | 多显示器/全屏空间下的窗口焦点行为 |
| Chrome 可选权限弹窗，以及方案 A 的 57 条工作流预授权、带端口申请、`activeTab` 零弹窗注入、Relay 跨行业共享 | 无头浏览器无法点击原生权限弹窗。自动化覆盖回环临时副本（只追加 `http://127.0.0.1/*`）与权限/中继单测，不代替实机授权框 | **必须人工验收（第 1 节与第 6 节）** |
| 原生 `chrome.sidePanel` 工具栏图标开关与网页右键菜单 | `chrome.sidePanel.open()` 已在隔离浏览器验证；浏览器原生右键菜单与工具栏图标无法由 DOM 驱动 | **必须人工验收（第 2 节）** |
| 系统目录/文件选择器（Obsidian 文稿目录、Skill 目录及重授权） | 仅单测覆盖（OS 原生目录选择对话框无法由 Playwright 控制） | **必须人工验收（第 3 节）** |
| Native Messaging Host（`com.pagelens.host`）与本机命令权限 | 仅协议/Mock 单测覆盖 | **必须人工验收（第 4 节）** |
| 商家官方登录系统弹窗与风控验证码人工介入边界 | 离线风控沙盒单测覆盖；严禁自动化触碰真实商业站点 | **必须人工验收（第 5 节）** |

### 本地运行自动化 MV3 E2E

```sh
npm ci
npm run test:e2e:mv3 -- --output /tmp/pagelens-mv3-e2e
```

- 浏览器优先级：`PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` → `CHROME` → Playwright 已安装 Chromium / Chrome for Testing（注意：品牌版 Google Chrome 137+ 已移除 `--load-extension`，请使用 Chrome for Testing 或通过 `npx playwright-core install chromium` 安装）。
- 默认使用全功能 Chromium `--headless=new`；如需可视化调试或在 Linux 下配合 `xvfb-run` 运行，可传 `--headed` 或设置 `MV3_E2E_HEADED=1`。
- 完成后检查 `/tmp/pagelens-mv3-e2e/report.json` 中的 `status`、`extensionId`、`scenarios`、`errors` 及失败截图目录 `screenshots/`。

---

## 人工原生专项验收清单

建议在独立的 Chrome 测试 Profile（非日常主力账号 Profile）中，打开 `chrome://extensions`，启用「开发者模式」，点击「加载已解压的扩展程序」选择仓库 `extension/` 目录（加载前先执行 `npm run bundle:agent-loop`）。

### 1. Chrome 可选权限弹窗（`tabs` 与站点访问权限授予、撤销与恢复）

- **关联实现**：`extension/lib/workflow-host-permissions.js`、`extension/manifest.json`（安装期 `host_permissions` 与 `permissions`，以及 `optional_permissions`、`optional_host_permissions`）、`extension/lib/optional-permissions.js`、`extension/lib/chrome.js`、`extension/sidepanel/tab-context.js`、`extension/sidepanel/allow-current-site.js`
- **前置条件**：
  - 全新测试 Profile 刚加载 `extension/`，尚未授予任何可选权限。
  - 本地启动任意只读测试页（例如 `http://127.0.0.1:<port>` 本地静态页，或普通只读文档页）。
- **操作步骤**：
  1. 在 `chrome://extensions` 打开 PageLens 详情页，确认安装期站点访问与 `extension/lib/workflow-host-permissions.js` 的 57 条一致（核心工作流 32 域 + TikTok 精细 6 域 + Amazon 19 域），未默认授予 `<all_urls>`、`tabs`、`http://127.0.0.1/*` 或 `http://localhost/*`；`declarativeNetRequestWithHostAccess` 在安装期权限中，不在可选权限中。
  2. 打开本地测试页，打开原生侧栏，观察未授权站点时顶部上下文状态（不弹出无端全站授权请求，且不泄漏未授权页正文）。
  3. 触发需要站点访问权限的交互操作（或点击工具栏扩展权限请求 / 侧栏内「需要授权」确认卡的「授权」按钮），在 Chrome 原生权限弹窗中先点「拒绝」，确认界面给出明确中文提示且不会死循环重复弹窗。
  4. 再次显式触发授权并在 Chrome 原生弹窗点击「允许」；如涉及跨标签操作或复用专注标签页，按提示授予 `tabs` 可选权限。
  5. 回到 `chrome://extensions` 详情页撤销该站点访问权限（切换为「点击时」或移除该站点），回到侧栏验证已生效的权限缓存自动失效并提示重新授权，再重新授予恢复访问。
- **预期结果**：
  - 未授权前不静默越权读取标签 URL/正文；拒绝后失败提示清晰可读、不阻塞主界面。
  - 授予单站点权限后，该站点同源标签可立即复用授权读取标题与正文，无需反复弹窗；授予 `tabs` 后，独立专注标签页（`?mode=tab`）再次触发打开可复用已有标签。
  - 在 Chrome 设置撤销权限后，PageLens 监听 `chrome.permissions.onRemoved` 立即清理缓存并优雅降级，重新授权后恢复正常。
- **安全红线**：
  - 验收单站点权限时禁止授予 `<all_urls>` 替代按需授权验证；禁止在已登录真实商家后台或社交账号的标签页执行写操作测试。

---

### 2. 原生 `chrome.sidePanel` 侧栏、工具栏图标与网页右键菜单

- **关联实现**：`extension/sw.js`（`chrome.sidePanel.setPanelBehavior`、`chrome.contextMenus`）、`extension/sidepanel/composer.js`、`extension/sidepanel/clippings-ui.js`
- **前置条件**：
  - 已在 Chrome 工具栏固定 PageLens 扩展图标。
  - 当前窗口打开至少两个只读网页标签（建议本地测试页），页面含可选中文本。
- **操作步骤**：
  1. 点击浏览器工具栏 PageLens 图标，确认原生 `chrome.sidePanel` 侧栏滑出打开；再次点击图标或侧栏右上角关闭按钮，确认侧栏干净关闭；按快捷键 `Alt+L` 验证同样可唤起原生侧栏。
  2. 右键点击工具栏 PageLens 图标，确认上下文菜单包含「在独立标签页打开 PageLens」，点击后打开 `sidepanel/index.html?mode=tab` 专注模式标签页。
  3. 在网页正文划选一段文字，鼠标右键呼出网页菜单，确认存在「用 PageLens 问选区」与「剪藏到 PageLens 智库」两项。
  4. 在侧栏**关闭**和**已打开**两种状态下分别点击「用 PageLens 问选区」，确认原生侧栏自动打开，且选中文本被准确填入输入框（`#input`）。
  5. 点击「剪藏到 PageLens 智库」，确认原生侧栏打开并弹出剪藏确认模态框（`#clip-modal`），标题、网址和摘录预览正确预填；点「取消」确认不落盘。
- **预期结果**：
  - 工具栏点击、`Alt+L`、右键菜单均由真实用户手势触发，无 `chrome.sidePanel.open` 手势报错。
  - 选区提问与剪藏在侧栏冷启动（未打开）与热更新（已打开监听 `pl.contextMenu.<windowId>`）两条路径下均生效且只消费一次，不会重复写入。
- **安全红线**：
  - 仅在只读测试页或本地模拟页测试右键剪藏与选区提问，不把含真实敏感凭据或客户数据的页面写入书签或文稿库。

---

### 3. 系统目录 / 文件选择器（Obsidian 文稿目录、Skill 目录及重授权）

- **关联实现**：`extension/sidepanel/app.js`、`extension/lib/library.js`、`extension/sidepanel/library-ui.js`、`extension/lib/skill-folder.js`、`extension/sidepanel/skill-folder-ui.js`
- **前置条件**：
  - 在本机临时目录新建两个空目录作为测试靶目录（例如 `/tmp/pagelens-accept-vault` 与 `/tmp/pagelens-accept-skills`，内放一个只读测试 `SKILL.md`）。**切勿选择个人主力 Obsidian 仓库。**
- **操作步骤**：
  1. 打开设置 → 基础配置 → 文稿保存，点击 `#btn-library-pick` 打开操作系统原生目录选择器，先点击「取消」，确认不报错且原状态不变。
  2. 再次点击 `#btn-library-pick` 选择测试目录 `/tmp/pagelens-accept-vault`，确认 `#library-status` 显示「已选择 ...」；测试点击写入对话（`#btn-obsidian`）生成 Markdown 文件并核对磁盘内容。
  3. 完全重启浏览器（或重新加载扩展），打开设置查看目录句柄权限状态，点击 `#btn-library-reauth` 触发 Chrome 文件系统重授权弹窗并允许，确认状态恢复为已授权；点击 `#btn-library-clear` 确认仅清除句柄而不删除磁盘文件。
  4. 切到设置 → 高级配置 → Skill 目录，勾选 `#skills-enabled`，点击 `#btn-skills-pick` 选择 `/tmp/pagelens-accept-skills`，回到对话输入框输入 `/` 验证可扫描出测试 Skill；同样验证重启后 `#btn-skills-reauth` 重授权、`#btn-skills-refresh` 刷新与 `#btn-skills-clear` 清除。
- **预期结果**：
  - 系统目录选择框正常弹出；取消操作（`AbortError`）静默返回不污染错误状态。
  - 选择目录、写入测试 Markdown、扫描测试 Skill、重启后重授权及清除句柄全流程无报错。
- **安全红线**：
  - 仅使用临时测试目录，验收结束后删除临时测试目录，不改动用户真实 Obsidian 知识库或生产 Skill 目录。

---

### 4. Native Messaging Host（`com.pagelens.host`）连接与本机命令权限弹窗

- **关联实现**：`extension/lib/native-host.js`、`extension/sidepanel/native-host-ui.js`、`extension/sidepanel/agent-gateway-panel.js`、`native/install-native-host.mjs`
- **前置条件**：
  - 从扩展管理页或设置页 `#btn-native-copy-id` 获取当前测试 Profile 下的真实 `extensionId`。
- **操作步骤**：
  1. **未安装 / 未授权态检查**：在尚未授予 `nativeMessaging` 权限或未安装 manifest 时，进入设置点击 `#btn-native-test`（或开启 `#agent-gateway`），验证 Chrome 弹出 `nativeMessaging` 可选权限请求弹窗；先点「拒绝」验证中文错误提示清晰，不崩溃。
  2. **安装与连通验收**：在仓库根目录执行 `node native/install-native-host.mjs --extension-id <test-extension-id>`（注意确认不会覆盖主力 Profile 生产扩展 ID，验收后可恢复），到 `chrome://extensions` 重载扩展。
  3. 再次点击 `#btn-native-test` 并允许 `nativeMessaging` 权限，确认返回 Host 连通状态与延迟（`ping` 成功）。
  4. **本机命令授权边界**：确认 `#native-shell` 开关与 `#hitl-mode`（`balanced` / `strict`）联动生效；触发只读本机诊断命令（如 `echo pagelens-native-ok`）时，在 `strict` 或非免确认模式下必须弹出特权确认框（`#hitl-modal`），点击「拒绝」必须中止执行且不调用 Host。
- **预期结果**：
  - 未安装或 `allowed_origins` 不匹配时展示可操作安装提示；安装并授权后 `com.pagelens.host` `ping` 正常联通。
  - 特权命令确认框拒绝即中止，绝不绕过人工审批执行命令。
- **安全红线**：
  - 验收本机命令仅允许无副作用只读命令（如 `echo`、`pwd`），严禁执行删除、修改系统配置或访问真实凭据目录的命令；若修改过本机 Native Host 清单的 `allowed_origins`，验收后请恢复原配置。

---

### 5. 商家官方登录系统弹窗与风控验证码人工介入边界

- **关联实现**：`extension/integrations/cross-border/temu-login-popup.js`、`extension/sidepanel/origin-pacer-bar.js`、`extension/lib/agent/origin-pacer.js`、`tools/risk-control-playground/server.mjs`
- **前置条件**：
  - 本地运行离线风控沙盒：`npm run playground:risk-control`（监听本地回环，页面带有 `data-rc-playground=pagelens` 标记）。
- **操作步骤**：
  1. **离线风控沙盒验证**：在测试浏览器打开本地风控沙盒页，验证滑块、点选、旋转、九宫格、人机勾选及 429 限流模拟器均可独立演练；确认普通页面（无 `data-rc-playground=pagelens`）绝不触发自动求解。
  2. **停机与人工恢复条验证**：触发站点冷却/验证码停机状态后，确认原生侧栏顶部自动显示 `#origin-pacer-bar`（包含域名、停机原因与恢复按钮）；人工确认处理后点击「已处理，恢复」或「立即恢复」，验证同浏览器多个窗口同步解除停机并隐藏状态条。
  3. **商家官方登录弹窗只读边界核对**：若需检查登录态缺失处理（如未登录店铺会话），在**未登录测试 Profile** 中仅观察是否拉起官方登录窗口或立即熔断提示 `SELLER_LOGIN_REQUIRED` 并暂停等待人工介入，**切勿输入真实商家账号密码或继续进入写操作流程**。
- **预期结果**：
  - 未登录、遇到真实验证码、风控挑战或协议文案变化时，插件立即暂停/熔断并交回人工处理，不尝试绕过 CAPTCHA，也不静默重试提交。
  - 恢复条点击后状态跨窗口一致同步。
- **安全红线**：
  - **绝对禁止**使用真实商家/社媒账号在验收中自动发送私信、发布文章、创建/修改/上架/下架商品或提交订单。
  - 禁止尝试自动化绕过任何真实外部网站的 CAPTCHA、人机校验或风控弹窗。

---

### 6. 方案 A 预授权、端口剥离、activeTab 与 Relay 跨行业

- **关联实现**：`extension/lib/workflow-host-permissions.js`、`extension/manifest.json`、`extension/lib/optional-permissions.js`、`extension/lib/chrome.js`、`extension/flows/web-collector/runtime.js`、`extension/lib/relay/leader-proxy.js`、`extension/lib/relay/client.js`、`native/relay-daemon.mjs`
- **前置条件**：
  - 使用独立测试 Profile 加载当前 `extension/`（方案 A 清单：57 条安装期 `host_permissions`）。
  - 准备只读本地页 `http://127.0.0.1:<非 80 端口>/`。不要用真实商家账号做写操作。
  - Relay 抽查需要同一测试租户下可切换行业的账号；客户端继续发送 `x-industry-code`。
- **操作步骤**：
  1. **57 条安装期预授权。** 在扩展详情页核对站点访问列表与注册表一致，且不含 `<all_urls>`、带端口模式、`*.amazon.*` 这类 TLD 通配。任选一条已预授权的公开只读页（不要登录、不要提交），打开侧栏读取标题，确认不再弹出该主机的站点授权框。
  2. **带端口地址。** 打开带非默认端口的本地页或内网 HTTPS 页（例如 `http://127.0.0.1:8811/`、`https://10.2.31.12:21006/`）。触发尚未持有的站点授权时，Chrome 弹窗中的来源必须是去掉端口后的模式（`http://127.0.0.1/*` 或 `https://10.2.31.12/*`）。网页采集若被重定向到另一 origin，注入前必须再次申请落地来源；无头缺权应失败为 `missing_permission`，交互拒绝应失败为 `permission_denied`。
  3. **activeTab 零弹窗。** 在未预授权、且尚未授予持久主机权限的活动标签上，先点击工具栏图标授予本轮 `activeTab`，再从侧栏读取该页。读取应直接成功，且不再弹出站点授权。切到非活动标签，或在已授予全局 `tabs` 但该站仍被扣留时，不得试注入，应走授权申请或 `PAGE_ACCESS_DENIED`。
  4. **Relay 跨行业。** 保持 `tenantId`、`userId`、`identify` 不变，只在「Bot 所属行业」切换行业，使身份接口返回的 `edition` 变化（例如 `0-6` 与 `0-88`）。配对、代发与 Relay Token 签发应继续成功，不得出现 `403 proxy_scope_mismatch`。再改 `tenantId`、`userId` 或 `identify` 任一字段，代发必须拒绝并返回 `proxy_scope_mismatch`。
- **预期结果**：
  - 工作流 57 域在安装后即可读，通用网页、自定义模型与本机回环仍按需授权。
  - 权限弹窗与 `permissions.request` 的 origin 均不含端口；IPv6 使用方括号主机。
  - 可证明的活动标签 `activeTab` 注入不再重复弹窗；扣留站点不会被误注入。
  - 跨行业只改变 `edition` 时中继不断；跨租户、跨用户或跨身份类型仍然隔离。
- **安全红线**：
  - 抽查预授权域时只读公开页。禁止在已登录的商家后台、社交账号或生产网关上执行写操作。
  - Relay 只用测试租户。不得用生产用户身份验证跨账号拒绝。

---

## 验收签收记录模板

| 验收项 | 执行人 | Chrome 版本 & OS | 结果（PASS / FAIL / N/A） | 备注 / 缺陷单 |
| --- | --- | --- | --- | --- |
| 自动化 `npm run test:e2e:mv3`（含 `report.json`） | | | | |
| 1. 可选权限弹窗（`tabs` / 单站点授予、撤销与恢复） | | | | |
| 2. 原生 `chrome.sidePanel`、工具栏图标与网页右键菜单 | | | | |
| 3. 系统目录选择器（`#btn-library-pick` / `#btn-skills-pick` / 重授权） | | | | |
| 4. Native Messaging Host（`com.pagelens.host`）与命令审批 | | | | |
| 5. 官方登录弹窗、停机恢复条与风控人工介入边界 | | | | |
| 6a. 57 条安装期 `host_permissions` 与 DNR 安装权限 | | | | |
| 6b. 带端口内网/本机地址的权限申请已剥离端口 | | | | |
| 6c. 活动标签 `activeTab` 零弹窗注入 | | | | |
| 6d. 跨行业切换不触发 Relay `proxy_scope_mismatch` | | | | |

# PageLens 对外发布：隐私、权限瘦身与商店合规

调查对象是本仓库 `HEAD` 上的解包扩展，版本以 `extension/manifest.json` 的 `"version": "0.12.1"`、`"name": "chrome-auto-agent"` 为准。本文只回答三件事：用户数据实际去了哪里、安装权限还能瘦到哪里、公开上架 Chrome 网上应用店会卡在哪。防逆向打包和更新通道由其它分片负责；这里只写它们和隐私交叉的约束。

结论先说清楚。当前清单已经把主机权限和绝大多数 API 做成按需授权，这条方向可以保留。公开上架仍然不能按「再填一份隐私政策」处理。`debugger` 必须留在安装权限里，安装警告和审核都会把它当成可读写用户正在访问的页面。`cookie-proxy` 会把目标站点的 Cookie（含 HttpOnly）送到用户填写的模型地址。卖家账号密码会进入 `chrome.storage.session`。这些事实都要先于商店表单写进产品内披露，并且公开包要和内部分发包拆开。

## 1. 证据基线

| 事实 | 位置 |
|---|---|
| 安装权限、可选权限、外部消息、内容脚本 | `extension/manifest.json` |
| 可选权限运行时、`debugger` 不能改为可选 | `extension/lib/optional-permissions.js`，`extension/tools/test_optional_permissions.mjs` |
| 调试器按需附加、20 秒空闲分离 | `extension/lib/cdp.js`（`DEFAULT_IDLE_MS = 20000`，协议 `"1.3"`） |
| Cookie 代理读取与转发 | `extension/lib/cookie-proxy.js` |
| 模型工具可读可写 Cookie 值 | `extension/lib/agent/cookie-tools.js` |
| `chrome_call` 白名单排除 cookies / debugger / downloads / storage / scripting | `extension/lib/chrome.js` 的 `CHROME_CALL_ALLOW` |
| 密钥与会话落在本机扩展存储 | `extension/lib/storage.js`，`SECURITY.md` |
| 工作台外部消息与 Temu 凭据 | `extension/integrations/cross-border/platform-account-bridge.js`，`temu-login-accounts.js`，`platform-account-marker.js` |
| 发往外部 Hub 的脱敏 | `extension/lib/hub/egress-redact.js`，`extension/lib/hub/envelope.js` |
| 追踪上报 | `extension/lib/langfuse.js`，侧栏「运行追踪」 |

`extension/tools/test_optional_permissions.mjs` 锁住了现在的形状：`manifest.permissions` 必须等于安装集，`optional_permissions` 必须等于可选集，`host_permissions` 必须为空，`debugger` 必须在安装集且不在可选集，`tts` 与 `tabCapture` 两边都不出现。下文的瘦身建议若改清单，要同步改这组断言，否则现有测试会失败。

## 2. 权限账本

`extension/manifest.json` 没有 `host_permissions`。安装时授予：

- `activeTab`
- `sidePanel`
- `storage`
- `scripting`
- `debugger`
- `contextMenus`
- `unlimitedStorage`
- `offscreen`
- `alarms`

可选 API（第一次用到才申请，一次只申请一个）：`userScripts`、`downloads`、`cookies`、`sessions`、`search`、`pageCapture`、`tabs`、`tabGroups`、`bookmarks`、`history`、`notifications`、`clipboardWrite`、`clipboardRead`、`nativeMessaging`、`webNavigation`、`favicon`、`declarativeNetRequestWithHostAccess`。

可选主机：`<all_urls>`、`http://*/*`、`https://*/*`、`file://*/*`。

内容脚本只匹配三处工作台路径，不是全站注入：

- `https://allinone.uban360.com/ai-shop-cross-country*`
- `http://127.0.0.1/ai-shop-cross-country*`
- `http://localhost/ai-shop-cross-country*`

`externally_connectable.matches` 与上面三处相同。`web_accessible_resources` 只暴露 `skills/tiktok-mx-draft/seller-product-list.mjs`，且 `"use_dynamic_url": true`，匹配范围是 `https://seller.tiktokshopglobalselling.com/*`。清单没有自写 `content_security_policy`，MV3 扩展页默认只执行包内脚本。

运行时请求是收窄的。`originPatternFromUrl()` 把 `https://example.com/a?q=1` 收成 `https://example.com/*`，文件地址收成 `file://*/*`，`chrome://` 直接拒绝。`isAllowedPermissionQuery()` 拒绝一次申请多个权限。`chromeCall()` 对 `history.search` 默认只看近 7 天、最多 30 条。`restrictedUrl()` 拒绝 `chrome:`、`file:`、`javascript:`、应用店页面等。

这里有一处实现和清单不一致，上架前要修。`optional-permissions.js` 顶部注释仍写「清单里的 API 和全部网页主机权限在加载扩展时授予」，但同文件的 `INSTALL_PERMISSIONS` 和测试都已经改成按需模型。更具体的是：`declarativeNetRequestWithHostAccess` 在 `manifest.json` 里是可选权限，却被放进 `INSTALL_PERMISSIONS`。`prepare()` 见到安装集就直接返回已授予，不会弹窗。`cookie-proxy.js` 自己也不调用 `requireOptionalFeature("declarativeNetRequestWithHostAccess")`。结果是声明式网络请求规则经常装不上，代码落到下面第 4 节的请求头兜底。

`activeTab` 留在安装集里是合理的，但它覆盖不了侧栏按钮。仓库自己的研究稿 `docs/01-gemini-in-chrome-research.md` 已经写明：侧栏里点总结需要 `tabs` 加上主机权限。所以公开包第一次读当前页时，仍会出现「读取标签网址」和「访问这个网站」两次授权。这是产品形态决定的，权限说明里要主动写，不要等审核员问。

权限变宽之后，Chrome 会在 `chrome://extensions` 停用扩展，直到用户重新启用并接受新的安装警告。公开包每次加安装权限都等于一次强制重新同意。

## 3. `debugger`：安装警告的核心

Chrome 不允许把 `debugger` 放进 `optional_permissions`，扩展会直接加载失败。测试名句是 `Chrome cannot make debugger optional`。因此只要包里保留可信输入，安装对话框就一定出现调试器权限。审核把这项视同可以附加到标签、执行脚本、读取页面。它不能靠「我们还有 optional host」解释掉。

实际用途在 `extension/lib/cdp.js` 和 `extension/lib/agent/tools.js`：可信点击、悬停、输入、快捷键、拖放、文件选择、对话框，以及截图需要真实输入事件的路径。附加使用 CDP 1.3。同一扩展已有的会话可以借用；别的调试器占用时返回 `DEBUGGER_BUSY`，而不是抢会话。空闲默认 20 秒、短空闲 2.5 秒后 `detach`，用来收起「正在调试此浏览器」横幅。`Page.enable` 只在需要对话框或文件选择器时打开。

默认值放大了暴露面。`defaultSettings()` 里 `cdpInput: true`。设置项文案是「允许真实输入（CDP）」，在 `settings-tools.js` 里标了 `sensitive: true`。用户不改设置时，第一次需要可信输入就会附加调试器。横幅是诚实的，但商店披露不能只依赖这行系统横幅。

`chrome_call` 不开放 `debugger.*`。模型不能任意发 CDP 命令，只能走已经封装的工具。这降低了提示注入直接操作调试器的面，但不改变安装权限本身。

公开商店如果不能接受调试器警告，唯一办法是另打一个没有 `debugger` 的包，可信输入改走页面脚本里的合成事件。那是功能降级，不是把权限改成可选。企业或卖家内部分发可以保留现在的包，并在安装说明里写明横幅会在操作页面时出现、闲置约 20 秒消失。

2026 年 Chrome 企业策略曾经收紧过 `chrome.debugger` 与 `runtime_blocked_hosts`、截图和 DLP 的关系，后续版本又有回退。公开摘要不能代替客户环境验证。卖给公司浏览器的版本要在对方的管理策略下实附一次标签。

## 4. `cookie-proxy`：会话凭据会离开浏览器

`extension/lib/cookie-proxy.js` 是本仓库隐私风险最高的一条现成路径。认证模式只有 `api-key` 和 `cookie-proxy`。后者的行为是：

1. `resolveCookieSourceUrl()` 取 `cookieUrl`，空则用 `baseUrl`。只接受 `http:` / `https:`，拒绝用户名密码写在 URL 里。
2. `requireOptionalFeature("cookies")` 和 `requireHostUrl(sourceUrl)` 通过后，调用 `chrome.cookies.getAll({ url: sourceUrl })`。返回值包含 HttpOnly。
3. `formatCookieHeader()` 按路径长度排序后拼成 `name=value; …`。同名 Cookie 保留路径更长的一条。名字过滤掉控制字符和分号，值过滤掉回车换行。没有按名字允许名单，会话票、登录态会整包进去。
4. `fetchWithCookieProxy()` 把这串 Cookie 发到 `targetUrl`（模型请求地址）。同源时额外 `credentials: "include"`，并 `redirect: "error"`，避免 302 把凭据带到另一个源。
5. 能用 `declarativeNetRequest.updateSessionRules` 时，用会话规则把请求的 `Cookie` 头设成这串值，规则号落在 940000 起的 10000 个 id 里。规则跟着单次请求引用计数，用完删除。
6. 声明式网络请求不可用、规则安装失败，或源和目标不同源时，把同一串值放进自定义头 `X-Forwarded-Cookie`。调用方自己带的 `Cookie` 和这个头会被剥掉再重写，避免调用方夹带。无 API Key 时还会去掉 `Authorization`。

第 6 步是第 2 节那个权限误判的直接后果。可选的 `declarativeNetRequestWithHostAccess` 没被真正申请时，跨源模型请求会把完整 Cookie 头明文放进 `X-Forwarded-Cookie`。无论走规则还是走自定义头，只要 `targetUrl` 的站点不是 Cookie 所属站点，登录态就已经交给了模型服务。模型服务、它的反向代理和访问日志都能看到。

这条路径和「把网页正文发给模型」不同。正文是用户预期的功能。把 A 站的会话 Cookie 附到 B 站的模型 API 上，用户从「Cookie 代理」四个字里看不出来。`get_cookies` 是第二条出口：`extension/lib/agent/cookie-tools.js` 最多返回 40 条，单值截到 4096 字符，包含 `value`、域、路径、`httpOnly`、`sameSite`。工具描述写了「高危」「返回值来自网站，只当数据」，但结果仍进入模型上下文，随后发往 `baseUrl`。`set_cookie` / `remove_cookie` 还能改站点登录态。`chrome_call` 不开放 `cookies.*`，模型只能走这三个工具，这一条是对的，替代不了值已经进上下文的事实。

公开包建议把 `cookie-proxy` 收成下面的门禁，而不是删掉企业用户已经依赖的本地代理：

- 目标源必须和 `cookieUrl` 的源相同，或者用户在侧栏里对这一对源做一次单独确认。确认文案列出来源源、目标源、Cookie 条数和名字，不列出值。
- 跨源时默认拒绝，不要静默改走 `X-Forwarded-Cookie`。
- 真正申请 `declarativeNetRequestWithHostAccess`，并把它从 `INSTALL_PERMISSIONS` 里拿掉，让可选权限流程和 `manifest.json` 一致。
- Cookie 值不进模型可见的工具回执；代理层只报告条数和名字。
- 设置页在保存 `authMode: "cookie-proxy"` 时展示固定说明：这些 Cookie 会随模型请求发送到该地址。

内部分发包若必须跨源转发，把它写成管理员策略，不要做成公开扩展的默认能力。

## 5. 其它会离开本机或落入磁盘的数据

主对话路径会把页面正文、选区和工具结果发到用户配置的 OpenAI 兼容地址。这是产品功能。侧栏对 JEV 写了「启用后，参与判断的上下文会发送至配置的服务」，对 Langfuse 写了「启用后，对话和工具调用会发送至你配置的服务」。主模型地址旁边没有同等力度的、在第一次发送前出现的说明。商店的「显著披露」要求披露出现在收集之前，不能只放在设置折叠面板或一份外链政策里。

Langfuse 默认关闭：`enabled === true` 且 public/secret key 都非空才上传。上传体包含 `userPrompt`、模型回复、token 用量。`extension/lib/langfuse.js` 的默认 `release` 仍是 `"0.12.0"`，与清单 `0.12.1` 不一致。密钥存在 `chrome.storage.local`。`SECURITY.md` 已写明 API Key、会话和笔记未加密，能读 Chrome 配置目录的程序能读到它们。仓库没有使用 `chrome.storage.sync`，数据不会跟着 Google 账号漫游。

外部 Agent Hub 的脱敏明显严于主模型路径。`egress-redact.js` 会处理私钥、`plk_`、`sk-`、GitHub、AWS、Slack、Google API key、JWT、Bearer、密码字段、`.ssh` / `.env`、浏览器 `Cookies` / `Login Data` 路径，以及邮箱电话（在打开联系方式脱敏时）。`envelope.js` 对无痕页的正文、选区、截图直接 `EGRESS_BLOCKED`。这套 E0 保护包住的是 Hub，不是用户自己的模型请求，也不是 `cookie-proxy`。公开披露要避免写成「扩展会自动脱敏一切出站内容」。

无痕窗口：清单没有 `incognito` 字段。用户在扩展详情里允许无痕模式后，主 Agent 仍可按普通逻辑把无痕页内容发给模型。Hub 那条禁令不要当成无痕总开关。

工作台通道比 `SECURITY.md` 写的更宽。`SECURITY.md` 和 `docs/agent-interop.md` 仍写「manifest 没有 `externally_connectable`」。当前 `manifest.json` 有，内容脚本也会注入。`platform-account-marker.js` 在工作台页读取 `identify` Cookie，并用同源凭据请求 `/aipaas-cgw/baas-authlink-facade/user/getUserInfo`，把 `userId`、`tenantId` 交回扩展。它还往页面 `<head>` 插入 `pagelens-cross-border-extension`，值为扩展 id。`platformAccountSender()` 要求顶层帧、`frameId === 0`、文档处于 active、有 `documentId`、不是无痕、发送方没有扩展 id、URL 与 origin 一致，且路径只能是 `/ai-shop-cross-country` 或带尾斜杠。本地页还要求端口 `3012`。这些检查能挡住别的扩展冒充页面。它们信任的是工作台页面本身：该源上的 XSS 可以按协议提交 `password`（最长 160）。`temu-login-accounts.js` 写明凭据放在 `chrome.storage.session`，`chrome.storage.local` 只备份掩码后的账号元数据。浏览器关闭后会话存储会清掉，运行期间密码以明文留在扩展会话里。自动登录会把密码填进 Temu 登录页。

匹配模式还有一个精确性问题。清单里的 `http://127.0.0.1/...` 与 `http://localhost/...` 没有写端口，Chrome 匹配模式省略端口时只匹配默认端口。脚本内部却要求 `3012`。生产源 `https://allinone.uban360.com` 是真正生效的外部消息面；本地 `3012` 工作台可能根本注不进内容脚本，也收不到外部消息。上架材料以生产源为准，不要把「只给本地调试用」写成已经生效的隔离。

Native Host 名是 `com.pagelens.host`，权限是可选的 `nativeMessaging`。装好之后 `run_shell` 的权限等于当前登录用户。`defaultSettings()` 里 `nativeShell: true`，但没有主机权限时调用会被可选权限流程拦住。`agentInboxEnabled` 默认 false。Host 的 `allowed_origins` 必须锁扩展 id；上架后 id 与解包 id 不同，安装脚本要按商店 id 重写。商店列表要单列「本机助手可以执行命令和读写用户指定的文件」。

小红书触达默认只在显式打开真实发送时离开 dry-run，并有时段、配额和冷却。公开包若保留真实私信，会同时撞上垃圾信息政策和用户数据政策。公开包应去掉真实发送，或把它留在不下店的分发包。

剪贴板、历史、书签、下载、最近关闭的标签、用户脚本都已经是可选权限，并各有中文理由字符串。用户脚本还有第二步：扩展详情页的「允许用户脚本」。这符合 MV3 对远程代码的限制。不要为了「技能市场」再从网络拉可执行 JavaScript 进扩展页。

## 6. 已经对齐商店方向的部分

这些应当保留，并写进审核说明：

- 安装时没有主机权限，没有 `<all_urls>` 安装授权。
- 内容脚本不是全网注入。
- `tts`、`tabCapture` 不在清单里。
- `chrome_call` 拒绝 cookies、debugger、downloads、storage、scripting，以及非 http(s) 的打开地址。
- Cookie 工具和声明式网络请求都走可选权限设计（实现上 DNR 那一项尚未接上，见第 2 节）。
- 调试器空闲分离，失败不抢其它调试器。
- Hub 出站有确定性脱敏；无痕正文默认不进 Hub。
- Langfuse、文件 inbox、bridge 默认关闭。
- Temu 密码不进 `chrome.storage.local` 的备份对象。
- 网页资源用动态 URL，只对 TikTok 卖家域暴露一个模块。
- 供应商脚本版本记在 `extension/vendor/VERSIONS.json`，测试会核对。

## 7. 文档漂移（审核员会读到）

| 文档现在的说法 | 代码现状 |
|---|---|
| `SECURITY.md`：没有 `externally_connectable` | `manifest.json` 对工作台三处源开放外部消息 |
| `docs/agent-interop.md` 同一说法 | 外部页面可发 `pl.crossBorder.platform-accounts` |
| `optional-permissions.js` 文件头：加载时授予全部 API 和主机 | 测试与清单都是按需授权，主机安装列表为空 |
| `INSTALL_PERMISSIONS` 含 `declarativeNetRequestWithHostAccess` | 清单把它放在 `optional_permissions` |
| Langfuse `release` 默认 `0.12.0` | 清单版本 `0.12.1` |

公开仓库和商店附件若同时带上 `SECURITY.md`，审核看到的威胁模型和包内清单不一致。这篇报告不改那些文件；发布负责人应在上架前改威胁模型，让外部消息、Cookie 转发和会话里的卖家密码出现在同一张表里。

## 8. 商店政策怎么对到这个包

Chrome 网上应用店要求权限是当前功能的最小集，不能为以后预留。2026-07-01 公布、2026-08-01 起执行的政策更新收紧了 Limited Use 和披露：收集的用户数据要服务于已经说明的单一目的；披露要显著、发生在收集之前，并在数据用途变化后再次告知。写作时 `developer.chrome.com` 在本环境解析到内网地址，正文没有直接打开。上架当天用开发者后台和官方政策页再对一次原文，不要只引用本段。

按现在的代码，隐私实践表至少要勾这些类，并写清接收方是「用户自己填写的服务」还是「工作台」：

| 数据 | 是否离开浏览器 | 接收方 |
|---|---|---|
| 网页正文、PDF 文本、选区、截图 | 会，在用户发起对话时 | 模型 `baseUrl`；JEV / Langfuse 仅在用户打开后 |
| Cookie 值与登录态 | 会，在 `cookie-proxy` 或 `get_cookies` 时 | 模型地址；工具结果也进模型上下文 |
| API Key、Langfuse secret | 存在本机 `chrome.storage.local` | 对应服务的认证头 |
| 历史、书签、下载、剪贴板 | 用户授予对应可选权限之后 | 先到扩展，再随工具结果进入模型 |
| 工作台用户 id、租户 id | 留在扩展，并可能进入派单 | `allinone.uban360.com` 工作台 |
| Temu 账号密码 | 浏览器本次运行期间留在 `chrome.storage.session`，并填入 Temu 登录页 | Temu 卖家登录页 |
| 本机命令输出 | 用户安装 Native Host 且允许命令之后 | 回到侧栏，可再进入模型 |

个人身份信息、身份验证信息、网站内容和用户活动都可能出现。健康信息没有专门采集。财务信息会随卖家后台页面正文进入模型（价格、订单），公开包若保留上架流程就要在披露里写「卖家后台页面内容」。

单一目的用清单描述来卡：「侧栏页面 Agent：读网页/PDF/视频，并用 Chrome 扩展 API 作为工具。」仓库里同时有 Temu / Shopee / Shein / TikTok 商品操作、小红书触达、本机 shell、跨站 Cookie 转发。公开列表如果把这些都写成主功能，很容易被看成多个目的，或被看成绕过网站限制的自动化。可行的公开目的是「在用户当前打开的页面上，按用户指令阅读内容并调用用户已配置的模型」。卖家批量上架、真实私信、本机 shell、跨站 Cookie 放在不下店的分发包。

`debugger` 需要单独的权限理由：用于用户明确要求的真实点击、输入和文件选择，附加期间系统会显示调试横幅，空闲约 20 秒后分离。若审核把「制造 isTrusted 事件」看成规避网站对自动化的限制，公开包应去掉 `debugger`，而不是把理由写得更长。

显著披露建议固定成侧栏首次发送前的一屏，而不是只放隐私政策 URL。最少包括：将发送的内容种类、目标源（展示主机名）、是否包含 Cookie、是否包含截图、本机存储未加密、如何关闭 CDP 与追踪。Cookie 代理和 `get_cookies` 各自再要一次确认。隐私政策 URL 放在开发者账号名下的稳定网页，说明上述表格，并写清不出售数据、不用于广告或信用评估。仓库里的 `SECURITY.md` 是威胁模型，不能代替这份政策。

## 9. 权限瘦身方案

保持 `extension/tools/test_optional_permissions.mjs` 能解释的升级连续性：已安装用户曾经授予过的可选权限名字仍然出现在清单里，避免权限含义在升级时丢失。新的公开商店条目使用新扩展 id，不必背这组「升级必须保留」的断言，清单可以更瘦。

公开包安装权限维持现在这一组即可，前提是仍要可信输入：`activeTab`、`sidePanel`、`storage`、`scripting`、`debugger`、`contextMenus`、`unlimitedStorage`、`offscreen`、`alarms`。不要把 `cookies`、`tabs`、`nativeMessaging`、历史或书签抬回安装时。不要加入 `host_permissions`。

公开包可选权限里建议删除或永不在 UI 请求的项：`<all_urls>`（按源申请已经由 `originPatternFromUrl()` 实现）、`file://*/*`（`restrictedUrl()` 已把 `file:` 当受限协议）、`nativeMessaging`、`userScripts`、`bookmarks`、`history`、`sessions`、`clipboardRead`。保留 `tabs`、`scripting` 所需的按源主机权限、`downloads`（若保存导出仍在公开功能里）、`clipboardWrite`（若复制回答仍在）。`cookies` 与 `declarativeNetRequestWithHostAccess` 仅当公开包仍提供同一源的 `cookie-proxy` 时保留，并加上一节的确认门禁。

内部分发包可以维持当前完整可选集，供卖家工作流和本机助手使用。两套包不要共用扩展 id，避免公开升级把内部权限警告重新弹给商店用户。

代码侧与清单一起改的只有三处，都属于隐私正确性，不是功能扩张：

1. 从 `INSTALL_PERMISSIONS` 移除 `declarativeNetRequestWithHostAccess`，让 `cookie-proxy` 在使用会话规则前走可选权限申请。
2. 跨源 Cookie 转发改为默认失败。
3. 修正 `optional-permissions.js` 文件头、`SECURITY.md`、`docs/agent-interop.md`，使它们描述现在的 `manifest.json`。

`debugger` 继续只存在于需要可信输入的那个包的安装权限里。

## 10. 上架前检查清单

1. 公开包与内部分发包分 id。公开包不含真实私信、本机 shell、卖家密码填充、跨源 `cookie-proxy`。
2. 首次把页面内容发给模型之前，侧栏展示目标主机名和内容种类，用户确认后才发送。
3. 隐私政策上线，开发者后台的数据类别、权限理由和包内行为一致。
4. `declarativeNetRequestWithHostAccess` 的清单位置和 `INSTALL_PERMISSIONS` 一致，并有测试锁住「未授予时不得发送 Cookie 头」。
5. `cookie-proxy` 测试覆盖：跨源被拒绝、同源才附带 Cookie、工具回执不含 `value`、URL 中的用户名密码仍被拒绝、重定向仍为 `redirect: "error"`。
6. 用商店包实际加载，确认安装警告文案、调试横幅、按源授权各出现一次，并把截图放进审核说明。
7. 工作台外部消息在审核说明里单列：谁能发、能提交密码、密码只进会话存储。
8. 数据用途变更随版本说明再次告知已安装用户。权限变宽会停用扩展，发行说明要写重新启用这一步。

## 11. 本分片不做的事

本文不改扩展代码，不改 `SECURITY.md`，不设计代码混淆、域名隐藏或更新服务器。源码是 Apache-2.0，商店包也可以被解包，混淆不能当作隐私控制。更新通道只继承本节的约束：新版本扩大数据种类或安装权限时，要重新披露，并预期 Chrome 停用扩展直到用户重新同意。

调查范围限于本仓库当前树。没有在浏览器里重新加载 `0.12.1` 观察安装警告的原文，警告级别以 `debugger` 的平台行为和本仓库测试断言为准。

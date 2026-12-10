# 06 ZIP 壳分发下从 ai-agent-node 每次拉取执行工作流：Chromium MV3 可行性与运行时

范围：PageLens（`extension/manifest.json` 中 `manifest_version: 3`，版本 `0.12.1`，显示名 `chrome-auto-agent`）若打成 ZIP 壳，每次执行前向 `ai-agent-node` 取一份工作流并运行，在 Chromium MV3 上是否可行、运行时怎样摆、版本在节点的后端、存储和页面哪一层管理。

商店渠道与 Native Host 见 [03](03-release-updates.md)，包内目录与能力门控见 [04](04-dynamic-workflow-delivery.md)，节点上账号、能力、`js-resource-store` 的现状见 [05](05-ai-agent-node-governance.md)。本文不改扩展，不改 `ai-agent-node`。

标注约定：**[仓库事实]** 来自本仓当前清单与前述分册已核对的行为；**[平台规则]** 来自 Chrome 文档（2026-12 查阅），上架前按当时页面复核；**[方案]** 本文给出的运行时与发布设计；**[待核实]** 需要在节点仓库或实机上再确认。

## 1. 结论

1. **每次从 ai-agent-node 拉取 JS/WASM 并在扩展里执行，不能作为 ZIP 壳的运行时。** service worker 与扩展页受 CSP 约束，清单里无法把 `ai-agent-node` 写成脚本源，也无法打开 `unsafe-eval`。`sandbox` 页可以 `eval` 或按自己的 CSP 加载远程脚本，但该页没有 `chrome.*`。工作流要操作标签、存储和卖家站点，就必须再搭一条特权桥；桥一旦按远程消息行事，扩展的实际功能就不再由 ZIP 决定。
2. **每次拉取声明式载荷，由 ZIP 内已有适配器执行，可行。** 这对应 MV3 明文允许的远程配置：开关、已发布实现版本、阈值、限域选择器、文案。有副作用的动作在执行前重新拉取；壳内不保存可执行脚本。
3. **步骤逻辑要脱离 ZIP 更新时，逻辑放在 ai-agent-node，壳每次只领一个已经登记的动作名。** 形状与现有跨境 Worker 的固定 `action` 分发相同。cloud 镜像里的 RPA 执行器是空模块（[05](05-ai-agent-node-governance.md)），云端负责选版和策略计算，浏览器动作仍由壳执行。
4. **版本发布不要复用桌面 `check-update`。** 那条链路的默认构建类型、平台维度、可执行 `dist_url` 和进程内分钟级缓存都不适合「下一次执行即生效」。工作流用独立的表、内容寻址 JSON 和 ops 页面。

## 2. ZIP 壳指什么

**[仓库事实]** 本仓没有面向用户的打包脚本。`extension/manifest.json` 没有 `key`、没有 `content_security_policy`、没有 `sandbox`、没有 `update_url`。解包加载时扩展 ID 随目录变化。`tools/pagelens-dev-update.mjs` 只服务 `installType === "development"` 的解包扩展。

本文的 ZIP 壳是一份固定运行时：`manifest.json`、service worker、侧栏、动作表、验签公钥。它不包含可替换的流程实现。三种加载方式的引擎约束相同，审查与更新不同：

| 加载方式 | 签名与 ID | 是否经过商店远程代码审查 | 更新单位 |
| --- | --- | --- | --- |
| 开发者模式解压 ZIP | 无商店签名；未写 `key` 时 ID 随路径变化 | 不审查。CSP 仍然强制 | 无自动更新 |
| Chrome Web Store / Edge 提交的 ZIP | 商店签名 | 审查 | 整包，由商店替换 |
| 企业 CRX3（同一 ZIP 再签名） | 自有私钥；可用清单 `key` 固定 ID | 不经 CWS。浏览器仍强制 CSP | 更新清单指向新的整包 |

换加载方式不会放宽扩展页 CSP。企业通道省掉的是商店审查，不是 Chromium 的脚本策略。

## 3. 运行时约束：manifest.json、CSP、sandbox

### 3.1 扩展页 CSP 不能为 ai-agent-node 开脚本源

**[平台规则]** 清单未写 `content_security_policy` 时，Chrome 使用默认策略：

```json
{
  "content_security_policy": {
    "extension_pages": "script-src 'self'; object-src 'self';",
    "sandbox": "sandbox allow-scripts allow-forms allow-popups allow-modals; script-src 'self' 'unsafe-inline' 'unsafe-eval'; child-src 'self';"
  }
}
```

`extension_pages` 最多放宽到 `script-src 'self' 'wasm-unsafe-eval'; object-src 'self'`。再加入 `'unsafe-eval'`、远程 `https://` 主机或其他脚本源，安装期失败，错误形如 `Insecure CSP value "'unsafe-eval'" in directive 'script-src'`。因此不能在 `manifest.json` 里把 `ai-agent-node` 的源放进扩展页 `script-src`。

这条策略覆盖弹窗、侧栏、扩展标签页、offscreen 文档和 background。本仓 background 是 `sw.js` 且 `"type": "module"`。模块 `import()` 与 `importScripts()` 只能解析包内地址；指向 `ai-agent-node` 的 URL 在开发者模式解压 ZIP 里同样被拒绝。offscreen 使用扩展页 CSP，不会因为「在屏幕外」而改走 sandbox 策略。

`fetch` JSON 不受这条限制。数据可以来自 `ai-agent-node`，代码不行。真正发出请求仍要有该主机的权限，或沿用跨境链路借已打开的工作台页代发（路径前缀 `/aipaas-cgw/ai-agent-node/`，凭据放正文，见 [04](04-dynamic-workflow-delivery.md)）。

本仓当前没有自写 CSP 键，生效的是上面的默认值，而不是带 `wasm-unsafe-eval` 的最宽允许值。默认 sandbox 策略只有在 `sandbox.pages` 非空时才落到具体页面；本仓没有这个键。

### 3.2 sandbox 能执行字符串，不能成为工作流进程

**[平台规则]** `manifest.json` 的 `sandbox.pages` 把列出的扩展页放到独立源。后果有两条：

1. 该页不能调用扩展 API，也不能直接访问非沙箱页，只能 `postMessage()`。
2. 该页不使用扩展页 CSP，而使用 sandbox 自己的 CSP。默认即允许内联脚本和 `eval()`。sandbox CSP 可以改成包含远程主机，例如 `script-src 'self' https://example.com`，但必须保留 `sandbox` 指令，且不能带 `allow-same-origin`。

因此「sandbox iframe 对从 ai-agent-node 取回的字符串执行 `eval`」在引擎上成立，也可以把 sandbox 的 `script-src` 指到节点主机再加载远程脚本。这个页面里的代码仍然点不了卖家后台、读不了 `chrome.storage`、调不了 `chrome.scripting`。

要完成工作流，特权页必须提供桥，把沙箱消息变成扩展调用。桥若接受包外才决定的动作序列，远程代码就借到了扩展权限。第 4 节说明这条路径为什么过不了「功能必须由提交包说明」的要求。

**[方案]** 工作流 ZIP 不增加 `sandbox.pages`，也不放宽 sandbox CSP。仓库里 mermaid 生成的 iframe `sandbox` 属性是图表库的渲染隔离，与清单键 `sandbox` 无关。

### 3.3 另外两条能执行字符串的 API

| API | 引擎行为 | 不作为 ai-agent-node 工作流通道的原因 |
| --- | --- | --- |
| `userScripts.execute` / `register` 的 `js.code` | 接受代码字符串。Chrome 138 起用户须在该扩展详情页打开 Allow User Scripts；更早版本须开开发者模式。`configureWorld({ messaging: true })` 之后，用户脚本可以 `runtime.sendMessage` | **[平台规则]** 该 API 只用于用户提供、无法打进安装包的脚本。用它承载服务端流程，审查视为偏离用途。本仓 `userScripts` 在 `optional_permissions`，公共构建计划移除 |
| `chrome.debugger` 配合 `Runtime.evaluate` | 能执行一段远程字符串。调试期间窗口出现横幅，用户关闭横幅则会话结束 | **[平台规则]** 文档写明它不是 `scripting` 的替代。横幅不适合卖家任务。总蓝图要求公共包去掉安装期 `debugger` |

`chrome.scripting.executeScript` 的 `files` 只能是包内相对路径，`func` 只能是调用方包内的函数。它不接收一段来自网络的源码。

## 4. 商店政策对「每次拉取」的划分

**[平台规则]** [MV3 附加要求](https://developer.chrome.com/docs/webstore/program-policies/mv3-requirements) 的要点：

1. 扩展的全部功能必须能从提交代码看出来。外部资源不得携带逻辑。常见违规包括指向包外的脚本、对远程字符串 `eval`，以及用解释器执行远程复杂命令——命令即使以数据形式下发也算。
2. 远程执行逻辑只允许出现在文档点名的 API 上，目前是 Debugger API 与 User Scripts API，且用法要符合该 API 的用途。与扩展 API 隔离的 iframe 和 sandbox 可以加载远程代码；整包功能仍须可审查，对外通信仍须满足用户数据政策。
3. 允许同步账号数据、拉取远程配置做功能开关或 A/B（逻辑仍在包内）、拉取图片等非逻辑资源，以及把数据交给服务器运算。

对照本需求：

| 每次从 ai-agent-node 取得的对象 | 判定 |
| --- | --- |
| JS/WASM，在 service worker 或扩展页执行 | 不可。CSP 拒绝安装或拒绝执行；政策第 1 条也不允许 |
| JS，只在 sandbox 内做与扩展能力无关的纯计算 | 引擎可以。政策对隔离上下文有豁免。PageLens 的卖家工作流不是这类纯计算 |
| JS，经 sandbox 或 `userScripts` 执行后，用消息指挥壳操作页面 | 不可。功能不再由 ZIP 说明，隔离豁免的前提消失，并落入「远程复杂命令」 |
| 声明式配置：目录显隐、包内已有 `implVersion`、阈值、限域选择器、文案 | 可以。属于第 3 条的远程配置。选择器只能填包内适配器已经声明的站点、容器和字段 |
| 通用步骤语言：条件、循环、任意选择器、任意点击与输入 | 不可。政策把这种解释器列为违规，载荷是 JSON 也不能改变归类 |
| 服务器算完的结构化字段，壳只渲染或写入已审核表单 | 可以。逻辑在 ai-agent-node |

[04](04-dynamic-workflow-delivery.md) 对「sandbox 里 eval 远程脚本」的结论是不采用。对工作流这个结论仍然成立。政策原文比「sandbox 一律等于远程代码」更窄：隔离且不决定扩展功能时存在豁免。本方案不使用该豁免来分发流程。

企业自托管 CRX 不经过 CWS，浏览器仍执行第 3 节的 CSP。自托管在技术上可以强行做 sandbox 桥。那样做之后，ZIP 的哈希不再代表用户机器上的行为，撤回也只能指望下一次拉取。不作为运行时。

## 5. 采用的运行时

**[方案]** ZIP 内固定四样东西。

1. **动作表。** 键是 `(flowId, implVersion, action)`，值是包内函数。未知键不执行。跨境 `task.js` 对未知 `action` 不执行，是同一形状。
2. **验签公钥。** 可以有多把 `kid`。只验证声明式载荷。
3. **清单权限。** `host_permissions`、内容脚本匹配、`externally_connectable` 只覆盖这个壳要访问的源。换源发新 ZIP。
4. **壳版本。** 即 `manifest.json` 的 `version`。载荷兼容区间写的是这个号。

有副作用的一次执行：

```text
用户操作或租约触发
  → service worker 向 ai-agent-node 拉取（身份来自网关）
  → 验签、核对哈希、serial、expiresAt、schema
  → 每个 action 都必须落在本壳动作表内
  → 只调用表内函数，参数取服务端值、壳内天花板、用户收紧值的最小值
  → 回执沿用现有 Worker 正文
任一环节失败：不执行
```

只读目录可以把已验签载荷留到 `expiresAt`，最长 15 分钟，`serial` 只增不减。真实发送、下单、改价不读这份缓存，动作前重新拉取。多步任务每一步复查租约。已经写进页面的副作用无法靠撤回消除，所以高影响步骤使用短租约和单次许可。

没有新的有效载荷时，不启动有副作用的流程。只读能力是否保留，由壳内离线最小集决定，企业写操作默认关闭。壳不缓存脚本，因此不存在「离线时重放上一份远程代码」。

壳的清单保持默认扩展页 CSP，不声明 `sandbox`（**[方案]** 示意，不是要提交的文件）：

```json
{
  "manifest_version": 3,
  "name": "chrome-auto-agent",
  "version": "0.13.0",
  "background": { "service_worker": "sw.js", "type": "module" },
  "content_security_policy": {
    "extension_pages": "script-src 'self'; object-src 'self'"
  }
}
```

这里的 `content_security_policy` 与 Chrome 默认等价，写出来是为了让发布检查能直接拒绝别人改宽。检查项：`extension_pages` 不得出现 `unsafe-eval`、不得出现 `ai-agent-node` 或任何远程主机；整份 `manifest.json` 不得出现 `sandbox` 页。包内 WASM 若以后需要编译，再单独把 `script-src` 放到文档允许的 `'wasm-unsafe-eval'`，与远程代码无关。

## 6. 逻辑经常变化时，计算留在 ai-agent-node

「不发 ZIP 又要改步骤逻辑」时，新逻辑在 `ai-agent-node` 进程内运行。ZIP 每次收到的是动作名和该动作的参数，动作名必须已经在壳的表里。

**[仓库事实]** 节点 cloud 构建把绝大部分 `workflow/` 换成空模块，只保留仓库数据面（[05](05-ai-agent-node-governance.md)）。云端可以存图、按租户选版、返回结构化结果；不能在 cloud 镜像里跑本机那套 RPA 引擎去操作浏览器。

本机 `8811` 上的 `extension-ws-bridge` 是单连接中继，没有账号、版本和流程白名单。每次拉取不走这条 WebSocket，走网关 HTTPS。`extension/lib/storage.js` 里的 `ai-agent-node` 预设指向 `http://127.0.0.1:8811/api/model-proxy/v1`，那是模型出口，不是工作流版本源。

## 7. ai-agent-node 上的版本发布：后端、存储、页面

**[方案]** 新增独立发布域。账号资格继续用 [05](05-ai-agent-node-governance.md) 的网关身份与能力求交。本节只回答「哪一版声明式载荷可以发给哪一个壳」。

### 7.1 不复用桌面 JS 发布

**[仓库事实]** `js-resource-store.checkUpdate` 的维度是桌面平台与 CPU；`build_type` 缺省为 dev 并跳过灰度；请求体可以自报 dev；返回的 `dist_url` 指向可执行包；版本缓存约 10 分钟且按进程；规则上的 `whitelist` 数组不被 `hitGray` 读取；compat 路由挂在身份中间件之前。这些行为都不能当成 PageLens 每次执行的授权。

`editions-service` 只投影计费桶。`KJ_HOST_ALLOWED_SCOPES` 只做跨境四元组准入。两处都不存放工作流载荷版本。

### 7.2 存储

两张元数据表，加一块内容寻址的规范 JSON。字节是数据，不是脚本。

`shell_release`：发出某个 ZIP 时由操作者登记，不保存 ZIP 本体。

| 字段 | 含义 |
| --- | --- |
| `shell_version` | 该 ZIP 的 `manifest.json` `version` |
| `zip_sha256` | 发行包哈希，供审计对照 |
| `extension_id` | 该渠道的扩展 ID |
| `channel` | `cws` / `enterprise` / `dev` |
| `actions` | 该壳能执行的 action 闭集 |
| `schema_max` | 该壳能读的声明 schema |
| `status` | 在役或停用 |

`workflow_release`：

| 字段 | 含义 |
| --- | --- |
| `flow_id` | 与壳内动作表同一个 id |
| `semver` | 载荷版本 |
| `schema` | 声明 schema |
| `min_shell` / `max_shell` | 兼容的壳版本区间 |
| `artifact_sha256` | 规范 JSON 的哈希 |
| `signature` / `kid` | 签名与密钥标识 |
| `status` | `draft` / `internal` / `percent` / `stable` / `disabled` |
| `percent` | 仅 `percent` 使用 |
| `serial` | 全局递增；停用也推进代际 |

`workflow_artifact`：`sha256` 与规范 JSON。建议上限 256 KiB，超出拒绝。入库扫描拒绝这些键：`code`、`script`、`wasm`、`eval`、`program`、`handler`、`source`，以及不在目标壳 `actions` 闭集中的步骤类型。

内测名单单独成表，键是网关给出的租户与用户。不复用 `js_resource_desktop_whitelist`，也不复用跨境环境变量里的四元组。

签名私钥不进表、不进页面、不进 git。库中只有 `kid`、公钥指纹和签名结果。公钥打进 ZIP 才算轮换完成，这属于发壳，不属于热更新。应急停用靠 `serial` 与 `disabled`，不靠临时换密钥。

拉取路径读数据库，或读「写入时失效」的秒级缓存。不使用 `js-resource` 那种约 10 分钟的进程内 Map。多 pod 下，停用对下一次拉取可见。

### 7.3 后端

扩展请求体里的 `userId`、`build_type`、`channel` 忽略。身份以网关头为准，与跨境「不信 body」一致。

操作接口与现有 `/api/ops/js-resource/*` 并列，路径分开，仅 ops 角色可写：

- 登记 `shell_release`
- 上传载荷，校验通过后成为 `draft`
- 读取与当前 `stable` 的字段差异
- 推进到 `internal`、`percent` 或 `stable`
- 停用

扩展数据接口：

`POST /aipaas-cgw/ai-agent-node/api/pagelens/runtime/pull`

请求携带 `flowId`、`shellVersion`、`extensionId`、本地见过的 `serial`。配对令牌放正文，避免出现在会被网关记录的 URL 上。

处理顺序：

1. 网关身份不成立：401，没有载荷。
2. 该身份对该 `flowId` 没有能力资格：403。资格来自 [05](05-ai-agent-node-governance.md) 的能力求交，不来自本表。
3. 在「可下发、壳版本落在区间内、schema 不超过壳的 `schema_max`、载荷动作集合是壳的 `actions` 子集」中选最高 semver。
4. `internal` 只发给名单；`percent` 对身份做稳定哈希，不使用设备自报的桶；`stable` 发给已具备资格的身份。
5. 没有命中：200 与空载荷。壳不执行。
6. 命中：返回规范 JSON、`sha256`、签名、`kid`、`serial`、`expiresAt`。`expiresAt` 建议不超过 15 分钟。

有副作用的 Worker `next` 再次确认同一 `serial` 仍有效。改过的壳可以跳过本地验签，跳不过服务端这一次。

### 7.4 页面

**[待核实]** 节点仓库可见 ops HTTP（[05](05-ai-agent-node-governance.md)），本仓看不到独立管理前端。页面是 ops API 上的内部管理页，不打进扩展 ZIP。没有前端时先落地 API，不把发布做进扩展侧栏。

| 页面 | 操作者看到的内容 | 写入 |
| --- | --- | --- |
| 壳登记 | 版本、扩展 ID、渠道、动作闭集、ZIP 哈希 | `shell_release`。此页不接收可执行文件 |
| 草稿 | JSON、与稳定版的字段差异、被拒绝的键 | `draft`。校验失败不分配 `serial` |
| 发布 | 目标状态、百分比、壳版本区间、待签哈希 | 状态迁移。签名动作不在页面上接收私钥 |
| 停用 | 原因 | `status=disabled`，`serial` 代际加一 |
| 审计 | 时间、操作者、flow、serial、结果、哈希 | 不记录页面正文、Cookie、令牌 |

页面没有「把 JS 打成载荷」的入口。百分比只作用于已经通过资格闸的身份。停用优先于百分比。不提供「自报 dev 则跳过灰度」的开关。

## 8. 壳在调用动作之前做的检查

- 用 `kid` 选择包内公钥，签名覆盖整份规范 JSON。
- 重算 SHA-256，与报文一致。
- `serial` 不得小于本地已接受的最大值。
- `expiresAt` 未过。
- 每个 `action` 都在本壳表内，`implVersion` 精确匹配。
- 参数取服务端、壳内天花板、用户收紧值的最小值。
- 页面与媒体 origin 是壳内常量的子集。

任一失败：丢弃报文，不执行，侧栏显示工作流版本未确认。失败载荷不写入 `chrome.storage`。

壳升级会更换动作表和公钥。旧载荷的 `max_shell` 不够时，拉取自然选不到。壳里不保留「执行上次缓存的未知动作」的分支。

## 9. 风险与待核实

| 项 | 说明 |
| --- | --- |
| 隔离豁免的边界 | sandbox 可以加载远程代码，前提是扩展功能仍由包说明。工作流桥不满足该前提。上架前用当时的 MV3 附加要求再核一次 |
| 解释器尺度 | 限域选择器与通用 RPA 语言之间没有自动阈值。动作保持闭集，新动作发新 ZIP |
| `userScripts` 开关 | Chrome 138 起是扩展级 Allow User Scripts。无论哪一档开关，都不用该 API 接收 ai-agent-node 的流程脚本 |
| 默认 CSP | 本仓未写 CSP 键，默认不含 `wasm-unsafe-eval`。以后为包内 WASM 放宽时，只加到文档允许的那个记号，不加远程主机 |
| 拉取是否依赖工作台标签 | 现有跨境请求可能由已打开的工作台页代发。标签关闭则本次拉取失败并拒绝执行。改为扩展直连时，ZIP 要带上该主机权限 |
| 管理页是否已存在 | 本仓只能确认 ops 路由的记载。没有页面时先做第 7.3 节的 API |
| cloud 空执行器 | 本地 node 能跑 RPA，不表示云端 pull 会跑同一套引擎 |
| 公钥在壳内 | 换密钥要发新 ZIP。应急停用靠 `serial` |
| 多 pod | 拉取不走分钟级进程缓存时，停用才对下一次执行生效 |

## 10. 证据

平台（2026-12 查阅）：

- [content_security_policy](https://developer.chrome.com/docs/extensions/reference/manifest/content-security-policy)：扩展页 CSP 的默认值与不可放宽的下限；sandbox CSP 可单独放宽
- [sandbox](https://developer.chrome.com/docs/extensions/reference/manifest/sandbox)：独立源、无扩展 API、可用 `eval`，CSP 禁止 `allow-same-origin`
- [MV3 additional requirements](https://developer.chrome.com/docs/webstore/program-policies/mv3-requirements)：功能须由提交包说明；隔离上下文的远程代码豁免及其前提；远程配置与服务器运算允许；远程复杂命令不允许
- [Remotely hosted code](https://developer.chrome.com/docs/extensions/develop/migrate/remote-hosted-code)：`userScripts` 与 `debugger` 的用途边界；sandbox 用于在隔离环境执行字符串
- [userScripts](https://developer.chrome.com/docs/extensions/reference/api/userScripts)：Allow User Scripts / 开发者模式开关，以及 `js.code` 与 `messaging`

本仓：

- `extension/manifest.json`：MV3，`0.12.1`，无 `content_security_policy`，无 `sandbox`
- [03](03-release-updates.md)、[04](04-dynamic-workflow-delivery.md)、[05](05-ai-agent-node-governance.md)，以及总蓝图里关于声明式配置、Worker 固定分发、`js-resource-store` 与 `extension-ws-bridge` 的结论

节点行为沿用 [05](05-ai-agent-node-governance.md) 所依据的修订 `09cfab344ce6`。本文没有重新打开该仓库，不新增那份分册未记载的文件级结论。

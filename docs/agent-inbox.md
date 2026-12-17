# Agent Inbox — external agents → PageLens

Zero-new-daemon bridge: drop a JSON job under `~/.pagelens/agent-inbox/`, PageLens service worker polls it (only when 设置 → “启用文件 inbox” is on, default **off**), executes, writes `~/.pagelens/agent-outbox/<id>.json`, and moves the job to `agent-inbox/processed/`.

Synchronous jobs can target an installed unpacked extension with `--extension-id <id>` on both `enqueue` and `wait`. The CLI puts the job in `agent-inbox/<id>/` and verifies the extension ID in the receipt. Existing clients may keep using the shared inbox. `agent_prompt` and `agent_cancel` also accept that directory, from `--extension-id`, `PAGELENS_EXTENSION_ID`, or a trimmed `agent-inbox-extension-id` (32 lowercase a–p). With none of those, prompts stay in the shared inbox. `wait` and `status` do not read the id file; `wait --extension-id` requires `consumerExtensionId` on the receipt.

Directed jobs, TikTok PTC jobs and Xiaohongshu collection jobs require the matching Native Host. The directed inbox can run up to three local TikTok MX draft creates for distinct source IDs in the same poll. Enqueue all source jobs before waiting. Each job owns its Chrome tab group and returns a separate receipt. Check the overlap of the native stage timestamps to confirm parallel execution. Other inbox actions wait for the running creates to finish. The host claims a file in `processing/` before browser work. If the worker stops before writing a receipt, the claim stays on disk for reconciliation. For a draft create, check the retained editor and draft list before submitting a replacement.

```bash
node tools/agent-inbox.mjs enqueue --extension-id "$PAGELENS_EXTENSION_ID" \
  --action bridge_call --request-json '{"tool":"list_tabs","args":{}}'
node tools/agent-inbox.mjs wait JOB_ID --extension-id "$PAGELENS_EXTENSION_ID"
```

For the installed TikTok draft runner, set `PAGELENS_EXTENSION_ID` or put the target ID in `~/.pagelens/agent-inbox-extension-id`. The file is a local routing preference.

Poll interval: 30s for packaged installs (Chrome clamps alarms to ≥30s), ~6s when loaded unpacked. Polling lazily reuses the shared persistent `connectNative` RPC port by default instead of spawning a new Native Host process on every poll (`readdir`). The current Native Host multiplexes concurrent `rpc.call` / `rpc.result` requests; older hosts are detected and used in serial mode. The port closes after 90s idle in the service worker or 45s idle in a page; disabling Agent Inbox immediately releases an idle port without interrupting in-flight requests. Where `connectNative` is unavailable, requests gracefully fall back to one-shot `sendNativeMessage`. If the host is unavailable, polling backs off from 1 to 30 minutes.

Page actions (`paste_html`, `wechat_fill_draft`, `cose_publish`) only target tabs whose origin is in `agentBridgeOrigins` (same allowlist as the bridge), and each job opens a confirmation window. Unanswered within 60s → rejected (`failCriteria: "not_confirmed"`). Use `wait --timeout` ≥ 90000 so there is time to click 允许.

Requires **Native Host** (`com.pagelens.agent.host`) so the extension can read/write those directories:

```bash
node native/install-native-host.mjs --extension-id anpjolmpgjncncpocenkchhpkefopjne
```

Then reload PageLens on `chrome://extensions`.

## Development updates

`tools/pagelens-dev-update.mjs test` runs the extension and Native Host regression tests. It includes a directed PTC draft inspection with real Native Messaging and a fixture seller page. It can run without a browser or store session.

### TikTok México seller actions

Use `ptc_mx_seller_action` with the unpacked extension ID and a JSON request. The target store must be signed in and the Seller Center origin must already be authorized. Each request opens its own working tabs.

```sh
node tools/agent-inbox.mjs enqueue --extension-id "$EXTENSION_ID" \
  --action ptc_mx_seller_action --request-json '{"mode":"read_orders","orderStatus":"to_ship"}'
node tools/agent-inbox.mjs wait "$JOB_ID" --extension-id "$EXTENSION_ID"
```

| Mode | Request fields and readback |
| --- | --- |
| `reprice_draft` | `sourceId`, `draftId`, `multiplier` and `baselinePricesMXN` with one `{label, priceMXN}` entry per saved SKU. For listing tests use `multiplier: 100` and `maxTotalStock: 10`. Stock is reduced only when the sum across the product's SKUs exceeds 10. When supported by the visible seller price control, the test reads the exact SKU's maximum — from the rendered ceiling hint or the price control's own price limit configuration — after attempting the requested price. The receipt records the requested price, maximum and saved price. A multiplier of 10 remains accepted for existing jobs. Retry with the same multiplier and baseline. Verify prices, inventory and selected attributes after refreshing the registered draft. |
| `publish_draft` | `sourceId`, `draftId` and `offer` with confirmed `brand`, `packagedWeightGrams`, `packageCm` with `length`, `width` and `height`, and `skus` with `label`, `priceMXN` and `stock`. Verify the exact saved offer, then select 提交审核 on the registered draft. A seller advisory that offers 返回编辑 / 提交 (for example the at-least-5-images suggestion) is confirmed once so the submission proceeds; every other dialog shape stays unresolved. An uncertain result stays recorded for reconciliation and prevents a duplicate submit, except an attempt that stopped at a seller dialog, which never dispatched and can be retried. |
| `listing_status` | `productId`. Read the status and any edit link from the product column and status column for that exact ID. `under_review` records review and `active` records a confirmed live listing. |
| `optimize_listing` | `productId`, the `editorUrl` opened by that exact product row, and the `beforeTitle` and `afterTitle` in Spanish. Use 更新 and verify the saved title, selected attributes, price and stock after refreshing. |
| `delist_listing` | `productId`. Use the exact active row's 下架 control, including the More menu when present. Confirm only the seller's one-item dialog and check the same ID after refreshing 已下架. |
| `read_orders` | Optional `orderStatus`. Review the selected status and the count within Seller Center's current time range and filters after refresh. |

Use the PTC receipt's `verified` and `status` fields to decide which seller action can run next. Keep the exact saved editor open when the publish result is uncertain.

Approval tracking is off by default. Enable it in Settings → Advanced → TikTok Shop 审核跟踪 before submitting a product or title change. With the file Inbox, seller bridge and seller origin enabled, PageLens reads one due product about once a minute from an already open Mexico **All products** list. Automatic tracking never opens, refreshes or closes tabs. A list loaded before submission is marked stale until the user refreshes it or opens a new list. A matching 在售 row confirms a listing, and a title update also requires the expected title. PageLens records the approval in Inbox activity and sends a desktop notification when available.

The tracking panel shows the last observation, deadline and outcome for each product. You can stop one record or turn tracking off to end all pending records. Missing products and closed lists can wait up to 24 hours from submission. A fresh opt-in applies to future submissions. On upgrade, unfinished records from the earlier automatic tracker move to history. A directed `listing_status` job remains available for an on-demand, refreshed check.

Run these commands in the checkout that Chrome loads as an unpacked extension:

```bash
node tools/pagelens-dev-update.mjs prepare --extension-id EXTENSION_ID
node tools/pagelens-dev-update.mjs update --extension-id EXTENSION_ID --ref origin/main
```

`prepare` writes the ignored `extension/local-development.json`. The running extension needs to already contain the development update handler. If an older worker is still loaded, load a build with the handler once through Chrome. Once active, the update command confirms the target checkout and idle status, tests the selected locally available revision, refreshes the installed TikTok tools, and requests an update through the directed inbox. The extension records acceptance, calls its own `chrome.runtime.reload()`, and confirms the same request from the new worker. A pending job, chat, or delegate prevents the update.

Add `--source-id SOURCE_ID --draft-id DRAFT_ID` to run a read-only inbox and PTC smoke test after the new worker confirms readiness. For a create test, pass `--source-url JAPAN_PRODUCT_URL --rate JPY_TO_MXN`. A source that already has a registered draft uses read-only verification. An unfinished source record stops the workflow and keeps the current editor and record available for recovery. A failed local test stops the workflow before asking Chrome to reload.

## Directories

| Path | Role |
|------|------|
| `~/.pagelens/agent-inbox/*.json` | Shared pending jobs |
| `~/.pagelens/agent-inbox/<extension-id>/*.json` | Directed pending jobs |
| `processing/` in each inbox | Claimed requests awaiting a receipt |
| `~/.pagelens/agent-inbox/processed/` | Completed job copies |
| `~/.pagelens/agent-outbox/<id>.json` | Results |
| `~/.pagelens/agent-payloads/` | Large HTML bodies (CLI auto-splits) |

## Job schema

```json
{
  "id": "uuid",
  "createdAt": "2026-10-01T00:00:00.000Z",
  "action": "paste_html | clipboard_write | cose_publish | wechat_fill_draft | bridge_call | agent_prompt | agent_cancel | xhs_collect_leads",
  "tabUrlIncludes": "mp.weixin.qq.com",
  "title": "...",
  "html": "...",
  "htmlFile": "/absolute/or/~/path.html",
  "text": "...",
  "markdown": "...",
  "platforms": ["wechat"],
  "selector": "optional CSS",
  "preferTrustedPaste": true,
  "allowInsertHtmlFallback": false
}
```

### Actions

- **`clipboard_write`** — rich write (text/html) via offscreen document (same stack as sidepanel tools).
- **`paste_html`** — clipboard_write → focus `selector` (or active editable) → **CDP trusted Meta/Ctrl+V**. Fallback: inject `pasteIntoPage` (paste-event first). **Does not count insertHTML-only as success** unless `allowInsertHtmlFallback: true`.
- **`wechat_fill_draft`** — set `#title` with native value setter; focus body ProseMirror excluding `.title-editor__input`; clipboard + trusted Cmd+V; verify title exact and body text length > 500. Does **not** click 发表.
- **`cose_publish`** — `companions.cosePublish` in MAIN world on an allowlisted https tab where `$cose` exists.

- **`agent_prompt`** — 把自然语言任务交给 PageLens 的 LLM Agent，跑完把回复写回 outbox。侧栏开着时走侧栏会话（与用户手动输入同一条 `sendPrompt` 路径）；**侧栏没开时自动改在后台（Service Worker）运行，不需要有人点图标**（见下文 `runtime`）。**不依赖** `agentBridgeEnabled`，也不需要 remote-debugging / 9222。需要先打开「启用文件 inbox」（默认关），否则服务工作线程不会轮询。
- **`xhs_collect_leads`** — 在后台运行小红书线索采集，可选上传 ai-agent-node CRM。

## 小红书线索采集（xhs_collect_leads）

启用文件 inbox 并保持 Chrome 运行即可投递。动作范围为只读读取小红书笔记与评论、分析线索及按设置上传 CRM，不发送私信或评论，也不预填站内输入框。指定的 `--tab-id` 用于选取标签页，省略时由采集流程选择或打开小红书标签页。

```sh
node tools/agent-inbox.mjs enqueue --action xhs_collect_leads \
  --keywords '猫咪饮水,宠物饮水机' --goal '寻找有猫咪饮水痛点的买家' \
  --tags '宠物用品,饮水需求' --sort latest --max-notes 4 --auto-upload-crm false
node tools/agent-inbox.mjs wait JOB_ID --timeout 300000
```

| CLI 参数 | Job 字段与默认行为 |
| --- | --- |
| `--keywords` | `keywords`，逗号或换行分隔。留空时读取发现页热点。 |
| `--goal`、`--tags` | `marketingGoal`、`categoryTags`。标签用逗号或换行分隔。省略时沿用本机已保存设置。 |
| `--auto-tag-keywords`、`--no-auto-tag-keywords` | `autoTagKeywords`。可用 `--auto-tag-keywords false` 关闭。省略时使用保存的设置，初始开启。 |
| `--auto-upload-crm`、`--crm-base-url` | `autoUploadCrm`、`crmBaseUrl`。裸开关或 `true` 开启，`false` 关闭。省略开关时使用保存的设置，初始关闭。 |
| `--sort`、`--pacing` | `sort` 为 `general`（默认）、`hot` 或 `latest`。`pacing` 为 `standard`（默认）、`relaxed` 或 `fast`。 |
| `--max-notes`、`--min-likes`、`--min-comments` | `criteria.maxNotes`、`criteria.minLikes`、`criteria.minComments`。 |
| `--use-model` | `useModel`，默认开启，可显式传 `false`。 |

直接写入任务 JSON 时可将字段放在顶层或 `request`，同名字段以 `request` 为准。自动上传使用已登录的 CRM 账号。请先在侧栏授予 CRM 网关站点访问权限，后台任务只检查已有授权。企业锁定包使用绑定的 CRM 网关。启用远程工作流管理时，任务会先取得执行许可并遵守下发的采集条数上限。

Outbox 顶层字段包含 `platform`、`scannedNotes`、`qualifiedNotes`、`appliedTags`、`summary` 和 `warnings`。用 `crmUpload.ok` 核对入库结果，`crmUpload: null` 表示未执行上传。采集因登录墙、验证码或限流中止时返回 `ok: false` 和 `riskSignal`。远程管理拒绝执行时返回 `code: "remote_denied"`。

## agent_prompt（外部总控 → PageLens Agent）

Job 字段：`id`、`prompt`（必填）、可选 `tabUrlIncludes` / `tabId`（先切到该标签；`panel` 运行需与侧栏同窗口，`headless` 任意窗口）、`url`（配合 `tabUrlIncludes`，找不到则新开）、`timeoutMs`（默认 180000，范围 5000–600000）、`metadata`（原样回传）、`runtime`、`capsule`、`maxSteps`（后两者仅 `headless`）。

### runtime：侧栏运行 vs 后台运行

Chrome 不允许扩展在没有用户手势时调用 `chrome.sidePanel.open()`，所以 Service Worker 无法自己把侧栏拉起来（`launchd` / 登录项 / 原生助手也不行：手势必须发生在浏览器里）。因此 `agent_prompt` 不再依赖侧栏：

| `runtime` | 行为 |
|---|---|
| `auto`（默认） | 只 ping 优先窗口一次。有应答就使用该侧栏，否则在 Service Worker 里后台跑 |
| `panel` | 指定 `tabId` 时只探测该标签所在窗口。否则先 ping 当前窗口，有应答就使用它，无应答则在约 6 秒的同一个预算内，按轮顺序 ping 候选窗口（含当前窗口）。`getContexts` 缺失、返回值不是数组、包含非整数或负数 `windowId`，或没有有效窗口 ID 时，合并 `chrome.windows.getAll()` 返回的有效窗口 ID。一轮恰好一个应答就使用该侧栏，多个应答立即返回 `AMBIGUOUS_PANEL`，即使提供了 `tabUrlIncludes` |
| `headless` | 只在后台跑，即使侧栏开着也不占用它 |

后台运行复用「委托任务」运行器（`lib/agent/delegate.js`），关掉侧栏、最小化窗口都不影响，只要 Chrome 进程在、扩展已启用、「启用文件 inbox」已开。它是**无人值守**的，和侧栏会话的差别：

- 不带前文上下文，不出现在侧栏聊天记录里；结果只在 outbox（`result.runtime:"headless"`、`result.taskId`）。
- 授权按委托规则：只能访问 `agentBridgeOrigins`（带 `token` 的 job 用 token 的 origins ∪ 出站白名单）；有副作用的动作需在**意图胶囊**内——胶囊来自 job 的 `capsule`，省略则只从 `prompt` 原文抽取。例：`{"actions":["publish"],"platforms":["zhihu","wechat"]}`。
- 胶囊外的副作用动作被拦下，记在 `result.denied`（`NEEDS_WIDER_AUTHORIZATION`）。
- 命中不可逆清单（发布 / 删除 / 上传等）→ 进侧栏待批准队列，job 以 `ok:false, errorCode:"CONFIRMATION_REQUIRED"` 结束，`result.pending` 给出 `pendingId`。**无人值守的 9:45 发布请用带「免不可逆清单确认」的 token**（设置 → 外部 Agent；审计记 `optOut`），并配上明确的 `capsule`，否则每次都会停在待批准。
- 同一时刻仍只跑一个 `agent_prompt`；`maxSteps` 默认 12、上限 40；`hitlMode` 不适用。

```bash
node tools/agent-inbox.mjs enqueue --action agent_prompt \
  --prompt-file /tmp/publish-prompt.txt --tab-url-includes localhost:8080 --timeout-ms 300000
node tools/agent-inbox.mjs wait <id> --timeout 300000
```

id 文件存在时，同一条命令会写到 `agent-inbox/<id>/`。

Outbox：

```json
{ "id": "...", "ok": true, "action": "agent_prompt", "finishedAt": "...",
  "consumerExtensionId": "可选",
  "result": { "summary": "Agent 最终回复原文", "steps": [{ "name": "click", "ok": true, "preview": "..." }] },
  "metadata": {}, "meta": { "action": "agent_prompt", "ms": 41234 } }
```

不带 `--extension-id` 的 wait 不要求 `consumerExtensionId`。

失败时 `ok:false` + `error` + `errorCode`：

| errorCode | 含义 |
|---|---|
| `SIDEPANEL_NOT_OPEN` | 仅 `runtime:"panel"` 在约 6 秒后仍未收到应答时返回。无 `tabId` 时，所有候选窗口共享这段发现时间。有 `tabId` 时，只等待该标签所在窗口。去掉 `runtime`（默认 `auto`）即可后台运行 |
| `HEADLESS_UNAVAILABLE` | 后台运行环境未就绪（SW 刚重启 / 扩展需重载） |
| `CONFIRMATION_REQUIRED` | 后台运行遇到不可逆动作，已进待批准队列（见 `result.pending`） |
| `AGENT_BUSY` | 侧栏开着且 Agent 正在跑别的（如用户正在手动对话）。不会打断它；要避开这类冲突用 `runtime:"headless"` |
| `TAB_NOT_FOUND` / `WRONG_WINDOW` | 指定的标签找不到 / 不在侧栏所在窗口（`WRONG_WINDOW` 仅侧栏运行） |
| `TIMEOUT` | 超过 `timeoutMs`，已让侧栏 Agent 停止 |
| `CANCELLED` | 被外部 agent 用 `agent_cancel` / `cancel` 取消（见下） |
| `ABORTED` / `AGENT_FAILED` | 被中止 / 模型或工具失败（`error` 为原因，含"未配置模型"） |
| `BAD_JOB` / `DISABLED` | 缺 `prompt` / `agentPromptEnabled=false`（默认开） |

约定与限制：
- **串行**：同一时刻只跑一个 `agent_prompt`；后面的留在 inbox 排队，前一个结束后下一轮轮询（解包约 6s，打包安装 30s）再启动。
- 侧栏运行：任务在**当前侧栏会话**里执行（会出现在聊天记录中，带前文上下文），页面内容取被激活标签。
- 侧栏运行的授权模式沿用设置里的 `hitlMode`：`strict`/`balanced` 遇到需确认的操作会等人点，直到超时；无人值守请评估是否用 `autonomous`。
- `steps` 只含工具名/成败/预览；截图不单独落盘。
- 进度和结果同样显示在侧栏设置的「外部 Agent 活动」与图标角标。
- 提示词里的"不要宣称成功失败、只报事实"之类约束由总控写进 `prompt`，扩展不做改写。

### 停止任务（agent_cancel）

```bash
node tools/agent-inbox.mjs cancel <promptId>   # 停指定任务：排队中直接撤销，运行中让侧栏中止
node tools/agent-inbox.mjs cancel              # 停当前正在运行的 agent_prompt（不管 id）
node tools/agent-inbox.mjs cancel --all        # 同上，并撤销 inbox 里所有排队中的 agent_prompt
```

同样的 id 来源（`--extension-id`、`PAGELENS_EXTENSION_ID`，或 trim 后的 `agent-inbox-extension-id`）会把 `agent_cancel` 写进定向目录；都没有时仍写共享根。

- 等价于投递 `{ "action": "agent_cancel", "targetId": "<promptId，可省>" }`；`targetId` 与当前运行的 id 不符时返回 `ID_MISMATCH`，不会误杀别的任务。
- 运行中的任务在下一轮轮询（解包约 6s，打包安装 30s）内中止，与侧栏「停止」按钮同一路径；被取消任务的 outbox 为 `ok:false, errorCode:"CANCELLED"`，`agent_cancel` 自己的 outbox 为 `{ ok:true, cancelled:true|false }`（没有在跑则 `cancelled:false`）。
- 中止是在工具调用边界生效：已经发出的单次点击/输入无法撤回，已执行的页面副作用（如已点「确定」发布）不会回滚。
- 兜底：`timeoutMs` 到期自动取消（`TIMEOUT`）；人也可以直接点侧栏的停止按钮。

### 每天 9:45 无人值守发布（建议配置）

1. 设置里打开「启用文件 inbox」，Native Host 已登记（见上）；Chrome 要在运行（登录项里加 Chrome 即可开机自启，**不需要**打开侧栏）。
2. 设置 → 外部 Agent：建一个 token，origins 只放发布页（如 `http://localhost:8080`），勾选「免不可逆清单确认」。`~/.pagelens/agent-tokens/<name>.token` 用 `--save-token` 保存（0600）。
3. 定时任务（cron / launchd）里投递：

```bash
node tools/agent-inbox.mjs enqueue --action agent_prompt --runtime headless \
  --prompt-file ~/.pagelens/publish-prompt.txt --tab-url-includes localhost:8080 --url http://localhost:8080/ \
  --capsule-json '{"actions":["publish"],"platforms":["wechat","zhihu","bilibili","xiaohongshu","douyin"]}' \
  --max-steps 30 --timeout-ms 600000 --token-file ~/.pagelens/agent-tokens/<name>.token
node tools/agent-inbox.mjs wait <id> --timeout 660000
```

4. 读 outbox：`ok:true` 才算成功；`CONFIRMATION_REQUIRED` / `result.denied` 表示被拦下，不要当成功处理。
5. 不需要 LLM 摸索的固定流程仍优先用下面的 `doocs-publish.mjs`（`bridge_call`，同样不需要侧栏）。

## Doocs 多平台发布（不走 LLM）

`tools/doocs-publish.mjs` 通过 inbox 的 `bridge_call` 确定性地完成「点发布 → 精确勾选平台 → 确定」，实测约 40 秒（每个 bridge_call 要等一次轮询，解包约 6s，打包安装 30s），比让侧栏 Agent 摸索快一个量级。需要 `agentBridgeEnabled` 且白名单含 `localhost:*`，不需要 9222。

```bash
# 默认 dry-run：勾选并核对，不点确定
node tools/doocs-publish.mjs --platforms 微信公众号,知乎,B站,小红书,抖音
# 真发布，并在点击后轮询 20s 收集弹窗文字 / toast 原文
node tools/doocs-publish.mjs --platforms 微信公众号,知乎,B站,小红书,抖音 --confirm --wait 20
```

- 平台名写标签前缀即可；对话框里其余已勾选的平台会被取消，最终勾选必须与 `--platforms` 完全一致，否则退出码 2 且不点确定。
- 输出只有事实：勾选状态、`missing` / `unexpected`、确认后的弹窗文字与 toast。
- 底层工具 `set_checks`（按标签文字批量勾选，真实点击 + 回读）也可用于侧栏 Agent 和 `bridge_call`。

## CLI

```bash
# enqueue
node tools/agent-inbox.mjs enqueue \
  --action wechat_fill_draft \
  --title '文章标题' \
  --html-file /tmp/body.html \
  --tab-url-includes 'mp.weixin.qq.com'

# wait for result
node tools/agent-inbox.mjs wait <id> --timeout 90000

# inbox / outbox counts
node tools/agent-inbox.mjs status
```

## Token jobs (no confirmation window)

A job may carry `"token": "plk_…"` (a per-agent token from 设置 → 外部 Agent, see [agent-interop.md §0](agent-interop.md)). CLI: `--token-file ~/.pagelens/agent-tokens/<name>.token` or env `PAGELENS_TOKEN`; the job file is written 0600.

- Valid token with enough scope → runs **without** the confirmation window, on tabs matching the token's origins (not `agentBridgeOrigins`), audited as `inbox.<action>`.
- Required scopes: `clipboard_write` → `clipboard`; `paste_html` / `wechat_fill_draft` → `page:act` + `clipboard`; `cose_publish` → `page:act`; `bridge_call` → the tool's own scope.
- Invalid / expired / revoked token → `UNAUTHORIZED` (no fallback to the confirmation window). Missing scope → `SCOPE_DENIED`.
- The copy in `processed/` has `"token": "[redacted]"`.

## Settings

- `agentInboxEnabled` (default `false`) — toggle “启用文件 inbox” in settings. Off means no alarm, no Native Host calls, and any idle shared Native Host RPC port is released immediately (in-flight requests are allowed to finish).
- `agentBridgeOrigins` — origin allowlist for page actions (defaults include `https://mp.weixin.qq.com`, localhost).
- `cdpInput` must stay enabled for trusted paste.
- `nativeShell` / Native Host must be installed for the current extension id.

## Success criteria for WeChat

Outbox `method` should be `trusted_paste` (or fallback `paste-event`). If `failCriteria: "insertHTML_only"`, treat as **FAIL** for publish quality gates.

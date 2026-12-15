# TikTok Shop 商品上架现有闭环审计、侧栏面板设计方案与真实 Chrome E2E 测试计划

> 审计基线：PR #129（`744bb1d`）+ PR #131（`4ecc894`）已合入 `main`；本报告聚焦 TikTok Shop 商品上架安全闭环（店铺价格极限 + 检测到在售后自动下架）与交接方案。  
> 性质：纯只读代码与本机 Chrome 环境勘察报告（未修改任何业务代码或 Git 状态）

---

## 执行摘要（TL;DR）

1. **现有 TikTok MX 上架安全闭环现状**：后端已具备完整的 **建草稿（`ptc_create_mx_draft`）→ 核对/修复（`ptc_inspect_mx_draft` / `ptc_repair_mx_draft`）→ 测试调价与限库存（`reprice_draft`）→ 提审（`publish_draft`）→ 查状态（`listing_status`）→ 下架并核对已下架（`delist_listing`）** 原语，由扩展 Service Worker 经 Chrome Native Messaging（`com.pagelens.host`）驱动 Node PTC 与浏览器白名单工具执行。但**「检测到在售后自动下架」目前尚未自动化**——`extension/lib/agent/mx-approval-watch.js` 默认关闭且仅做被动读表与桌面通知，需外部调用方（或人工）轮询 `listing_status` 后手动触发 `delist_listing`。
2. **关于 `reprice_draft` 极限价机制的明确核查结论**：**默认不是**「把价格直接调到店铺允许上架的价格极限」，而是 **「基准价 × 倍数（`multiplier` 仅接受 `10` 或 `100`，`mx-list.mjs` 默认 `100`），且仅当 `multiplier === 100` 且 `100×` 超过动态上限时才向下裁剪（clamp）到上限」**。对低价 SKU（例如 `9.99 MXN`，`100× = 999 MXN < 店铺上限 4672.5 MXN`），价格会停留在 `999 MXN` 而非店铺上限；此外还存在**多 SKU 缺失 DOM 错误提示兜底、非中文界面上限正则失效、`publish_draft` 无安全价门禁、`publishDraft` 标题回查死代码**等 15 项边界风险（详见第 2 节）。
3. **对标 `temu-product-listing` 的侧栏「TikTok Shop 商品上架」MVP 架构**：推荐 **混合架构（Sidepanel 面板 + Service Worker 持久化状态机 & `chrome.alarms` 安全监控器 → 直连既有 Native PTC `runNativeDraft`）**。该方案 100% 遵守仓库 `AGENTS.md` 的 PTC 默认约束，直接复用 ~6,845 行已验证的 TikTok MX 后端代码，支持关闭侧栏后持续监控审核并在转 `active` 后自动下架；新增生产代码约 **1,500–2,000 行**（含单测约 **2,100–2,900 行**，约 **4–6 人日**），仅为纯扩展重写方案的 ~1/4。
4. **当前 Chrome 环境无法响应 File Inbox 的根因与最简 E2E 方案**：本机勘察发现 **5 重断点同时命中**：
   - Default Profile 启用的 `ancgkjlgkdeeihbaldclghfklikkcdfd` 是 `<downloads>/pagelens-0.12.19/跨境助手`（商户锁定包 `ui-profile=merchant`，`merchant-mode.css` 隐藏高级设置页、未授 `nativeMessaging` 权限、不在 `com.pagelens.host.json` 的 `allowed_origins` 中，且缺少 PR #129 `flows/tiktok-shop/`）；
   - `~/.pagelens/agent-inbox-extension-id` 与 `SKILL.md` 指向的 `dbmbpbmgfbgbmobeoelhhgmnoekmffkp` 在 Chrome `Default` Profile 中已卸载（`Secure Preferences` 为 `{}`）；
   - 本工作树 `extension/`（`v0.12.20`）尚未加载到 Chrome，而旧仓 `chrome-plugin-gemini/extension`（`v0.12.1`，`anpjolmpgjncncpocenkchhpkefopjne`）和旧版 `~/.pagelens/pagelens-host`（`HOST_VERSION 1.4.0`）仍占着全局配置。  
   最简真实闭环方案是在当前已登录墨西哥店铺的 Chrome `Default` Profile 加载本工作树 `extension/`，重注册 `install-native-host.mjs`，在侧栏授予 `nativeMessaging` 并开启 `#agent-inbox` / `#agent-bridge` + TikTok 域白名单，随后按单品安全剧本执行并留痕（测试完可一键还原 `~/.pagelens/pagelens-host`）。

---

## 1. 现有 TikTok MX 上架与安全闭环能力全景

### 1.1 分层架构与核心代码分布

TikTok MX 上架链路跨越 **外部编排 CLI / 侧栏 Skill → 扩展 Service Worker（File Inbox + Native Port 桥接）→ Native Messaging Host（Node PTC 引擎）→ 墨西哥卖家中心浏览器页面** 四层：

| 层级 | 核心文件 | 职责与边界 |
| --- | --- | --- |
| 外部编排 & SOP | `.agents/skills/pagelens-tiktok-mx-listing/scripts/mx-list.mjs`（994 行）<br>`extension/skills/tiktok-mx-lifecycle/SKILL.md`（106 行）<br>`tools/agent-inbox.mjs`（384 行） | `mx-list.mjs` 支持 `.numbers/.csv/.tsv/.txt/.md/.json` 批量解析、3 窗口并发建草稿、串联 `reprice_draft` / `publish_draft`、单步 `listing_status` / `delist_listing` / `optimize_listing` / `read_orders`，内置受保护商品拦截（`1738630710999877196`）、验证码（退出码 2）与未登录熔断（退出码 3）及分阶段耗时/Token 报表。 |
| 建草稿 CLI（仅草稿） | `tools/tiktok-mx-draft.mjs`（1,763 行）<br>`tools/tiktok-mx-ptc.mjs`（646 行）<br>`tools/tiktok-mx-tabs.mjs`（112 行） | 仅覆盖草稿侧命令：`install` / `create` / `prepare` / `recollect` / `generate` / `rerun` / `save` / `resave` / `verify` / `replay`。**不包含** `reprice_draft`、`publish_draft`、`listing_status`、`delist_listing`。抓取日本站 PDP、`curl` + ImageMagick `magick` 处理图片、调用 `@mage-ai-lab/agent-loop/ptc` 与 Anthropic API / `claude -p` 生成双语商品方案并登记到 `~/.pagelens/mx-draft-sources/<sourceId>.json`。 |
| 扩展侧路由与受控传输 | `extension/lib/agent/inbox.js`<br>`extension/skills/tiktok-mx-draft/tiktok-mx-native.mjs`（235 行）<br>`extension/skills/tiktok-mx-draft/tiktok-mx-seller-request.mjs`（143 行）<br>`extension/skills/tiktok-mx-draft/tiktok-mx-inspect.mjs`（50 行） | `inbox.js` 轮询 `~/.pagelens/agent-inbox/<extId>/`（`ptc_create_mx_draft` 最多 3 路不同 `sourceId` 并发；`ptc_mx_seller_action` / `ptc_repair_mx_draft` 要求定向无 token 且串行执行）。`tiktok-mx-native.mjs` 通过 `chrome.runtime.connectNative("com.pagelens.host")` 启动 Native Host 长连接，并在每条 `mx.tool` 回调上执行严格的 URL/工具白名单校验（`createDraftTransport` / `createMxSellerTransport`）。 |
| 页面注入脚本（共享） | `extension/skills/tiktok-mx-draft/tiktok-mx-commerce.mjs`（828 行）<br>`extension/skills/tiktok-mx-draft/tiktok-mx-editor.mjs`（1,062 行）<br>`extension/skills/tiktok-mx-draft/seller-product-list.mjs`（57 行）<br>`native/mx-seller-page.mjs`（237 行） | 序列化注入卖家中心执行表单读写、SKU 价格/库存/上限读取（`readDraftSkuCeiling`、`setDraftSkuPrice`）、提审按钮与建议弹窗确认（`editorSubmitCode`、`editorAdvisoryConfirmCode`）、商品管理列表状态识别（`sellerProductRows`）及三阶段下架动作（`runDelistAction`）。 |
| Native Host 卖家动作引擎 | `native/pagelens-host.mjs`（L1220–1266）<br>`native/mx-draft-port.mjs`（52 行）<br>`native/mx-ptc-seller.mjs`（399 行）<br>`native/mx-ptc-reprice.mjs`（359 行）<br>`native/mx-ptc-inspect.mjs`（63 行）<br>`native/mx-ptc-repair.mjs`（187 行）<br>`native/mx-ptc-orders.mjs`（166 行） | `mx-draft-port.mjs` 按端口消息类型分发 `mx.create` / `mx.repair` / `mx.seller` / `ptc.inspect_mx`。`mx-ptc-seller.mjs` 统一承载 6 种卖家模式（`reprice_draft`、`publish_draft`、`listing_status`、`delist_listing`、`optimize_listing`、`read_orders`），每步完成后通过 `createPtcExecTool` 沙盒回读验真（`ptcVerify`）。 |
| 被动审核观察（仅通知） | `extension/lib/agent/mx-approval-watch.js`（230 行）<br>`extension/lib/agent/mx-approval-read.js`（79 行）<br>`extension/sidepanel/mx-approval-panel.js`（165 行） | 默认关闭；开启后在 `inbox.js` 轮询周期内按 60 秒间隔（最长 24 小时）**被动读取用户已打开的 `tab=all` 页面**，识别到 `active` 时写 Inbox 活动记录并弹桌面通知。**不会主动打开标签页，也绝不自动触发 `delist_listing`**。 |

### 1.2 核心四步安全闭环的底层机制

#### (1) `reprice_draft`（`native/mx-ptc-reprice.mjs` + `extension/skills/tiktok-mx-draft/tiktok-mx-commerce.mjs`）
- **请求校验**：`mxSellerRequest`（`tiktok-mx-seller-request.mjs:69-77`）与 `runMxDraftReprice`（`mx-ptc-reprice.mjs:178-182`）强约束：
  - `sourceId`、`draftId` 为 12–22 位数字串；
  - `baselinePricesMXN` 必须覆盖草稿中的每一个 SKU；
  - `multiplier` **仅允许 `10` 或 `100`**；
  - `maxTotalStock` 可选，提供时**仅允许 `10`**。
- **文件锁与登记校验**：加目录锁 `~/.pagelens/tiktok-mx-<sourceId>.lock`（L186, L217），调用 `registeredListing(sourceId, draftId)` 校验 `~/.pagelens/mx-draft-sources/<sourceId>.json` 与 `/tmp/pagelens-mx-<sourceId>-*/{source,listing}.json` 一致，打开草稿页 `https://seller.tiktokshopglobalselling.com/product/edit-draft/<draftId>?shop_region=MX` 并用 `readFreshDocument` 强刷取基准快照。
- **动态上限读取（双路径，依赖编辑模式）**：先调用 `draftSkuEditorMode`（`tiktok-mx-commerce.mjs:527-538, 680-682`）：仅当 `rows().length === 1` 且可见单 SKU 批量编辑条 `[data-id="product.publish.skus.batch_edit"]`（含 `全部`、`应用` 按钮）时判定为 `"batch"` 模式，否则（**所有 ≥2 个 SKU 的多规格商品**）判定为 `"row"` 模式。
  - **路径 A — React Fiber 读取（`readDraftSkuCeiling`，`tiktok-mx-commerce.mjs:659-671`）**：在 `"row"` 与 `"batch"` 两种模式下，**仅当 `multiplier === 100` 时**调用。从价格 `<input>` 的 `__reactFiber$` 沿 `.return` 向上遍历最多 30 层，读取 `fiber.memoizedProps?.currency?.price_limitation` 中的 `max_sale_price`；去重后**仅当唯一正数上限（`limits.length === 1`）时返回该值**，否则返回 `null`。
  - **路径 B — DOM 校验错误回读（`setDraftSkuPrice` → `maximum()`，`tiktok-mx-commerce.mjs:580-611`）**：**仅在 `"batch"` 模式且 `allowCap = (multiplier === 100)` 时生效**。先写入目标价并点批量 `应用`，在 `observePrice`（至少等待 800ms、最多 16×200ms）内扫描 `span.text-critical-on-surface` 文本是否匹配 `/^价格不能超过\s*((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?)$/`；若解析出单一上限 `cap` 且 `baseline <= cap < target`，立即改填 `cap` 并等待报错消失后确认。
- **库存按比例压缩（`capInventory`，`mx-ptc-reprice.mjs:86-98`）**：当 `maxTotalStock === 10` 且总库存 > 10 时，按最大余数法等比缩放到总计 10 件（0 库存 SKU 保持 0，任何 SKU 不增库存）。
- **保存、刷新与回写**：保存前用 `verifyPreserved` + `verifyAttributeSelections` 确认标题/描述/图片/类目/品牌/属性/包装未漂移；若 `multiplier === 100` 则把已发现上限落盘到 `<runDir>/test-price-100-<sha256前16位>.json`；点击 `另存为草稿` 后通过 `reopenSavedDraft` 最多重试 3 轮刷新（间隔 `0 / 1000 / 4000ms`），通过 `ptcVerify` 后写回 `<runDir>/listing.json` 与 `reprice-<uuid>-receipt.json`。

#### (2) `publish_draft`（`native/mx-ptc-seller.mjs:155-224` + `native/mx-seller-page.mjs:162-237`）
- **防重复提审账本**：落盘状态文件 `~/.pagelens/mx-seller-submissions/<draftId>.json`（L159）。若已存在记录：先用 `waitForListing` 核对商品列表，若已进入 `releasedStatus`（`active` / `under_review` / `inactive` / `attention`）则直接幂等返回 `changed: false`；若前次已提交或并非明确停在卖家弹窗，直接返回 `status: "submission_unconfirmed"` 拒绝重复提交（L170-178）。
- **提审前核对与意图落盘**：打开草稿页执行 `inspectWithPtc` 核对图文、属性、类目与商销字段，再经 `ptcVerify(() => compareOffer(inspected, offer))` 精确比对 `brand`、`packagedWeightGrams`、`packageCm` 与每个 SKU 的 `label / priceMXN / stock`；**点击提交前先写 `intentAt` 到状态文件**（L196）。
- **点击提交与建议弹窗处理**：`editorSubmitCode`（`mx-seller-page.mjs:162-195`）确认页面无遮挡弹窗与验证码后，点击唯一可见可用的 `"提交审核"` 按钮，最长轮询 4.5s 等待成功反馈/URL 变化/弹窗。若出现包含 `"建议"` 与 `"返回编辑"` 且**恰好两个按钮（`"返回编辑"`、`"提交"`）**的建议弹窗，`editorAdvisoryConfirmCode`（L200-237）最多自动确认 2 轮（如“建议上传至少 5 张图片”）；其他任何协议/告警弹窗一律不代点。
- **提审回查**：从成功 toast 的 `/product/edit/(\d{12,22})?shop_region=MX` 链接提取候选 `productId`（否则回退 `draftId`），打开 `tab=all` 执行 `waitForListing`（最多 6 轮，间隔 1.5s，第 2 轮起强刷页面）直至读到 `releasedStatus`。

#### (3) `listing_status`（`native/mx-ptc-seller.mjs:56-59, 382-386` + `mx-seller-page.mjs:110-158` + `seller-product-list.mjs:5-39`）
- 后台打开 `https://seller.tiktokshopglobalselling.com/product/manage?shop_region=MX&tab=all` 并强刷，在 `sellerListCode` 中等待页面无加载态、含 `"商品管理"` 且连续两次（间隔 200ms，最多 24 轮）读到相同状态。
- `sellerProductRows`（`seller-product-list.mjs:5-39`）在表头含 `"商品"`、`"状态"` 的可见表格中按 `/^(?:(?:商品|产品)\s*)?ID\s*[:：]\s*(\d{12,22})\s*$/gim` 精确匹配商品 ID（忽略 `SKU ID:`），映射状态：
  - `"在售"` → `"active"`（**认定为在售的唯一标准**：`verified === true && status === "active"`）
  - `"审核中"` → `"under_review"`
  - `"已下架"` → `"inactive"`
  - `"草稿"` → `"draft"`；`"已删除"` → `"deleted"`；`"需要关注"` / `"审核未通过"` → `"attention"`（`审核未通过` 仅在被动观察 `observeOpenSellerList` 中细分为 `"rejected"`）
  - 其他文案 → `"unrecognized"`，当前页未找到 → `"not_found"`（此二者 `verified: false`）。

#### (4) `delist_listing`（`native/mx-ptc-seller.mjs:133-153, 226-255` + `native/mx-seller-page.mjs:17-117`）
1. **幂等预检**：先刷新检查 `tab=deactivate`，若已为 `"inactive"` 直接返回 `{ verified: true, changed: false }`。
2. **在售强断言**：打开 `tab=active` 并强刷，要求 `before.status === "active"`（处于 `under_review` 时直接抛错拒绝）。
3. **UUID 标记的三阶段下架（`runDelistAction`）**：
   - `prepare_delist`：优先点击商品行内唯一直接 `"下架"` 按钮；若收在更多菜单内，则给行内 `button[data-tid="m4b_dropdown_button"]:has(svg.arco-icon-more)` 打上 `data-pagelens-mx-delist="<uuid>"`。
   - 宿主 `hover` + `click_delist`：由扩展桥接执行受控真实 `hover`（`tiktok-mx-native.mjs:118-121` 仅在 `delist_listing` + `tab=active` 放行），再点击唯一可见的 `div[role="menuitem"][data-tid="m4b_dropdown_menu_item"]`（文案 `"下架"`）。
   - `confirm_delist`：强校验唯一确认弹窗同时包含 `"下架 1 款商品？"`、`"下架的商品将在你的店铺中隐藏，不再供客户选购"` 且恰好 2 个按钮（`"取消"`、`"下架"`），打标后点击 `"下架"` 并等待 900ms。
4. **下架回查与双验**：`waitForDelisted` 在 `tab=deactivate` 最多轮询 4 轮（间隔 800ms）确认 `status === "inactive"`，未命中则回查 `tab=all`，通过 `ptcVerify` 验证 `productId` 与 `inactive` 一致；外部 `mx-list.mjs action --mode delist_listing` 默认还会自动追加一次独立 `listing_status` 复核（除非传 `--no-verify`）。

---

## 2. 重点核查：`reprice_draft` 极限价语义与风险边界审计

### 2.1 核查结论：`reprice_draft` 是「100× + 上限向下裁剪」，而非「默认设为店铺允许的价格极限」

逐行核对 `native/mx-ptc-reprice.mjs:22-36, 257-268, 284-309` 与 `extension/skills/tiktok-mx-draft/tiktok-mx-commerce.mjs:545-611, 659-671`：

```js
// native/mx-ptc-reprice.mjs:22-36
function priceTargets(baseline, multiplier) {
  if (![10, 100].includes(multiplier) || !Array.isArray(baseline) || !baseline.length)
    throw Error("Expected existing SKU prices and a multiplier of 10 or 100");
  // ...
  return { label, beforeMXN: cents / 100, afterMXN: cents * multiplier / 100 };
}

// native/mx-ptc-reprice.mjs:257-267 (row 模式) / 285-295 (batch 模式)
if (multiplier === 100 && ...) {
  const ceiling = await runCode(tab, ...readDraftSkuCeiling...);
  if (ceiling !== null && ceiling >= row.beforeMXN && ceiling < row.requestedMXN) {
    target = validateCap(row, ceiling); // 仅当 ceiling < 100× 时才向下裁剪
  } else {
    target = row.requestedMXN;          // 否则停留在 100×，不会上推到 ceiling！
  }
}
```

**公式结论**：
- 当 `multiplier === 100` 时：$\text{afterMXN} = \min(\text{beforeMXN} \times 100,\; \text{ceiling})$（仅当 $\text{ceiling} \ge \text{beforeMXN}$ 且被成功读取时参与裁剪）。
- 当 `multiplier === 10` 时：$\text{afterMXN} = \text{beforeMXN} \times 10$（**完全关闭上限探测与裁剪**）。
- **单测硬证（`tools/test-tiktok-mx-reprice.mjs:309-317`）**：在店铺价格上限 `priceLimit = 4672.5` MXN 的用例中：
  - SKU 1（基价 `120 MXN` → `100× = 12000 > 4672.5`）：被裁剪为 `afterMXN = 4672.5`（`maxPriceMXN: 4672.5`）；
  - SKU 2（基价 `9.99 MXN` → `100× = 999 < 4672.5`）：**保持 `afterMXN = 999` MXN**（`maxPriceMXN: undefined`），并未上调至 `4672.5` MXN！

**各入口默认参数对比**：

| 调用入口 | 默认定价策略 | 支持的参数 | 能否直接指定“店铺极限价”？ |
| --- | --- | --- | --- |
| `native/mx-ptc-reprice.mjs` | 无默认值，必须显式传 `multiplier` | `multiplier: 10 \| 100`；可选 `maxTotalStock: 10` | **不能**（无 `targetPolicy` / `ceiling` 参数） |
| `tools/tiktok-mx-draft.mjs` | `create` 仅按 `Math.round(jpy * rate)` 填 1× 原价 | 无 `reprice_draft` 命令 | **不支持改价** |
| `.agents/skills/pagelens-tiktok-mx-listing/scripts/mx-list.mjs` | `run` 默认 `--stage draft`；当指定 `--stage reprice` 或 `--stage publish` 时默认 `multiplier = 100`、`maxTotalStock = 10` | `--multiplier 10\|100`、`--no-reprice`、`--max-total-stock 10`、`--no-stock-cap` | **不能**（仍是 `100×` 受上限裁剪） |

### 2.2 价格低于上限、误售或下架失败的全部风险点与边界（15 项）

| 级别 | # | 风险点 / 边界 | 代码位置 | 实际后果 |
| --- | --- | --- | --- | --- |
| **高** | 1 | **低基价 SKU 不会推高到店铺上限** | `native/mx-ptc-reprice.mjs:259, 289` | 若日站基价低（如 10–30 MXN），`100×` 仅 1,000–3,000 MXN（远低于 20,000+ MXN 店铺上限）；若选 `multiplier: 10` 更低至 100–300 MXN，在售窗口内存在被真实买家拍下风险。 |
| **高** | 2 | **`publish_draft` 无安全价/限库存强制门禁** | `native/mx-ptc-seller.mjs:61-74, 155-224` | `publishDraft` 只校验页面价格等于调用方传入的 `offer.skus`；若调用方误传 1× 基价或 `--no-reprice`，可直接以正常零售价提审上架。 |
| **高** | 3 | **多 SKU（`row` 模式）完全没有 DOM 报错上限兜底** | `native/mx-ptc-reprice.mjs:252-279`<br>`tiktok-mx-commerce.mjs:659-671` | 凡 ≥2 个 SKU 的商品均走 `row` 模式，**只调用 `readDraftSkuCeiling`（读 React `__reactFiber$` 内 `currency.price_limitation`）**，从不调用 `setDraftSkuPrice` 解析 DOM 红色报错。一旦 React Fiber 层级 ≥30、属性名改动或 `price_limitation` 存在多个不同 `max_sale_price`（`limits.length !== 1` 返回 `null`），`row` 模式直接键入未裁剪的 `100×`，保存失败或回读不一致。 |
| **高** | 4 | **无自动下架闭环 + 审核期无法提前拦截** | `native/mx-ptc-seller.mjs:232`<br>`mx-approval-watch.js:118-128` | `delist_listing` 强要求商品处于 `tab=active`（`under_review` 时拒操作）。商品通过审核变 `active` 后到人工/外部脚本轮询发现并下架之间，存在**公开可购买的暴露窗口**。 |
| **高** | 5 | **`publishDraft` 标题回查兜底为死代码** | `native/mx-ptc-seller.mjs:213`<br>`native/mx-ptc-inspect.mjs:47-49` | `publishDraft` 传入 `inspected.saved?.title \|\| null`，但 `inspectWithPtc` 返回结构中**既无 `.saved` 也无 `.title`**，导致 `expectedTitle` 恒为 `null`、`waitForListing` L108-126 的按标题找新 `productId` 逻辑永远不会触发。若提审后平台分配了新 ID 且 toast 未带编辑链接，将返回 `submission_unconfirmed`，后续拿 `draftId` 无法追踪或下架该已上架商品。 |
| **中** | 6 | **DOM 上限提取与下架弹窗强依赖简体中文文案** | `tiktok-mx-commerce.mjs:581`<br>`mx-seller-page.mjs:40-44, 96`<br>`seller-product-list.mjs:10-13` | `价格不能超过`、`在售`、`审核中`、`已下架`、`下架 1 款商品？`、`取消`/`下架` 全部硬编码中文。卖家中心切换为英文或西语时，上限探测、状态识别和下架确认均会失效。 |
| **中** | 7 | **`multiplier === 10` 关闭一切上限保护** | `native/mx-ptc-reprice.mjs:223, 257, 285, 297, 303` | 若 `10×` 超过某些低上限类目限额，直接报错 `Unexpected seller price ceiling` 而非自动裁剪。 |
| **中** | 8 | **上限等于基价时静默按 1× 放行** | `native/mx-ptc-reprice.mjs:41` | `validateCap` 允许 `maxPriceMXN >= row.beforeMXN`（含等于），若某 SKU 店铺上限恰好等于 `beforeMXN`，`reprice_draft` 返回 `verified: true, changed: false`，价格毫无保护。 |
| **中** | 9 | **列表仅扫描第 1 页，无搜索/翻页** | `seller-product-list.mjs:14-38` | `listing_status` 与 `delist_listing` 直接读取 `tab=all` / `tab=active` / `tab=deactivate` 首屏表格；若店铺在售/全部商品多、新商品未排在第 1 页，将误报 `not_found` 或下架失败。 |
| **中** | 10 | **`keepOpen()` 保留现场页的承诺被外层自动关闭覆盖** | `tiktok-mx-native.mjs:202-203`<br>`mx-ptc-seller.mjs:244, 249` | `delistProduct` 返回 `delist_unconfirmed` 时调用 `keepOpen()` 正常 resolve（无报错），但 `runNativeDraft` 的 `finally` 块仅在 `failedMsg` 匹配 `/verification\|captcha\|验证/i` 时才保留窗口，结果把本应留给人工核查的标签页直接关掉。 |
| **中** | 11 | **库存上限可选，且默认上限 10 件而非 1 件** | `mx-ptc-reprice.mjs:86-98, 181`<br>`mx-list.mjs:143, 592` | `maxTotalStock` 可省略（`--no-stock-cap` 会保留日站原库存，可能高达数百件）；且即使启用也固定为总计 ≤10 件（代码硬编码拒绝 `10` 以外的值，如想压到总库存 1 件会被 L181 拒绝）。 |
| **中** | 12 | **重跑 `reprice_draft` 时 `listing.json` 已被覆盖的二次加倍风险** | `mx-ptc-reprice.mjs:351`<br>`mx-list.mjs:378-392` | `reprice_draft` 成功后会覆写 `<runDir>/listing.json` 为调价后价格；若 `mx-list.mjs` 回退到 `ptc_inspect_mx_draft` 取基价，会误把已调高后的价格当基准价再次 ×100。 |
| **低** | 13 | **受保护商品黑名单未下沉到 Native 层** | `mx-list.mjs:20, 504, 800`<br>`mx-ptc-seller.mjs`（无拦截） | 禁止触碰的面包架 `1738630710999877196` 仅在 `mx-list.mjs` 拦截；直接走 `agent-inbox.mjs` 或未来侧栏调用 `mx-ptc-seller.mjs` 时无底层保护。 |
| **低** | 14 | **促销/营销折后价未检查** | `mx-ptc-reprice.mjs` | 仅修改商品原售价 `sale_price`，未检查店铺级全店满减/自动折扣活动是否把测试商品拉低。 |
| **低** | 15 | **进程强杀后残留 `.lock` 与 `intentAt` 死锁** | `mx-ptc-reprice.mjs:217, 357`<br>`mx-ptc-seller.mjs:163, 176, 196` | 目录锁无过期自愈；提审落盘 `intentAt` 后若 Chrome/Node 崩溃，需人工对账并清理 `~/.pagelens/mx-seller-submissions/<draftId>.json` 后才能恢复。 |

> **若要实现严格的「默认调至店铺允许上架的价格极限」所需最小改动（约 60 行）**：
> 1. `extension/skills/tiktok-mx-draft/tiktok-mx-seller-request.mjs`：在 `reprice_draft` 中新增可选参数 `targetPolicy: "multiplier_capped" | "store_ceiling"`（或允许 `multiplier: "ceiling"`），同时放宽 `maxTotalStock` 支持 `1..10`（安全测试推荐 `1` 件）。
> 2. `native/mx-ptc-reprice.mjs`：在 `"store_ceiling"` 策略下，优先取 `readDraftSkuCeiling` 的 `max_sale_price` 直接作为目标价（即使 `ceiling > beforeMXN * 100`）；若 React Fiber 未取到上限，用探测价（如 `99999999`）触发 DOM 校验提示反读实际 `max_sale_price` 并回填，且**为 `row` 模式补齐 DOM 错误提示读取**（同时兼容中/英/西三语正则）。
> 3. `native/mx-ptc-seller.mjs`：在安全测试提审模式（`safeTest: true`）下强校验 `offer.skus` 每条 SKU 均带有最新 `reprice-*-receipt.json` 的极限价证明且 `sum(stock) <= maxTotalStock`，并把受保护商品黑名单下沉到 `mx-ptc-seller.mjs` 入口。

---

## 3. Temu 上架面板 vs TikTok MX Draft 对比与侧栏「TikTok Shop 商品上架」MVP 架构

### 3.1 架构深度对比

| 维度 | Temu 商品上架<br>`temu-listing-panel.js` + `flows/temu/product-listing/` | TikTok 运营数据（已合入 PR #129）<br>`flows/tiktok-shop/seller-operations/` | 现有 TikTok MX 上架<br>`skills/tiktok-mx-draft/` + `native/mx-*` + `tools/tiktok-mx-*` |
| --- | --- | --- | --- |
| **侧栏入口** | `catalog.js` → `openTemuListing` → `<dialog id="temu-listing-dialog">`（静态 `temu-listing.css`） | `catalog.js` → `openTiktokOperations` → `<dialog id="tiktok-operations-dialog">`（动态注入 `panel.css`） | `catalog.js:31-32` `tiktok-mx-draft` 仅把 `使用「TikTok 墨西哥商品草稿」` 填入对话框，**无独立表单面板** |
| **执行宿主** | Sidepanel 前台进程（`chrome.scripting.executeScript` + `getCdp()`） | Sidepanel 前台进程（只读 `executeScript`） | Service Worker → `connectNative("com.pagelens.host")` → Node PTC + `bridge.call` |
| **关闭侧栏是否存活** | **否**（`AbortController` 立即中止；仅 `temu/hosted` 放进 SW + `chrome.alarms` + `chrome.storage.local`） | **否** | **是**（SW + Native Host 进程独立于侧栏存活） |
| **输入形态** | 本地商品目录（`product.json` + 图片）或文本备注，选站点/类目/产地 | 已登录的 TikTok 卖家中心报表页 | TikTok Shop 日本商品链接 / `sourceId`（单条或批量列表）+ JPY→MXN 汇率 |
| **AI / 决策引擎** | 可选直连 PageLens 配置模型（`lib/openai.js` `completeChat`） | 无 | Node 侧 `@mage-ai-lab/agent-loop/ptc` + Anthropic API / `claude -p`（精确记录 `ptcTokenRecords`；**未复用 PageLens 模型配置**） |
| **图片处理** | 本地文件经 CDP `DOM.setFileInputFiles` 上传 | 无 | `curl` 下载 + ImageMagick `magick` 转码/缩放 + `bridge.call("upload_file")` |
| **定价与发布边界** | 拒绝换算来源价，强制填写 RMB 申报价；**停在创建按钮前（`ready-for-review`）**，永不自动提交 | 只读导出 JSON/CSV | 完整闭环：1× 建草稿 → `reprice_draft`（100× 裁剪上限 + 库存 ≤10）→ `publish_draft` → 审核观察 → `delist_listing` |
| **权限依赖** | `requireHostUrl` + `nativeMessaging`（仅目录选择器） | `requireHostUrl` | `nativeMessaging` + `bridge.call`（当前还强依赖开启开发者配置 `agentBridgeEnabled` 与手加 `agentBridgeOrigins`） |
| **代码规模参考** | 面板 ~1,032 行；纯扩展流程 ~7,760 行（不含单测） | 面板+流程 ~1,421 行（不含单测） | 已有后端 ~6,845 行（扩展 Skill + Native + Tools） |

### 3.2 最小可行架构方案选型：推荐「Hybrid：Sidepanel + SW 持久化状态机 → 直连 Native PTC」

对比三种实现路径：

| 方案 | 机制 | 优势 | 劣势 / 风险 |
| --- | --- | --- | --- |
| **方案 1：纯扩展重写**（照搬 `temu/product-listing`） | 在扩展 JS 里重写日站抓取、图片转码、双语 LLM 填表、调价、提审与下架 | 零 Native Host / ImageMagick 依赖，可复用 PageLens 模型设置 | 需重写 ~4,000–6,000 行代码；**违背 `AGENTS.md` 硬约束**（“TikTok MX product drafts use PTC by default”）；维护两套 TikTok 表单脚本极易漂移 |
| **方案 2：混合架构（推荐）**<br>Sidepanel → SW 状态机 → `runNativeDraft` | 侧栏发 `pl.tiktokListing.*` 给 `sw.js`；SW 维护持久化队列与 `chrome.alarms` 安全监控，直接调用 `runNativeDraft`（`mx.create`/`mx.repair`/`mx.seller`） | **100% 符合 `AGENTS.md` PTC 规范**；直接复用 ~6,845 行已测后端；关闭侧栏/SW 休眠不丢状态，天然支持长达数小时的审核等待与自动下架；无需开启外部 File Inbox | 需要本机安装 Native Host、Node、`curl`、`magick` 与 Anthropic/Claude 凭据（可通过面板顶部前置诊断条一键提示；二期可透传 PageLens 模型设置兜底） |
| **方案 3：侧栏写 File Inbox** | 侧栏借 `nativeFs` 往 `~/.pagelens/agent-inbox/<extId>/` 投任务 | 零改 `inbox.js` | 强迫普通用户打开开发者开关；6–30s 轮询延迟；无法取消运行中任务；与外部 Coding Agent 任务混流；仍需在 SW 另写 `chrome.alarms` 状态机做自动下架 |

### 3.3 内置「安全测试开关」的端到端状态机设计

架构模式直接复用仓库内成熟的 **`extension/flows/temu/hosted/runtime.js` 模式**（SW 托管执行 + `chrome.storage.local` 单一真相源 + `chrome.alarms` 周期唤醒 + `chrome.storage.onChanged` 实时驱动侧栏渲染 + `connectNative` 保活）。

```mermaid
stateDiagram-v2
    [*] --> queued: 提交单品/批量列表
    queued --> creating_draft: SW 调度(并发≤3)<br/>runNativeDraft(mx.create)
    creating_draft --> repairing_draft: 类目/属性留空(可选)
    repairing_draft --> inspecting_draft: mx.repair 完成
    creating_draft --> inspecting_draft: 草稿已保存
    inspecting_draft --> completed_draft: 模式 = 仅建草稿

    inspecting_draft --> repricing_ceiling: 安全测试开关 = ON<br/>目标=店铺极限价 + 库存≤10(或1)
    repricing_ceiling --> publishing: 刷新回读校验通过<br/>且 price>=ceiling_guard
    inspecting_draft --> publishing: 模式 = 正式提审(二次确认)

    publishing --> publish_unconfirmed: 超时或未确认<br/>(禁止自动重提)
    publish_unconfirmed --> watching_review: 人工点"立即核对"确认为审核中
    publish_unconfirmed --> delisting: 安全测试开关=ON 且核对已在售

    publishing --> watching_review: status = under_review / attention<br/>注册 chrome.alarms(60-120s)
    publishing --> delisting: 安全测试开关=ON 且立即可见 active
    publishing --> completed_live: 安全测试开关=OFF 且已提审/在售

    watching_review --> watching_review: 被动读已开页 -> 回退主动 listing_status<br/>仍为 under_review
    watching_review --> delisting: 安全测试开关=ON<br/>verified=true & status=active
    watching_review --> terminal_review_end: rejected / deleted / inactive / 24h超时

    delisting --> verifying_inactive: runNativeDraft(mx.seller: delist_listing)
    verifying_inactive --> completed_safe_test: listing_status 确认<br/>verified=true & status=inactive
    verifying_inactive --> delist_manual_needed: delist_unconfirmed / 连续失败<br/>(桌面告警 + 保留一键下架按钮)

    creating_draft --> paused_guard: CAPTCHA / SELLER_LOGIN_REQUIRED
    repricing_ceiling --> paused_guard: CAPTCHA / SELLER_LOGIN_REQUIRED
    publishing --> paused_guard: CAPTCHA / SELLER_LOGIN_REQUIRED
    watching_review --> paused_guard: CAPTCHA / SELLER_LOGIN_REQUIRED
    delisting --> paused_guard: CAPTCHA / SELLER_LOGIN_REQUIRED
    paused_guard --> queued: 人工处理完点"恢复"
```

**关键安全护栏设计**：
1. **默认安全测试开关（安全优先）**：涉及“提审”时，面板默认勾选「**安全测试模式（自动调至店铺价格极限 + 最小库存 → 提审 → 检测到在售后自动下架并复核已下架）**」；若用户关闭安全测试并选择“正式提审”，弹出显式确认框说明将以 1× 售价公开上架。
2. **两级监控策略（省资源 + 不漏检）**：`chrome.alarms` 触发 `pagelens.tiktokListing.watch`（默认 90 秒一次，最长 24 小时）：
   - 先调用既有 `readOpenMxApprovalStatus`（`extension/lib/agent/mx-approval-read.js`）做**零开页被动探测**；
   - 若返回 `no_page` 或 `stale_page`，再串行派发一次主动 `listing_status`（且与运行中的建草稿任务互斥，避免干扰）。
3. **防失控兜底**：
   - `publish_unconfirmed` **绝不自动重提**，只提供「立即核对状态」与「手动下架」按钮；
   - `delisting` 最多自动重试 2 次，失败转 `delist_manual_needed` 并立刻触发 `chrome.notifications` 高优先级桌面通知 + 侧栏红框提醒（附卖家中心直达链接）；
   - 受保护商品 ID（`1738630710999877196`）下沉至 `state.js` 与 `native/mx-ptc-seller.mjs` 双重硬拦截。

### 3.4 必须补齐的 5 个底层小改造与文件清单

| 改造点 | 目标文件 | 改动内容与体量 |
| --- | --- | --- |
| **1. 内部工作流桥接授权** | `extension/lib/bridge/index.js`<br>`extension/skills/tiktok-mx-draft/tiktok-mx-native.mjs` | 目前 `runNativeDraft` 无 session 调 `bridge.call`，会因 `agentBridgeEnabled=false` 或 `agentBridgeOrigins` 缺 TikTok 域而报 `DISABLED` / `ORIGIN_NOT_ALLOWED`。为侧栏已获 Chrome Host 权限的内部工作流增加受限 `internalScope`（仅放行 `shop.tiktok.com` 与 `seller.tiktokshopglobalselling.com` 及白名单工具），免去普通用户手动开开发者配置；同时为 `runNativeDraft` 增加 `AbortSignal` 支持停止任务。（~50 行） |
| **2. 真·店铺极限价策略与多 SKU 兜底** | `extension/skills/tiktok-mx-draft/tiktok-mx-seller-request.mjs`<br>`native/mx-ptc-reprice.mjs`<br>`extension/skills/tiktok-mx-draft/tiktok-mx-commerce.mjs` | 新增 `targetPolicy: "store_ceiling"`（无论 `100×` 是否超过上限，统一设到店铺 `max_sale_price` 上限，读不到时探针反读 DOM 报错），补齐 `row` 模式 DOM 上限读取与多语言正则，支持 `maxTotalStock: 1..10`。（~70 行） |
| **3. 补修 2 个既有闭环 Bug & 透传 Token** | `native/mx-ptc-seller.mjs`（L213）<br>`native/mx-ptc-inspect.mjs`（L47）<br>`native/mx-draft-port.mjs`（L35-37）<br>`tiktok-mx-native.mjs`（L202） | ① `inspectWithPtc` 补充返回 `title: saved.title` 修复 `publishDraft` 标题回查死代码；② `mx-draft-port.mjs` 回传 `tokenUsage: receipt.tokenUsage` 供侧栏直接展示 PTC Token；③ `runNativeDraft` 在 `unconfirmed` 留存 `tabId` 时不误关现场页。（~20 行） |
| **4. 新建 TikTok 上架工作流模块** | `extension/flows/tiktok-shop/product-listing/`：<br>- `state.js`（状态机、URL/CSV/TXT 解析、报告导出）<br>- `runtime.js`（SW 调度、3 路并发、Alarm 安全自动下架）<br>- `panel.js` + `panel.css`（动态注入 CSS 弹窗、安全测试开关、实时进度卡、前置诊断条）<br>- `tests/test_tiktok_listing_*.mjs` | 对标 `temu-listing-panel.js` + `temu/hosted/runtime.js` + `tiktok-shop/seller-operations/panel.js`（采用动态注入 CSS 避免触发 Bombadil 静态样式夹具校验失败）。（生产 ~1,400–1,800 行 + 单测 ~600–900 行） |
| **5. 侧栏与 SW 入口注册** | `extension/flows/catalog.js`<br>`extension/flows/workflow-context.js`<br>`extension/sidepanel/workflow-catalog.js`<br>`extension/sidepanel/app.js`<br>`extension/sw.js`<br>`docs/feature-map.md` | 在 `tiktok-shop` 平台下注册 `tiktok-product-listing`（保留原 `tiktok-mx-draft` Skill 入口或同步更新 `test_workflow_catalog.mjs` 与 Bombadil spec）；在日站商品页（`shop.tiktok.com/jp/pdp/*`）和 MX 卖家中心页自动露出快捷入口并预填当前 URL；`sw.js` 挂载 `pl.tiktokListing.*` 消息、`onAlarm` 与 `restoreTiktokListing()`。（~80 行） |

### 3.5 分阶段工作量估算

| 阶段 | 交付范围 | 预估新增代码量 | 预估工期 |
| --- | --- | --- | --- |
| **Phase 1（底层加固）** | `store_ceiling` 极限价策略 + 多 SKU DOM 兜底 + 2 处既有 Bug 修复 + `bridge` 内部作用域 + `AbortSignal` + 单测 | ~160 行生产 + ~200 行单测 | **1–1.5 人日** |
| **Phase 2（SW 状态机 & 自动下架）** | `state.js` + `runtime.js` + `sw.js` 注册 + `chrome.alarms` 被动/主动双模监控 + `active → delist → inactive` 自动闭环与故障恢复 + 单测 | ~850 行生产 + ~400 行单测 | **1.5–2 人日** |
| **Phase 3（侧栏 UI & 集成验收）** | `panel.js` + `panel.css`（单品/批量输入、前置环境诊断、安全测试开关、实时状态卡、人工接管按钮、报告导出）+ `catalog/app/feature-map` 接线 + 面板单测 & 实机 E2E | ~750 行生产 + ~300 行单测 | **1.5–2.5 人日** |
| **合计（MVP）** | **完整对标 Temu 上架面板 + 内置极限价与自动下架安全测试闭环** | **~1,760 行生产 + ~900 行单测** | **4–6 人日** |

---

## 4. 当前 Chrome 环境断点诊断与真实 E2E 上架测试方案

### 4.1 本机环境实地只读勘察（5 重根因）

通过对本机 Chrome `Default` Profile（`Secure Preferences`）、`~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.pagelens.host.json`、`~/.pagelens/` 及运行中 Chrome 进程的只读检查，确认以下 **5 个精确断点**：

1. **已加载的 `0.12.19/跨境助手` 是商户锁定包，无法用于 File Inbox 与最新 TikTok 工作流**：
   - 扩展 ID：`ancgkjlgkdeeihbaldclghfklikkcdfd`，路径 `<downloads>/pagelens-0.12.19/跨境助手`（`location: 4`，`disable_reasons: []`）。
   - 该目录含 `ui-profile.json`（`"profile": "merchant"`）与 `flow-release-defaults.json`（`"locked": true`），且 `manifest.json` 注入了固定 `"key"`。
   - **四重阻断**：① `extension/sidepanel/merchant-mode.css:85-86` 对 `html[data-ui-profile="merchant"]` 将 `.settings-tabs` 与 `#settings-advanced` 设为 `display: none !important`，界面中根本看不到 `#agent-inbox` / `#agent-bridge` / Native Host 按钮；② `Secure Preferences` 中 `active_permissions.api` **不含 `nativeMessaging` 与 `tabs`**；③ `ancgkjlgkdeeihbaldclghfklikkcdfd` **不在** `com.pagelens.host.json` 的 `allowed_origins` 内；④ 目录内 **没有 `flows/tiktok-shop/`**（缺 PR #129），且缺 PR #126 的两处 TikTok SKU 匹配修复。
2. **`dbmbpbmgfbgbmobeoelhhgmnoekmffkp` 在 Chrome 中已卸载**：
   - Chrome `Default/Secure Preferences` 中 `extensions.settings["dbmbpbmgfbgbmobeoelhhgmnoekmffkp"]` 为空对象 `{}`（无 `path`、无权限）。
   - 但 `~/.pagelens/agent-inbox-extension-id` 与 `extension/skills/tiktok-mx-lifecycle/SKILL.md:11` 仍写着该 ID，导致向 `~/.pagelens/agent-inbox/dbmbpbmgfbgbmobeoelhhgmnoekmffkp/` 投递的任务无人轮询（该目录 `processed/` 最后活动停留在 11 月 26 日），CLI 必定超时。
3. **本工作树 `extension/` 尚未加载到 Chrome，而旧仓扩展仍在**：
   - 在本工作树执行 `node native/install-native-host.mjs --print-ids` 输出 `(none)`。
   - Chrome `Default` Profile 里真正装有 `nativeMessaging` 权限的解包扩展 `anpjolmpgjncncpocenkchhpkefopjne` 指向旧仓 `<legacy-repo>/extension`（`PageLens v0.12.1`），而非本工作树（`chrome-auto-agent v0.12.20` + PR #129）。
4. **全局 Native Host 指向旧仓 `1.4.0`**：
   - `~/.pagelens/pagelens-host` 当前 `exec` 的是 `<legacy-repo>/native/pagelens-host.mjs`（`HOST_VERSION = "1.4.0"`），而本工作树为 `HOST_VERSION = "1.5.0"`。由于 `mx-draft-port.mjs` 从宿主所在仓库动态加载 `mx-ptc-*.mjs` 与 `tools/tiktok-mx-draft.mjs`，不重装宿主会导致执行旧版脚本且 `pagelens-dev-update.mjs` 会因 `host.repoRoot !== repoRoot` 拒绝握手。
5. **扩展默认安全门禁与 Chrome 137+ 限制**：
   - `extension/manifest.json:103` 中 `nativeMessaging` 为 `optional_permissions`（必须通过侧栏用户手势授权）；
   - `agentInboxEnabled` 与 `agentBridgeEnabled` 默认 `false`；`agentBridgeOrigins` 默认白名单不含 `https://shop.tiktok.com` 与 `https://seller.tiktokshopglobalselling.com`；
   - 一旦 `ensureDirs` 在未授权时失败，`inbox-policy.js` 会进入 **60s → 120s → … → 30min 指数退避**，修好权限后需点击「立即检查」或重启 SW 才能清除退避；
   - 品牌版 Google Chrome 137+ 已禁止 `--load-extension` 启动参数（见 `docs/mv3-native-acceptance.md:38`）。

---

### 4.2 真实端到端上架测试的前置准备步骤（推荐方案 A：复用当前已登录 Default Profile）

> **为什么推荐方案 A**：真实 TikTok Shop 墨西哥卖家中心登录态（Cookie / 风控信任设备）保存在当前 Chrome `Default` Profile 中。直接在 `Default` Profile 加载本工作树 `extension/` 可避免在全新隔离 Profile 重复触发高危异地/新设备登录验证码。

#### 前置 Step 1：确认环境依赖与卖家中心语言
1. 确认当前 Chrome 已打开并登录墨西哥卖家中心 `https://seller.tiktokshopglobalselling.com/product/manage?shop_region=MX&tab=all`（无登录跳转、无滑块验证码）。
2. **关键**：确认卖家中心界面语言为 **简体中文**（现有 `价格不能超过`、`在售`/`已下架`、`下架 1 款商品？` 选择器均强依赖简体中文）。
3. 核对本机工具与凭据就绪：
   ```bash
   node -v && command -v curl magick && ls -la ~/.claude/settings.json 2>/dev/null || command -v claude
   ```

#### 前置 Step 2：在 Chrome `Default` Profile 加载本工作树扩展
1. 在 Chrome 地址栏打开 `chrome://extensions`，开启右上角 **开发者模式**。
2. （可选，防混淆）暂时关闭 `ancgkjlgkdeeihbaldclghfklikkcdfd`（`0.12.19/跨境助手`）与 `anpjolmpgjncncpocenkchhpkefopjne`（旧 `chrome-plugin-gemini`），避免多个扩展竞争共享 inbox 或误点旧版侧栏。
3. 点击 **加载已解压的扩展程序**，选择：
   ```text
   <repo>/extension
   ```
4. 记下 Chrome 分配的新 32 位扩展 ID（记为 `<EXT_ID>`，如 `abcdefghijklmnop...`）。

#### 前置 Step 3：把本工作树注册为 Native Host 并放行 `<EXT_ID>`
在本工作树根目录执行：
```bash
cd <repo>

# 1. 验证脚本能自动识别新加载的工作树扩展 ID
node native/install-native-host.mjs --print-ids

# 2. 注册全局 ~/.pagelens/pagelens-host 指向本工作树 1.5.0，并把 <EXT_ID> 合并写入 Chrome allowed_origins
node native/install-native-host.mjs --extension-id "<EXT_ID>"
```
> **注意**：`install-native-host.mjs` 会修改全局 `~/.pagelens/pagelens-host`。测试结束后如需恢复日常 `chrome-plugin-gemini` 宿主，执行：
> `node <legacy-repo>/native/install-native-host.mjs` 即可一键还原。

#### 前置 Step 4：在扩展侧栏完成一次性用户手势授权与白名单配置
点击新加载的 `chrome-auto-agent` 扩展图标打开侧栏 → 点击右上角 **设置（`#btn-settings`）→ 高级配置**：
1. **授予 `nativeMessaging` 权限**：点击 **测试 host（`#btn-native-test`）**，在 Chrome 弹窗中允许 `nativeMessaging` 权限，确认返回本工作树 `1.5.0` 版本成功。
2. **开启外部控制与文件 Inbox**：
   - 勾选 **允许外部 Agent 控制（`#agent-bridge`）**；
   - 在 **站点白名单（`agentBridgeOrigins`）** 中添加并确认包含：
     - `https://shop.tiktok.com`
     - `https://seller.tiktokshopglobalselling.com`
   - 勾选 **文件 inbox（`#agent-inbox`）**；
   - （可选）开启 **TikTok Shop 审核跟踪（`#settings-group-mx-approval`）** 验证被动通知链路；
   - 点击 **保存设置**。
3. **清退避 + 激活轮询**：点击 **立即检查（`#btn-inbox-poll`）** 触发一次即时轮询，清除此前未授权产生的指数退避。
4. （可选，如需用 `mx-list.mjs status` 跑 `dev_status`）写入未入库的本地开发标识并在 `chrome://extensions` 点一次该扩展的 **重新加载**（让 `onInstalled` 写入 `agentInboxDevelopmentRevision`）：
   ```bash
   REV="$(git rev-parse HEAD)"
   printf '{"enabled":true,"extensionId":"%s","revision":"%s"}\n' "<EXT_ID>" "$REV" \
     > extension/local-development.json
   ```
   *(提醒：测试结束后请删除未跟踪的 `extension/local-development.json`，不要提交到 Git。)*

#### 前置 Step 5：验证 File Inbox 握手成功（必做，零副作用）
```bash
export PAGELENS_EXTENSION_ID="<EXT_ID>"

# 若已配置 Step 4.4 的 local-development.json，直接用 mx-list.mjs 验活：
node .agents/skills/pagelens-tiktok-mx-listing/scripts/mx-list.mjs status --extension-id "$PAGELENS_EXTENSION_ID"

# 或不依赖 local-development.json，用只读 bridge_call (list_tabs) 验活：
JOB_ID=$(node tools/agent-inbox.mjs enqueue \
  --extension-id "$PAGELENS_EXTENSION_ID" \
  --action bridge_call \
  --tool list_tabs \
  --args-json '{}')
node tools/agent-inbox.mjs wait "$JOB_ID" --extension-id "$PAGELENS_EXTENSION_ID" --timeout 30000
```
**通过标准**：回执 JSON 中 `ok: true`、`consumerExtensionId === "<EXT_ID>"`，且 `list_tabs` 可见已打开的墨西哥卖家中心标签页。

---

### 4.3 备选隔离方案（方案 B：不改动 Default Profile 扩展列表）

若不想在日常 `Default` Profile 增减扩展，可用仓库已实现的 **品牌版 Chrome CDP Pipe 加载模式**（参考 `extension/tools/e2e_bridge.mjs:88-121`）或 **Chrome for Testing + `--load-extension`**（参考 `scripts/e2e/mv3-harness.mjs:279-393`）：
- **局限**：隔离 `--user-data-dir` 没有默认浏览器的卖家中心 Cookie，首次启动后需人工在隔离窗口登录一次墨西哥卖家中心（且无法避免平台针对新设备的登录二次验证）；另外隔离目录里的扩展 ID 不同，仍需为该 ID 跑一次 `install-native-host.mjs --extension-id <ISOLATED_ID>`。
- **适用场景**：更适合自动化跑离线/侧栏 UI/回归测试，**不建议作为首次真实店铺闭环的首选**。

---

### 4.4 最简单品真实 E2E 安全闭环执行剧本

> **硬性红线**：
> - 严禁触碰受保护测试商品 `1738630710999877196`（面包架）；
> - 严禁在 `reprice_draft` 回执未核验高价前执行 `publish_draft`；
> - 严禁在 `publish_draft` 超时后盲目重试（必须先读 `~/.pagelens/agent-outbox/<JOB_ID>.json` 对账）。

#### 选品建议（规避第 2 节低基价未达上限风险）
选取 1 条日本 TikTok Shop 商品 URL（`https://shop.tiktok.com/view/product/<sourceId>`），满足：
- **单 SKU 或 2 SKU 低客单合规日用品**（建议日站售价 ≥ ¥4,000，折合 MXN ≥ 460，确保 `460 × 100 = 46,000 MXN` **稳定触顶并触发店铺动态价格上限裁剪**，从而完整验证上限读取与裁剪链路；若特意要验证“低基价未被拉到上限”的行为，可在 Stage 3 停下观察而不提审）。

#### Step-by-Step 执行命令（全程留存每步 `JOB_ID` 与 `~/.pagelens/agent-outbox/<JOB_ID>.json`）

```bash
cd <repo>
export PAGELENS_EXTENSION_ID="<EXT_ID>"
SOURCE_URL="https://shop.tiktok.com/view/product/<日本商品ID>"
RATE="0.1161"

# === Stage 1: 建草稿（1× 基价，不发布）===
J1=$(node tools/agent-inbox.mjs enqueue \
  --extension-id "$PAGELENS_EXTENSION_ID" \
  --action ptc_create_mx_draft \
  --source-url "$SOURCE_URL" \
  --rate "$RATE")
node tools/agent-inbox.mjs wait "$J1" --extension-id "$PAGELENS_EXTENSION_ID" --timeout 300000
# 记录回执中的 sourceId、draftId、receiptFile；若有空白类目/属性，先跑 ptc_repair_mx_draft

# === Stage 2: 只读核对草稿并提取 baselinePricesMXN 与 offer 基础字段 ===
SOURCE_ID="<Stage1返回的sourceId>"
DRAFT_ID="<Stage1返回的draftId>"
J2=$(node tools/agent-inbox.mjs enqueue \
  --extension-id "$PAGELENS_EXTENSION_ID" \
  --action ptc_inspect_mx_draft \
  --source-id "$SOURCE_ID" \
  --draft-id "$DRAFT_ID")
node tools/agent-inbox.mjs wait "$J2" --extension-id "$PAGELENS_EXTENSION_ID" --timeout 90000

# === Stage 3: 改到测试极限价（100× 裁剪到店铺上限）+ 总库存压至 ≤10 ===
# 将 BASELINE_JSON 替换为 Stage 2 回执中的 skus: [{"label":"...","priceMXN":...}]
J3=$(node tools/agent-inbox.mjs enqueue \
  --extension-id "$PAGELENS_EXTENSION_ID" \
  --action ptc_mx_seller_action \
  --request-json "{
    \"mode\":\"reprice_draft\",
    \"sourceId\":\"$SOURCE_ID\",
    \"draftId\":\"$DRAFT_ID\",
    \"baselinePricesMXN\":[{\"label\":\"<SKU标签>\",\"priceMXN\":<基准价>}],
    \"multiplier\":100,
    \"maxTotalStock\":10
  }")
node tools/agent-inbox.mjs wait "$J3" --extension-id "$PAGELENS_EXTENSION_ID" --timeout 180000
```

**Stage 3 → Stage 4 人工/脚本安全门禁（必查）**：
- 读取 `~/.pagelens/agent-outbox/$J3.json`，核对：
  1. `ok === true && result.verified === true`；
  2. `result.savedTotalStock <= 10`；
  3. 每个 SKU 的 `afterMXN` 确认已触发 `maxPriceMXN`（达到店铺上限）或足够高到不可能被真实买家拍下（例如 `≥ 10,000 MXN`）。**若某低基价 SKU 的 `afterMXN` 偏低且未触及上限，立即中止，不要进入 Stage 4！**

```bash
# === Stage 4: 提审（使用 Stage 3 回执的 afterMXN 与 stock）===
J4=$(node tools/agent-inbox.mjs enqueue \
  --extension-id "$PAGELENS_EXTENSION_ID" \
  --action ptc_mx_seller_action \
  --request-json "{
    \"mode\":\"publish_draft\",
    \"sourceId\":\"$SOURCE_ID\",
    \"draftId\":\"$DRAFT_ID\",
    \"offer\":{
      \"brand\":\"<Stage2 brand>\",
      \"packagedWeightGrams\":<Stage2 grams>,
      \"packageCm\":{\"length\":<L>,\"width\":<W>,\"height\":<H>},
      \"skus\":[{\"label\":\"<SKU标签>\",\"priceMXN\":<Stage3 afterMXN>,\"stock\":<Stage3 stock>}]
    }
  }")
node tools/agent-inbox.mjs wait "$J4" --extension-id "$PAGELENS_EXTENSION_ID" --timeout 180000
# 记录 productId、intentAt、status（通常为 under_review 或直接 active）

# === Stage 5: 轮询状态直至 confirmed active（每隔 30-60s 查询一次）===
PRODUCT_ID="<Stage4返回的productId>"
J5=$(node tools/agent-inbox.mjs enqueue \
  --extension-id "$PAGELENS_EXTENSION_ID" \
  --action ptc_mx_seller_action \
  --request-json "{\"mode\":\"listing_status\",\"productId\":\"$PRODUCT_ID\"}")
node tools/agent-inbox.mjs wait "$J5" --extension-id "$PAGELENS_EXTENSION_ID" --timeout 90000
# 仅当 ok:true && result.verified:true && result.status==="active" 进入 Stage 6

# === Stage 6: 立即下架 + 独立复核已下架（inactive）===
# 使用 mx-list.mjs 自动串联 delist_listing + 二次 listing_status 核对：
node .agents/skills/pagelens-tiktok-mx-listing/scripts/mx-list.mjs action \
  --extension-id "$PAGELENS_EXTENSION_ID" \
  --mode delist_listing \
  --product-id "$PRODUCT_ID"
```

#### 收尾清理与验收清单
1. 验收最终 `listing_status` 回执：`productId === <Stage4 productId>`、`verified === true`、`status === "inactive"`。
2. 在卖家中心「商品管理 → 已下架」人工目视确认该商品不在售，无残留未下架测试品。
3. 归档所有 `JOB_ID` → `~/.pagelens/agent-outbox/<JOB_ID>.json` 路径及耗时/价格/库存对照表。
4. 如需恢复日常环境：删除临时 `extension/local-development.json`，重跑旧仓 `install-native-host.mjs` 恢复 `~/.pagelens/pagelens-host`，在 `chrome://extensions` 切回所需扩展。

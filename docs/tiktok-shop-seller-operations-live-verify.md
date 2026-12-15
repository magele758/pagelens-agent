# TikTok Shop MX 店铺数据 Chrome 实测

**1 PASS · 4 WARN · 2 FAIL**　2026-12-15T09:37:08.969Z　提交 `744bb1d8ddf38fd7207a2ee897fc93c85371dfb5`

7 页均在已登录的真实 Chrome 执行生产 `action: 'read'`，并与页面可见内容交叉核对。最终 URL 全部命中预期路由。订单和财务概览去掉地区参数后仍从 `body[data-atlas-shop-region]` 读到 MX。两个活动入口自动追加 `shop_region=MX`，其页面 body 无该属性。

| 页面 | 结论 | 实测 |
| --- | --- | --- |
| 商品管理 | FAIL | Jemby / MX。总数 19，第 1 页，50/页，下一页禁用。首次抽取 7 条，复测 6 条，与当时挂载的 6 个商品主行一致。两条样本的标题、ID、库存 10、零售价 MX$4,672.50 均吻合，已下架映射 `inactive / 否` 正确。 |
| 订单管理 | PASS | 最终 `/order?order_status[]=1&selected_sort=1&tab=to_ship`。Jemby / MX。待发货 0 单，`total=0`、0 行，与「找到 0 个订单」「暂无订单」一致。当前空态未覆盖有单时的隐私列过滤。 |
| 可报名活动 | FAIL | 最终 `/promotion/campaign-tools/all?shop_region=MX`。年终大促可见 Hit 和 General 两张子卡，均剩 3 天。生产返回 `ok=false / loading`，遗漏记录和「全部活动」等筛选。 |
| 活动管理 | WARN | 最终 `/promotion/campaign-tools/management?shop_region=MX`。第 1 页的一条「超级免运活动 运费计划」进行中、审核通过，字段正确，操作列已排除。页面有 Jemby，抽取店铺名为 `null`，区域 MX。 |
| 店铺数据分析 | WARN | Jemby / MX。GMV 的可见值为 `-`，其余七张指标卡只显示标题。GMV 拆解读到 7 行，但归到「数据分析」，维度、金额、占比与链接文字合并到 `列 1`。 |
| 财务概览 | WARN | 最终 `/finance/bills?subTab=paid&tab=overview`。Jemby / MX。复测四张卡均为 MX$0，漏「已到账」「正在处理」。首读未结算曾返回 `--`。当前页无表格。 |
| 保证金 | WARN | Jemby 可见，抽取为 `name=null`，区域 MX。可提现 MX$0.00 与应付总金额 MX$8,000.00 正确，漏余额 MX$8,000.00。实页 `.theme-arco-table-header` / `.theme-arco-table-body` 的 11 个表头与 1 行表体配对。未出现账户隐私表头，报告另遮盖了交易识别字段。 |

## 缺陷与修法

- **商品列表少取。** 按 `core-table` 可视窗口汇合同页后续挂载的主行，按商品 ID 去重并排除库存展开行。末页行数低于总数时提示结果不完整。 [page-state.js:234](../extension/flows/tiktok-shop/seller-operations/page-state.js#L234) · [page-state.js:484](../extension/flows/tiktok-shop/seller-operations/page-state.js#L484)
- **活动卡片漏读。** 在可报名活动区按最小的单「立即报名」子卡定位，解析标题、父活动正式时间、报名剩余时间及权益。排除批量和自动报名入口，并区分结构未识别与真实加载。 [page-state.js:282](../extension/flows/tiktok-shop/seller-operations/page-state.js#L282) · [page-state.js:503](../extension/flows/tiktok-shop/seller-operations/page-state.js#L503)
- **备用顶栏漏店铺名。** 为无 `#navbar` 的 `NavBar-*` 布局补充限定到顶部店铺触发器和头像文字的回退，候选不唯一时仍返回 `null`。 [page-state.js:71](../extension/flows/tiktok-shop/seller-operations/page-state.js#L71)
- **GMV 拆解被压平。** 在同一布局卡内识别标题，再拆出单元格子块中的维度、GMV、占比及树层级，过滤「查看数据分析」链接文字。 [page-state.js:193](../extension/flows/tiktok-shop/seller-operations/page-state.js#L193) · [page-state.js:251](../extension/flows/tiktok-shop/seller-operations/page-state.js#L251)
- **财务指标漏取。** 增加「已到账」「正在处理」，在各概览卡内配对 `.tabs-title` 和 `.price`，避免同名页签干扰。保证金从 `balance-*` 卡片的独立主金额节点读余额，另采可提现徽标。 [page-state.js:378](../extension/flows/tiktok-shop/seller-operations/page-state.js#L378) · [page-state.js:390](../extension/flows/tiktok-shop/seller-operations/page-state.js#L390)
- **路由回归。** 加入实测订单、财务和活动的最终 URL 用例。URL 区域为空时 `routeCheck.region=null` 符合当前合约，页面区域可由 DOM 补足。 [routes.js:112](../extension/flows/tiktok-shop/seller-operations/routes.js#L112) · [routes.js:133](../extension/flows/tiktok-shop/seller-operations/routes.js#L133)

## 商品创建页

`/product/create?shop_region=MX` 可达。空白表单的「销售信息」显示「请先选择类目」，价格输入框未渲染，MXN 与最低／最高限价均未验证。价格、类目和表单均未操作。

## 修复与交接状态

- 上述全部 6 项实机 DOM 缺陷与路由回归测试已随 PR #131（`4ecc894`）合入 `main`（TikTok 卖家运营单测 55/55、`npm test` 243/243、`test:tools` 12/12、`test:native` 6/6、`test:e2e:mv3` 4/4、GitHub Actions 9/9 全绿）。
- **接手人首步复核**：在已登录 TikTok Shop 卖家中心的真实 Chrome 中复测 PR #131 后的 7 个页面（重点确认商品列表虚拟滚动采齐 19/19 条与可报名活动子卡命中）。

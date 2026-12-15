const productCapture = {
  id: "product-capture", name: "提取商品",
  description: "读取当前商品详情，保存资料或导出图片目录。",
};

export const workflowPlatforms = [
  { id: "shopee", name: "Shopee", icon: "shopee.png", features: [
    { id: "product-listing", name: "商品上架", description: "支持单个商品和目录批量填写，包含主图、SKU 图和尺码表。" },
    { id: "campaign-data", name: "活动数据", description: "读取官方活动、商品提报和店铺促销，支持中文翻译和导出。" },
    { id: "campaign-draft", name: "填写活动表单", description: "填写折扣名称，查看活动时段和商品要求。" },
    { id: "voucher-data", name: "优惠券数据", description: "整理领取期限、折扣、使用量和状态，支持导出。" },
    { id: "voucher-draft", name: "填写优惠券表单", description: "填写店铺固定金额券，核对券码、门槛和数量。" },
  ] },
  { id: "temu", name: "Temu", icon: "temu.png", features: [
    { id: "temu-pod", name: "选品与富图", description: "筛选欧洲男装，生成印花、核对实物细节并导出商品目录。" },
    { id: "temu-hosted", name: "全托管", description: "轮换关键词选款并生成套图，同时填写 Temu 表单和创建 Shopee 商品。" },
    { id: "temu-product-listing", name: "商品上架", description: "按站点与类目填写表单，读取商品目录并上传图片。" },
    { id: "temu-product-data", name: "商品数据", description: "读取商品列表的商品、经营站点、SKU、库存和价格。" },
    { id: "temu-campaign-data", name: "活动数据", description: "读取营销活动、报名记录与结果。" },
    { id: "temu-campaign-draft", name: "预填活动报名表", description: "在已打开的报名表填写活动价格与库存。" },
    { id: "temu-marketing-data", name: "营销数据", description: "读取商品推广页的可见报表。" },
    { id: "temu-order-data", name: "订单数据", description: "导出当前订单筛选范围内的业务字段。" },
    { id: "temu-finance-data", name: "资金数据", description: "读取资金中心、对账和结算页面中的数据。" },
    productCapture,
  ] },
  { id: "shein", name: "SHEIN", icon: "shein.png", features: [
    { id: "shein-product-listing", name: "商品上架", description: "读取当前类目的表单，用商品资料填写并核对结果。" },
  ] },
  { id: "amazon", name: "Amazon", icon: "amazon.png", features: [productCapture] },
  { id: "tiktok-shop", name: "TikTok Shop", icon: "tiktok-shop.png", features: [
    { id: "tiktok-mx-draft", name: "墨西哥商品草稿", skillName: "TikTok 墨西哥商品草稿",
      description: "打开草稿技能，在对话中补充商品链接后发送。" },
    { id: "tiktok-product-data", name: "商品数据", description: "读取商品管理、库存、评分与组合列表的商品、SKU、库存、状态和零售价。" },
    { id: "tiktok-campaign-data", name: "活动数据", description: "读取可报名活动、活动管理、促销活动与叠加规则页面的活动数据。" },
    { id: "tiktok-marketing-data", name: "营销数据", description: "读取数据罗盘关键指标、GMV 拆解及店铺广告页面中的可见报表。" },
    { id: "tiktok-order-data", name: "订单数据", description: "导出当前订单、退货与履约筛选范围内的业务字段，自动过滤买家隐私列。" },
    { id: "tiktok-finance-data", name: "资金数据", description: "读取财务概览、账单、保证金、联盟对账与收益页面中的数据，过滤账户敏感列。" },
  ] },
  { id: "zhfulfill", name: "智猴云仓", icon: "zhfulfill.png", features: [productCapture] },
  { id: "xiaohongshu", name: "小红书", icon: "xiaohongshu.png", features: [
    { id: "xhs-lead-discovery", name: "热点话题获客", description: "按热点与关键词拟人浏览采集小红书笔记与潜在用户，支持 AI 精准筛选、洞察导出与 CRM 线索入库。" },
  ] },
  { id: "general", name: "通用网页", icon: "", features: [
    { id: "web-page-collector", name: "网页自动化采集", description: "按安全白名单打开目标网页并提取正文、链接、表格或指定选择器数据，支持 Bot 定时任务远程调度上报。" },
  ] },
];

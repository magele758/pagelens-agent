import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { operateTiktokSellerData } from "../page-state.js";
import { bindTiktokSellerOperationsPanel } from "../panel.js";
import {
  DEFAULT_TIKTOK_REGION,
  TIKTOK_SELLER_OPERATIONS,
  TIKTOK_SELLER_ORIGIN,
  extractShopRegion,
  isAllowedTiktokSellerOrigin,
  isTiktokMxDraftShortcutPage,
  isTiktokSellerLoginUrl,
  resolveTiktokSourceHref,
  tiktokSellerDataPage,
} from "../routes.js";
import { canReadTiktokSellerData, readTiktokSellerData, tiktokSellerCsv } from "../runtime.js";
import { openTiktokWorkflowTab, waitForTiktok } from "../workflow-tab.js";

const sellerOrigin = "https://seller.tiktokshopglobalselling.com";
const ordersToShipUrl = sellerOrigin + "/order?order_status[]=1&selected_sort=1&tab=to_ship";
const financeOverviewUrl = sellerOrigin + "/finance/bills?subTab=paid&tab=overview";
const routeFixtures = {
  "tiktok-product-data": {
    kind: "products",
    main: "/product/manage?shop_region=MX",
    links: [
      "/product/manage?shop_region=MX",
      "/product/stock?shop_region=MX",
      "/product/rating?shop_region=MX",
      "/product/bundle?shop_region=MX",
    ],
    aliases: ["/product/optimizer"],
  },
  "tiktok-campaign-data": {
    kind: "campaigns",
    main: "/promotion/campaign-tools?shop_region=MX",
    links: [
      "/promotion/campaign-tools/all",
      "/promotion/campaign-tools/management",
      "/promotion/marketing-tools/management",
      "/promotion/marketing-tools?shop_region=MX",
      "/promotion/campaign-tools/price-navigator",
    ],
    aliases: ["/promotion/campaign-tools/calendar", "/promotion/marketing-tools/tool-choose"],
  },
  "tiktok-marketing-data": {
    kind: "marketing",
    main: "/compass/data-overview?shop_region=MX",
    links: [
      "/compass/data-overview",
      "/compass/product-analysis",
      "/compass/promotion-analytics",
      "/compass/marketplace",
      "/compass/service-analytics",
      "/compass/affiliate-transaction-analysis",
      "/ads-creation?origin=SC_ads_tab_button_PC&shop_region=MX",
    ],
    aliases: ["/compass/ai-reports", "/compass/redirect", "/ads-creation/onboarding"],
  },
  "tiktok-order-data": {
    kind: "orders",
    main: "/order?shop_region=MX",
    links: [
      "/order?shop_region=MX",
      "/order/return?from=menu&shop_region=MX",
      "/health-center/fulfillment-performance?shop_region=MX",
    ],
    aliases: [],
  },
  "tiktok-finance-data": {
    kind: "finance",
    main: "/finance/bills?shop_region=MX",
    links: [
      "/finance/bills?shop_region=MX",
      "/finance/bill-payment?shop_region=MX",
      "/deposit?shop_region=MX",
      "/finance/cost-reconciliation?tab=affiliates&shop_region=MX",
      "/finance/analysis",
      "/seller-wallet",
    ],
    aliases: [],
  },
};

test("routes expose the five modules, their sources and recognized redirect aliases", () => {
  assert.equal(TIKTOK_SELLER_ORIGIN, sellerOrigin);
  assert.equal(DEFAULT_TIKTOK_REGION, "MX");
  for (const [mode, { kind, main, links, aliases }] of Object.entries(routeFixtures)) {
    const operation = TIKTOK_SELLER_OPERATIONS[mode];
    assert.equal(operation.kind, kind, mode);
    assert.equal(operation.href, sellerOrigin + main, mode);
    assert.deepEqual(operation.links.map(link => link.href), links.map(path => sellerOrigin + path), mode);
    for (const source of new Set([main, ...links, ...aliases])) {
      const url = sellerOrigin + source;
      assert.deepEqual(tiktokSellerDataPage(url), {
        kind, origin: sellerOrigin, path: source.split("?")[0], url, region: source.includes("shop_region=MX") ? "MX" : null,
      }, url);
      assert.equal(canReadTiktokSellerData(url), true, url);
      assert.equal(canReadTiktokSellerData(url, kind), true, url);
      assert.equal(canReadTiktokSellerData(url, kind === "orders" ? "finance" : "orders"), false, url);
    }
  }
  const trailingSlash = sellerOrigin + "/order/?shop_region=mx";
  assert.equal(tiktokSellerDataPage(trailingSlash)?.path, "/order");
  assert.equal(tiktokSellerDataPage(trailingSlash)?.region, "MX");
  for (const path of ["/", "/order/edit", "/order-details", "/product/unknown", "/finance/bills-unrelated"]) {
    assert.equal(tiktokSellerDataPage(sellerOrigin + path), null, path);
  }
});

test("routes recognize the final URLs observed in the MX Seller Center", () => {
  for (const [url, kind, path, region] of [
    [ordersToShipUrl, "orders", "/order", null],
    [financeOverviewUrl, "finance", "/finance/bills", null],
    [sellerOrigin + "/promotion/campaign-tools/all?shop_region=MX", "campaigns", "/promotion/campaign-tools/all", "MX"],
    [sellerOrigin + "/promotion/campaign-tools/management?shop_region=MX", "campaigns", "/promotion/campaign-tools/management", "MX"],
  ]) {
    assert.deepEqual(tiktokSellerDataPage(url), { kind, origin: sellerOrigin, path, url, region }, url);
  }
});

test("routes accept regional Seller Center hosts and reject untrusted destinations", () => {
  for (const [host, region] of [
    ["seller.tiktokshopglobalselling.com", "MX"],
    ["seller-us.tiktok.com", "US"],
    ["seller-uk.tiktok.com", "GB"],
    ["seller-sg.tiktokshop.com", "SG"],
    ["seller-id.tiktokglobalshop.com", "ID"],
    ["seller-vn.tiktokshopglobalselling.com", "VN"],
  ]) {
    const origin = `https://${host}`;
    const url = `${origin}/product/manage?shop_region=${region}`;
    assert.equal(isAllowedTiktokSellerOrigin(origin), true, origin);
    assert.deepEqual(tiktokSellerDataPage(url), { kind: "products", origin, path: "/product/manage", url, region });
  }

  for (const url of [
    "http://seller.tiktokshopglobalselling.com/product/manage",
    "https://user@seller.tiktokshopglobalselling.com/product/manage",
    "https://:password@seller.tiktokshopglobalselling.com/product/manage",
    "https://seller.tiktokshopglobalselling.com:8443/product/manage",
    "https://seller.tiktokshopglobalselling.com.example.invalid/product/manage",
    "https://seller-tiktokshopglobalselling.example.invalid/product/manage",
    "https://seller.tiktok.com@example.invalid/product/manage",
    "https://www.tiktok.com/product/manage",
    "/product/manage",
  ]) {
    assert.equal(isAllowedTiktokSellerOrigin(url), false, url);
    assert.equal(tiktokSellerDataPage(url), null, url);
    assert.equal(canReadTiktokSellerData(url), false, url);
    assert.equal(isTiktokMxDraftShortcutPage(url), false, url);
  }
});

test("login detection recognizes official login redirects and requires a trusted HTTPS URL", () => {
  for (const url of [
    sellerOrigin + "/account/login/?redirect=%2Forder",
    sellerOrigin + "/account/register",
    sellerOrigin + "/account/sign-in",
    "https://seller-us.tiktok.com/login",
    "https://www.tiktok.com/passport/login",
    "https://seller-sg.tiktokshop.com/sso/login",
    "https://accounts.tiktok.com/auth/continue",
  ]) {
    assert.equal(isTiktokSellerLoginUrl(url), true, url);
    assert.equal(tiktokSellerDataPage(url), null, url);
  }

  for (const url of [
    sellerOrigin + "/order?redirect=/login",
    sellerOrigin + "/account/login/history",
    "http://accounts.tiktok.com/login",
    "https://user@accounts.tiktok.com/login",
    "https://accounts.tiktok.com:8443/login",
    "https://accounts.tiktok.com.example.invalid/login",
    "https://faketiktok.com/login",
    "/account/login",
  ]) {
    assert.equal(isTiktokSellerLoginUrl(url), false, url);
  }
});

test("resolving a report source inherits the active official host and normalized region", () => {
  const active = "https://seller-uk.tiktok.com/product/manage?shop_region=%20gb%20&filter=live";
  const source = sellerOrigin + "/order/return?from=menu&shop_region=MX";
  assert.equal(extractShopRegion(active), "GB");
  assert.equal(resolveTiktokSourceHref(source, active), "https://seller-uk.tiktok.com/order/return?from=menu&shop_region=GB");
  assert.equal(resolveTiktokSourceHref("/compass/product-analysis", active),
    "https://seller-uk.tiktok.com/compass/product-analysis?shop_region=GB");

  for (const current of ["https://seller-uk.tiktok.com/order", "https://seller-uk.tiktok.com/order?shop_region=g1"]) {
    assert.equal(extractShopRegion(current), null, current);
    assert.equal(resolveTiktokSourceHref(source, current), "https://seller-uk.tiktok.com/order/return?from=menu&shop_region=MX");
  }
  for (const current of [undefined, "https://seller.tiktok.com.example.invalid/order?shop_region=US", "http://seller-us.tiktok.com/order?shop_region=US"]) {
    assert.equal(resolveTiktokSourceHref(source, current), source, current);
  }
});

test("draft shortcut applies only on the official homepage and product subpages", () => {
  for (const path of ["/", "/homepage?shop_region=MX", "/homepage/", "/product/manage?shop_region=MX", "/product/edit/123"]) {
    assert.equal(isTiktokMxDraftShortcutPage(sellerOrigin + path), true, path);
  }
  for (const path of ["/homepage/other", "/product", "/product/", "/productivity/manage", "/order", "/finance/bills", "/account/login"]) {
    assert.equal(isTiktokMxDraftShortcutPage(sellerOrigin + path), false, path);
  }
});

const fixtureProducts = sellerOrigin + "/product/manage?shop_region=MX";
const fixtureShop = '<header id="navbar"><button class="shop-name">Mercado Norte</button></header>';
const fixtureProductTable = `
  <h1>商品管理</h1>
  <table>
    <thead><tr>
      <th>行选择</th><th>商品</th><th>表现</th><th>状态</th><th>库存</th><th>零售价</th><th>操作</th>
    </tr></thead>
    <tbody>
      <tr>
        <td><input type="checkbox" aria-label="选中商品"></td>
        <td><div>旅行收纳袋</div><div>ID：1729382256910271125</div></td>
        <td>已售 3 件</td><td>在售</td><td>12</td><td>MX$ 129.00</td>
        <td><button>下架</button></td>
      </tr>
      <tr>
        <td><input type="checkbox" aria-label="选中商品"></td>
        <td><div>防水雨罩</div><div>ID：1729382256910271126</div></td>
        <td>已售 0 件</td><td>审核中</td><td>5</td><td>MX$ 78.00</td>
        <td><button>删除</button></td>
      </tr>
    </tbody>
  </table>
  <div>总行数：19</div>`;

function runSellerScript(dom, func, args) {
  // Chrome evaluates the serialized function in the seller tab and clones its result.
  const evaluate = dom.window.eval(`(${func.toString()})`);
  return structuredClone(evaluate(...args));
}

function withTiktokSellerPage({ url = fixtureProducts, kind = "products", markup, navbar = "" }, run) {
  const dom = new JSDOM(`<!doctype html><title>TikTok Shop 卖家中心</title>${navbar}<main>${markup}</main>`, {
    url,
    runScripts: "outside-only",
  });
  try {
    const read = (args = {}) => runSellerScript(dom, operateTiktokSellerData, [{ kind, expectedUrl: url, ...args }]);
    return run(read, dom.window.document);
  } finally {
    dom.window.close();
  }
}

const sellerPageGates = [
  ["a changed URL", "page-changed", fixtureProductTable, { expectedUrl: sellerOrigin + "/product/stock" }],
  ["a login URL", "login-required", "", {}, sellerOrigin + "/account/login"],
  ["a password form", "login-required", '<form><input type="password" name="password"></form>'],
  ["a captcha iframe", "verification-required", '<iframe src="https://verify.invalid/captcha"></iframe>'],
  ["slider-verification instructions", "verification-required", "<section>拖动完成上方拼图</section>"],
  ["an open native dialog", "dialog-open", "<dialog open><p>商品编辑</p></dialog>"],
  ["a seller modal wrapper", "dialog-open", '<div class="p-modal-wrapper"><button>确认</button></div>'],
  ["a loading indicator", "loading", '<div class="p-spin" role="progressbar">正在加载</div>'],
  ["a changed shop name", "shop-changed", fixtureProductTable, { expectedShop: { name: "Mercado Sur", region: "MX" } }],
  ["a changed shop region", "shop-changed", fixtureProductTable, { expectedShop: { name: "Mercado Norte", region: "BR" } }],
];

for (const [label, code, markup, args, url] of sellerPageGates) {
  test(`page state blocks ${label}`, () => {
    withTiktokSellerPage({ url, markup, navbar: fixtureShop }, read => {
      const state = read(args);
      assert.equal(state.ok, false);
      assert.equal(state.code, code);
      assert.ok(state.error);
      assert.equal(state.records, undefined);
    });
  });
}

test("page state extracts product fields from the seven-column seller table", () => {
  withTiktokSellerPage({ markup: fixtureProductTable, navbar: fixtureShop }, read => {
    const state = read({ expectedShop: { name: "Mercado Norte", region: "MX" } });
    assert.equal(state.ok, true);
    assert.deepEqual(state.shop, { name: "Mercado Norte", region: "MX", origin: sellerOrigin });
    assert.equal(state.total, 19);
    assert.equal(state.records.length, 2);
    assert.deepEqual(state.records[0].fields, {
      商品: "旅行收纳袋 ID：1729382256910271125",
      表现: "已售 3 件",
      状态: "在售",
      库存: "12",
      零售价: "MX$ 129.00",
      商品名称: "旅行收纳袋",
      "商品 ID": "1729382256910271125",
      状态码: "active",
      在售: "是",
      币种: "MXN",
      站点: "MX",
    });
    assert.equal(state.records[1].fields.状态码, "under_review");
    assert.equal(state.records[1].fields.在售, "否");
    assert.equal(Object.hasOwn(state.records[1].fields, "行选择"), false);
    assert.equal(Object.hasOwn(state.records[1].fields, "操作"), false);
  });
});

test("page state reads the alternate navbar only when its shop trigger is unambiguous", () => {
  withTiktokSellerPage({
    navbar: `<nav class="NavBar-SiywCq"><nav class="ub-container-b584f8">
      <div class="ub-trigger-d074c3"><span class="ub-text-db8f13">Jemby</span></div>
    </nav></nav>`,
    markup: fixtureProductTable +
      '<div class="ub-trigger-d074c3"><span class="ub-text-db8f13">Shop inside page content</span></div>',
  }, (read, document) => {
    assert.equal(read().shop.name, "Jemby");
    document.querySelector(".ub-container-b584f8").insertAdjacentHTML("beforeend",
      '<div class="ub-trigger-d074c3"><span class="ub-text-db8f13">Mercado Sur</span></div>');
    const ambiguous = read();
    assert.equal(ambiguous.ok, true);
    assert.deepEqual(ambiguous.shop, { name: null, region: "MX", origin: sellerOrigin });
  });
});

test("page state reads an empty order list and zero fulfillment metrics", () => {
  withTiktokSellerPage({ url: sellerOrigin + "/order?shop_region=MX", kind: "orders", markup: `
    <h1>管理订单</h1>
    <div role="tablist"><button role="tab" aria-selected="true">全部订单</button></div>
    <section>
      <div>24 小时内发货：0</div><div>24 小时内自动取消：0</div>
      <div>备货超时：0</div><div>已申请取消：0</div><div>已申请退货/退款：0</div>
    </section>
    <p>找到 0 个订单</p>
    <div class="p-table"><table><thead><tr><th>订单 ID</th></tr></thead>
      <tbody><tr><td><div class="p-table-empty">暂无订单</div></td></tr></tbody>
    </table></div>
  ` }, read => {
    const state = read();
    assert.equal(state.ok, true);
    assert.equal(state.total, 0);
    assert.equal(state.records.length, 0);
    assert.equal(state.emptyMessage, "找到 0 个订单");
    assert.deepEqual(state.stats, {
      "24 小时内发货": "0",
      "24 小时内自动取消": "0",
      备货超时: "0",
      已申请取消: "0",
      "已申请退货/退款": "0",
      订单数: "0",
      全部: "0",
    });
  });

  withTiktokSellerPage({ url: sellerOrigin + "/order?shop_region=MX", kind: "orders", markup: `
    <table><thead><tr><th>订单 ID</th></tr></thead>
      <tbody><tr><td><div class="p-table-empty">暂无订单</div></td></tr></tbody>
    </table>
  ` }, read => {
    const state = read();
    assert.equal(state.ok, true);
    assert.equal(state.records.length, 0);
    assert.equal(state.emptyMessage, "暂无订单");
  });
});

test("stock onboarding is an empty result only after loading on the stock route", () => {
  const markup = "<h1>添加库存</h1><p>查看、调整库存，并管理库存提醒。</p><button>添加新商品</button>";
  for (const [path, pending, empty] of [["stock", false, true], ["stock", true, false], ["manage", false, false]]) {
    withTiktokSellerPage({ url: sellerOrigin + "/product/" + path + "?shop_region=MX", kind: "products",
      markup: markup + (pending ? '<div aria-busy="true">正在加载</div>' : "") }, read => {
      const state = read();
      if (empty) assert.match(state.emptyMessage, /暂无库存记录/);
      else assert.equal(state.code, "loading");
    });
  }
});

test("page state excludes order PII and operation columns", () => {
  withTiktokSellerPage({ url: sellerOrigin + "/order?shop_region=MX", kind: "orders", markup: `
    <h1>管理订单</h1>
    <div role="combobox" aria-label="买家姓名" aria-valuetext="PII-filter"></div>
    <table>
      <thead><tr>
        <th>订单 ID</th><th>买家姓名</th><th>收货人</th><th>收货地址</th><th>电话</th>
        <th>邮箱</th><th>买家备注</th><th>Recipient</th><th>状态</th><th>操作</th><th>总额</th><th></th>
      </tr></thead>
      <tbody><tr>
        <td>57700481234</td><td>PII-buyer</td><td>PII-recipient</td><td>PII-address</td>
        <td>PII-phone</td><td>PII-email</td><td>PII-note</td><td>PII-recipient-en</td>
        <td>待发货</td><td><button>PII-action</button></td><td>MX$ 129.00</td><td>PII-unlabeled</td>
      </tr></tbody>
    </table>
  ` }, read => {
    const state = read();
    assert.equal(state.ok, true);
    assert.equal(state.records.length, 1);
    assert.deepEqual(state.records[0].fields, { "订单 ID": "57700481234", 状态: "待发货", 总额: "MX$ 129.00" });
    assert.doesNotMatch(JSON.stringify(state), /PII-/u);
  });
});

test("page state reads eligible campaign cards without enrolling", () => {
  withTiktokSellerPage({ url: sellerOrigin + "/promotion/campaign-tools/all", kind: "campaigns", markup: `
    <h1>可报名活动</h1>
    <article class="campaign-card">
      <h2>节日好物</h2><div>活动期间：12 月 01 日至 12 月 20 日</div>
      <div>报名截止时间</div><div>11 月 30 日</div>
      <div>商家权益：活动流量支持</div><div>报名要求：库存大于 10</div>
      <button>立即报名</button>
    </article>
  ` }, (read, document) => {
    let clicks = 0;
    document.querySelector("article button").addEventListener("click", () => clicks++);
    const state = read();
    assert.equal(state.ok, true);
    assert.equal(state.records.length, 1);
    assert.equal(state.records[0].table, "活动");
    assert.deepEqual(state.records[0].fields, {
      活动名称: "节日好物",
      活动时间: "12 月 01 日至 12 月 20 日",
      报名截止: "11 月 30 日",
      活动权益: "活动流量支持",
      活动要求: "库存大于 10",
    });
    assert.equal(state.next, false);
    assert.equal(read({ action: "next-page", expectedPageKey: state.pageKey }).code, "pager-changed");
    assert.equal(clicks, 0);
  });
});

test("page state reads both MX year-end campaign div cards without clicking enrollment controls", () => {
  const period = "2026/12/8 00:00(GMT-6) - 2026/12/18 23:59(GMT-6)";
  const hit = "【Hit 品池】年终大促 #FinDeAñoConTikTokShop";
  const general = "【General 品池-GMV Max广告要求】年终大促 #FinDeAñoConTikTokShop";
  withTiktokSellerPage({
    url: sellerOrigin + "/promotion/campaign-tools/all?shop_region=MX",
    kind: "campaigns",
    markup: `
      <div class="theme-arco-tabs-header-title-active">可报名活动</div>
      <div role="combobox" aria-valuetext="全部活动"></div>
      <div class="px-24 py-20 bg-white rounded-8">
        <div>年终大促</div>
        <div>正式活动时间: ${period}</div>
        <button type="button">自动报名</button>
        <div>一键报名（2 个子活动）<button type="button">全部报名</button></div>
        ${[hit, general].map(name => `
          <div class="self-stretch flex items-center gap-x-24 w-full justify-between">
            <div>
              <div>${name}</div>
              <div class="campaign-requirement">需要 GMV Max 广告</div>
              <div>精选展示位</div>
            </div>
            <div><div>报名结束时间剩余：</div><div>3 天</div></div>
            <button type="button">立即报名</button>
          </div>`).join("")}
      </div>`,
  }, (read, document) => {
    const clicks = [];
    document.querySelector("main").addEventListener("click", event => clicks.push(event.target.textContent));
    const state = read();
    assert.equal(state.ok, true);
    assert.deepEqual(state.records, [
      { table: "活动", fields: {
        活动名称: hit, 活动时间: period, 报名截止: "3 天", 活动权益: "精选展示位", 活动要求: "需要 GMV Max 广告",
      } },
      { table: "活动", fields: {
        活动名称: general, 活动时间: period, 报名截止: "3 天", 活动权益: "精选展示位", 活动要求: "需要 GMV Max 广告",
      } },
    ]);
    assert.deepEqual(state.filters, ["可报名活动", "全部活动"]);

    // In the captured page only General displayed the GMV Max requirement.
    document.querySelector(".campaign-requirement").remove();
    assert.deepEqual(read().records, [
      { table: "活动", fields: { 活动名称: hit, 活动时间: period, 报名截止: "3 天", 活动权益: "精选展示位" } },
      state.records[1],
    ]);
    assert.deepEqual(clicks, []);
  });
});

test("page state filters campaign actions and operators from management tables", () => {
  withTiktokSellerPage({ url: sellerOrigin + "/promotion/campaign-tools/management", kind: "campaigns", markup: `
    <h1>活动管理</h1>
    <table><thead><tr><th>活动名称</th><th>操作</th><th>操作人</th><th>状态</th></tr></thead>
      <tbody><tr><td>节日好物</td><td><button>取消报名</button></td><td>operator-fixture</td><td>已报名</td></tr></tbody>
    </table>
  ` }, read => {
    const state = read();
    assert.equal(state.ok, true);
    assert.equal(state.records.length, 1);
    assert.deepEqual(state.records[0].fields, { 活动名称: "节日好物", 状态: "已报名" });
  });
});

test("page state recognizes the promotion management empty message", () => {
  withTiktokSellerPage({ url: sellerOrigin + "/promotion/marketing-tools/management", kind: "campaigns",
    markup: "<h1>促销管理</h1><div>你的促销活动列表为空</div>" }, read => {
    const state = read();
    assert.equal(state.ok, true);
    assert.equal(state.records.length, 0);
    assert.equal(state.emptyMessage, "你的促销活动列表为空");
  });
});

test("MX Compass keeps split decimal values and zero visitors separate from comparisons", () => {
  withTiktokSellerPage({ url: sellerOrigin + "/compass/data-overview?shop_region=MX", kind: "marketing", markup: `
    <div class="pcm-smc"><div class="pcm-smc-title">GMV</div>
      <div class="pcm-smc-value-content"><span>MX$</span> 162,000 <span>.30</span></div>+18%</div>
    <div class="pcm-smc"><div class="pcm-smc-title">商品访客数</div>
      <div class="pcm-smc-value-content">0</div>-</div>
  ` }, read => {
    const { stats } = read();
    assert.equal(stats.GMV, "MX$162,000.30");
    assert.equal(stats.商品访客数, "0");
  });
});

test("page state keeps dash and zero KPIs and reads the headerless GMV table", () => {
  withTiktokSellerPage({ url: sellerOrigin + "/compass/data-overview?shop_region=MX", kind: "marketing", markup: `
    <h1>数据罗盘</h1>
    <section><dl><dt>GMV</dt><dd>-</dd><dt>SKU 订单数</dt><dd>0</dd></dl>
      <div>商品曝光次数：0</div><canvas></canvas>
    </section>
    <section><h2>GMV 拆解</h2><table><tbody>
      <tr><td>直播</td><td>-</td></tr><tr><td>短视频</td><td>0</td></tr>
    </tbody></table></section>
  ` }, read => {
    const state = read();
    assert.equal(state.ok, true);
    assert.deepEqual(state.stats, { GMV: "-", "SKU 订单数": "0", 商品曝光次数: "0" });
    assert.deepEqual(state.records, [
      { table: "GMV 拆解", fields: { 维度: "直播", "列 2": "-" } },
      { table: "GMV 拆解", fields: { 维度: "短视频", "列 2": "0" } },
    ]);
    assert.match(state.warnings.join(" "), /图表.*时间序列/u);
  });
});

test("page state names the GMV card and splits its single-cell tree rows", () => {
  withTiktokSellerPage({ url: sellerOrigin + "/compass/data-overview?shop_region=MX", kind: "marketing", markup: `
    <h1>数据分析</h1>
    <section>
      <div><div>GMV 拆解</div><button>按内容类型</button><button>按订单来源</button></div>
      <div class="core-table-container"><table><tbody>
        <tr class="core-table-has-tree-expand"><td>
          <span>直播</span><a href="#live">查看数据分析</a><span>-</span><span>0%</span>
        </td></tr>
        <tr class="core-table-has-tree-expand"><td>
          <span class="core-table-indent" style="padding-left: 16px"></span>
          <span>联盟</span><span>（贡献度 0%）</span><span>-</span><span>0%</span>
        </td></tr>
        <tr class="core-table-has-tree-expand"><td>
          <span>商品卡</span><span>-</span><span>0%</span>
        </td></tr>
      </tbody></table></div>
    </section>
  ` }, read => {
    const state = read();
    assert.equal(state.ok, true);
    assert.deepEqual(state.records, [
      { table: "GMV 拆解", fields: { 维度: "直播", GMV: "-", 占比: "0%", 层级: "主项" } },
      { table: "GMV 拆解", fields: { 维度: "联盟", GMV: "-", 占比: "0%", 贡献度: "0%", 层级: "子项" } },
      { table: "GMV 拆解", fields: { 维度: "商品卡", GMV: "-", 占比: "0%", 层级: "主项" } },
    ]);
  });
});

test("page state explains ads onboarding without creating an ad account", () => {
  withTiktokSellerPage({ url: sellerOrigin + "/ads-creation/onboarding", kind: "marketing",
    markup: "<button>创建广告账号</button>" }, (read, document) => {
    let clicks = 0;
    document.querySelector("button").addEventListener("click", () => clicks++);
    const state = read();
    assert.equal(state.ok, true);
    assert.deepEqual(state.overview, ["开始使用 TikTok Shop 广告"]);
    assert.match(state.warnings.join(" "), /尚未开通店铺广告/u);
    assert.equal(state.records.length, 0);
    assert.equal(clicks, 0);
  });
});

test("page state merges split finance tables, reads balances, and excludes account details", () => {
  withTiktokSellerPage({ url: sellerOrigin + "/finance/bills?shop_region=MX", kind: "finance", markup: `
    <h1>财务概览</h1>
    <section class="balance-card"><div>账户余额：MX$ 2,005.40</div><div>可提现金额：MX$ 0.00</div></section>
    <h2>账单明细</h2>
    <div class="p-table">
      <div class="p-table-header"><table><thead><tr>
        <th>账单编号</th><th>支付账户</th><th>银行卡号</th><th>银行账号</th><th>收款账号</th>
        <th>收款人</th><th>Account number</th><th>结算金额</th>
      </tr></thead></table></div>
      <div class="p-table-body"><table><tbody><tr>
        <td>MX-1201</td><td>private-payment</td><td>private-card</td><td>private-bank</td>
        <td>private-payout</td><td>private-name</td><td>private-account</td><td>MX$ 2,005.40</td>
      </tr></tbody></table></div>
    </div>
    <div>总行数：2</div>
    <div class="p-pagination">
      <button aria-current="page">1</button>
      <button class="p-pagination-item-next" aria-label="Next">提现</button>
      <button class="p-pagination-item-next" title="下一页">充值</button>
    </div>
  ` }, (read, document) => {
    const clicks = [];
    const controls = [...document.querySelectorAll(".p-pagination-item-next")];
    for (const button of controls) button.addEventListener("click", () => clicks.push(button.textContent));
    const state = read();
    assert.equal(state.ok, true);
    assert.equal(state.records.length, 1);
    assert.equal(state.records[0].table, "账单明细");
    assert.deepEqual(state.records[0].fields, { 账单编号: "MX-1201", 结算金额: "MX$ 2,005.40" });
    assert.doesNotMatch(JSON.stringify(state), /private-/u);
    assert.deepEqual(state.stats, { 账户余额: "MX$ 2,005.40", 可提现金额: "MX$ 0.00" });
    assert.equal(state.page, 1);
    for (const button of controls) {
      // Show each write control alone so duplicate next candidates cannot mask a failure.
      for (const control of controls) control.hidden = control !== button;
      assert.equal(read().next, false, button.textContent);
      assert.equal(read({ action: "next-page", expectedPageKey: state.pageKey }).code, "pager-changed");
    }
    assert.deepEqual(clicks, []);
  });
});

const financeOverviewStats = { 净收益: "MX$0", 已到账: "MX$0", 正在处理: "MX$0", 未结算: "MX$0" };

function financeOverviewCards(stats) {
  return Object.entries(stats).map(([label, amount]) => `
    <div class="overview-card">
      <div><div class="tabs-title">${label}</div><button type="button" aria-label="指标说明">?</button></div>
      <div><div class="price">${amount}</div><div>查看明细</div></div>
    </div>`).join("");
}

test("page state pairs the four finance overview card titles and prices", () => {
  withTiktokSellerPage({
    url: financeOverviewUrl,
    kind: "finance",
    markup: '<h1>财务概览</h1><div class="theme-arco-tabs-header-title-active">已到账</div>' +
      financeOverviewCards(financeOverviewStats),
  }, read => {
    const state = read();
    assert.equal(state.ok, true);
    assert.deepEqual(state.stats, financeOverviewStats);
    assert.deepEqual(state.records, []);
  });
});

test("page state separates deposit balances and pairs all eleven split-table columns", () => {
  withTiktokSellerPage({ url: sellerOrigin + "/deposit?shop_region=MX", kind: "finance", markup: `
    <h1>保证金</h1>
    <div class="balance-card">
      <div class="balance-label">余额</div>
      <div class="balance-value">
        <span>MX$8,000.00</span><div class="balance-badge">可提现：MX$0.00</div>
      </div>
    </div>
    <div class="balance-payable"><span>应付总金额：</span><span>MX$8,000.00</span></div>
    <div class="theme-arco-table">
      <div class="theme-arco-table-header"><table><thead><tr>
        <th>订单 ID</th><th>创建时间</th><th>更新时间</th><th>订单类型</th><th>充值金额</th>
        <th>付款金额</th><th>费用</th><th>付款方式</th><th>订单状态</th><th>汇率</th><th>备注</th>
      </tr></thead></table></div>
      <div class="theme-arco-table-body"><table><tbody><tr>
        <td>DEPOSIT-001</td><td>2026/04/28 04:09:49</td><td>2026/04/28 04:10:37</td>
        <td>充值</td><td>$8,000.00</td><td>¥3,233.31</td><td>¥32.01</td><td>测试付款方式</td>
        <td>成功</td><td>0.400162</td><td>测试备注</td>
      </tr></tbody></table></div>
    </div>
  ` }, read => {
    const state = read();
    assert.equal(state.ok, true);
    assert.deepEqual(state.stats, { 余额: "MX$8,000.00", 可提现: "MX$0.00", 应付总金额: "MX$8,000.00" });
    assert.deepEqual(state.records, [{ table: "保证金", fields: {
      "订单 ID": "DEPOSIT-001",
      创建时间: "2026/04/28 04:09:49",
      更新时间: "2026/04/28 04:10:37",
      订单类型: "充值",
      充值金额: "$8,000.00",
      付款金额: "¥3,233.31",
      费用: "¥32.01",
      付款方式: "测试付款方式",
      订单状态: "成功",
      汇率: "0.400162",
      备注: "测试备注",
    } }]);
  });
});

for (const nextLabel of ["下一个", "下一页", "Next"]) {
  test(`page state validates the page key before clicking ${nextLabel}`, () => {
    withTiktokSellerPage({ markup: fixtureProductTable + `
      <nav aria-label="分页" role="navigation">
        <button class="previous">上一个</button><button aria-current="page">2</button>
        <button class="next" aria-label="${nextLabel}">›</button>
      </nav>
    ` }, (read, document) => {
      const clicks = [];
      document.querySelector("nav").addEventListener("click", event => clicks.push(event.target.className));
      const state = read();
      assert.equal(state.ok, true);
      assert.equal(state.page, 2);
      assert.equal(state.next, true);
      const rejected = read({ action: "next-page", expectedPageKey: "stale" });
      assert.equal(rejected.ok, false);
      assert.equal(rejected.code, "pager-changed");
      assert.deepEqual(clicks, []);
      assert.equal(read({ action: "next-page", expectedPageKey: state.pageKey }).ok, true);
      assert.deepEqual(clicks, ["next"]);
    });
  });
}

for (const [label, next] of [
  ["previous-only", '<button aria-label="上一个">‹</button>'],
  ["native disabled", '<button disabled aria-label="下一个">›</button>'],
  ["ARIA disabled", '<li aria-disabled="true"><button aria-label="下一页">›</button></li>'],
  ["disabled class", '<li class="p-pagination-item-disabled"><button aria-label="Next">›</button></li>'],
]) {
  test(`page state refuses to page forward with a ${label} control`, () => {
    withTiktokSellerPage({ markup: fixtureProductTable + `
      <ul class="p-pagination"><li aria-current="page">2</li>${next}</ul>
    ` }, (read, document) => {
      let clicks = 0;
      document.querySelector("ul").addEventListener("click", () => clicks++);
      const state = read();
      assert.equal(state.ok, true);
      assert.equal(state.next, false);
      assert.equal(read({ action: "next-page", expectedPageKey: state.pageKey }).code, "pager-changed");
      assert.equal(clicks, 0);
    });
  });
}

const runtimeOrdersUrl = sellerOrigin + "/order?shop_region=MX&status=all";
const runtimeOrdersFirstPage = sellerOrigin + "/order?status=all";
const runtimeOrdersSecondPage = sellerOrigin + "/order?status=all&page=2";
const runtimeLoginUrl = "https://accounts.tiktok.com/login";

async function withRuntimeSellerPage({ url, markup, afterScript }, run) {
  const dom = new JSDOM(`<!doctype html><title>TikTok Shop 卖家中心</title>${fixtureShop}<main>${markup}</main>`, {
    url,
    runScripts: "outside-only",
  });
  const tab = { id: 24, active: true, status: "complete", url };
  const previousChrome = globalThis.chrome;
  globalThis.chrome = {
    tabs: {
      get: async id => {
        assert.equal(id, tab.id);
        return { ...tab };
      },
    },
    scripting: {
      executeScript: async ({ func, args }) => {
        const result = runSellerScript(dom, func, args);
        afterScript?.(result, dom.window.document);
        return [{ frameId: 0, documentId: "seller-document", result }];
      },
    },
  };
  try {
    await run(dom, tab);
  } finally {
    if (previousChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = previousChrome;
    dom.window.close();
  }
}

test("runtime harvests all virtual product rows, deduplicates by ID and restores scroll", async () => {
  const ids = Array.from({ length: 19 }, (_, index) => String(1738659584143885900n + BigInt(index)));
  const initialTop = 120;
  const kind = "products";
  await withRuntimeSellerPage({ url: fixtureProducts, markup: `
    <h1>管理商品</h1>
    <div class="core-table-container">
      <div class="core-table-content-inner" style="overflow-y: auto">
        <table>
          <thead><tr>
            <th></th><th></th><th>商品</th><th>表现</th><th>状态</th><th>库存</th><th>零售价</th><th>操作</th>
          </tr></thead>
          <tbody></tbody>
        </table>
      </div>
    </div>
    <div>总行数：19</div>
    <ul class="core-pagination">
      <li aria-current="page">1</li><li aria-disabled="true"><button type="button">下一页</button></li>
    </ul>
  ` }, async (dom, tab) => {
    const document = dom.window.document;
    const scroller = document.querySelector(".core-table-content-inner");
    const tbody = scroller.querySelector("tbody");
    let top = initialTop;

    function renderRows() {
      const first = top < 720 ? 0 : top < 1440 ? 7 : 14;
      // Moving within the same window can refresh inventory without changing product IDs.
      const stock = top === initialTop ? 10 : 9;
      const rows = ids.slice(first, first + 7).map((id, index) => `
        <tr>
          <td><input type="checkbox" aria-label="选择商品"></td>
          <td><button type="button" aria-label="展开库存"></button></td>
          <td><div>商品 ${first + index + 1}</div><div>ID：${id}</div></td>
          <td>--</td><td>已下架</td><td>${stock}</td><td>MX$4,672.50</td><td></td>
        </tr>`);
      rows.splice(1, 0, '<tr class="core-table-expand-content"><td colspan="8">库存展开详情</td></tr>');
      tbody.innerHTML = rows.join("");
    }

    Object.defineProperties(scroller, {
      scrollHeight: { value: 2240 },
      clientHeight: { value: 800 },
      scrollTop: {
        get: () => top,
        set(value) {
          top = value;
          renderRows();
        },
      },
    });
    renderRows();

    const first = runSellerScript(dom, operateTiktokSellerData, [{ kind, expectedUrl: tab.url }]);
    assert.equal(first.ok, true);
    assert.equal(first.page, 1);
    assert.equal(first.total, 19);
    assert.equal(first.next, false);
    assert.deepEqual(first.records.map(record => record.fields["商品 ID"]), ids.slice(0, 7));
    assert.doesNotMatch(JSON.stringify(first.records), /库存展开详情|列 [12]/u);
    assert.match(first.warnings.join(" "), /7\s*\/\s*19.*虚拟滚动/u);
    assert.equal(scroller.scrollTop, initialTop);

    const report = await readTiktokSellerData({ tab, kind });
    assert.equal(report.pages, 1);
    assert.equal(report.total, 19);
    assert.equal(report.hasMore, false);
    assert.deepEqual(report.records.map(record => record.fields["商品 ID"]), ids);
    assert.equal(report.records[0].fields.库存, "10");
    assert.deepEqual(report.warnings, []);
    assert.equal(scroller.scrollTop, initialTop);
  });
});

test("runtime retries the finance overview when the only amount is a hydration placeholder", async () => {
  const seenStats = [];
  await withRuntimeSellerPage({
    url: financeOverviewUrl,
    markup: '<div><span class="tabs-title">未结算</span><span class="price">--</span></div>',
    afterScript(result, document) {
      seenStats.push(result.stats);
      document.querySelector(".price").textContent = "MX$0";
    },
  }, async (_dom, tab) => {
    const report = await readTiktokSellerData({ tab, kind: "finance" });
    assert.deepEqual(seenStats, [{ 未结算: "--" }, { 未结算: "MX$0" }]);
    assert.deepEqual(report.stats, { 未结算: "MX$0" });
    assert.deepEqual(report.records, []);
  });
});

async function withRuntimeOrders(run, {
  sourceUrl = runtimeOrdersUrl,
  firstUrl = runtimeOrdersFirstPage,
  firstFilter = "全部订单",
  secondUrl = runtimeOrdersSecondPage,
  secondFilter = firstFilter,
  secondDocumentId = "orders-document",
  afterNextScript,
} = {}) {
  const dom = new JSDOM(
    '<title>管理订单</title><body data-atlas-shop-region="MX">' +
    '<nav id="navbar"><span class="shop-name">Mercado Prueba</span></nav><main></main>',
    { url: firstUrl, runScripts: "outside-only" },
  );
  const tab = { id: 21, windowId: 4, active: true, url: sourceUrl };
  const current = { ...tab, status: "complete" };
  const scripts = [];
  let documentId = "orders-document";
  let nextClicks = 0;

  function renderPage(page, filter) {
    dom.window.document.querySelector("main").innerHTML = `
      <button role="tab" aria-selected="true">${filter}</button>
      <p>找到 2 个订单</p>
      <table aria-label="订单列表">
        <thead><tr><th>订单号</th><th>订单状态</th></tr></thead>
        <tbody><tr><td>MX-${page}001</td><td>待发货</td></tr></tbody>
      </table>
      <nav class="p-pagination" aria-label="分页">
        <button aria-current="page">${page}</button>
        <button type="button" ${page === 2 ? "disabled" : ""}>下一页</button>
      </nav>`;
  }
  renderPage(1, firstFilter);
  dom.window.document.querySelector("nav[aria-label='分页'] button:last-child").addEventListener("click", () => {
    nextClicks++;
    dom.window.history.replaceState(null, "", secondUrl);
    documentId = secondDocumentId;
    renderPage(2, secondFilter);
  });

  const previousChrome = globalThis.chrome;
  globalThis.chrome = {
    tabs: {
      get: async id => {
        assert.equal(id, tab.id);
        return { ...current, url: dom.window.location.href };
      },
    },
    scripting: {
      executeScript: async ({ target, world, func, args }) => {
        scripts.push({ target, world, args });
        const scriptedDocumentId = documentId;
        const result = runSellerScript(dom, func, args);
        if (args[0].action === "next-page") afterNextScript?.();
        return [{ frameId: 0, documentId: scriptedDocumentId, result }];
      },
    },
  };
  try {
    await run({ tab, current, scripts, nextClicks: () => nextClicks });
  } finally {
    if (previousChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = previousChrome;
    dom.window.close();
  }
}

test("runtime reads two order pages after the SPA drops shop_region", async () => {
  await withRuntimeOrders(async ({ tab, scripts, nextClicks }) => {
    const progress = [];
    const report = await readTiktokSellerData({ tab, allPages: true, onProgress: event => progress.push(event) });

    assert.equal(report.platform, "tiktok-shop");
    assert.equal(report.kind, "orders");
    assert.equal(report.sourceUrl, runtimeOrdersUrl);
    assert.equal(report.total, 2);
    assert.deepEqual(report.shop, {
      name: "Mercado Prueba", region: "MX", origin: new URL(runtimeOrdersUrl).origin,
    });
    assert.deepEqual(report.records.map(({ fields, page }) => [fields["订单号"], page]), [
      ["MX-1001", 1], ["MX-2001", 2],
    ]);
    assert.deepEqual(report.filters, ["全部订单"]);
    assert.deepEqual(report.warnings, []);
    assert.equal(report.pages, 2);
    assert.equal(report.hasMore, false);
    assert.equal(nextClicks(), 1);
    assert.deepEqual(progress, [{ pages: 1, count: 1 }, { pages: 2, count: 2 }]);

    assert.deepEqual(scripts.map(({ target }) => target), [
      { tabId: tab.id, frameIds: [0] },
      { tabId: tab.id, documentIds: ["orders-document"] },
      { tabId: tab.id, documentIds: ["orders-document"] },
    ]);
    assert.deepEqual(scripts.map(({ world }) => world), ["ISOLATED", "ISOLATED", "ISOLATED"]);
    assert.deepEqual(scripts.map(({ args }) => args[0].expectedUrl), [
      runtimeOrdersFirstPage, runtimeOrdersFirstPage, runtimeOrdersSecondPage,
    ]);
    assert.equal(scripts[1].args[0].action, "next-page");
    assert.ok(scripts[1].args[0].expectedPageKey);
    assert.deepEqual(scripts[1].args[0].expectedShop, report.shop);
    assert.deepEqual(scripts[2].args[0].expectedShop, report.shop);
  });
});

test("runtime accepts initial MX order query hydration and blocks later query changes during pagination", async () => {
  const sourceUrl = sellerOrigin + "/order?shop_region=MX";
  await withRuntimeOrders(async ({ tab, scripts, nextClicks }) => {
    const report = await readTiktokSellerData({ tab, allPages: true });
    assert.equal(report.sourceUrl, sourceUrl);
    assert.equal(report.shop.region, "MX");
    assert.deepEqual(report.filters, ["待发货"]);
    assert.equal(report.pages, 1);
    assert.equal(report.hasMore, true);
    assert.deepEqual(report.records.map(({ fields, page }) => [fields["订单号"], page]), [["MX-1001", 1]]);
    assert.equal(nextClicks(), 1);
    assert.deepEqual(scripts.map(({ target, args }) => [target, args[0].expectedUrl]), [
      [{ tabId: tab.id, frameIds: [0] }, ordersToShipUrl],
      [{ tabId: tab.id, documentIds: ["orders-document"] }, ordersToShipUrl],
    ]);
    assert.equal(report.warnings.length, 1);
    assert.match(report.warnings[0], /查询条件已变化.*已保留之前读取的记录/u);
  }, {
    sourceUrl,
    firstUrl: ordersToShipUrl,
    firstFilter: "待发货",
    secondUrl: ordersToShipUrl.replace("selected_sort=1", "selected_sort=2") + "&page=2",
  });
});

for (const [change, options, error] of [
  ["visible filters change", { secondFilter: "待发货" }, /翻页时筛选条件发生变化/u],
  ["URL filters change", { secondUrl: runtimeOrdersSecondPage.replace("status=all", "status=pending") }, /查询条件已变化/u],
  ["the document ID changes", { secondDocumentId: "replacement-document" }, /未能验证 TikTok Shop 标签的数据来源/u],
]) {
  test(`runtime retains the first page when ${change}`, async () => {
    await withRuntimeOrders(async ({ tab, scripts, nextClicks }) => {
      const progress = [];
      const report = await readTiktokSellerData({ tab, allPages: true, onProgress: event => progress.push(event) });

      assert.equal(report.pages, 1);
      assert.equal(report.hasMore, true);
      assert.deepEqual(report.records.map(({ fields, page }) => [fields["订单号"], page]), [["MX-1001", 1]]);
      assert.deepEqual(report.filters, ["全部订单"]);
      assert.deepEqual(progress, [{ pages: 1, count: 1 }]);
      assert.equal(nextClicks(), 1);
      assert.equal(report.warnings.length, 1);
      assert.match(report.warnings[0], error);
      assert.match(report.warnings[0], /已保留之前读取的记录/u);
      assert.deepEqual(scripts.at(-1).target, { tabId: tab.id, documentIds: ["orders-document"] });
    }, options);
  });
}

test("runtime rejects AbortSignal cancellation during pagination", async () => {
  const controller = new AbortController();
  const reason = new DOMException("停止读取", "AbortError");
  await withRuntimeOrders(async ({ tab, scripts, nextClicks }) => {
    const progress = [];
    await assert.rejects(readTiktokSellerData({
      tab, allPages: true, signal: controller.signal, onProgress: event => progress.push(event),
    }), error => error === reason);
    assert.equal(nextClicks(), 1);
    assert.equal(scripts.length, 2);
    assert.deepEqual(progress, [{ pages: 1, count: 1 }]);
  }, { afterNextScript: () => controller.abort(reason) });
});

test("runtime rejects a pending login redirect before injecting", async () => {
  await withRuntimeOrders(async ({ tab, current, scripts }) => {
    current.pendingUrl = runtimeLoginUrl;
    await assert.rejects(readTiktokSellerData({ tab }), /请先在 Chrome 登录 TikTok Shop 卖家中心/u);
    assert.deepEqual(scripts, []);
  });
});

test("workflow tab reuses an active matching tab and opens other sources in its window", async () => {
  const active = { id: 25, windowId: 6, active: true, status: "complete", url: runtimeOrdersUrl };
  const created = { ...active, id: 26, url: runtimeOrdersFirstPage };
  const creates = [];
  const gets = [];
  const tabs = {
    create: async options => { creates.push(options); return created; },
    get: async id => {
      gets.push(id);
      return id === active.id ? active : created;
    },
  };
  const accepts = url => canReadTiktokSellerData(url, "orders");
  const options = { href: runtimeOrdersUrl, accepts, tabs };
  assert.deepEqual(await openTiktokWorkflowTab({ ...options, tab: active }), active);
  assert.deepEqual(creates, []);
  assert.deepEqual(await openTiktokWorkflowTab({
    ...options, tab: { ...active, url: "https://example.invalid/" },
  }), created);
  assert.deepEqual(creates, [{ url: runtimeOrdersUrl, active: true, windowId: active.windowId }]);
  assert.deepEqual(gets, [active.id, created.id]);
});

test("workflow tab reports login after opening a seller route", async () => {
  const created = { id: 27, windowId: 6, active: true, status: "loading", url: "about:blank" };
  for (const redirected of [
    { ...created, pendingUrl: runtimeLoginUrl },
    { ...created, status: "complete", url: runtimeLoginUrl },
  ]) {
    const tabs = {
      create: async () => created,
      get: async id => {
        assert.equal(id, created.id);
        return redirected;
      },
    };
    await assert.rejects(openTiktokWorkflowTab({
      href: runtimeOrdersUrl, accepts: url => canReadTiktokSellerData(url, "orders"), tabs,
    }), /请先在 Chrome 登录 TikTok Shop 卖家中心/u);
  }
});

test("workflow tab polling wait honors AbortSignal", async () => {
  const controller = new AbortController();
  const pending = waitForTiktok(controller.signal, 250);
  controller.abort();
  await assert.rejects(pending, error => error === controller.signal.reason);
});

test("CSV adds a UTF-8 BOM and CRLF, neutralizes formulas, and ends with shop metadata", () => {
  const csv = tiktokSellerCsv({
    records: [{ table: "订单", page: 1, fields: {
      公式: '=SUM(1,2)',
      加号: "\t+2",
      负号: "-4",
      提及: ' @SUM("A1")',
      数值: -4,
    } }],
    stats: { 订单数: "0" },
    overview: ["订单概况"],
    title: "管理订单",
    sourceUrl: runtimeOrdersUrl,
    pages: 1,
    filters: ["全部订单", "最近 7 天"],
    warnings: ["已保留之前读取的记录。"],
    shop: { name: "Mercado Prueba", region: "MX" },
  });

  assert.deepEqual([...Buffer.from(csv, "utf8").subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  assert.deepEqual(csv.slice(1).split("\r\n"), [
    '"记录类型","表格","页码","页面 · 公式","页面 · 加号","页面 · 负号","页面 · 提及","页面 · 数值",' +
      '"项目","内容","来源","筛选","店铺","站点"',
    `"记录","订单","1","'=SUM(1,2)","'\t+2","'-4","' @SUM(""A1"")","-4","","","","","",""`,
    '"指标","","","","","","","","订单数","0","","","",""',
    '"页面概况","","","","","","","","","订单概况","","","",""',
    `"来源","管理订单","1","","","","","","","已保留之前读取的记录。","${runtimeOrdersUrl}",` +
      '"全部订单 · 最近 7 天","Mercado Prueba","MX"',
  ]);
});

test("side panel opens the selected source, reads one or two pages, and downloads both formats", async () => {
  await withTiktokPanel(async ({ document, open, reads, navigations, downloads, stylePaths, backClicks }) => {
    assert.equal(await open({ mode: "unknown-mode" }), false);
    assert.equal(await open({ mode: "toString" }), false);
    assert.equal(document.querySelector("#tiktok-operations-dialog"), null);

    assert.equal(await open({ mode: "tiktok-product-data" }), true);
    const panel = document.querySelector("dialog#tiktok-operations-dialog");
    assert.equal(panel.open, true);
    assert.equal(panel.querySelector("#tiktok-operations-title").textContent, "商品数据");
    const back = panel.querySelector("#tiktok-operations-back");
    const close = panel.querySelector("#tiktok-operations-close");
    assert.equal(back.dataset.action, "back");
    assert.equal(back.getAttribute("aria-label"), "返回工作流");
    assert.equal(close.dataset.action, "close");
    assert.equal(close.getAttribute("aria-label"), "关闭");
    assert.deepEqual([...panel.querySelectorAll("footer [data-action]")].map(({ dataset }) => dataset.action),
      ["stop", "download-json", "download-csv", "reload"]);
    assert.equal(panel.querySelector("a"), null);
    assert.deepEqual(stylePaths, ["flows/tiktok-shop/seller-operations/panel.css"]);
    assert.equal(document.querySelector("link#tiktok-operations-style[rel='stylesheet']").href,
      "chrome-extension://fixture/flows/tiktok-shop/seller-operations/panel.css");

    const preview = panel.querySelector(".tiktok-operations-preview");
    const allPages = panel.querySelector("input[type='checkbox']");
    const reload = panel.querySelector("[data-action='reload']");
    const json = panel.querySelector("[data-action='download-json']");
    const csv = panel.querySelector("[data-action='download-csv']");
    const sources = panel.querySelector("nav[aria-label='数据来源']");
    const selectedSource = () => sources.querySelector("[aria-pressed='true']").textContent;
    assert.equal(allPages.checked, false);
    await untilTiktokPanel(() => !preview.hidden && !reload.hidden);
    assert.equal(selectedSource(), "商品管理");
    assert.deepEqual(navigations, []);
    assert.deepEqual(reads.map(({ url, action }) => [new URL(url).pathname, action]), [["/product/manage", "read"]]);
    assert.match(preview.textContent, /Fixture Shop\(US\).*1 条记录.*1 页.*尚有后续页/u);

    const stock = [...sources.querySelectorAll("button")].find(button => button.textContent === "管理库存");
    stock.click();
    await untilTiktokPanel(() => !preview.hidden && !reload.hidden && selectedSource() === "管理库存");
    assert.deepEqual(navigations, [{
      url: "https://seller-us.tiktok.com/product/stock?shop_region=US", active: true, windowId: 7,
    }]);
    assert.equal(reads.at(-1).url, navigations[0].url);
    assert.equal(allPages.checked, false);

    const readsBeforeReload = reads.length;
    allPages.click();
    assert.equal(allPages.checked, true);
    reload.click();
    await untilTiktokPanel(() => !preview.hidden && !reload.hidden && reads.length >= readsBeforeReload + 3);
    assert.deepEqual(reads.slice(readsBeforeReload).map(({ action }) => action), ["read", "next-page", "read"]);
    assert.equal(navigations.length, 1);
    assert.match(preview.textContent, /2 条记录.*2 页/u);
    assert.equal(json.hidden, false);
    assert.equal(csv.hidden, false);

    json.click();
    csv.click();
    const [[jsonName, jsonBody, jsonType], [csvName, csvBody, csvType]] = downloads;
    assert.equal(downloads.length, 2);
    assert.equal(jsonName, "tiktok-shop-products.json");
    assert.equal(jsonType, "application/json");
    const report = JSON.parse(jsonBody);
    assert.equal(report.sourceUrl, navigations[0].url);
    assert.equal(report.pages, 2);
    assert.deepEqual(report.records.map(({ fields, page }) => [fields["商品名称"], page]), [["蓝色背包", 1], ["绿色背包", 2]]);
    assert.equal(csvName, "tiktok-shop-products.csv");
    assert.equal(csvType, "text/csv");
    assert.match(csvBody, /^\ufeff.*\r\n.*蓝色背包.*\r\n.*绿色背包/u);

    back.click();
    assert.equal(backClicks(), 1);
    assert.equal(panel.open, false);
    assert.equal(await open({ mode: "tiktok-product-data" }), true);
    assert.equal(panel.open, true);
    assert.equal(allPages.checked, false);
    await untilTiktokPanel(() => !preview.hidden && !reload.hidden);
    assert.equal(document.querySelectorAll("#tiktok-operations-style").length, 1);
    close.click();
    assert.equal(panel.open, false);
    assert.equal(backClicks(), 1);
  });
});

test("side panel blocks reads while chat is busy and stops an in-flight read", async () => {
  await withTiktokPanel(async ({ document, open, reads, navigations, setBusy, targetReads, holdRead }) => {
    setBusy(true);
    assert.equal(await open({ mode: "tiktok-product-data" }), true);
    const panel = document.querySelector("#tiktok-operations-dialog");
    const status = panel.querySelector("[role='status']");
    const stop = panel.querySelector("[data-action='stop']");
    const reload = panel.querySelector("[data-action='reload']");
    const sources = [...panel.querySelectorAll("nav button")];
    const allPages = panel.querySelector("input[type='checkbox']");
    const downloadActions = [...panel.querySelectorAll("[data-action^='download-']")];
    assert.match(status.textContent, /当前聊天正在使用网页/u);
    assert.equal(status.hasAttribute("data-error"), true);
    assert.equal(targetReads(), 0);
    assert.deepEqual(reads, []);
    assert.deepEqual(navigations, []);

    setBusy(false);
    const releaseRead = holdRead();
    allPages.click();
    reload.click();
    await untilTiktokPanel(() => reads.length === 1);
    assert.equal(stop.hidden, false);
    assert.equal(reload.hidden, true);
    assert.equal(allPages.disabled, true);
    assert.ok(sources.every(button => button.disabled));
    stop.click();
    releaseRead();
    await untilTiktokPanel(() => !reload.hidden);
    assert.match(status.textContent, /已停止/u);
    assert.equal(status.hasAttribute("data-error"), false);
    assert.equal(stop.hidden, true);
    assert.equal(allPages.disabled, false);
    assert.ok(sources.every(button => !button.disabled));
    assert.ok(downloadActions.every(button => button.hidden));
    assert.deepEqual(reads.map(({ action }) => action), ["read"]);
  });
});

async function untilTiktokPanel(predicate) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail("TikTok Shop side panel did not reach the expected state");
}

async function withTiktokPanel(run) {
  const side = new JSDOM("", { url: "https://fixture.invalid/sidepanel/index.html" });
  const seller = new JSDOM(`
    <title>商品报表</title><header id="navbar"><span class="shop-name">Fixture Shop</span></header>
    <main><h1>商品</h1>
      <table><thead><tr><th>商品</th><th>库存</th></tr></thead>
        <tbody><tr><td>蓝色背包 ID：1729382256910278123</td><td>4</td></tr></tbody>
      </table>
      <div class="p-pagination"><span aria-current="page">1</span><button type="button">下一页</button></div>
      <p>总行数：2</p>
    </main>`, { url: "https://seller-us.tiktok.com/product/manage?shop_region=US&status=active", runScripts: "outside-only" });
  const { document } = side.window;
  const { document: sellerDocument } = seller.window;
  const next = sellerDocument.querySelector(".p-pagination button");
  const current = sellerDocument.querySelector("[aria-current='page']");
  const name = sellerDocument.querySelector("tbody td");
  const firstProduct = name.textContent;
  function setPage(page) {
    current.textContent = String(page);
    next.disabled = page === 2;
    name.textContent = page === 2 ? "绿色背包 ID：1729382256910278124" : firstProduct;
  }
  next.addEventListener("click", () => setPage(2));

  side.window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  side.window.HTMLDialogElement.prototype.close = function () {
    this.open = false;
    this.dispatchEvent(new side.window.Event("close"));
  };

  const previousGlobals = ["document", "chrome"].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  const navigations = [];
  const downloads = [];
  const reads = [];
  const stylePaths = [];
  let tab = { id: 20, active: true, status: "complete", windowId: 7, url: seller.window.location.href };
  let busy = false;
  let backs = 0;
  let targetLookups = 0;
  let heldRead;

  globalThis.document = document;
  globalThis.chrome = {
    runtime: {
      getURL(path) {
        assert.equal(this, globalThis.chrome.runtime);
        stylePaths.push(path);
        return "chrome-extension://fixture/" + path;
      },
    },
    tabs: {
      async create(options) {
        navigations.push(options);
        seller.reconfigure({ url: options.url });
        setPage(1);
        tab = { ...tab, ...options, id: tab.id + 1 };
        return tab;
      },
      async get(id) {
        assert.equal(id, tab.id);
        return { ...tab };
      },
    },
    scripting: {
      async executeScript({ func, args, target, world }) {
        const [request] = args;
        assert.equal(target.tabId, tab.id);
        assert.equal(world, "ISOLATED");
        assert.equal(request.expectedUrl, tab.url);
        const documentId = "panel-fixture-document-" + tab.id;
        reads.push({ url: tab.url, action: request.action || "read" });
        const result = runSellerScript(seller, func, args);
        if (heldRead) await heldRead.promise;
        return [{ frameId: 0, documentId, result }];
      },
    },
  };
  const open = bindTiktokSellerOperationsPanel({
    getTargetTab: async () => {
      targetLookups++;
      return tab;
    },
    isAgentBusy: () => busy,
    downloadText: (...download) => downloads.push(download),
    onBack: () => backs++,
  });
  try {
    await run({
      document, open, reads, navigations, downloads, stylePaths,
      targetReads: () => targetLookups,
      backClicks: () => backs,
      setBusy: value => { busy = value; },
      holdRead() {
        let release;
        const promise = new Promise(resolve => { release = resolve; });
        heldRead = { promise, release };
        return release;
      },
    });
  } finally {
    const panel = document.querySelector("#tiktok-operations-dialog");
    if (panel?.open) panel.close();
    heldRead?.release();
    for (const [key, descriptor] of previousGlobals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    seller.window.close();
    side.window.close();
  }
}

test("page state ignores idle .p-spin/.arco-spin wrappers on empty and KPI-only pages while blocking active spin states", () => {
  withTiktokSellerPage({
    url: sellerOrigin + "/order?shop_region=MX",
    kind: "orders",
    markup: `
      <h1>管理订单</h1>
      <div class="p-spin"><div class="p-spin-children">
        <p>找到 0 个订单</p>
        <div class="p-table"><table><thead><tr><th>订单 ID</th></tr></thead>
          <tbody><tr><td><div class="p-table-empty">暂无订单</div></td></tr></tbody>
        </table></div>
      </div></div>
    `,
  }, read => {
    const state = read();
    assert.equal(state.ok, true);
    assert.equal(state.total, 0);
    assert.equal(state.emptyMessage, "找到 0 个订单");
  });

  withTiktokSellerPage({
    url: sellerOrigin + "/order?shop_region=MX",
    kind: "orders",
    markup: `<div class="p-spin p-spin-loading"><span class="p-spin-icon"></span></div>`,
  }, read => {
    const state = read();
    assert.equal(state.ok, false);
    assert.equal(state.code, "loading");
  });
});

test("page state omits 在售/状态码 when product status column is absent, excludes SVG text, redacts EN/MX finance PII, and falls back to campaign cards beside empty tables", () => {
  withTiktokSellerPage({
    url: sellerOrigin + "/product/stock?shop_region=MX",
    kind: "products",
    navbar: fixtureShop,
    markup: `
      <table>
        <thead><tr>
          <th>商品<svg><title>icon-title</title><text>SVG-NOISE</text></svg></th>
          <th>库存</th>
          <th>零售价</th>
        </tr></thead>
        <tbody><tr>
          <td>便携支架 ID: 1729382256910271199</td>
          <td>8</td>
          <td>MX$ 99.00</td>
        </tr></tbody>
      </table>
    `,
  }, read => {
    const state = read();
    assert.equal(state.ok, true);
    assert.equal(state.records.length, 1);
    assert.equal(state.records[0].fields["商品名称"], "便携支架");
    assert.equal(state.records[0].fields["商品 ID"], "1729382256910271199");
    assert.equal(Object.hasOwn(state.records[0].fields, "状态码"), false);
    assert.equal(Object.hasOwn(state.records[0].fields, "在售"), false);
    assert.equal(Object.keys(state.records[0].fields).some(k => k.includes("SVG-NOISE") || k.includes("icon-title")), false);
  });

  withTiktokSellerPage({
    url: "https://seller-us.tiktok.com/finance/bills?shop_region=us",
    kind: "finance",
    markup: `
      <table>
        <thead><tr>
          <th>Statement ID</th><th>Payment account</th><th>Payout account</th><th>Payee</th>
          <th>Beneficiary</th><th>IBAN</th><th>CLABE</th><th>Amount</th>
        </tr></thead>
        <tbody><tr>
          <td>ST-100</td><td>acct-1</td><td>acct-2</td><td>Jane</td>
          <td>Corp</td><td>DE89</td><td>012345678901234567</td><td>US$ 50.00</td>
        </tr></tbody>
      </table>
    `,
  }, read => {
    const state = read({ expectedShop: { name: null, region: "US" } });
    assert.equal(state.ok, true);
    assert.equal(state.shop.region, "US");
    assert.deepEqual(state.records[0].fields, { "Statement ID": "ST-100", Amount: "US$ 50.00" });
  });

  withTiktokSellerPage({
    url: sellerOrigin + "/product/manage?shop_region=us",
    kind: "products",
    navbar: fixtureShop,
    markup: fixtureProductTable,
  }, read => {
    const state = read({ expectedShop: { name: "Mercado Norte", region: "MX" } });
    assert.equal(state.ok, false);
    assert.equal(state.code, "shop-changed");
  });

  withTiktokSellerPage({
    url: sellerOrigin + "/product/manage?shop_region=MX",
    kind: "products",
    navbar: fixtureShop,
    markup: fixtureProductTable,
  }, read => {
    const state = read({ expectedShop: { name: null, region: null } });
    assert.equal(state.ok, true);
    assert.equal(state.shop.name, "Mercado Norte");
    assert.equal(state.shop.region, "MX");
  });

  withTiktokSellerPage({
    url: sellerOrigin + "/promotion/campaign-tools/all",
    kind: "campaigns",
    markup: `
      <div role="grid" aria-label="calendar"><table><thead><tr><th>一</th></tr></thead><tbody></tbody></table></div>
      <article class="campaign-card">
        <h3>黑五大促</h3>
        <p>活动时间：2026-11-20 ~ 2026-11-30</p>
        <p>报名截止：2026-11-18</p>
        <button>立即报名</button>
      </article>
    `,
  }, read => {
    const state = read();
    assert.equal(state.ok, true);
    assert.equal(state.records.length, 1);
    assert.equal(state.records[0].fields["活动名称"], "黑五大促");
  });
});

test("runtime rejects explicit shop_region switch during pagination", async () => {
  const pageOneUrl = sellerOrigin + "/product/manage?shop_region=MX&page=1";
  const pageTwoWrongRegion = sellerOrigin + "/product/manage?shop_region=US&page=2";
  const dom = new JSDOM(`<!doctype html><html><body><div id="navbar"><span>Mercado Norte</span></div><main>${fixtureProductTable}<ul class="p-pagination"><li aria-current="page">第 1 页</li><li>2</li><li class="p-pagination-item-next" aria-label="下一个">下一个</li></ul></main></body></html>`, { url: pageOneUrl, runScripts: "outside-only" });
  const tab = { id: 91, active: true, status: "complete", url: pageOneUrl };
  const prevChrome = Object.getOwnPropertyDescriptor(globalThis, "chrome");
  let call = 0;
  globalThis.chrome = {
    permissions: { contains: async () => true, request: async () => true },
    tabs: {
      async get(id) {
        assert.equal(id, tab.id);
        return { ...tab };
      },
    },
    scripting: {
      async executeScript({ func, args }) {
        call++;
        if (call === 2) {
          tab.url = pageTwoWrongRegion;
        }
        return [{ frameId: 0, documentId: "doc-91", result: runSellerScript(dom, func, args) }];
      },
    },
  };
  try {
    const report = await readTiktokSellerData({ tab, kind: "products", allPages: true });
    assert.equal(report.pages, 1);
    assert.ok(report.warnings.some(w => w.includes("页面或查询条件已变化")));
  } finally {
    if (prevChrome) Object.defineProperty(globalThis, "chrome", prevChrome);
    else delete globalThis.chrome;
    dom.window.close();
  }
});

test("empty MX campaign management table does not become a campaign card", async () => {
  await withRuntimeSellerPage({ url: sellerOrigin + "/promotion/campaign-tools/management?shop_region=MX", markup: `
    <h1>营销活动</h1><div>暂无活动</div>
    <table><thead><tr><th>活动</th><th>活动时间(GMT-6)</th></tr></thead>
    <tbody><tr><td colspan="2">你尚未报名任何活动。</td></tr></tbody></table>
  ` }, async (dom, tab) => {
    const page = runSellerScript(dom, operateTiktokSellerData, [{ kind: "campaigns", expectedUrl: tab.url }]);
    assert.deepEqual(page.records, []);
    assert.match(page.emptyMessage, /暂无活动|尚未报名/);
  });
});

test("MX opportunity cards expose demand and competition without clicking the add button", async () => {
  const url = "https://seller-mx.tiktok.com/product/opportunity?shop_region=MX";
  assert.equal(canReadTiktokSellerData(url, "products"), true);
  await withRuntimeSellerPage({ url, markup: `
    <article><img src="https://p16-oec-va.ibyteimg.com/items/123.jpeg"><p>推荐</p><div>Taza blanca</div><div>6k+ 销量</div><div>无竞争对手</div><button>添加同款商品</button></article>
  ` }, async (dom, tab) => {
    let clicks = 0;
    dom.window.document.addEventListener("click", () => clicks++);
    const snapshot = runSellerScript(dom, operateTiktokSellerData, [{ kind: "products", expectedUrl: tab.url }]);
    assert.equal(snapshot.records[0].fields.商品名称, "Taza blanca");
    assert.equal(snapshot.records[0].fields.销量, "6k+ 销量");
    assert.equal(snapshot.records[0].thumbnailUrl, "https://p16-oec-va.ibyteimg.com/items/123.jpeg");
    assert.equal(clicks, 0);
  });
});

test("product image URL belongs to its product or SKU cell, never an adjacent control or a hidden row", () => {
  const src = "https://p16-oec-sg.ibyteimg.com/tos/test.jpeg?dr=1&from=2";
  for (const [path, heading] of [["manage", "商品"], ["stock", "SKU"]]) {
    withTiktokSellerPage({ url: sellerOrigin + "/product/" + path, markup: `
      <table><thead><tr><th>操作</th><th>${heading}</th></tr></thead><tbody>
        <tr><td><img src="${src}x"></td><td><img hidden src="${src}y"><img src="data:," data-src="${src}">A ID:1739160579505030834</td></tr>
        <tr class="core-table-expand-content"><td colspan="2"><img src="${src}">展开</td></tr>
        <tr><td><img src="${src}"></td><td>B ID:1739160579505096370<img src="https://evilibyteimg.com/s.jpeg"></td></tr>
      </tbody></table>` }, read => {
      const { records } = read();
      assert.equal(records.length, 2);
      assert.equal(records[0].thumbnailUrl, src);
      assert.equal(records[1].thumbnailUrl, undefined);
      assert.ok(!JSON.stringify(records[0].fields).includes("https://"));
    });
  }
});

test("orders only expose distinct item photos, preserving signed URLs and skipping merged or private cells", () => {
  const base = "https://p16-oec-sg.ibyteimg.com/";
  for (const label of ["商品", "Products", "Artículos"]) {
    withTiktokSellerPage({ url: ordersToShipUrl, kind: "orders", markup: `
      <table><thead><tr><th>订单</th><th>客户</th><th>${label}</th><th>操作</th></tr></thead><tbody>
        <tr><td>A</td><td>private<img src="${base}buyer"></td>
          <td>3 件商品<img src="${base}a?sig=1&amp;x=2"><img src="${base}a?sig=1&amp;x=2">
          <img data-src="${base}b"><img hidden src="${base}hidden"><img src="https://example.net/other"></td>
          <td><img src="${base}action"></td></tr>
        <tr><td>B</td><td colspan="2">private<img src="${base}buyer"></td><td></td></tr>
        <tr><td>C</td><td></td><td><img src="${base}c"></td><td></td></tr>
      </tbody></table>` }, read => {
      const snapshot = read();
      assert.equal(snapshot.records.length, 3);
      assert.deepEqual(snapshot.records[0].productImageUrls, [base + "a?sig=1&x=2", base + "b"]);
      assert.equal(snapshot.records[1].productImageUrls, undefined);
      assert.deepEqual(snapshot.records[2].productImageUrls, [base + "c"]);
      assert.doesNotMatch(JSON.stringify(snapshot.records), /private|buyer|action|hidden|example.net/);
      assert.ok(!snapshot.pageKey.includes(base));
    });
  }
});

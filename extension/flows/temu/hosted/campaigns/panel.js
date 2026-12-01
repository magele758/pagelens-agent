import { campaignMatches } from "./costs.js";
import { bindCampaignCostPreview } from "./simulation.js";
import { loadPricingState, lookupProductQuote } from "../pricing/store.js";

function tag(kind, text, cls) {
  const node = document.createElement(kind);
  if (text != null) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}
export function bindCampaignPanel(root, { onRefresh, onPrefill, onDetails, margin }) {
  const heading = tag("h3", "活动与商品核价");
  const refresh = tag("button", "刷新活动", "secondary");
  const bulk = tag("button", "一键报名", "secondary");
  refresh.type = bulk.type = "button";
  bulk.disabled = true;
  bulk.title = "暂未开放批量报名";
  const actions = tag("div", null, "pod-actions");
  actions.append(refresh, bulk);
  const status = tag("p", null, "hint");
  status.setAttribute("role", "status");
  const list = tag("div", null, "hosted-campaign-list");
  const sourceLabel = tag("p", null, "hint");
  root.append(heading, actions, status, sourceLabel, list);
  let snapshot, renderToken = 0, busy = false, renderedBook, lastMargin;
  async function perform(fn, label) {
    if (busy) return;
    busy = true;
    refresh.disabled = true;
    status.textContent = label;
    try {
      status.textContent = await fn();
    } catch (error) {
      status.textContent = error.message;
    } finally {
      busy = false;
      refresh.disabled = false;
    }
  }
  refresh.onclick = () =>
    perform(async () => {
      await render(await onRefresh(), true);
      return "已刷新店铺活动。";
    }, "正在读取店铺活动及商品…");
  async function render(data, force = false) {
    const threshold = Number(margin?.() ?? 20);
    if (!force && snapshot === data && lastMargin === threshold && renderedBook !== undefined) return;
    lastMargin = threshold;
    snapshot = data;
    const token = ++renderToken;
    let pricing;
    try { pricing = await loadPricingState(); } catch (error) {
      if (token === renderToken) status.textContent = error.message;
    }
    if (token !== renderToken) return;
    renderedBook = pricing?.book || null;
    sourceLabel.textContent = pricing?.book
      ? "按已导入工作簿逐款、逐国核对活动报价，使用含售后成本计算毛利。"
      : "请先导入核价表并关联款式及国家，再填写活动报名表。";
    list.replaceChildren();
    if (!data) {
      list.append(tag("p", "运行全托管或刷新后显示店铺活动。", "hint"));
      return;
    }
    list.append(tag("p", new Date(data.at).toLocaleString("zh-CN") + " · 按最近 7 天上架商品核价", "hint"));
    for (const source of data.platforms || []) {
      const matches = campaignMatches(source, product => pricing?.book && lookupProductQuote(pricing, product), Date.now(), threshold);
      const group = tag("section");
      list.append(group);
      group.append(
        tag(
          "h4",
          (source.platform === "temu" ? "Temu" : "Shopee") +
            " · " +
            (source.campaigns || []).length +
            " 个活动",
        ),
      );
      if (!matches.length) group.append(tag("p", "当前没有可确认符合条件的商品。", "hint"));
      const other = tag("details");
      const otherLabel = tag("summary");
      other.append(otherLabel);
      let hiddenCount = 0;
      const examples = new Set();
      for (const campaign of source.campaigns || []) {
        const items = matches.filter((p) => p.campaignId === campaign.id),
          card = tag(items.length ? "article" : "details", null, "hosted-campaign");
        card.append(
          tag(items.length ? "strong" : "summary", campaign.name + " · " + items.length + " 个可报规格"),
        );
        const rules = [...(campaign.rules?.evidence || []), ...(campaign.rules?.requirements || [])];
        if (campaign.reason) card.append(tag("p", campaign.reason, "hint"));
        const detailsButton = tag("button", "查看活动", "secondary");
        detailsButton.type = "button";
        detailsButton.onclick = () =>
          perform(async () => {
            const result = await onDetails(source.platform, campaign.id);
            return (result.issues || []).join(" · ") || "已打开活动详情。";
          }, "正在打开活动…");
        card.append(detailsButton);
        if (rules.length) card.append(tag("p", [...new Set(rules)].join(" · "), "hint"));
        for (const item of items)
          card.append(
            tag(
              "p",
              `${item.title} · ${item.sourceSku} · ${item.style} / ${item.country} · 拟报 ¥${item.price.toFixed(2)} · ${item.quoteLabel} ¥${item.quotePrice.toFixed(2)} · 含售后成本 ¥${item.costAfterSales.toFixed(2)} · 毛利 ${item.margin}%`,
            ),
          );
        if (items.length) {
          const button = tag("button", "预填报名表", "secondary");
          button.type = "button";
          button.onclick = () =>
            perform(async () => {
              const receipt = await onPrefill(source.platform, campaign.id);
              const n = Array.isArray(receipt.filled) ? receipt.filled.length : Number(receipt.filled) || 0;
              return [
                n ? "已填写 " + n + " 项，报名页已打开。" : "已打开活动页。",
                ...(receipt.issues || []),
              ].join(" ");
            }, "正在重新核对活动条件及商品…");
          card.append(button);
        }
        const priceRule = campaign.rules?.minDiscountPct != null || campaign.rules?.maxPrice != null;
        if (priceRule && !items.length && source.products?.length) {
          card.append(tag("p", "请先核实在售 SKU 的款式、国家、币种及报名资格。", "hint"));
        }
        if (pricing?.book) {
          if (items.length) card.append(bindCampaignCostPreview(campaign, pricing.book, threshold));
          else card.addEventListener("toggle", function showQuote() {
            if (!card.open) return;
            card.append(bindCampaignCostPreview(campaign, pricing.book, threshold));
            card.removeEventListener("toggle", showQuote);
          });
        }
        const signature = JSON.stringify([campaign.rules?.minDiscountPct,campaign.rules?.maxPrice,campaign.rules?.minQuantity]);
        if (items.length || (!matches.length && priceRule && examples.size < 3 && !examples.has(signature))) {
          examples.add(signature);
          group.append(card);
        } else {
          other.append(card);
          hiddenCount++;
        }
      }
      if (hiddenCount) {
        otherLabel.textContent = "查看其他活动（" + hiddenCount + "）";
        group.append(other);
      }
      for (const issue of source.issues || [])
        group.append(tag("small", typeof issue === "string" ? issue : issue.message, "hint"));
    }
  }
  chrome.storage.onChanged?.addListener((changes, area) => {
    if (area === "local" && Object.keys(changes).some(key => /pricing/i.test(key)) && root.isConnected) {
      void render(snapshot, true);
    }
  });
  return render;
}

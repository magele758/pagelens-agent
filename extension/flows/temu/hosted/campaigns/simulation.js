import { campaignQuoteType } from "./costs.js";

const positive = value => typeof value === "number" && Number.isFinite(value) && value > 0;
const yuan = value => positive(value) ? "¥" + value.toFixed(2) : "表内未提供";
const make = (tag, text) => {
  const element = document.createElement(tag);
  if (text != null) element.textContent = text;
  return element;
};

export function bindCampaignCostPreview(campaign, book, marginPct = 20) {
  const block = make("details");
  block.append(make("summary", "查看工作簿活动核价"));
  const quotes = (book?.quotes || []).filter(q => q.style && q.country && q.currency === "CNY" );
  if (!quotes.length) {
    block.append(make("p", "导入真实核价表后可查看对应款式及国家的底价。"));
    return block;
  }
  const label = make("label", "款式及国家 ");
  const select = make("select");
  for (const [i, quote] of quotes.entries()) {
    const option = make("option", quote.style + " · " + quote.country);
    option.value = String(i);
    select.append(option);
  }
  label.append(select);
  const values = make("p"), check = make("p"), profit = make("p");
  function show() {
    const quote = quotes[Number(select.value) || 0], rules = campaign.rules || {};
    const type = campaignQuoteType(campaign);
    const target = type ? quote[type.field] : null;
    values.textContent = [
      ["流量加速价", quote.traffic], ["起量流量加速价", quote.startupTraffic], ["可过申报价", quote.floor],
      ["发品价", quote.listing], ["售价", quote.selling], ["含售后成本", quote.costAfterSales],
      ...(positive(quote.activity) ? [["通用最低活动价", quote.activity]] : []),
    ].filter(([, value]) => positive(value)).map(([label,value]) => label + " " + yuan(value)).join(" · ");
    profit.textContent = "";
    if (!type || !positive(target)) {
      check.textContent = type?.exact ? "本行未提供对应的" + type.label + "。" :
        "此活动未对应专属报价，且工作簿或活动条款未给出可用的通用活动底价。";
      return;
    }
    const cost = quote.costAfterSales;
    if (positive(cost)) {
      const rate = (target - cost) / target * 100;
      profit.textContent = "按" + type.label + " " + yuan(target) + " 核算毛利 " +
        (Math.floor(rate * 100 + 1e-8) / 100).toFixed(2) + "% · " +
        (rate + 1e-9 >= marginPct ? "达到" : "未达到") + "目标 " + marginPct + "%。";
    } else profit.textContent = "本行缺少含售后成本，无法核验目标毛利。";
    if (positive(rules.maxPrice) && rules.currency === quote.currency) {
      check.textContent = rules.maxPrice < target ? "平台最高申报价低于表内" + type.label + "。" :
        (type.exact ? "专属申报价 " + yuan(target) : "按已知上限可核价 " + yuan(target) + " 至 " + yuan(rules.maxPrice)) +
        "，仍须核实具体 SKU 的活动资格。";
    } else if (positive(rules.maxPrice) && rules.currency !== quote.currency) {
      check.textContent = "平台上限与人民币核价表币种不同，无法直接核算。";
    } else if (positive(rules.minDiscountPct)) {
      check.textContent = "平台要求至少降价 " + rules.minDiscountPct + "%，需取得该 SKU 的平台折扣参考价或最高申报价。";
    } else check.textContent = "平台暂未提供可核实的价格上限。";
  }
  select.onchange = show;
  block.append(label, values, profit, check);
  show();
  return block;
}

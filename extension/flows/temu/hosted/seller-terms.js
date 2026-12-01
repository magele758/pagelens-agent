export const sellerTermLabels = {
  price: "卖家报价", quantity: "库存", weight: "包裹重量", length: "包裹长", width: "包裹宽", height: "包裹高",
};

function valid(key, value) {
  const text = String(value ?? "").trim();
  return (key === "quantity" ? /^\d+$/u : /^(?:\d+(?:\.\d+)?|\.\d+)$/u).test(text) &&
    Number.isFinite(Number(text)) && (key === "quantity" ? Number.isSafeInteger(Number(text)) : Number(text) > 0);
}

export function normalizeSellerDefaults(input = {}) {
  const defaults = {};
  for (const [key, label] of Object.entries(sellerTermLabels)) {
    const value = String(input?.[key] ?? "").trim();
    if (!value) continue;
    if (!valid(key, value)) throw new Error("请检查" + label + "。");
    defaults[key] = value;
  }
  return defaults;
}

export function missingShopeeTerms(input) {
  return ["price", "quantity", "weight"].filter(key => !valid(key, input[key])).map(key => sellerTermLabels[key]);
}

export function applySellerTerms(item, defaults = {}) {
  for (const [key, value] of Object.entries(normalizeSellerDefaults(defaults))) {
    if (item.product[key] == null || item.product[key] === "") item.product[key] = value;
  }
  return item;
}

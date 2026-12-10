import { normalizeShopName } from './temu-shop.js';

const scopeField = (value, limit) => typeof value === 'string' && value.trim() === value &&
  value.length > 0 && value.length <= limit && !/[\u0000-\u001f\u007f]/u.test(value);

export function pricingShopScope(value) {
  const { mallId, shopName, browserRegistered } = value || {};
  if (scopeField(mallId, 128) && scopeField(shopName, 120)) return { mallId, shopName: normalizeShopName(shopName),
    ...(browserRegistered === true && { browserRegistered }) };
}

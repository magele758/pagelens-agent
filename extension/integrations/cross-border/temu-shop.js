export const normalizeShopName = value =>
  typeof value === 'string' ? value.normalize('NFKC').trim().replace(/\s+/gu, ' ') : '';

export const isVerifiedTemuShop = name =>
  Boolean(name && name !== '当前登录的 Temu 店铺');

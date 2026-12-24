import { matchesPlatformAccountScope, platformAccountError } from './platform-account-bridge.js';
import { normalizeShopName } from './temu-shop.js';
import { prepareTemuFulfillment } from './temu-fulfillment.js';
import { fetchGatewayIdentity } from '../../lib/flow-release/client.js';

const reject = () => { throw platformAccountError('platform-account-fulfillment-route'); };
const key = name => normalizeShopName(name).toLowerCase();

// Only the verified local relay can open a local supplier form. Keep contact
// data off the task queue on the server and out of the conversation.
export async function routeFulfillment({ action, payload, api, scope, check, normal, recover, primary, privateRunner,
  request = fetch, identity = fetchGatewayIdentity, prepare = prepareTemuFulfillment }) {
  const { route, shopName, shopId } = payload;
  const state = await primary.getStatus();
  const botId = route?.botId || payload.botId;
  const authorize = async () => {
    await check();
    const live = await primary.getStatus();
    if (!live.enabled || !live.authenticated || !live.deviceId || !live.relayId ||
        state.baseUrl !== live.baseUrl || state.deviceId !== live.deviceId || state.relayId !== live.relayId ||
        route && route.relayId !== live.relayId || !matchesPlatformAccountScope(scope, live.scope)) reject();
    const signal = AbortSignal.timeout(10000);
    const [owner, response] = await Promise.all([
      identity(live.baseUrl, request, '6', { signal }),
      request(live.baseUrl + '/api/bots/' + encodeURIComponent(botId) + '/browser-connector',
        { signal, credentials: 'include', cache: 'no-store', redirect: 'error', headers: { 'x-industry-code': '6' } }),
    ]);
    if (!response.ok || !matchesPlatformAccountScope(scope, owner)) reject();
    const { binding } = await response.json();
    const rule = binding?.mode === 'selected' && binding.relays.find(r => r.relayId === live.relayId);
    if (!rule || !rule.capabilities.some(c => c.kind === 'cross_border' && c.id === 'temu_shop_probe')) reject();
    return rule.browserIds;
  };
  const ids = await authorize();
  // A signed-out browser has no shop to probe. Prove the local regular
  // window is still authorized without implying any seller is logged in.
  if (action === 'temu-fulfillment-shop' && payload.verifyWindow === true) {
    if (!ids.includes(state.deviceId) || payload.windowMode !== 'normal' || route) reject();
    await check();
    return { windowMode: 'normal', route: { botId, relayId: state.relayId, deviceId: state.deviceId } };
  }
  const second = await privateRunner.status();
  const candidates = [];
  const include = (deviceId, mode) => ids.includes(deviceId) && (!route || route.deviceId === deviceId) &&
    (!payload.windowMode || mode === payload.windowMode);
  if (include(state.deviceId, 'normal')) candidates.push({ deviceId: state.deviceId, mode: 'normal',
    run: fn => fn(api, async () => {
      const { current } = await normal();
      if (current?.status === 'signed-out') return null;
      if (current?.status !== 'logged-in' || current.platformId !== 'temu') reject();
      return current;
    }) });
  if (second.online && second.deviceId && second.deviceId !== state.deviceId && include(second.deviceId, 'private'))
    candidates.push({ deviceId: second.deviceId, mode: 'private',
      run: fn => privateRunner.withShop(scope, second.deviceId, fn) });

  const match = shop => shop && shop.shopId && shop.shopName && (!shopName || key(shop.shopName) === key(shopName)) &&
    (!shopId || String(shop.shopId) === shopId);
  if (action === 'temu-fulfillment-shop') {
    const rows = await Promise.all(candidates.map(async c => {
      const shop = await c.run((_, read) => read());
      if (!match(shop)) return null;
      return { current: { status: 'logged-in', platformId: 'temu', accountId: shop.accountId || '',
        shopName: shop.shopName, shopId: String(shop.shopId), site: shop.site || '', managementType: shop.managementType },
        route: { botId, relayId: state.relayId, deviceId: c.deviceId }, windowMode: c.mode };
    }));
    const matches = rows.filter(Boolean);
    await check();
    if (matches.length !== 1) reject();
    return matches[0];
  }
  if (candidates.length !== 1) reject();
  const [candidate] = candidates;
  return candidate.run((scoped, read, privateLogin) => prepare(scoped, payload, async () => {
    const shop = await read();
    if (!match(shop) || (shop.accountId || '') !== payload.accountId || !(await authorize()).includes(route.deviceId)) reject();
  }, candidate.mode === 'private' ? privateLogin : payload.accountId ? recover : undefined));
}

import { fetchGatewayIdentity } from '../../lib/flow-release/client.js';
import { matchesPlatformAccountScope } from './platform-account-bridge.js';

// Only a local, explicit grant may widen a Bot's permissions. Heartbeats and
// reconnects never re-create a removed grant or enable background schedules.
export function mergeTemuGrant(binding, relayId, browserIds, capabilities) {
  const relays = binding?.relays || [];
  const previous = relays.find(r => r.relayId === relayId);
  const ids = [...new Set(browserIds)];
  if (previous && (previous.browserIds.some(id => !ids.includes(id)) ||
      previous.capabilities.some(c => c.kind !== 'cross_border' || !c.id.startsWith('temu_')) &&
        ids.some(id => !previous.browserIds.includes(id)))) {
    throw Error('该中继已有其他设备或业务授权，请在员工设定中核对后保存，避免扩大授权。');
  }
  const refs = [...(previous?.capabilities || [])];
  for (const { kind, id } of capabilities) {
    if (kind === 'cross_border' && id.startsWith('temu_') && !refs.some(c => c.kind === kind && c.id === id))
      refs.push({ kind, id });
  }
  const rule = { relayId, browserIds: ids, capabilities: refs, cronAllowedCapabilityIds: previous?.cronAllowedCapabilityIds || [] };
  return { mode: 'selected', preferredBrowserId: binding?.preferredBrowserId || null,
    relays: [...relays.filter(r => r !== previous), rule] };
}

export async function authorizeTemuWindows(primary, privateRunner, capabilities, request = fetch) {
  const state = await primary.getStatus();
  const second = await privateRunner.status();
  if (!state.enabled || !state.authenticated || !state.relayId || !state.deviceId || !second.online ||
      !second.deviceId || second.deviceId === state.deviceId) throw Error('请先连接普通和隐身窗口，等待两者中继在线。');
  const base = state.baseUrl;
  const verify = async () => {
    const identity = await fetchGatewayIdentity(base, request, '6');
    const live = await primary.getStatus();
    const other = await privateRunner.status();
    if (!matchesPlatformAccountScope(state.scope, identity) || !matchesPlatformAccountScope(live.scope, identity) ||
        !live.authenticated || live.relayId !== state.relayId || live.baseUrl !== base ||
        live.deviceId !== state.deviceId || !other.online || other.deviceId !== second.deviceId)
      throw Error('网关账号或中继已变化，请核对后再授权。');
  };
  async function call(path, input) {
    const response = await request(base + '/api/' + path, { credentials: 'include', redirect: 'error', cache: 'no-store',
      signal: AbortSignal.timeout(10000), headers: { 'x-industry-code': '6', 'content-type': 'application/json' },
      ...(input && { method: 'PUT', body: JSON.stringify(input) }) });
    if (!response.ok) throw Error('授权未保存，请检查跨境助手登录和浏览器连接器配置。');
    return response.json();
  }
  await verify();
  const bots = (await call('bots')).bots.filter(b => b.name === '跨境助手' && /^installed-[\w-]+$/.test(b.botId));
  if (bots.length !== 1) throw Error('未能唯一识别已安装的跨境助手，请在对应员工设定中授权。');
  const path = 'bots/' + encodeURIComponent(bots[0].botId) + '/browser-connector';
  const ids = [state.deviceId, second.deviceId];
  const existing = await call(path);
  const binding = mergeTemuGrant(existing.binding, state.relayId, ids, capabilities);
  await verify();
  await call(path, { expectedRevision: existing.revision, binding });
  const saved = (await call(path)).binding?.relays?.find(r => r.relayId === state.relayId);
  if (!saved || !ids.every(id => saved.browserIds.includes(id)) ||
      !capabilities.filter(c => c.id.startsWith('temu_')).every(c => saved.capabilities.some(a => a.kind === c.kind && a.id === c.id)))
    throw Error('未核实保存结果，请在员工设定中查看。');
  return '普通和隐身窗口已绑定跨境助手，重新连接后继续有效。';
}

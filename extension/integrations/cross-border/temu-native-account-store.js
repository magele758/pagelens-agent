import { nativeSend } from '../../lib/native-host.js';
import { validPlatformAccountScope } from './platform-account-bridge.js';

const storeOp = 'temuAccountStore';
const revisionPattern = /^[a-zA-Z0-9_-]{1,128}$/u;
const nativeOptions = { interactive: false, timeoutMs: 5000 };

export async function temuAccountOwner(config, scope) {
  if (!validPlatformAccountScope(scope)) return null;
  let url;
  try { url = new URL(config?.workbenchUrl || config?.base); }
  catch { return null; }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return null;
  if (url.hostname === 'localhost') url.hostname = '127.0.0.1';
  const owner = [url.origin, scope.tenantId, scope.userId, scope.identify, scope.edition];
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(owner)));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

function unavailable(reply) {
  if (reply?.code) return reply.code === 'unavailable';
  return reply?.error === '未知 op：' + storeOp ||
    /^(?:未安装 Native Host|当前环境没有 Native Messaging|需要连接本机助手|未授予权限)/u.test(reply?.error || '');
}

function storageFailure(reply) {
  const message = reply?.code === 'conflict' ? '账号资料已在本机更新，请刷新后重试。'
    : '暂时无法读取或写入本机 Temu 账号资料。';
  return Object.assign(new Error(message), { code: 'platform-account-local-storage' });
}

export function createNativeTemuAccountStore(send = nativeSend) {
  return {
    async read(owner) {
      const reply = await send({ op: storeOp, action: 'read', owner }, nativeOptions);
      if (unavailable(reply)) return null;
      if (reply?.ok === true) {
        if (reply.revision === null && reply.state === null) return { revision: null, state: null };
        if (revisionPattern.test(reply.revision || '') && reply.state && typeof reply.state === 'object' && !Array.isArray(reply.state))
          return { revision: reply.revision, state: reply.state };
      }
      throw storageFailure(reply);
    },
    async write(owner, revision, state) {
      const reply = await send({ op: storeOp, action: 'write', owner, revision, state }, nativeOptions);
      if (unavailable(reply)) return null;
      if (reply?.ok === true && revisionPattern.test(reply.revision || '')) return reply.revision;
      throw storageFailure(reply);
    },
  };
}

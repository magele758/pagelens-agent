import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const failure = code => ({ ok: false, code, error: '本机账号存储暂不可用。' });
const valid = (state, owner) => state?.owner === owner && Array.isArray(state.accounts) && state.accounts.length <= 25;

function privateFile(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > 900000 || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077))))
    throw Error('unsafe file');
  return fs.readFileSync(file);
}

// Local to the OS user. A separate random key is never returned over native messaging.
export function accountStore(request, home = os.homedir()) {
  const { owner, action, state, revision } = request;
  if (request.scope || typeof owner !== 'string' || !/^[0-9a-f]{64}$/u.test(owner) ||
      !['read', 'write'].includes(action)) return failure('invalid');
  const root = path.join(home, '.pagelens-private');
  const data = path.join(root, owner + '.vault');
  const keyPath = path.join(root, 'local.key');
  const lock = data + '.lock';
  const tmp = data + '.' + randomUUID();
  let locked = false;
  try {
    fs.mkdirSync(root, { mode: 0o700, recursive: true });
    const stat = fs.lstatSync(root);
    if (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077))))
      return failure('unsafe');
    if (action === 'write') {
      if (!valid(state, owner)) return failure('invalid');
      try { fs.mkdirSync(lock, { mode: 0o700 }); locked = true; }
      catch { return failure('conflict'); }
    }
    let current = { revision: null, state: null };
    if (fs.existsSync(data)) {
      const bytes = privateFile(data);
      const aes = createDecipheriv('aes-256-gcm', privateFile(keyPath), bytes.subarray(0, 12));
      aes.setAAD(Buffer.from(owner));
      aes.setAuthTag(bytes.subarray(12, 28));
      current = JSON.parse(Buffer.concat([aes.update(bytes.subarray(28)), aes.final()]).toString('utf8'));
      if (!valid(current.state, owner) || !current.revision) return failure('invalid');
    }
    if (action === 'read') return { ok: true, ...current };
    if (revision !== current.revision) return failure('conflict');
    if (!fs.existsSync(keyPath)) {
      try { fs.writeFileSync(keyPath, randomBytes(32), { mode: 0o600, flag: 'wx', flush: true }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    const next = randomUUID();
    const iv = randomBytes(12);
    const aes = createCipheriv('aes-256-gcm', privateFile(keyPath), iv);
    aes.setAAD(Buffer.from(owner));
    const plain = JSON.stringify({ revision: next, state });
    if (Buffer.byteLength(plain) > 800000) return failure('invalid');
    const encrypted = Buffer.concat([aes.update(plain, 'utf8'), aes.final()]);
    fs.writeFileSync(tmp, Buffer.concat([iv, aes.getAuthTag(), encrypted]), { mode: 0o600, flag: 'wx', flush: true });
    fs.renameSync(tmp, data);
    return { ok: true, revision: next };
  } catch {
    return failure('storage');
  } finally {
    if (locked) {
      try { fs.rmSync(tmp, { force: true }); } catch {}
      try { fs.rmdirSync(lock); } catch {}
    }
  }
}

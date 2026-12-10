const databaseName = 'pagelens-temu-credentials';
const storeName = 'key';
const keyName = 'v1';

async function loadKey(indexedDB, subtle) {
  const candidate = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open(databaseName, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(storeName);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction(storeName, 'readwrite');
      const store = transaction.objectStore(storeName);
      const request = store.get(keyName);
      let key;
      request.onsuccess = () => {
        key = request.result ?? candidate;
        if (!request.result) store.add(candidate, keyName);
      };
      transaction.oncomplete = () => resolve(key);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally { db.close(); }
}

const encode = input => new TextEncoder().encode(input);
const boundTo = (owner, accountId, iv) => ({ name: 'AES-GCM', iv, additionalData: encode(JSON.stringify([owner, accountId])) });

export function createTemuCredentialVault({ crypto = globalThis.crypto, keyProvider = () => loadKey(globalThis.indexedDB, crypto.subtle) } = {}) {
  let key;
  const encryptionKey = () => key ??= keyProvider().catch(error => { key = undefined; throw error; });
  return {
    async seal(owner, accountId, credential) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ciphertext = await crypto.subtle.encrypt(boundTo(owner, accountId, iv), await encryptionKey(), encode(JSON.stringify(credential)));
      return { version: 1, iv: Array.from(iv), data: Array.from(new Uint8Array(ciphertext)) };
    },
    async open(owner, accountId, sealed) {
      if (sealed?.version !== 1 || sealed.iv?.length !== 12 || !Array.isArray(sealed.data) || sealed.data.length > 4096) return;
      const key = await encryptionKey();
      try {
        const plaintext = await crypto.subtle.decrypt(boundTo(owner, accountId, Uint8Array.from(sealed.iv)), key, Uint8Array.from(sealed.data));
        return JSON.parse(new TextDecoder().decode(plaintext));
      } catch { /* An erased key or corrupted ciphertext cannot restore a password. */ }
    },
  };
}

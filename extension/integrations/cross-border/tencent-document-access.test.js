import assert from 'node:assert/strict';
import test from 'node:test';
import { createTencentDocumentAccess } from './tencent-document-access.js';

test('checks only Tencent access and never prompts or opens a page when access is ready', async () => {
  const access = createTencentDocumentAccess({
    permissions: { contains: async query => { assert.deepEqual(query, { origins: ['https://docs.qq.com/*'] }); return true; } },
  });
  assert.deepEqual(await access('status', 12), { status: 'ready' });
  assert.deepEqual(await access('open', 12), { status: 'ready' });
});

test('opens a scoped extension page on demand and reuses only the workbench tab’s own page', async () => {
  const guide = 'chrome-extension://fixture/integrations/cross-border/tencent-document-access.html';
  const writes = [];
  let candidates = [{ id: 41, url: guide, openerTabId: 99 }];
  const access = createTencentDocumentAccess({
    permissions: { contains: async () => false },
    runtime: { getURL: path => 'chrome-extension://fixture/' + path },
    tabs: {
      get: async id => { assert.equal(id, 12); return { windowId: 6 }; },
      query: async query => { assert.deepEqual(query, { windowId: 6 }); return candidates; },
      create: async options => { writes.push(options); },
      update: async (id, options) => { writes.push({ id, ...options }); },
    },
  });
  assert.deepEqual(await access('status', 12), { status: 'blocked' });
  assert.deepEqual(writes, []);
  assert.deepEqual(await access('open', 12), { status: 'opened' });
  candidates = [...candidates, { id: 42, url: guide, openerTabId: 12 }];
  assert.deepEqual(await access('open', 12), { status: 'opened' });
  assert.deepEqual(writes, [{ url: guide, windowId: 6, openerTabId: 12, active: true }, { id: 42, active: true }]);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { withTaskIndicator } from './task-indicator.js';

test('indicators follow owned tabs, navigation and focus changes, then clean up on failure', async () => {
  const listeners = new Set();
  const onUpdated = { addListener: cb => listeners.add(cb), removeListener: cb => listeners.delete(cb) };
  const calls = [];
  const api = {
    tabs: { onUpdated, create: async () => ({ id: 7 }), update: async id => ({ id }) },
    windows: { create: async () => ({ tabs: [{ id: 9 }] }) },
    scripting: { async executeScript({ target, args }) { calls.push([target.tabId, ...args.slice(1)]); } },
  };
  await assert.rejects(withTaskIndicator(api, '读取库存', async scoped => {
    await scoped.tabs.create({ active: false });
    for (const cb of listeners) {
      cb(10, { status: 'complete' });
      cb(7, { status: 'complete' });
    }
    await scoped.tabs.update(7, { active: true });
    await scoped.windows.create({ focused: true });
    throw Error('test failure');
  }), /test failure/);
  assert.deepEqual(calls, [[7,'读取库存',false], [7,'读取库存',false], [7,'读取库存',true],
    [9,'读取库存',true], [7,null,true], [9,null,true]]);
  assert.equal(listeners.size, 0);
});

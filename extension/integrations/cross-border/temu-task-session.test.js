import test from 'node:test';
import assert from 'node:assert/strict';
import { openTemuTaskSession } from './temu-task-session.js';

const login = Object.assign(new Error('Temu login required'), {
  code: 'hosted-login', login: { tabId: 40 },
});

test('seller preflight recovers only a verified login failure and reopens its returned tab', async () => {
  const signal = new AbortController().signal;
  const reportProgress = () => {};
  const seller = { name: 'Example seller' };
  const options = { signal, keep: true };
  const openings = [];
  const validations = [];
  const session = async (platform, fields) => {
    assert.equal(platform, 'temu');
    openings.push(fields);
    if (!fields.preferredTabId) throw login;
    return seller;
  };
  const result = await openTemuTaskSession(session, options, {
    reportProgress,
    async recoverAuthorizedTemuLogin(input) {
      assert.deepEqual(input, { signal, reportProgress, sourceTabId: 40 });
      return { id: 41, windowId: 42 };
    },
    async validateTemuSession(shop) { validations.push(shop); },
  });
  assert.equal(result, seller);
  assert.deepEqual(openings, [options, { ...options, preferredTabId: 41, previousTabId: 41, windowId: 42 }]);
  assert.deepEqual(validations, [{ shopName: 'Example seller' }]);
});

test('seller preflight never repeats recovery, restarts other errors, or retries without authorization', async () => {
  let recovered = 0;
  let opened = 0;
  const session = async () => {
    opened++;
    throw login;
  };
  await assert.rejects(openTemuTaskSession(session, {}, {
    async recoverAuthorizedTemuLogin() { recovered++; return { id: 41 }; },
  }), error => error === login);
  assert.equal(opened, 2);
  assert.equal(recovered, 1);
  await assert.rejects(openTemuTaskSession(session, {}, {
    async recoverAuthorizedTemuLogin() { return null; },
  }), error => error === login);
  assert.equal(opened, 3);
  const unavailable = new Error('Network error');
  await assert.rejects(openTemuTaskSession(async () => { throw unavailable; }, {}, {
    async recoverAuthorizedTemuLogin() { assert.fail('Unrelated failures must not start login'); },
  }), error => error === unavailable);
});

test('seller preflight releases a session that fails identity validation', async () => {
  let released = 0;
  const mismatch = new Error('Different seller');
  await assert.rejects(openTemuTaskSession(async () => ({ name: 'Example seller',
    async release() { released++; },
  }), {}, {
    async validateTemuSession() { throw mismatch; },
  }), error => error === mismatch);
  assert.equal(released, 1);
});

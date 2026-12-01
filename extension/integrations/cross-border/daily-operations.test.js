import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { executeDailyOperations } from './daily-operations.js';

const day = '2026-12-01';
const signal = new AbortController().signal;
const approval = { approved: true, signal };
const job = (site, metric) => ({ groupId: 'temu-' + site, platform: 'temu', site, metrics: [metric] });
const input = (collections) => ({ platform: 'temu', day, collections });

test('executes only the selected sources with at most three active reads', async () => {
  const collections = [
    job('global', 'refunds:待处理'), job('global', 'campaigns:邀约活动'), job('eu', 'home:经营概览'),
    job('eu', 'chat:待回复消息'), job('eu', 'traffic:近1日'),
  ];
  let running = 0;
  let peak = 0;
  const details = [];
  const reply = await executeDailyOperations(input(collections), approval, {
    collect: async ({ platform, site, metrics }, options) => {
      running++;
      peak = Math.max(running, peak);
      details.push([platform, site, metrics[0]]);
      assert.equal(options.includeMetricValues, true);
      await setImmediate();
      running--;
      return { data: { metrics: [{ metric: metrics[0], complete: true, observedCount: 0 }] } };
    },
  });
  assert.equal(peak, 3);
  assert.equal(reply.status, 'completed');
  assert.deepEqual(details, collections.map(({ platform, site, metrics }) => [platform, site, metrics[0]]));
  assert.deepEqual(reply.data.metrics.map(({ groupId, metric }) => [groupId, metric]),
    collections.map(({ groupId, metrics }) => [groupId, metrics[0]]));
});

test('validates the entire plan before opening sources and preserves partial failure by item', async () => {
  const good = job('global', 'refunds:待处理');
  const bad = job('global', 'traffic:近7日');
  let calls = 0;
  const collect = async ({ platform, metrics }) => {
    calls++;
    if (platform === 'fangguo') throw Object.assign(Error('需要登录'), { code: 'login-required' });
    return { data: { metrics: [{ metric: metrics[0], complete: true, total: 0 }] } };
  };
  await assert.rejects(executeDailyOperations(input([good, bad]), approval, { collect }), /后台|站点/);
  await assert.rejects(executeDailyOperations(input([good]), { signal }, { collect }), /确认/);
  assert.equal(calls, 0);
  const report = await executeDailyOperations(input([good,
    { groupId: 'fangguo', platform: 'fangguo', metrics: ['orders:待推送'], startDay: day, endDay: day },
  ]), approval, { collect });
  assert.equal(calls, 2);
  assert.equal(report.status, 'needs_review');
  assert.equal(report.data.metrics[0].total, 0);
  assert.equal(report.data.metrics[1].code, 'login-required');
});

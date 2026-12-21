import assert from 'node:assert/strict';
import test from 'node:test';
import { executeCollect } from './collect.js';

test('workbench returns verified Temu aggregate values for the requested shop, not just the card count', async () => {
  const signal = new AbortController().signal;
  const params = { platform: 'temu', shopName: 'Test Shop', site: 'eu', metrics: ['traffic:近30日', 'chat:待回复消息'] };
  const daily = async (source, sections, options) => {
    assert.equal(options.expectedAccount, params.shopName);
    assert.equal(options.includeMetricValues, source === 'traffic');
    return [{ metric: source + ':' + sections[0], complete: true, ...(options.includeMetricValues && {
      period: '2026-11-21 ~ 2026-12-20', points: [{ label: '商品点击量', value: '0' }],
    }) }];
  };
  const result = await executeCollect(params, { daily, signal });
  assert.equal(result.status, 'completed');
  assert.equal(result.data.metrics[0].points[0].value, '0');
  assert.equal(result.data.metrics[0].period, '2026-11-21 ~ 2026-12-20');
  assert.equal(result.data.metrics[1].points, undefined);
});

test('unbound collection keeps the count-only default', async () => {
  const daily = async (_, __, options) => { assert.equal(options.includeMetricValues, false); return []; };
  const result = await executeCollect({ platform: 'temu', metrics: ['traffic:近7日'] },
    { signal: new AbortController().signal, daily });
  assert.equal(result.status, 'completed');
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { buildTemuExcelBatchPlan, splitTemuExcelBatch } from '../excel-batch-plan.js';

const allSites = ['德国', '法国', '意大利', '西班牙', '葡萄牙', '奥地利', '比利时', '荷兰', '丹麦', '波兰', '匈牙利', '捷克',
  '斯洛伐克', '斯洛文尼亚', '克罗地亚', '罗马尼亚', '保加利亚', '希腊', '瑞典'].map(country => `${country}站`);
const activityTypes = ['清仓甩卖', '限时秒杀', '官方大促', '额外降价超级万人团', '专题活动'];
const topic = index => ({ topicName: `专题 ${String(index).padStart(2, '0')}`, dates: '2026-12-01 ～ 2026-12-31',
  minimumActivityStock: 10 });
const makeIds = count => Array.from({ length: count }, (_, index) => String(1000 + index));

test('wide templates split all shop SPUs into stable, disjoint batches at the verified scale', () => {
  const ids = makeIds(1299);
  const topics = Array.from({ length: 38 }, (_, index) => topic(index));
  const plan = buildTemuExcelBatchPlan({ productIds: [...ids, ...ids.slice(4, 20)], sites: allSites, activityTypes, topics });
  assert.equal(plan.productCount, 1299);
  assert.equal(plan.siteCount, 19);
  assert.equal(plan.activityCount, 42);
  assert.equal(plan.topicCount, 38);
  assert.equal(plan.estimatedMaxScope, 20 * 19 * 42);
  assert.equal(plan.batches.length, 65);
  assert.ok(plan.batches.every(batch => batch.productIds.length <= 20 && batch.activityCount === 42));
  assert.deepEqual(plan.batches.flatMap(batch => batch.productIds), ids);
  assert.deepEqual(plan, buildTemuExcelBatchPlan({ productIds: new Set(ids.reverse()), sites: allSites.toReversed(),
    activityTypes: activityTypes.toReversed(), topics: topics.toReversed() }));
});

test('wide whole-shop collection uses the observed export scope instead of the 20-product starting point', () => {
  const ids = makeIds(1299);
  const topics = Array.from({ length: 20 }, (_, index) => topic(index));
  const scope = { productIds: ids, sites: allSites, activityTypes, topics };
  const plan = buildTemuExcelBatchPlan({ ...scope, wholeSite: true });
  assert.equal(plan.activityCount, 24);
  assert.equal(plan.batches.length, 38);
  assert.equal(plan.batches[0].productIds.length, 35);
  assert.deepEqual(plan.batches.flatMap(batch => batch.productIds), ids);
  assert.ok(plan.batches.every(batch => !batch.wholeSite && batch.estimatedScope <= 20 * 19 * 42));
  assert.equal(buildTemuExcelBatchPlan(scope).batches[0].productIds.length, 20);
  assert.equal(buildTemuExcelBatchPlan({ ...scope, wholeSite: true, maxBatchProducts: 10 }).batches[0].productIds.length, 10);
});

test('when topics exceed a template, every product gets every topic once and standard types only once', () => {
  const topics = Array.from({ length: 85 }, (_, index) => topic(index));
  const plan = buildTemuExcelBatchPlan({ productIds: ['802', '807', '801'], sites: ['德国站'], activityTypes, topics,
    maxBatchProducts: 2 });
  assert.equal(plan.activityCount, 89);
  assert.equal(plan.batches.length, 6);
  const batches = plan.batches.filter(batch => batch.productIds.includes('802'));
  assert.deepEqual(batches.map(batch => batch.activityCount), [42, 42, 5]);
  assert.deepEqual(batches.flatMap(batch => batch.topics), topics);
  assert.equal(batches.filter(batch => batch.activityTypes.includes('官方大促')).length, 1);
  assert.ok(batches.slice(1).every(batch => batch.activityTypes.length === 1 && batch.activityTypes[0] === '专题活动'));
});

test('small site scope adapts to the native query cap and shrinking one failed batch preserves its exact scope', () => {
  const ids = makeIds(501);
  const { batches } = buildTemuExcelBatchPlan({ productIds: ids, sites: ['德国站'], activityTypes: ['官方大促'] });
  assert.deepEqual(batches.map(batch => batch.productIds.length), [500, 1]);
  const split = splitTemuExcelBatch(batches[0]);
  assert.deepEqual(split.map(batch => batch.id), ['1.1.1', '1.1.2']);
  assert.deepEqual(split.flatMap(batch => batch.productIds), ids.slice(0, 500));
  assert.ok(split.every(batch => batch.activityTypes[0] === '官方大促' && batch.sites[0] === '德国站' && batch.estimatedScope === 250));
  assert.deepEqual(splitTemuExcelBatch(batches[1]), []);
});

test('a known upload-size failure partitions activities before reducing a wide product range', () => {
  const ids = makeIds(40);
  const { batches: [batch] } = buildTemuExcelBatchPlan({ productIds: ids, sites: allSites,
    activityTypes: ['官方大促', '限时秒杀'], topics: [topic(0), topic(1)] });
  const halves = splitTemuExcelBatch(batch, { preferActivities: true });
  assert.deepEqual(halves.map(child => child.productIds), [ids, ids]);
  assert.deepEqual(halves.map(child => child.sites), [batch.sites, batch.sites]);
  assert.deepEqual(halves.map(child => child.activityTypes), [['官方大促', '限时秒杀'], ['专题活动']]);
  assert.deepEqual(halves.map(child => child.topics), [[], [topic(0), topic(1)]]);
  assert.deepEqual(halves.map(child => child.estimatedScope), [40 * 19 * 2, 40 * 19 * 2]);
  const [single] = splitTemuExcelBatch(halves[0], { preferActivities: true });
  const smallerProducts = splitTemuExcelBatch(single, { preferActivities: true });
  assert.deepEqual(smallerProducts.map(child => child.productIds.length), [20, 20]);
  assert.deepEqual(smallerProducts.flatMap(child => child.productIds), ids);
});

test('verified one- and two-site whole product selection packs at most three activities and splits to precise queries', () => {
  const ids = makeIds(1299);
  const input = { productIds: ids, sites: ['荷兰站'], activityTypes, topics: [topic(0), topic(1), topic(2)], wholeSite: true };
  const direct = buildTemuExcelBatchPlan(input);
  assert.deepEqual(direct.batches.map(batch => batch.activityCount), [3, 3, 1]);
  assert.ok(direct.batches.every(batch => batch.wholeSite && batch.productIds.length === 1299));
  const retries = splitTemuExcelBatch(direct.batches[0]);
  assert.deepEqual(retries.map(batch => batch.productIds.length), [500, 500, 299]);
  assert.ok(retries.every(batch => !batch.wholeSite));
  assert.deepEqual(retries.flatMap(batch => batch.productIds), ids);
  const twoSites = buildTemuExcelBatchPlan({ ...input, sites: ['荷兰站', '意大利站'] });
  assert.deepEqual(twoSites.batches.map(batch => batch.activityCount), [3, 3, 1]);
  assert.ok(twoSites.batches.every(batch => batch.wholeSite && batch.productIds.length === 1299));
  for (const narrower of [{ ...input, maxBatchProducts: 200 }, { ...input, sites: ['欧盟地区'] },
    { ...input, sites: ['荷兰站', '意大利站', '法国站'] }, { ...input, productIds: [...ids, '2500'] }])
    assert.ok(buildTemuExcelBatchPlan(narrower).batches.every(batch => !batch.wholeSite && batch.productIds.length <= 500));
});

test('malformed product IDs and ambiguous topic evidence produce counts while leaving unrelated scopes usable', () => {
  const scope = { productIds: ['1', '2', '3 bad', 4, '0003'], sites: ['德国站'], activityTypes: ['专题活动'],
    topics: [topic(1), topic(1), { ...topic(1), minimumActivityStock: 20 }, { ...topic(2), dates: 'TBD' }, topic(3)] };
  const plan = buildTemuExcelBatchPlan(scope);
  assert.equal(plan.invalidProductCount, 3);
  assert.equal(plan.unverifiedTopicCount, 2);
  assert.equal(plan.topicCount, 1);
  assert.deepEqual(plan.batches[0].productIds, ['1', '2']);
  assert.deepEqual(plan.batches[0].topics, [topic(3)]);
  const empty = buildTemuExcelBatchPlan({ ...scope, topics: [] });
  assert.deepEqual(empty.batches, []);
  assert.throws(() => buildTemuExcelBatchPlan({ ...scope, sites: [] }), /verified products, sites/u);
});

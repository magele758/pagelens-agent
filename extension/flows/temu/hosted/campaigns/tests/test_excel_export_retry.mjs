import assert from 'node:assert/strict';
import test from 'node:test';
import { recoverTemuTemplateExport } from '../excel-export-retry.js';

const waiting = {ok:true, state:'waiting-download'};
const captured = {ok:true, state:'captured', name:'报名商品信息.xlsx'};
function trial(reads, options = {}) {
  const steps = [];
  const run = () => recoverTemuTemplateExport({
    read: async () => { steps.push('read'); return reads.shift(); },
    regenerate: async () => { steps.push('generate'); return {ok:true}; },
    waitForFile: async timeout => { steps.push(timeout); return captured; },
    uploadStarted: () => false, tabId: 123, delay: async ms => steps.push(ms),
    ...options,
  });
  return {run, steps};
}

test('one missing export can generate again and observe for at most 150 seconds', async () => {
  const {run, steps} = trial([waiting, waiting]);
  assert.equal(await run(), captured);
  assert.deepEqual(steps, ['read', 5_000, 'read', 'generate', 150_000]);
});
test('a late original file, oversized original, or end of native observation never starts an export', async () => {
  for (const file of [captured, {ok:true, state:'source-too-large'},
    {ok:true, state:'export-rejected', platformCode:'4000000'}]) {
    const seen = trial([waiting, file]);
    assert.equal(await seen.run(), file);
    assert.equal(seen.steps.includes('generate'), false);
  }
  for (const status of [{ok:false}, {ok:true, state:'waiting-template'}, {ok:true, state:'native-error'}]) {
    const seen = trial([status]);
    await assert.rejects(seen.run());
    assert.deepEqual(seen.steps, ['read']);
  }
});
test('staged uploads, cancellations and a changed drawer cannot schedule the second export', async () => {
  const staged = trial([], {uploadStarted: () => true});
  await assert.rejects(staged.run()); assert.deepEqual(staged.steps, []);
  const ctl = new AbortController();
  const cancelled = trial([waiting], {signal:ctl.signal, delay:async () => ctl.abort()});
  await assert.rejects(cancelled.run()); assert.deepEqual(cancelled.steps, ['read']);
  const changed = trial([waiting, waiting], {regenerate: async () => ({ok:false,reason:'选择已变化'})});
  await assert.rejects(changed.run(), /选择已变化/u); assert.ok(!changed.steps.includes(150_000));
});
test('after the only retry an uncertain second wait propagates without further clicks', async () => {
  const seen = trial([waiting, waiting], {waitForFile: async () => { throw Error('等待超时'); }});
  await assert.rejects(seen.run(), /等待超时/u);
  assert.equal(seen.steps.filter(s => s === 'generate').length, 1);
});

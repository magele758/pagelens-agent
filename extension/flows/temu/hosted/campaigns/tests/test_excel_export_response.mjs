import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { observeTemuCampaignExcel } from '../excel-download.js';

const page = 'https://agentseller.temu.com/activity/marketing-activity';
const endpoint = 'https://agentseller.temu.com/api/kiana/gamblers/marketing/enroll/batchimport/genTemplate';
const request = { expectedUrl: page, expectedAccount: 'Shop A', nonce: 'd24a1cdc-0c11-43cc-b143-dc0422f45bfd' };
const explicit = { success: false, result: null, errorCode: 4000000, errorMsg: '系统异常' };

function browser() {
  const { window } = new JSDOM('<header class="_Wrz4-O9w">Shop A</header><section role="dialog">' +
    '<h2>下载导入模板</h2><button type="button" id="generate">生成模板</button><button>开始导入</button></section>',
  { url: page, runScripts: 'outside-only' });
  const baseFetchCalls = [];
  const responses = [];
  window.URL.createObjectURL = () => 'blob:https://agentseller.temu.com/fixture';
  window.HTMLElement.prototype.getClientRects = () => [{}];
  window.Response = class {
    status = 200;
    url = endpoint;
    redirected = false;
    envelope = explicit;
    json() { return Promise.resolve(this.envelope); }
    text() { return Promise.resolve(JSON.stringify(this.envelope)); }
    clone() { assert.fail('observer must not clone the native response'); }
  };
  window.fetch = (input, options) => {
    baseFetchCalls.push([input, options]);
    return responses.shift();
  };
  window.XMLHttpRequest = class extends window.EventTarget {
    status = 200;
    responseType = '';
    response = explicit;
    loaded = 120;
    readCount = 0;
    open(_method, url) { this.responseURL = new window.URL(url, page).href; }
    getResponseHeader() { return 'application/json'; }
    get responseText() { this.readCount++; return JSON.stringify(this.response); }
    send() { this.dispatchEvent(new window.ProgressEvent('loadend', { loaded: this.loaded })); }
  };
  const run = window.eval('(' + observeTemuCampaignExcel + ')');
  const call = action => run({ ...request, action });
  const original = [window.fetch, window.Response.prototype.json, window.XMLHttpRequest.prototype.send];
  assert.equal(call('listen').ok, true);
  const xhr = (url, method, values) => {
    const native = new window.XMLHttpRequest();
    Object.assign(native, values);
    native.open(method, url);
    native.send();
    return native;
  };
  return { window, call, xhr, responses, baseFetchCalls, original,
    arm: () => window.document.getElementById('generate').click(),
    close: () => { call('close'); window.close(); } };
}

test('only the exact post-click Temu POST can produce a business export rejection', () => {
  const app = browser();
  try {
    app.xhr(endpoint, 'POST');
    assert.equal(app.call('read').state, 'waiting-template');
    app.arm();
    app.xhr(endpoint.replace('agentseller.temu.com', 'seller.temu.com'), 'POST');
    app.xhr(endpoint + 'Elsewhere', 'POST');
    app.xhr(endpoint, 'GET');
    assert.equal(app.call('read').state, 'waiting-download');
    app.xhr(endpoint, 'POST');
    const receipt = app.call('read');
    assert.equal(receipt.state, 'export-rejected');
    assert.equal(receipt.phase, 'template-export');
    assert.equal(receipt.platformCode, '4000000');
    assert.match(receipt.reason, /系统异常/u);
    assert.deepEqual([app.window.fetch, app.window.Response.prototype.json, app.window.XMLHttpRequest.prototype.send], app.original);
  } finally { app.close(); }
});

test('the observer examines neither a large native text success nor an unrelated HTTP failure', () => {
  const app = browser();
  try {
    app.arm();
    const large = app.xhr(endpoint, 'POST', { loaded: 20 * 1024 * 1024,
      response: { success: true, result: 'native result is returned unchanged' } });
    assert.equal(large.readCount, 0);
    const success = app.xhr(endpoint, 'POST', { responseType: 'json', response: { success: true, result: ['UK'] } });
    assert.equal(success.readCount, 0);
    app.xhr(endpoint + 'Other', 'POST', { status: 503 });
    assert.equal(app.call('read').state, 'waiting-download');
    const failure = app.xhr(endpoint, 'POST', { loaded: 0, status: 503 });
    assert.equal(failure.readCount, 0);
    assert.equal(app.call('read').platformCode, 'HTTP 503');
  } finally { app.close(); }
});

test('fetch observation reuses the native promise and consumed JSON without cloning or exposing unverified response text', async () => {
  const app = browser();
  try {
    app.arm();
    const response = new app.window.Response();
    response.envelope = { ...explicit, errorMsg: 'Unexpected SKU/private-name in the response' };
    const nativePromise = Promise.resolve(response);
    app.responses.push(nativePromise);
    const observed = app.window.fetch(endpoint, { method: 'POST' });
    assert.equal(observed, nativePromise);
    await observed;
    assert.equal(app.call('read').state, 'waiting-download');
    assert.equal(await response.json(), response.envelope);
    const receipt = app.call('read');
    assert.equal(receipt.state, 'export-rejected');
    assert.equal(receipt.platformCode, '4000000');
    assert.match(receipt.reason, /平台返回失败标记/u);
    assert.doesNotMatch(receipt.reason, /SKU|private-name/u);
    assert.equal(app.baseFetchCalls.length, 1);
  } finally { app.close(); }
});

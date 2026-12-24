import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { previewTemuEnrollmentImport } from '../excel-scene.js';

const expectedUrl = 'https://agentseller.temu.com/activity/marketing-activity';
const expectedAccount = 'Sample Shop A';
const fileName = '报名商品信息.xlsx';

function browser({ outcome, staged = true, obscured = false, resultRole = true, inertShop = false, loseFocusBeforePress = false } = {}) {
  const dom = new JSDOM(`<header class="_Wrz4-O9w">${expectedAccount}</header>
    <section role="dialog"><h2>下载导入模板</h2><h2>导入报名文件</h2>
    <div id="upload"><span>上传报名文件</span><a>${fileName}</a></div>
    <div><span>已选场次</span><span>3</span></div><button id="preview" type="button">开始导入</button></section>
    <div hidden id="result" ${resultRole ? 'role="dialog"' : 'class="portal-content"'}></div>`, { url: expectedUrl, runScripts: 'outside-only' });
  const { window } = dom;
  const { document } = window;
  const entry = document.getElementById('preview');
  const events = [];
  let releases = 0;
  let attached = false;
  let operationId;
  window.HTMLElement.prototype.getClientRects = function () { return this.closest('[hidden]') ? [] : [{}]; };
  entry.scrollIntoView = () => {};
  entry.getBoundingClientRect = () => ({ left: 70, top: 80, width: 20, height: 20 });
  document.elementFromPoint = () => obscured ? document.body : entry;
  if (staged) window[Symbol.for('pagelens.temu.campaign.staged-import.v1')] = {
    expectedUrl, expectedAccount, fileName, uploadArea: document.getElementById('upload'),
  };
  entry.onclick = () => assert.fail('the automation must use the already verified native click');
  let checks = 0, focusChanges = 0;
  const api = { tabs: { get: async () => ({ url: expectedUrl, active: !(loseFocusBeforePress && ++checks === 2) }),
    update: async (_id,patch) => { assert.equal(patch.active,true); focusChanges++; } }, scripting: {
    async executeScript({ func, args, target }) {
      assert.equal(target.tabId, 5);
      assert.deepEqual(target.frameIds || target.documentIds, args[0].operationId === operationId ? ['temu-current'] : [0]);
      operationId = args[0].operationId;
      return [{ frameId: 0, documentId: 'temu-current', result: window.eval(`(${func})`)(args[0]) }];
    },
  } };
  const cdp = {
    isAttached: () => attached,
    ensure: async () => { attached = true; },
    detach: async () => { attached = false; },
    send: async (tabId, command, params) => {
      assert.equal(tabId, 5);
      assert.equal(command, 'Input.dispatchMouseEvent');
      assert.deepEqual([params.x, params.y], [80, 90]);
      events.push(params);
      if (params.type === 'mouseReleased') {
        releases++;
        const result = document.getElementById('result');
        result.innerHTML = outcome;
        result.hidden = false;
        if (inertShop) document.querySelector('header').setAttribute('inert', '');
        const final = result.querySelector('button');
        if (final) final.onclick = () => assert.fail('must never confirm enrollment');
      }
    },
  };
  return {
    document, run: (expectedRows, signal, onValidated) => previewTemuEnrollmentImport({ onValidated, api, cdp, tabId: 5, expectedUrl, expectedAccount,
      fileName, sessionCount: 3, expectedRows, signal, exclusiveActivation:loseFocusBeforePress }),
    focusCount: () => focusChanges, releaseCount: () => releases, attached: () => attached, events, close: () => window.close(),
  };
}

test('one exact native pointer click reads the full platform receipt and releases the debugger', async () => {
  const page = browser({ outcome: '<h3>导入成功 224 条校验成功 0 条校验失败</h3><button>确认并报名活动</button>' });
  try {
    assert.deepEqual({ ...await page.run(224) }, { ok: true, accepted: 224, rejected: 0, submitted: false });
    assert.equal(page.releaseCount(), 1);
    assert.deepEqual(page.events.map(event => event.type), ['mouseMoved', 'mousePressed', 'mouseReleased']);
    assert.equal(page.attached(), false);
    assert.equal((await page.run(224)).status, 'blocked');
    assert.equal(page.releaseCount(), 1);
  } finally { page.close(); }
});

test('a zero-acceptance platform receipt is terminal without a confirmation button or a retry', async () => {
  const page = browser({ resultRole: false, outcome: '<h3>导入失败</h3><section>0 校验成功 224 校验失败</section><p>部分商品库存已发生变化</p>' });
  try {
    const receipt = await page.run(224);
    assert.deepEqual([receipt.status, receipt.accepted, receipt.rejected, receipt.submitted], ['rejected', 0, 224, false]);
    assert.equal(page.releaseCount(), 1);
  } finally { page.close(); }
});

test('a role-less native receipt is read through the exact visible final button with inert background', async () => {
  const page = browser({ resultRole: false, inertShop: true,
    outcome: '<header><span>导入成功</span><span>460</span><span>校验成功</span><span>0</span><span>校验失败</span></header><div><button>确认并报名活动</button></div>' });
  try {
    assert.deepEqual({ ...await page.run(460) }, { ok: true, accepted: 460, rejected: 0, submitted: false });
    assert.equal(page.releaseCount(), 1);
  } finally { page.close(); }
});

test('a filename displayed without same-run staging proof cannot be imported', async () => {
  const page = browser({ staged: false });
  try {
    assert.equal((await page.run(224)).status, 'blocked');
    assert.deepEqual(page.events, []);
  } finally { page.close(); }
});

test('platform upload and validation warnings are returned as rejection without another click', async () => {
  const page = browser({ outcome: '<div role="alert">文件格式不正确，请重新选择报名文件</div>' });
  try {
    const receipt = await page.run(224);
    assert.equal(receipt.status, 'rejected');
    assert.match(receipt.reason, /文件格式不正确/u);
    assert.equal(page.releaseCount(), 1);
  } finally { page.close(); }
});

for (const msg of ['HTTP 413 Payload Too Large','文件大小不能超过 12 MB']) {
  test('terminal native size error is recorded with no enrollment click: ' + msg, async () => {
    const page = browser({outcome:'<div role="alert">'+msg+'</div>'});
    try {
      const result = await page.run(224);
      assert.equal(result.status,'rejected');
      assert.equal(result.terminalFileError,msg);
      assert.equal(result.accepted,undefined);
      assert.equal(page.releaseCount(),1);
    } finally { page.close(); }
  });
}

test('losing focus after arming is repaired in the same document before one pointer press', async () => {
  const page=browser({loseFocusBeforePress:true,outcome:'<h3>导入成功 6818 条校验成功 0 条校验失败</h3><button>确认并报名活动</button>'});
  try {
    const receipt=await page.run(6818);
    assert.equal(receipt.accepted,6818);
    assert.equal(receipt.submitted,false);
    assert.equal(page.focusCount(),2);
    assert.equal(page.events.filter(e=>e.type==='mousePressed').length,1);
    assert.equal(page.releaseCount(),1);
  } finally { page.close(); }
});

test('only the validated document can submit once, with a distinct Temu success receipt', async () => {
  for (const change of ['none', 'account', 'counts', 'disabled', 'duplicate', 'failure']) {
    const page = browser({ outcome: '<h3>导入成功 2 条校验成功 0 条校验失败</h3><button>确认并报名活动</button>' });
    try {
      let confirm, clicks = 0;
      await page.run(2, undefined, (id, rows, run) => { assert.equal(id, 5); assert.equal(rows, 2); confirm = run; });
      const root = page.document.querySelector('#result');
      const button = root.querySelector('button');
      button.onclick = () => { clicks++; root.textContent = change === 'failure' ? '报名失败' : '报名成功'; };
      if (change === 'account') page.document.querySelector('header').textContent = 'Other Shop';
      if (change === 'counts') root.querySelector('h3').textContent = '导入成功 1 条校验成功 0 条校验失败';
      if (change === 'disabled') button.disabled = true;
      if (change === 'duplicate') root.append(button.cloneNode(true));
      assert.equal(await confirm(), change === 'none' ? 'confirmed' : change === 'failure' ? 'unknown' : 'blocked');
      assert.equal(await confirm(), 'blocked');
      assert.equal(clicks, ['none','failure'].includes(change) ? 1 : 0);
    } finally { page.close(); }
  }
});

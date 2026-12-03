import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { observeTemuCampaignExcel } from '../excel-download.js';
import { operateTemuCampaignExcel } from '../excel-template-page.js';
import { operateTemuImportPreview, operateTemuOfficialScene } from '../excel-scene.js';

const expectedUrl = 'https://agentseller.temu.com/activity/marketing-activity';
const expectedAccount = 'Sample Shop A';

function testPage(html) {
  const dom = new JSDOM('<header class="_Wrz4-O9w">Sample Shop A</header>' + html, { url: expectedUrl, runScripts: 'outside-only' });
  const { window } = dom;
  window.HTMLElement.prototype.getClientRects = function () { return this.closest('[hidden]') ? [] : [{}]; };
  const run = (func, options) => window.eval(`(${func.toString()})`)({ expectedUrl, expectedAccount, ...options });
  return { window, document: window.document, run };
}

test('validates the exact staged workbook and session count without triggering the final registration', () => {
  const { document, run } = testPage(`<a>报名商品信息 (2).xlsx</a><section role="dialog"><div class="DRW_content_fixture">
    <h2>下载导入模板</h2><h2>导入报名文件</h2><div><span>上传报名文件</span><div><a>报名商品信息.xlsx</a></div></div>
    <div><span>已选场次</span><span>3</span></div><button id="preview" type="button">开始导入</button></div></section>
    <section hidden id="result" role="dialog"><header>导入成功 4 校验成功 0 校验失败 预览</header>
    <footer><button id="submit">确认并报名活动</button></footer></section>`);
  const result = document.getElementById('result');
  let submitted = false;
  document.getElementById('preview').onclick = () => { result.hidden = false; };
  document.getElementById('submit').onclick = () => { submitted = true; };
  const request = { fileName: '报名商品信息.xlsx', sessionCount: 3, expectedRows: 4 };
  assert.equal(run(operateTemuImportPreview, { ...request, sessionCount: 2, action: 'open' }).ok, false);
  assert.equal(run(operateTemuImportPreview, { ...request, fileName: '报名商品信息 (2).xlsx', action: 'open' }).ok, false);
  assert.equal(run(operateTemuImportPreview, { ...request, action: 'open' }).ok, true);
  assert.equal(run(operateTemuImportPreview, { ...request, action: 'open' }).ok, false);
  const preview = run(operateTemuImportPreview, { ...request, action: 'read' });
  assert.equal(preview.ok, true);
  assert.equal(preview.accepted, 4);
  assert.equal(preview.submitted, false);
  assert.equal(submitted, false);
});

const template = (productField) => `<section role="dialog" id="template">
  <h2>下载导入模板</h2><label><input type="checkbox" checked>官方大促</label>
  <div><span>* 选择活动站点</span><div role="combobox"><span>英国站</span></div></div>
  <div><span>* 报名活动商品</span>${productField}</div>
  <button type="button" id="generate">生成模板</button><button id="submit">开始导入</button>
</section>`;

test('native site discovery reads only enabled selectable options in the verified template dropdown', () => {
  const html = template('<button>选择商品</button>').replace('role="combobox"', 'role="combobox" aria-controls="native-sites"') +
    '<div id="native-sites" role="listbox"><div role="option">德国站</div><div role="option">法国站</div>' +
    '<div role="option" aria-disabled="true">意大利站</div><div role="option">全选</div></div>' +
    '<div role="listbox"><div role="option">美国站</div></div>';
  const { document, run } = testPage(html);
  let selections = 0;
  for (const option of document.querySelectorAll('[role=option]')) option.onclick = () => selections++;
  const command = { action: 'read-sites', site: '欧盟地区' };
  assert.equal(run(operateTemuCampaignExcel, { ...command, expectedAccount: 'Other shop' }).ok, false);
  assert.deepEqual([...run(operateTemuCampaignExcel, command).options], ['德国站', '法国站']);
  assert.equal(selections, 0);
  assert.equal(run(operateTemuCampaignExcel, { action: 'choose-site', site: '美国站' }).ok, false);
  assert.equal(run(operateTemuCampaignExcel, { action: 'choose-site', site: '德国站' }).ok, true);
  assert.equal(selections, 1);
});

test('selects the exact site set in one dispatch and waits for each chip before reopening the portal', async () => {
  const html = template('<button>选择商品</button>')
    .replace('role="combobox"><span>英国站</span>', 'role="combobox" aria-controls="native-sites"><span>请选择</span>') +
    '<div hidden id="native-sites" role="listbox"><div role="option">德国站</div><div role="option">法国站</div>' +
    '<div role="option">意大利站</div></div><div role="listbox"><div role="option">美国站</div></div>';
  const { document, window, run } = testPage(html);
  const control = document.querySelector('[role=combobox]');
  const menu = document.querySelector('#native-sites');
  const clicks = [];
  let openCount = 0;
  control.onclick = () => {
    openCount++;
    window.setTimeout(() => { menu.hidden = false; }, 5);
  };
  for (const option of document.querySelectorAll('[role=option]')) option.onclick = () => {
    clicks.push(option.textContent);
    menu.hidden = true;
    window.setTimeout(() => {
      const chip = document.createElement('span');
      chip.textContent = option.textContent;
      control.append(chip);
    }, 5);
  };
  const scope = { action: 'choose-sites', sites: ['德国站', '法国站'] };
  assert.equal(run(operateTemuCampaignExcel, { ...scope, expectedTypes: ['限时秒杀'] }).ok, false);
  assert.equal(openCount, 0);
  const exact = await run(operateTemuCampaignExcel, { ...scope, expectedTypes: ['官方大促'] });
  assert.equal(exact.ok, true, exact.reason);
  assert.deepEqual([...exact.selectedSites], ['德国站', '法国站']);
  assert.deepEqual(clicks, ['德国站', '法国站']);
  assert.equal(openCount, 2);
  const staleScope = await run(operateTemuCampaignExcel, {
    ...scope, sites: ['德国站', '意大利站'], expectedTypes: ['官方大促'],
  });
  assert.equal(staleScope.code, 'site-selection-changed');
  assert.deepEqual(clicks, ['德国站', '法国站']);
});

test('the official workbook drawer checks shop, confirmed site and exact product count before clicking generation', () => {
  const { document, run } = testPage(template('<div><span>* 已选商品</span><span>44</span><button>修改</button></div>'));
  let generated = 0;
  let submitted = 0;
  document.querySelector('#generate').onclick = () => generated++;
  document.querySelector('#submit').onclick = () => submitted++;
  assert.equal(run(operateTemuCampaignExcel, { action: 'inspect' }).templateProductCount, 44);
  const request = { action: 'generate-template', site: '英国站', expectedTotal: 44 };
  assert.equal(run(operateTemuCampaignExcel, { ...request, expectedAccount: 'Other store' }).ok, false);
  assert.equal(run(operateTemuCampaignExcel, { ...request, site: '美国站' }).ok, false);
  assert.equal(run(operateTemuCampaignExcel, { ...request, expectedTotal: 43 }).ok, false);
  assert.equal(run(operateTemuCampaignExcel, request).ok, true);
  assert.equal(generated, 1);
  assert.equal(submitted, 0);
});

test('a visually hidden activity checkbox is selected through its unique visible native label', () => {
  const { document, run } = testPage(template('<button>选择商品</button>'));
  const checkbox = document.querySelector('input[type=checkbox]');
  checkbox.getClientRects = () => [];
  checkbox.checked = false;
  assert.equal(run(operateTemuCampaignExcel, { action: 'choose-type', type: '官方大促' }).ok, true);
  assert.equal(checkbox.checked, true);
  assert.deepEqual([...run(operateTemuCampaignExcel, { action: 'inspect' }).selectedTypes], ['官方大促']);
});

test('sibling text identifies a single native checkbox inside nested activity options', () => {
  const html = template('<button>选择商品</button>').replace('<label><input type="checkbox" checked>官方大促</label>',
    '<div><span>* 报名活动类型</span><div><div><div><input type="checkbox" id="official"></div></div><span>官方大促</span></div>' +
    '<div><div><div><input type="checkbox" id="flash"></div></div><span>限时秒杀</span></div></div>');
  const { document, run } = testPage(html);
  for (const item of document.querySelectorAll('input[type=checkbox]')) item.getClientRects = () => [];
  assert.equal(run(operateTemuCampaignExcel, { action: 'choose-type', type: '官方大促' }).ok, true);
  assert.equal(document.querySelector('#official').checked, true);
  assert.equal(document.querySelector('#flash').checked, false);
  assert.deepEqual([...run(operateTemuCampaignExcel, { action: 'inspect' }).selectedTypes], ['官方大促']);
});

test('Temu Beast checkbox wrapper reads data-checked independently of native input visibility', () => {
  const html = template('<button>选择商品</button>').replace('<label><input type="checkbox" checked>官方大促</label>',
    '<label id="official" data-testid="beast-core-checkbox" data-checked="false"><span>官方大促</span></label>');
  const { document, run } = testPage(html);
  const box = document.querySelector('#official');
  box.onclick = () => box.setAttribute('data-checked', 'true');
  assert.equal(run(operateTemuCampaignExcel, { action: 'choose-type', type: '官方大促' }).ok, true);
  assert.deepEqual([...run(operateTemuCampaignExcel, { action: 'inspect' }).selectedTypes], ['官方大促']);
  const unmatched = run(operateTemuCampaignExcel, { action: 'choose-type', type: '限时秒杀' });
  assert.equal(unmatched.ok, false);
  assert.equal(unmatched.diagnostic.widgetLabels, 1);
  assert.equal(unmatched.diagnostic.exactTexts, 0);
});

test('the product picker confirms only its verified page, site and accumulated selection count', () => {
  const html = template('<button>选择商品</button>') + `<section role="dialog" id="picker"><p>根据您选择报名的活动类型及主题，提供可报名的商品</p>
    <input placeholder="可通过SPU ID查询，多个ID以空格或逗号隔开"/><button>查询</button>
    <label><input type="checkbox" id="all">全选</label>
    <div><label><input type="checkbox" id="row1"></label><span>SPU ID: 123</span> <span>经营站点： 英国站</span></div>
    <div><label><input type="checkbox" id="row2"></label><span>SPU ID: 456</span> <span>经营站点： 英国站</span></div>
    <div data-testid="beast-core-pagination"><span aria-current="page">1</span><span>共有 2 条</span><span>每页 20 条</span></div>
    <span id="selectedCount">已选择(0)</span><button type="button" id="confirm">确认</button><button type="button">取消</button>
    </section>`;
  const { document, run } = testPage(html);
  let confirmed = 0;
  document.querySelector('#confirm').onclick = () => confirmed++;
  document.querySelector('#all').onclick = () => {
    document.querySelector('#row1').checked = true;
    document.querySelector('#row2').checked = true;
    document.querySelector('#selectedCount').textContent = '已选择(2)';
  };
  const options = { site: '英国站', expectedTotal: 2, expectedPage: 1 };
  assert.equal(run(operateTemuCampaignExcel, { ...options, action: 'inspect' }).page, 1);
  assert.equal(run(operateTemuCampaignExcel, { ...options, action: 'type-product-ids', spuIds: ['123', '456'] }).ok, true);
  assert.equal(run(operateTemuCampaignExcel, { ...options, action: 'query-product-ids', spuIds: ['123'] }).ok, false);
  assert.equal(run(operateTemuCampaignExcel, { ...options, action: 'query-product-ids', spuIds: ['123', '456'] }).ok, true);
  assert.equal(run(operateTemuCampaignExcel, { ...options, action: 'confirm-products' }).ok, false);
  const nativePage = { ...options, action: 'select-native-country-page', expectedSelectedBefore: 0 };
  assert.equal(run(operateTemuCampaignExcel, { ...nativePage, spuIds: ['123', '999'] }).ok, false);
  assert.equal(run(operateTemuCampaignExcel, { ...nativePage, site: '法国站', spuIds: ['123', '456'] }).ok, false);
  assert.equal(run(operateTemuCampaignExcel, { ...options, action: 'select-all', expectedPage: 2 }).ok, false);
  assert.equal(run(operateTemuCampaignExcel, { ...options, action: 'select-all' }).ok, true);
  assert.equal(run(operateTemuCampaignExcel, { ...options, action: 'confirm-products' }).ok, true);
  assert.equal(confirmed, 1);
});

test('a multisite picker parses full native country lists and only selects intersecting SPUs', () => {
  const html = template('<button>选择商品</button>').replace('<span>英国站</span>', '<span>德国站</span><span>意大利站</span>') +
    `<section role="dialog"><h2>选择您要报名活动的商品</h2>
    <input placeholder="可通过SPU ID查询，多个ID以空格或逗号隔开">
    <div><input id="germany" type="checkbox"><span>SPU ID: 123 经营站点： 捷克站、德国站、匈牙利站、意大利站、荷兰站</span></div>
    <div><input id="other" type="checkbox"><span>SPU ID: 456 经营站点： 保加利亚站</span></div>
    <div><input id="unknown" type="checkbox"><span>SPU ID: 789</span></div>
    <label><input id="all" type="checkbox">全选</label>
    <nav data-testid="beast-core-pagination"><span>共有 3 条</span><input id="size" value="20"><span aria-current="page">1</span></nav>
    <span id="selected">已选择(0)</span><button>确认</button></section>`;
  const { document, run } = testPage(html);
  const operate = (action, more = {}) => run(operateTemuCampaignExcel,
    { action, sites: ['德国站', '意大利站'], expectedTotal: 3, expectedPage: 1, ...more });
  const picker = operate('inspect');
  const get = id => document.getElementById(id);
  assert.deepEqual([...picker.selectedSites], ['德国站', '意大利站']);
  assert.deepEqual([...picker.products[0].sites], ['捷克站', '德国站', '匈牙利站', '意大利站', '荷兰站']);
  assert.deepEqual([...picker.products[2].sites], []);
  let pagerClicks = 0;
  get('size').onclick = () => pagerClicks++;
  assert.equal(operate('open-page-sizes', { sites: ['意大利站'] }).ok, false);
  assert.equal(operate('open-page-sizes').ok, true);
  assert.equal(pagerClicks, 1);
  assert.equal(operate('select-all').ok, false);
  assert.equal(operate('select-scoped', { spuIds: ['456'], expectedSelectedBefore: 0 }).ok, false);
  assert.equal(operate('select-scoped', { spuIds: ['789'], expectedSelectedBefore: 0 }).ok, false);
  get('germany').onclick = () => { get('selected').textContent = '已选择(1)'; };
  const desired = { spuIds: ['123'], expectedSelectedBefore: 0 };
  assert.equal(operate('select-scoped', desired).pending, true);
  assert.equal(operate('select-scoped', desired).pending, false);
  assert.equal(get('other').checked, false);
  assert.equal(get('unknown').checked, false);
  assert.equal(get('all').checked, false);
});

test('Temu native chooser finds its sibling modal, verified background selection and field-based pagination', () => {
  const html = template('<button>选择商品</button>').replace('id="template"', 'id="template" aria-hidden="true"') +
    `<div data-testid="beast-core-modal-container"><section class="MDL_inner_a"><h2>选择您要报名活动的商品</h2>
      <p>根据您选择报名的活动类型及主题，提供可报名的商品</p><input placeholder="可通过SPU ID查询，多个ID以空格或逗号隔开"><a>查询</a>
      <article><label data-testid="beast-core-checkbox" data-checked="true"></label><small>SPU ID: 123</small> <span>经营站点： 英国站</span></article>
      <label data-testid="beast-core-checkbox" data-checked="false">全选</label><ul class="pagination"><li>共有 135 条</li><li><input value="20"></li>
      <li><button data-testid="beast-core-pagination-prev" disabled>上一页</button></li><li>1</li><li>2</li></ul>
      <strong>已选择(0)</strong><button>确认</button></section></div>`;
  const { run } = testPage(html);
  const result = run(operateTemuCampaignExcel, { action: 'inspect' });
  assert.equal(result.stage, 'products');
  assert.equal(result.site, '英国站');
  assert.equal(result.selectedTypes[0], '官方大促');
  assert.equal(result.total, 135);
  assert.equal(result.page, 1);
  assert.equal(result.pageSize, 20);
  assert.equal(result.selectedCount, 0);
  assert.equal(result.products[0].id, '123');
});

test('a transient zero count does not mean the product picker is empty', () => {
  const html = template('<button>选择商品</button>') + `<section role="dialog">
    <h2>选择您要报名活动的商品</h2><input placeholder="可通过SPU ID查询，多个ID以空格或逗号隔开">
    <div id="items"></div><span>共有 55 条</span>
    <footer><nav data-testid="beast-core-pagination"><span>共有 0 条</span><input value="20"></nav></footer>
    <span>已选择(0)</span><button>确认</button></section>`;
  const { document, run } = testPage(html);
  const state = () => run(operateTemuCampaignExcel, { action: 'inspect' });
  assert.equal(state().total, 0);
  assert.equal(state().explicitEmpty, false);
  const items = document.querySelector('#items');
  items.innerHTML = '<p>暂无可报名的商品</p><div role="progressbar"></div>';
  assert.equal(state().explicitEmpty, false);
  items.querySelector('[role=progressbar]').remove();
  assert.equal(state().explicitEmpty, true);
});

test('duplicate product card presentations count once, and the picker footer verifies the click', () => {
  const html = template('<button>选择商品</button>') + `<section role="dialog">
    <h2>选择您要报名活动的商品</h2><input placeholder="可通过SPU ID查询，多个ID以空格或逗号隔开">
    <div><span>Printed Mug SPU ID: 123 经营站点：英国站</span></div>
    <div><span>Printed Mug SPU ID: 123 经营站点：英国站</span></div>
    <label id="all" data-testid="beast-core-checkbox" data-checked="false">全选</label>
    <nav data-testid="beast-core-pagination"><span>共有 1 条</span><input value="20"></nav>
    <span id="selectedCount">已选择(0)</span><button id="confirm">确认</button></section>`;
  const { document, run } = testPage(html);
  const get = id => document.getElementById(id);
  let selected = 0;
  let confirmed = 0;
  get('all').onclick = () => { selected++; get('selectedCount').textContent = '已选择(1)'; };
  get('confirm').onclick = () => confirmed++;
  const operate = action => run(operateTemuCampaignExcel, { action, site: '英国站', expectedTotal: 1, expectedPage: 1 });
  const result = operate('inspect');
  assert.equal(result.products.length, 1);
  assert.equal(result.diagnostic.renderedProductCards, 2);
  assert.equal(operate('select-all').ok, true);
  assert.equal(operate('inspect').selectedAll, false);
  assert.equal(operate('select-all').ok, true);
  assert.equal(selected, 1);
  assert.equal(operate('confirm-products').ok, true);
  assert.equal(confirmed, 1);
});

test('mixed pages click only uniquely scoped approved SPUs and allow a verified cumulative count', () => {
  const html = template('<button>选择商品</button>') + `<section role="dialog"><h2>选择您要报名活动的商品</h2>
    <input placeholder="可通过SPU ID查询，多个ID以空格或逗号隔开">
    <div id="catalog"><div><label><input id="first" type="checkbox"></label><span>SPU ID: 123 经营站点：英国站</span></div>
    <div><label><input id="other" type="checkbox"></label><span>SPU ID: 456 经营站点：英国站</span></div></div>
    <label><input id="all" type="checkbox">全选</label>
    <nav data-testid="beast-core-pagination"><span>共有 21 条</span><input value="20"><span aria-current="page">1</span>
    <button id="next" data-testid="beast-core-pagination-next">下一页</button></nav>
    <span id="selected">已选择(0)</span><button id="confirm">确认</button></section>`;
  const { document, run } = testPage(html);
  const get = id => document.getElementById(id);
  let clicks = 0;
  get('first').onclick = () => { clicks++; };
  get('other').onclick = () => assert.fail('An unapproved card must never be selected');
  get('all').onclick = () => assert.fail('Mixed pages must not use select-all');
  get('next').onclick = () => {
    document.querySelector('[aria-current=page]').textContent = '2';
    get('catalog').innerHTML = '<div><input id="last" type="checkbox"><span>SPU ID: 789 经营站点：英国站</span></div>';
  };
  let confirmed = 0;
  get('confirm').onclick = () => confirmed++;
  const action = (command, options = {}) => run(operateTemuCampaignExcel,
    { action: command, site: '英国站', expectedTotal: 21, expectedPage: 1, ...options });
  const first = { spuIds: ['123'], expectedSelectedBefore: 0 };
  assert.equal(action('select-scoped', { ...first, spuIds: ['777'] }).ok, false);
  assert.equal(action('select-scoped', first).pending, true);
  assert.equal(action('select-scoped', first).pending, true);
  assert.equal(clicks, 1);
  assert.equal(get('other').checked, false);
  get('selected').textContent = '已选择(1)';
  assert.equal(action('select-scoped', first).pending, false);
  assert.equal(action('next-page', { expectedSelectedCount: 2 }).ok, false);
  assert.equal(action('next-page', { expectedSelectedCount: 1 }).ok, true);
  assert.equal(action('select-scoped', { expectedPage: 2, spuIds: [], expectedSelectedBefore: 1 }).pending, false);
  assert.equal(get('last').checked, false);
  assert.equal(action('confirm-products', { expectedPage: 2 }).ok, false);
  assert.equal(action('confirm-products', { expectedPage: 2, expectedSelectedCount: 1 }).ok, true);
  assert.equal(confirmed, 1);
});

test('the native wrapped next control is preferred to numbered links and never advances after the final page', () => {
  const html = template('<button>选择商品</button>') + `<button class="PGT_next" id="unrelated">Outside</button>
    <section role="dialog"><h2>选择您要报名活动的商品</h2>
    <input placeholder="可通过SPU ID查询，多个ID以空格或逗号隔开">
    <div><span>SPU ID: 123 经营站点：英国站</span></div>
    <nav data-testid="beast-core-pagination"><span>共有 21 条</span><input value="20"><span aria-current="page">1</span>
      <button id="number" class="PGT_pagerItem_expected">2</button>
      <div style="display:block"><button id="next" class="PGT_next"><svg aria-hidden="true"></svg></button></div>
    </nav><span id="selected">已选择(1)</span><button>确认</button></section>`;
  const { document, run } = testPage(html);
  const get = id => document.getElementById(id);
  let advances = 0;
  get('unrelated').onclick = () => assert.fail('Only the verified pager can advance');
  get('number').onclick = () => assert.fail('The wrapped native arrow takes precedence');
  get('next').onclick = () => { advances++; document.querySelector('[aria-current=page]').textContent = '2'; };
  const advance = expectedPage => run(operateTemuCampaignExcel, { action: 'next-page', site: '英国站', expectedTotal: 21,
    expectedPage, expectedSelectedCount: 1 });
  assert.equal(advance(2).ok, false);
  assert.equal(advance(1).ok, true);
  assert.equal(run(operateTemuCampaignExcel, { action: 'inspect' }).page, 2);
  assert.equal(advance(2).ok, false);
  assert.equal(advances, 1);
});

test('a mixed page with no verified individual control never checks an unapproved tile', () => {
  const html = template('<button>选择商品</button>') + `<section role="dialog"><h2>选择您要报名活动的商品</h2>
    <input placeholder="可通过SPU ID查询，多个ID以空格或逗号隔开">
    <div><span>SPU ID: 123 经营站点：英国站</span></div><div><span>SPU ID: 456 经营站点：英国站</span></div>
    <label><input id="all" type="checkbox">全选</label>
    <nav data-testid="beast-core-pagination"><span>共有 2 条</span><input value="20"><span aria-current="page">1</span></nav>
    <span>已选择(0)</span><button>确认</button></section>`;
  const { document, run } = testPage(html);
  const get = id => document.getElementById(id);
  const action = (spuIds) => run(operateTemuCampaignExcel, { action: 'select-scoped', site: '英国站', expectedTotal: 2,
    expectedPage: 1, expectedSelectedBefore: 0, spuIds });
  assert.equal(action(['123']).code, 'product-control-unavailable');
  assert.equal(get('all').checked, false);
  assert.equal(action(['123', '456']).pending, true);
  assert.equal(get('all').checked, true);
});

test('native image tiles require an exact match in the selected-products rail', () => {
  const html = template('<button>选择商品</button>') + `<section role="dialog"><h2>选择您要报名活动的商品</h2>
    <input placeholder="可通过SPU ID查询，多个ID以空格或逗号隔开">
    <div id="candidate"><img src="fixture.png"><div>Ceramic mug SPU ID: 123 经营站点：英国站</div></div>
    <div id="unapproved"><img src="fixture.png"><div>Another product SPU ID: 456 经营站点：英国站</div></div>
    <nav data-testid="beast-core-pagination"><span>共有 2 条</span><input value="20"><span aria-current="page">1</span></nav>
    <aside><span id="selected">已选择(0)</span><div id="picked"></div></aside><button id="confirm">确认</button></section>`;
  const { document, run } = testPage(html);
  const get = id => document.getElementById(id);
  let clicked = 0;
  get('candidate').onclick = () => { clicked++; get('selected').textContent = '已选择(1)'; };
  get('unapproved').onclick = () => assert.fail('Unapproved tile clicked');
  const action = () => run(operateTemuCampaignExcel, { action: 'select-scoped', site: '英国站', expectedTotal: 2,
    expectedPage: 1, expectedSelectedBefore: 0, spuIds: ['123'] });
  assert.equal(action().pending, true);
  assert.equal(action().pending, true);
  get('picked').innerHTML = '<div><div>SPU ID: 456</div> <div>经营站点：英国站</div></div>';
  assert.equal(action().pending, true);
  get('picked').innerHTML = '<div><div>SPU ID: 123</div> <div>经营站点：英国站</div></div>';
  assert.equal(action().pending, false);
  assert.equal(clicked, 1);
});

test('station portal is closed on the product section label without opening any other control', () => {
  const html = template('<button>选择商品</button>') + '<div role="listbox"><div role="option">英国站</div><div role="option">美国站</div></div>';
  const { document, run } = testPage(html);
  const label = [...document.querySelectorAll('span')].find(node => node.textContent.includes('报名活动商品'));
  let closed = 0;
  label.addEventListener('mousedown', () => { document.querySelector('[role=listbox]').remove(); closed++; });
  assert.equal(run(operateTemuCampaignExcel, { action: 'inspect', site: '英国站' }).siteMenuOpen, true);
  assert.equal(run(operateTemuCampaignExcel, { action: 'close-sites', site: '英国站' }).ok, true);
  assert.equal(closed, 1);
  assert.equal(run(operateTemuCampaignExcel, { action: 'inspect', site: '英国站' }).siteMenuOpen, false);
});

test('the download observer only captures the already generated in-page file and restores native methods', async () => {
  const { window, document, run } = testPage(template('<span>商品</span>'));
  window.Blob = globalThis.Blob;
  const original = () => 'blob:https://agentseller.temu.com/fake';
  window.URL.createObjectURL = original;
  const nonce = '11111111-1111-1111-1111-111111111111';
  const args = { action: 'listen', nonce };
  assert.equal(run(observeTemuCampaignExcel, args).ok, true);
  const blob = new Blob([new Uint8Array([80, 75, 3, 4, ...Array(45).fill(0)])]);
  window.URL.createObjectURL(blob);
  assert.equal(run(observeTemuCampaignExcel, { ...args, action: 'read' }).state, 'waiting-template');
  document.querySelector('#generate').onclick = () => window.URL.createObjectURL(blob);
  document.querySelector('#generate').click();
  await new Promise(resolve => setTimeout(resolve, 5));
  const captured = run(observeTemuCampaignExcel, { ...args, action: 'read' });
  assert.equal(captured.state, 'captured');
  assert.equal(captured.name, '报名商品信息.xlsx');
  assert.equal(window.URL.createObjectURL, original);
  run(observeTemuCampaignExcel, { ...args, action: 'close' });
  assert.equal(run(observeTemuCampaignExcel, { ...args, action: 'read' }).ok, false);
});

test('the native download observer reads a full-store source larger than one MiB', async () => {
  const { window, document, run } = testPage(template('<span>商品</span>'));
  window.Blob = globalThis.Blob;
  window.URL.createObjectURL = () => 'blob:https://agentseller.temu.com/fake';
  const args = { action: 'listen', nonce: '22222222-2222-2222-2222-222222222222' };
  const bytes = new Uint8Array(1_367_360);
  bytes.set([80, 75, 3, 4]);
  bytes[bytes.length - 1] = 17;
  assert.equal(run(observeTemuCampaignExcel, args).ok, true);
  document.querySelector('#generate').onclick = () => window.URL.createObjectURL(new Blob([bytes]));
  document.querySelector('#generate').click();
  let receipt;
  for (let attempt = 0; attempt < 100; attempt++) {
    receipt = run(observeTemuCampaignExcel, { ...args, action: 'read' });
    if (receipt.state === 'captured') break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(receipt.state, 'captured');
  assert.deepEqual(Buffer.from(receipt.bytes, 'base64'), Buffer.from(bytes));
  run(observeTemuCampaignExcel, { ...args, action: 'close' });
  window.close();
});

test('the native download observer reports a verified XLSX over the source cap without reading the full file', async () => {
  const { window, document, run } = testPage(template('<span>商品</span>'));
  window.Blob = globalThis.Blob;
  const original = () => 'blob:https://agentseller.temu.com/fake';
  window.URL.createObjectURL = original;
  const args = { action: 'listen', nonce: '33333333-3333-3333-3333-333333333333' };
  const maximumBytes = 4 * 1024 * 1024;
  const bytes = new Uint8Array(maximumBytes + 1);
  bytes.set([80, 75, 3, 4]);
  const file = new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  let fullRead = false;
  file.arrayBuffer = async () => { fullRead = true; throw Error('Must not load oversized workbook'); };
  try {
    assert.equal(run(observeTemuCampaignExcel, args).ok, true);
    document.querySelector('#generate').onclick = () => window.URL.createObjectURL(file);
    document.querySelector('#generate').click();
    await new Promise(resolve => setTimeout(resolve, 5));
    const outcome = run(observeTemuCampaignExcel, { ...args, action: 'read' });
    assert.equal(outcome.state, 'source-too-large');
    assert.equal(outcome.size, maximumBytes + 1);
    assert.equal(outcome.maximumBytes, maximumBytes);
    assert.equal(fullRead, false);
    assert.equal(window.URL.createObjectURL, original);
    run(observeTemuCampaignExcel, { ...args, action: 'close' });
  } finally {
    window.close();
  }
});

test('official campaign session selects exactly the active matching site and leaves import untouched', () => {
  const { document, run } = testPage(`<section role="dialog" id="import"><h2>下载导入模板</h2><h2>导入报名文件</h2>
    <a>报名商品信息.xlsx</a><button id="open">选择场次</button><div id="summary"></div><button id="submit">开始导入</button></section>
    <section role="dialog" id="scene" hidden><h2>选择需要报名的活动场次</h2><button>快速选择</button>
    <table><tbody>
      <tr><td><label data-testid="beast-core-checkbox" data-checked="false" id="active"></label></td><td>官方大促</td><td>英国站-2026-11-18~2026-12-12（25 天）</td><td>进行中</td></tr>
      <tr><td><input type="checkbox" id="future"></td><td>官方大促</td><td>英国站-2026-12-13~2027-01-06（25 天）</td><td>未开始</td></tr>
      <tr><td><input type="checkbox" id="other"></td><td>官方大促</td><td>美国站-2026-11-18~2026-12-12（25 天）</td><td>进行中</td></tr>
    </tbody></table><span id="count">已选择(0)</span><button id="confirm">确认</button><button>取消</button></section>`);
  let imported = false;
  const get = id => document.getElementById(id);
  get('submit').onclick = () => { imported = true; };
  get('open').onclick = () => {
    get('scene').hidden = false;
    get('import').setAttribute('aria-hidden', 'true');
  };
  get('active').onclick = () => {
    get('active').setAttribute('data-checked', 'true');
    get('count').textContent = '已选择(1)';
  };
  get('confirm').onclick = () => {
    get('scene').hidden = true;
    get('import').removeAttribute('aria-hidden');
    get('summary').innerHTML = '<span>* 已选场次</span><span>1</span>';
  };
  const invoke = options => run(operateTemuOfficialScene, { siteName: '英国站', ...options });
  assert.equal(invoke({ action: 'open' }).ok, true);
  const selection = invoke({ action: 'select' });
  assert.equal(selection.scene, '英国站-2026-11-18~2026-12-12');
  assert.equal(get('future').checked, false);
  assert.equal(get('other').checked, false);
  assert.equal(invoke({ action: 'confirm', expectedScene: '英国站-2026-12-13~2027-01-06' }).ok, false);
  assert.equal(invoke({ action: 'confirm', expectedScene: selection.scene }).ok, true);
  assert.equal(invoke({ action: 'readback', expectedScene: selection.scene }).selectedCount, 1);
  assert.equal(imported, false);
});

test('a multi-site workbook verifies exact country pairs and only uses the nearest upcoming scene if needed', () => {
  const dated = (id, type, site, status = '进行中', days = '2026-11-18~2026-12-12') =>
    `<tr><td><input type="checkbox" id="${id}"></td><td>${type}</td><td>${site}-${days}（25 天）</td><td>${status}</td></tr>`;
  const { document, run } = testPage(`<section role="dialog" id="import"><h2>下载导入模板</h2><h2>导入报名文件</h2>
    <a>报名商品信息.xlsx</a><button id="open">选择场次</button><div id="summary"></div><button id="submit">开始导入</button></section>
    <section role="dialog" id="scene" hidden><h2>选择需要报名的活动场次</h2><button>快速选择</button>
    <table><tbody>${[
      dated('france', '官方大促', '法国站'), dated('germany', '官方大促', '德国站'),
      dated('italyLater', '限时秒杀', '意大利站', '未开始', '2026-12-11~2026-12-17'),
      dated('italy', '限时秒杀', '意大利站', '未开始', '2026-12-03~2026-12-09'),
      dated('spain', '清仓甩卖', '西班牙站'),
      dated('crossFrance', '限时秒杀', '法国站'), dated('crossGermany', '清仓甩卖', '德国站'),
      dated('future', '官方大促', '法国站', '未开始'),
    ].join('')}</tbody></table><span id="count">已选择(0)</span><button id="confirm">确认</button><button>取消</button></section>`);
  const get = id => document.getElementById(id);
  let imported = 0, confirmed = 0;
  get('submit').onclick = () => imported++;
  get('open').onclick = () => {
    get('scene').hidden = false;
    get('import').setAttribute('aria-hidden', 'true');
  };
  const updateCount = () => { get('count').textContent = `已选择(${document.querySelectorAll('#scene input:checked').length})`; };
  for (const input of document.querySelectorAll('#scene input')) input.onchange = updateCount;
  get('confirm').onclick = () => {
    confirmed++;
    get('scene').hidden = true;
    get('import').removeAttribute('aria-hidden');
    get('summary').innerHTML = '<span>* 已选场次</span><span>4</span>';
  };

  const activitySites = [{ type: '官方大促', siteName: '法国' }, { type: '官方大促', siteName: '德国站' },
    { type: '限时秒杀', siteName: '意大利站' }, { type: '清仓甩卖', siteName: '西班牙站' }];
  const invoke = options => run(operateTemuOfficialScene, { activitySites, activeOn: '2026-12-02', ...options });
  assert.equal(invoke({ action: 'open', activitySites: [...activitySites, { type: '官方大促', siteName: '法国站' }] }).ok, false);
  assert.equal(invoke({ action: 'open' }).ok, true);
  get('crossFrance').click();
  assert.equal(invoke({ action: 'select' }).ok, false);
  assert.equal(get('france').checked, false);
  get('crossFrance').click();
  assert.equal(invoke({ action: 'select', activitySites: [...activitySites, { type: '官方大促', siteName: '英国站' }] }).ok, false);
  assert.equal(get('france').checked, false);
  let selection;
  for (let i = 0; i <= activitySites.length; i++) selection = invoke({ action: 'select' });
  assert.equal(selection.ok, true);
  assert.equal(selection.scenes.length, 4);
  assert.deepEqual([...document.querySelectorAll('#scene input:checked')].map(element => element.id),
    ['france', 'germany', 'italy', 'spain']);
  assert.equal(invoke({ action: 'confirm', expectedScenes: [...selection.scenes].reverse() }).ok, false);
  assert.equal(confirmed, 0);
  assert.equal(invoke({ action: 'confirm', expectedScenes: selection.scenes }).ok, true);
  assert.equal(confirmed, 1);
  assert.equal(invoke({ action: 'readback', expectedScenes: selection.scenes }).selectedCount, 4);
  assert.equal(imported, 0);
});

test('startup inspection is read-only while the tenant and exact Excel entry load', () => {
  const { document, run } = testPage('<div>批量Excel报名 在Excel模板中填入活动及商品信息批量报名 <button type="button">批量报名活动</button></div>');
  const shop = document.querySelector('header');
  const button = document.querySelector('button');
  let clicks = 0;
  button.onclick = () => { clicks++; };
  shop.textContent = '';
  assert.equal(run(operateTemuCampaignExcel, { action: 'inspect-entry' }).code, 'seller-loading');
  shop.textContent = '不同的店铺';
  assert.equal(run(operateTemuCampaignExcel, { action: 'inspect-entry' }).code, 'shop-changed');
  shop.textContent = expectedAccount;
  button.disabled = true;
  assert.equal(run(operateTemuCampaignExcel, { action: 'inspect-entry' }).ready, undefined);
  button.disabled = false;
  assert.equal(run(operateTemuCampaignExcel, { action: 'inspect-entry' }).ready, true);
  assert.equal(clicks, 0);
  assert.equal(run(operateTemuCampaignExcel, { action: 'open' }).ok, true);
  assert.equal(clicks, 1);
});

test('only the original native drawer and unchanged verified scope can request one additional export', () => {
  for (const change of ['none', 'clicked', 'items', 'topic', 'drawer', 'receipt', 'upload', 'country', 'account']) {
    const {document, window, run} = testPage(template('<div><span>* 已选商品</span><span>2</span><button>修改</button></div>'));
    try {
      let generated = 0;
      let imported = 0;
      document.querySelector('#generate').onclick = () => generated++;
      document.querySelector('#submit').onclick = () => imported++;
      const args = {site:'英国站', expectedTotal:2, expectedTypes:['官方大促'],
        exportScope:{nonce:'12345678-1234-1234-1234-123456789abc',productIds:['22','33'],topics:[]}};
      assert.equal(run(operateTemuCampaignExcel, {...args, action:'generate-template'}).ok, true, change);
      if (change === 'clicked') document.querySelector('#template div button').click();
      if (change === 'items') args.exportScope.productIds[0] = '44';
      if (change === 'topic') args.exportScope.topics.push({topicName:'另一专题',dates:'2026-12-01～2026-12-03'});
      if (change === 'drawer') document.querySelector('#template').replaceWith(document.querySelector('#template').cloneNode(true));
      if (change === 'receipt') document.body.insertAdjacentHTML('beforeend','<div role="dialog"><button>确认并报名活动</button></div>');
      if (change === 'upload') {
        const file = document.createElement('input'); file.type = 'file'; document.querySelector('#template').append(file);
        Object.defineProperty(file, 'files', {value:[new window.File(['a'],'原生文件.xlsx')]});
      }
      if (change === 'country') document.querySelector('[role=combobox] span').textContent = '法国站';
      if (change === 'account') document.querySelector('header').textContent = '另一个店铺';
      const second = () => run(operateTemuCampaignExcel, {...args, action:'regenerate-template'}).ok;
      assert.equal(second(), change === 'none', change);
      assert.equal(second(), false, change);
      assert.equal(generated, change === 'none' ? 2 : 1, change);
      assert.equal(imported, 0, change);
    } finally { window.close(); }
  }
});

test('a thematic retry preserves identities and dates, even when the displayed number of topics stays equal', () => {
  const html = template('<div><span>* 已选商品</span><span>2</span><button>修改</button></div>')
    .replace('官方大促</label>','官方大促</label><label><input type="checkbox" checked>专题活动</label>');
  const {document, window, run} = testPage(html);
  try {
    const key = window.Symbol.for('pagelens.temu.excelTopics.v1');
    const topic = {topicName:'冬季专题',dates:'2026-12-02 ～ 2026-12-31',registrationOpen:true};
    const confirmed = [{name:'冬季专题',period:[['2026-12-02',null],['2026-12-31',null]],registrationOpen:true}];
    window[key] = {confirmed:true,scopeKey:JSON.stringify([expectedUrl,expectedAccount,confirmed])};
    const args = {site:'英国站',expectedTotal:2,expectedTypes:['官方大促','专题活动'],
      exportScope:{nonce:'12345678-1234-1234-1234-123456789abc',productIds:['12','15'],topics:[topic]}};
    let generated = 0;
    document.querySelector('#generate').onclick = () => generated++;
    assert.equal(run(operateTemuCampaignExcel, {...args,action:'generate-template'}).ok, true);
    args.exportScope.topics = [{...topic,dates:'2026-12-03 ～ 2026-12-31'}];
    assert.equal(run(operateTemuCampaignExcel, {...args,action:'regenerate-template'}).ok, false);
    args.exportScope.topics = [topic];
    assert.equal(run(operateTemuCampaignExcel, {...args,action:'regenerate-template'}).ok, true);
    assert.equal(generated, 2);
  } finally {window.close();}
});

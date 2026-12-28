import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { declarationPage } from '../declaration-page.js';
import { planTemuDeclaration, prepareTemuDeclarations, quoteLookupRows } from '../declaration.js';

const href='https://agentseller.temu.com/newon/product-select';
function fixture({ preset = '申请调整更新申报价格', acknowledgement, onSubmit } = {}) {
  const header=(cols)=>'<div class="TB_header_5"><table><thead><tr>'+cols.map(s=>'<th>'+s+'</th>').join('')+'</tr></thead></table></div>';
  const table=(columns,rows)=>'<div class="TB_innerMiddle_5">'+header(columns)+'<div><table><tbody>'+rows+'</tbody></table></div></div>';
  const tableHeaders=['','SKC信息(1)','SKU属性集','站点','可调价提效','改价次数','原申报价格(CNY)','调整后申报价格(CNY)','操作','新申报价格(CNY)','其他','原因','操作'];
  const mainHeaders=['','商品信息','重要事项待办','商品属性','SKC属性','SKU属性集','加站详情'];
  const siteRow=(country,status,amount)=>`<div><span class="site-supplier-price_site__demo">${country}</span><span class="site-supplier-price_price__demo">${amount}元</span><span class="site-supplier-price_status__demo">${status}</span></div>`;
  const price=(sku)=>`<td><div class="site-supplier-price_container__demo" data-limit-list-exposure-key="${sku}_561"><div><span class="site-supplier-price_priceTitle__demo">申报价格(CNY)</span><span class="site-supplier-price_status__demo">状态</span></div>${siteRow('美国站','待卖家确认','10.00')}${siteRow('英国站','已生效','12.00')}</div></td>`;
  const main=table(mainHeaders,`<tr><td rowspan="2"></td><td rowspan="2">测试款\nSPU：561</td><td rowspan="2">违规待整改</td><td rowspan="2">-</td><td rowspan="2">123\n颜色：蓝</td><td>211\nS\n货号：SKU-1</td>${price(211)}</tr><tr><td>212\nM\n货号：SKU-2</td>${price(212)}</tr>`);
  const row=`<tr><td rowspan="2"><label data-testid="beast-core-checkbox" data-checked="true"></label></td><td rowspan="2">测试款\nSKC：123\nSKC货号：TEST</td><td>蓝色 S</td><td rowspan="2">美国站</td><td rowspan="2">-</td><td rowspan="2">1</td><td rowspan="2">¥10.00</td><td>¥9.05</td><td rowspan="2"><div data-testid="beast-core-select-header"><input readonly value="${preset}"></div></td><td rowspan="2"><span>¥</span><input name="amount" ${preset === '重新调整报价' ? '' : 'disabled'} value="9.05"></td><td rowspan="2">-</td><td rowspan="2">未填写</td><td rowspan="2">移除</td></tr><tr><td>蓝色 M</td><td>¥9.05</td></tr>`;
  const form=table(tableHeaders,row);
  const filters=['待卖家确认','已生效','已作废','价格申报中'].map(n=>'<label data-testid="beast-core-checkbox" data-checked="'+(n==='待卖家确认')+'">'+n+'</label>').join('');
  const tabs=['line','card'].map(shape=>'<div class="TAB_'+shape+'Label_5 TAB_active_5" data-testid="beast-core-tab-itemLabel"><div>价格申报中<span>3</span></div></div>').join('');
  const dom=new JSDOM('<header class="account-info_mallInfo__test">This shop</header>'+tabs+filters+main+'<div data-testid="beast-core-drawer"><div data-testid="bgb-pc-show-drawer-title">批量查看并确认申报价格</div>'+form+'<button>全部提交(1项)</button></div>',{url:href,runScripts:'outside-only'});
  const {window}=dom, {document}=window;
  window.HTMLElement.prototype.getClientRects=function(){return this.closest('[hidden]')?[]:[{}];};
  const sel=document.querySelector('[data-testid="beast-core-select-header"]'), amount=document.querySelector('[name="amount"]');
  let submits=0, opens=0, amountChanges=0;
  amount.addEventListener('input', () => amountChanges++);
  document.querySelector('button').onclick=()=>{
    submits++;
    onSubmit?.(document);
    if (acknowledgement) {
      const alert=document.createElement('div');alert.setAttribute('role','status');alert.textContent=acknowledgement;document.body.append(alert);
    }
  };
  sel.onclick=()=>{
    opens++;
    const options=['重新调整报价','放弃调整报价'].map(label=>{
      const option=document.createElement('li');option.setAttribute('role','option');option.textContent=label;document.body.append(option);
      option.onclick=()=>{sel.querySelector('input').value=label;amount.disabled=label!=='重新调整报价';options.forEach(opt=>opt.remove());};
      return option;
    });
  };
  const run = req => window.eval('('+declarationPage.toString()+')('+JSON.stringify(req)+')');
  return {dom,run,amount,selected:()=>sel.querySelector('input').value,submits:()=>submits,opens:()=>opens,amountChanges:()=>amountChanges};
}

const browser = (f, run = f.run) => {
 const tab = {id:1,url:href,windowId:2,status:'complete',active:true};
 return {tabs:{query:async()=>[tab],update:async()=>tab,get:async()=>tab},windows:{update:async()=>{}},
  scripting:{executeScript:async({args})=>[{documentId:'doc',result:await run(args[0])}]}};
};

test('reads merged real-layout SKC / SKU rows, changes the local choice and verifies CNY without submitting', async t=>{
 const f=fixture();t.after(()=>f.dom.window.close());
 assert.equal((await f.run({kind:'open'})).ok,true);
 const {rows}=await f.run({kind:'read'});assert.equal(rows.length,1);const row=rows[0];
 assert.equal(row.previous,10);assert.equal(row.adjusted,9.05);assert.equal(row.productId,'561');
 assert.deepEqual(Array.from(row.skuIds),['211','212']);assert.deepEqual(Array.from(row.skuCodes),['SKU-1','SKU-2']);
 const plan=planTemuDeclaration(row,{country:'US',style:'蓝色试样',floor:9,currency:'CNY'},1);
 assert.equal(plan.amount,9);
 const reordered=Object.fromEntries(Object.entries(row).sort());
 assert.equal((await f.run({kind:'fill',row:reordered,amount:plan.amount,floor:plan.floor})).amount,9);
 assert.equal(f.amount.value,'9');assert.equal(f.submits(),0);
 assert.equal((await f.run({kind:'fill',row:{...reordered,previous:11},amount:8,floor:7})).ok,false);
});

test('declines missing, other-country and under-floor quotes; handles prices at cent precision',()=>{
 const row={country:'美国站',currency:'CNY',previous:10.01,adjusted:9.05};
 for(const q of [null,{style:'A',country:'德国',floor:1},{style:'A',country:'美国',floor:0},{style:'A',country:'美国',floor:9,currency:'USD'}])assert.equal(planTemuDeclaration(row,q,1).status,'skipped');
 assert.equal(planTemuDeclaration(row,{style:'A',country:'美国',floor:9.01},1).amount,9.01);
 assert.equal(planTemuDeclaration(row,{style:'A',country:'美国',floor:9.02},1).status,'abandon');
});

test('leaves an unknown row untouched and a non-CNY price column paused', async t=>{
 const f=fixture();t.after(()=>f.dom.window.close());const doc=f.dom.window.document;
 for(const th of doc.querySelectorAll('th'))if(th.textContent.includes('新申报价格'))th.textContent='新申报价格(USD)';
 const r=await f.run({kind:'read'});assert.equal(r.ok,false);assert.match(r.reason,/币种|人民币/);assert.equal(f.amount.disabled,true);assert.equal(f.submits(),0);
});

test('normal extension entry point reports only reread locally filled rows',async t=>{
 const f=fixture();t.after(()=>f.dom.window.close());
 const api=browser(f);
 const result=await prepareTemuDeclarations({api,getQuote:row=>row.skcId==='123'?{style:'测试款',country:'US',floor:8}:null});
 assert.equal(result.total,1);assert.equal(result.filled,1);assert.equal(result.submitted,false);assert.equal(f.submits(),0);
});

test('checks a preset readjustment and reports an already filled correct value without writing again',async t=>{
 const f=fixture({preset:'重新调整报价'});t.after(()=>f.dom.window.close());
 const api=browser(f);
 for (let count=0;count<2;count++) {
  const result=await prepareTemuDeclarations({api,getQuote:()=>({style:'测试款',country:'US',floor:8})});
  assert.equal(result.executionMode,'demo');assert.equal(result.filled,1);assert.equal(result.rows[0].amount,9);
 }
 assert.equal(f.opens(),0);assert.equal(f.amountChanges(),1);assert.equal(f.submits(),0);
});

test('resets an existing manually filtered list to the canonical route before opening the drawer',async t=>{
 const stale=fixture(); const fresh=fixture();
 t.after(()=>{stale.dom.window.close();fresh.dom.window.close();});
 stale.dom.window.document.querySelector('[data-testid="beast-core-drawer"]').hidden=true;
 const tab={id:1,url:href+'?from=quick-filter',windowId:2,status:'complete',active:true};
 let navigations=0;
 const api=browser(fresh);
 api.tabs.query=async()=>[tab];api.tabs.get=async()=>tab;
 api.tabs.update=async(_id,update)=>{
  if(update.url){assert.equal(update.url,href);tab.url=update.url;navigations++;}
  return tab;
 };
 api.scripting.executeScript=async({args})=>[{documentId:navigations?'fresh':'stale',
  result:await (navigations?fresh:stale).run(args[0])}];
 const result=await prepareTemuDeclarations({api,getQuote:()=>({style:'测试款',country:'US',floor:8})});
 assert.equal(navigations,1);assert.equal(result.drawerOpen,true);assert.equal(result.filled,1);
 assert.equal(stale.opens(),0);assert.equal(stale.submits(),0);assert.equal(fresh.submits(),0);
});

test('chooses the actual abandon option exactly once when a same-style floor is higher',async t=>{
 const f=fixture({preset:'重新调整报价'});t.after(()=>f.dom.window.close());
 const api=browser(f);
 for (let count=0;count<2;count++) {
  const result=await prepareTemuDeclarations({api,decrement:0.5,getQuote:()=>({style:'测试款',country:'US',floor:9.51})});
  assert.equal(result.abandoned,1);assert.equal(result.rows[0].proposed,9.5);
 }
 assert.equal(f.selected(),'放弃调整报价');assert.equal(f.opens(),1);assert.equal(f.amountChanges(),0);
 assert.equal(f.submits(),0);
});

test('leaves a row unchanged when the original price or the verified floor is missing',async t=>{
 const f=fixture();t.after(()=>f.dom.window.close());
 const api=browser(f);
 assert.equal((await prepareTemuDeclarations({api,getQuote:()=>null})).skipped,1);
 for (const cell of f.dom.window.document.querySelectorAll('[data-testid="beast-core-drawer"] td'))
  if (cell.textContent === '¥10.00') cell.textContent='-';
 assert.equal((await prepareTemuDeclarations({api,getQuote:()=>({style:'测试款',country:'US',floor:8})})).skipped,1);
 assert.equal(f.opens(),0);assert.equal(f.amountChanges(),0);assert.equal(f.submits(),0);
});

test('fills a price above the informational adjustment when it is below the original price',async t=>{
 const f=fixture();t.after(()=>f.dom.window.close());
 const result=await prepareTemuDeclarations({api:browser(f),decrement:0.5,
  getQuote:()=>({style:'测试款',country:'US',floor:9})});
 assert.equal(result.filled,1);assert.equal(result.rows[0].adjusted,9.05);
 assert.equal(result.rows[0].amount,9.5);assert.equal(f.amount.value,'9.5');assert.equal(f.submits(),0);
});

test('uses the original price even if SKUs disagree on their informational adjustment',async t=>{
 const f=fixture();t.after(()=>f.dom.window.close());
 const row=f.dom.window.document.querySelector('[data-testid="beast-core-drawer"] tbody tr:last-child');
 row.cells[1].textContent='-';
 const result=await prepareTemuDeclarations({api:browser(f),getQuote:()=>({style:'测试款',country:'US',floor:9})});
 assert.equal(result.filled,1);assert.equal(result.rows[0].adjusted,null);
 assert.equal(f.amount.value,'9');assert.equal(f.submits(),0);
});

test('live requires explicit approval, rechecks the whole drawer and accepts only a fresh acknowledgment', async t => {
 const f=fixture({acknowledgement:'申报价格提交成功'});t.after(()=>f.dom.window.close());
 const api=browser(f);
 const input={api,executionMode:'live',expectedShop:'This shop',getQuote:()=>({style:'测试款',country:'US',floor:8})};
 await assert.rejects(prepareTemuDeclarations(input), /须确认/);
 assert.equal(f.opens(),0);assert.equal(f.submits(),0);
 const result=await prepareTemuDeclarations({...input,approvedSubmission:true});
 assert.equal(result.status,'submitted');assert.equal(result.submitted,true);
 assert.equal(result.acknowledgement,'申报价格提交成功');assert.equal(f.submits(),1);
});

test('live execution cannot use a demonstration floor', async t => {
 const f=fixture();t.after(()=>f.dom.window.close());
 const result=await prepareTemuDeclarations({api:browser(f),executionMode:'live',expectedShop:'This shop',approvedSubmission:true,
  getQuote:()=>({country:'US',currency:'CNY',floor:1,floorSource:'demo'})});
 assert.equal(result.status,'paused');assert.equal(result.skipped,1);assert.equal(f.opens(),0);assert.equal(f.submits(),0);
});

test('declines live submission after an unresolved quote or changed input and never retries without a receipt', async t => {
 const live={executionMode:'live',approvedSubmission:true,expectedShop:'This shop',getQuote:()=>({style:'测试款',country:'US',floor:8})};
 const f=fixture();t.after(()=>f.dom.window.close());
 const unresolved=await prepareTemuDeclarations({...live,api:browser(f),getQuote:()=>null});
 assert.equal(unresolved.status,'paused');assert.equal(f.opens(),0);
 const changed=await prepareTemuDeclarations({...live,api:browser(f, async command=>{
  if (command.kind==='submit') f.amount.value='8.04';
  return f.run(command);
 })});
 assert.equal(changed.status,'paused');assert.equal(f.submits(),0);
 const ambiguous=await prepareTemuDeclarations({...live,api:browser(f)});
 assert.equal(ambiguous.status,'submission_unknown');assert.equal(ambiguous.submitted,false);assert.equal(f.submits(),1);
});

test('stops a previously read price row if the seller account changes in the drawer',async t=>{
 const f=fixture();t.after(()=>f.dom.window.close());
 const header=f.dom.window.document.querySelector('header');
 const expectedShop='This shop';
 const result=await f.run({kind:'read',expectedShop});assert.equal(result.ok,true);
 header.textContent='Other shop';
 assert.equal((await f.run({kind:'fill',expectedShop,row:result.rows[0],amount:8.05,floor:8})).ok,false);
 assert.equal(f.amount.disabled,true);assert.equal(f.submits(),0);
});

test('drops rows whose original price changed or whose site is not pending', async t => {
 const f = fixture();t.after(() => f.dom.window.close());
 const document = f.dom.window.document;
 const original = [...document.querySelector('[data-testid="beast-core-drawer"] tbody tr').cells][6];
 original.textContent = '¥11.00';
 const first = await f.run({ kind: 'read' });
 assert.equal(first.ok,true);assert.equal(first.rows.length,0);assert.equal(first.ambiguous,1);
 original.textContent = '¥12.00';
 [...original.parentElement.cells][3].textContent = '英国站';
 const second = await f.run({ kind: 'read' });
 assert.equal(second.ok,true);assert.equal(second.rows.length,0);assert.equal(second.ambiguous,1);
 assert.equal(f.amount.disabled,true);assert.equal(f.submits(),0);
});

test('recognizes the filtered empty-state outside the sticky table body when loading has ended', async t => {
 const f = fixture();t.after(() => f.dom.window.close());
 const doc = f.dom.window.document;
 doc.querySelector('[data-testid="beast-core-drawer"]').hidden = true;
 const list = doc.querySelector('.TB_innerMiddle_5');
 list.querySelector('tbody').replaceChildren();
 const widget = doc.createElement('div');
 widget.dataset.testid = 'beast-core-table';
 list.replaceWith(widget);
 widget.append(list);
 const placeholder = doc.createElement('div');
 placeholder.textContent = '暂无数据';
 widget.append(placeholder);
 widget.setAttribute('aria-busy', 'true');
 const initial = Date.now();
 const timer = setTimeout(() => widget.removeAttribute('aria-busy'), 180);
 t.after(() => clearTimeout(timer));
 assert.deepEqual(JSON.parse(JSON.stringify(await f.run({kind:'open'}))), { ok:true, empty:true });
 assert.ok(Date.now() - initial >= 500);
 assert.equal(f.submits(), 0);
});


test('reused seller codes do not bind different SPUs to the same style', () => {
 const rows=[
   {productId:'a',skcId:'100',skcCode:'1111',skuCodes:['SKU-A'],productName:'FG14A'},
   {productId:'b',skcId:'101',skcCode:'1111',skuCodes:['SKU-B'],productName:'FG14B'},
 ];
 const sanitized=quoteLookupRows(rows);
 assert.deepEqual(sanitized.map(x=>x.skcCode),['','']);
 assert.deepEqual(sanitized.map(x=>x.productName),['FG14A','FG14B']);
 assert.deepEqual(rows.map(x=>x.skcCode),['1111','1111']);
});

test('switches both tabs, deselects unrelated statuses and opens only the batch review drawer',async t=>{
 const f=fixture();t.after(()=>f.dom.window.close());const doc=f.dom.window.document;
 const dr=doc.querySelector('[data-testid=beast-core-drawer]');dr.hidden=true;
 const tabs=[...doc.querySelectorAll('[data-testid=beast-core-tab-itemLabel]')];
 tabs.forEach(tab=>{tab.classList.remove('TAB_active_5');tab.onclick=()=>tab.classList.add('TAB_active_5')});
 const statuses=[...doc.querySelectorAll('label[data-testid=beast-core-checkbox]')].filter(node=>!node.closest('table'));
 statuses.forEach(n=>{n.setAttribute('data-checked',String(n.textContent!=='待卖家确认'));n.onclick=()=>n.setAttribute('data-checked',String(n.getAttribute('data-checked')!=='true'));});
 const list=doc.querySelector('.TB_innerMiddle_5');
 list.querySelector('th').innerHTML='<label data-testid="beast-core-checkbox" data-checked="false"></label>';
 assert.equal(list.querySelector('tbody td:nth-child(3)').textContent, '违规待整改');
 const button=doc.createElement('button');button.textContent='批量管理申报价';button.disabled=true;doc.body.append(button);
 const all=list.querySelector('th label');all.onclick=()=>{all.setAttribute('data-checked','true');button.disabled=false};
 button.onclick=()=>{const menu=doc.createElement('li');menu.textContent='查看并确认申报价格';doc.body.append(menu);menu.onclick=()=>{menu.remove();dr.hidden=false}};
 const result=await f.run({kind:'open'});assert.equal(result.ok,true,JSON.stringify(result));
 assert.equal(dr.hidden,false);assert.equal(all.getAttribute('data-checked'),'true');
 assert.deepEqual(statuses.filter(n=>n.getAttribute('data-checked')==='true').map(n=>n.textContent),['待卖家确认']);assert.equal(f.submits(),0);
});

test('reads a drawer with an empty first tbody and a separate SKC body', async t => {
  const f = fixture();
  t.after(() => f.dom.window.close());
  const body = f.dom.window.document.querySelector('[data-testid="beast-core-drawer"] tbody');
  body.before(f.dom.window.document.createElement('tbody'));
  body.rows[0].cells[1].textContent = '商品名称\nSKC ID ： 123\nSKC货号：TEST';
  const { rows } = await f.run({ kind: 'read' });
  assert.equal(rows[0].skcId, '123');
  assert.equal((await f.run({ kind: 'fill', row:rows[0], amount:9, floor:8 })).amount, 9);
  assert.equal(f.amount.value, '9');
  assert.equal(f.submits(), 0);
});

function virtualDrawer() {
  const f = fixture({ preset:'重新调整报价', acknowledgement:'申报价格提交成功' });
  const doc = f.dom.window.document;
  const [source, body] = doc.querySelectorAll('tbody');
  const sourceCopy = source.cloneNode(true);
  sourceCopy.innerHTML = sourceCopy.innerHTML.replaceAll('123', '124').replaceAll('211','311').replaceAll('212','312');
  source.after(sourceCopy);
  const drawer = body.closest('[data-testid=beast-core-drawer]');
  drawer.querySelectorAll('th')[1].textContent = 'SKC信息(2)';
  drawer.querySelector('button').textContent = '全部提交(2项)';
  const next = body.cloneNode(true);
  next.rows[0].cells[1].textContent = '另款\nSKC：124\nSKC货号：B';
  const viewport = body.parentElement.parentElement;
  viewport.style.overflowY = 'auto';
  const table = body.parentElement;
  let top = 0;
  Object.defineProperties(viewport, {
    clientHeight: { value: 100 }, scrollHeight: { value: 175 },
    scrollTop: { get: () => top, set(value) {
      top = value;
      table.replaceChildren(top ? next : body);
    } },
  });
  return { ...f, next };
}

test('reconciles recycled rows by SKC, seeks to each quote and rereads a complete live plan', async t => {
  const f = virtualDrawer();
  t.after(() => f.dom.window.close());
  const result = await prepareTemuDeclarations({ api:browser(f), executionMode:'live', approvedSubmission:true,
    expectedShop:'This shop', getQuote:() => ({ style:'Test', country:'US', floor:8 }) });
  assert.equal(result.total, 2);
  assert.equal(result.filled, 2);
  assert.equal(f.amount.value, '9');
  assert.equal(f.next.querySelector('[name=amount]').value, '9');
  assert.equal(f.submits(), 1);
});

test('only prefills the verified quote and never submits when another virtual row lacks a floor', async t => {
  const f = virtualDrawer();
  t.after(() => f.dom.window.close());
  const result = await prepareTemuDeclarations({ api:browser(f), executionMode:'live', approvedSubmission:true,
    expectedShop:'This shop', getQuote:row => row.skcId === '123' ? { style:'Test', country:'US', floor:8 } : null });
  assert.equal(result.status, 'paused');
  assert.equal(result.skipped, 1);
  assert.equal(result.filled, 1);
  assert.equal(f.amount.value, '9');
  assert.equal(f.next.querySelector('[name=amount]').value, '9.05');
  assert.equal(f.submits(), 0);
});

test('pricing waits for the actual seller header and checks the mall again before filling', async t => {
  const f = fixture(); t.after(() => f.dom.window.close());
  const { document } = f.dom.window;
  const header = document.querySelector('header');
  const command = { expectedShop: 'This shop', expectedMallId: '123' };
  document.cookie = 'mallid=123';
  header.textContent = '';
  header.insertAdjacentHTML('afterend', '<div class="account-info_accountUserInfo__test"><div class="account-info_mallInfo__test">Other shop</div></div>');
  setTimeout(() => { header.textContent = 'This   shop'; }, 180);
  assert.equal((await f.run({ kind: 'open', ...command })).ok, true);
  header.setAttribute('aria-hidden', 'true');
  const read = await f.run({ kind: 'read', ...command });
  assert.equal(read.ok, true);
  document.cookie = 'mallid=456';
  const wrong = await f.run({ kind: 'fill', ...command, row: read.rows[0], amount: 8.05, floor: 8 });
  assert.match(wrong.reason, /店铺编号/);
  assert.equal(f.amountChanges(), 0);
  document.cookie = 'mallid=123';
  header.textContent = 'Other shop';
  assert.match((await f.run({ kind: 'context', ...command })).reason, /店名/);
  header.remove();
  assert.match((await f.run({ kind: 'context', ...command })).reason, /未读到/);
  assert.equal(f.submits(), 0);
});

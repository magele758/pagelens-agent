import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareHostedTemuExcelBySite } from '../excel-site-runtime.js';

const labels = ['荷兰站', '意大利站', '德国站', '法国站', '葡萄牙站', '比利时站', '西班牙站'];
const url = 'https://agentseller.temu.com/activity/marketing-activity';
const topics = Array.from({ length: 41 }, (_, i) => ({ topicName: '专题 ' + i, dates: '2026-11-01 ～ 2026-12-31' }));
const workbookActivities = { activityTypes: ['清仓甩卖', '限时秒杀', '官方大促', '额外降价超级万人团'], topics };
const discovery = { status: 'discovered', sites: labels, productIds: ['123'], workbookActivities, missingTopicCount: 0 };
const scope = { tabId: 4, site: '欧盟地区', shopName: '店铺', policy: {}, signal: new AbortController().signal };
const outcome = { status: 'staged', submitted: false, importStatus: 'validated', url, importItemCount: 25, importAccepted: 25,
  importRejected: 0, filledCount: 501, qualifyingSkuCount: 501, minimumPriceCny: 29, templateProductCount: 1299,
  templateProductIds: Array.from({ length:1299 }, (_,i) => String(i+1)) };

test('previews all products and all eligible long-term and topic campaigns once per verified country at concurrency five', async () => {
  const events = [], progress = [];
  let active = 0, peak = 0, id = 4;
  const result = await prepareHostedTemuExcelBySite({ ...scope, reportProgress: data => progress.push(data) }, {
    discover: async () => discovery,
    createTab: async () => ({ id: ++id }),
    prepare: async args => {
      events.push(args);
      assert.equal(args.independentSite, true);
      assert.equal(args.productIds, undefined);
      assert.equal(args.collectionId, undefined);
      assert.deepEqual(args.workbookActivities, workbookActivities);
      assert.equal(args.requestedSites.length, 1);
      peak = Math.max(peak, ++active);
      await args.reportProgress({ step: '选择商品', detail: '1299 款' });
      await new Promise(resolve => setTimeout(resolve, 10));
      active--;
      return outcome;
    },
  });
  assert.equal(peak,5);
  assert.equal(new Set(events.map(task => task.tabId)).size,7);
  assert.deepEqual(events.map(task=>task.requestedSites[0]),labels);
  assert.equal(progress.length,7);
  assert.equal(result.importMode,'independent-sites');
  assert.equal(result.submitted,false);
  assert.equal(result.plannedActivityCount,45);
  assert.equal(result.templateProductCount,1299);
  assert.equal(result.importAccepted,175);
  assert.equal(result.importBatchCount,7);
  assert.equal(result.fileCount,7);
  assert.deepEqual(result.previewTabs.map(item=>item.tabId),[4,5,6,7,8,9,10]);
});

test('a bounded trial runs just its country and reports disagreement without retry or aggregation', async () => {
  let runs=0;
  const result = await prepareHostedTemuExcelBySite({ ...scope, requestedSites:['荷兰站'] }, {
    discover: async input => {assert.deepEqual(input.requestedSites,['荷兰站']); return discovery;},
    createTab: () => assert.fail('one country needs one tab'),
    prepare: async () => { runs++; return { ...outcome,importAccepted:24,importRejected:1 }; },
  });
  assert.equal(runs,1);
  assert.equal(result.status,'partial');
  assert.equal(result.importBatchCount,0);
  assert.equal(result.importRejected,1);
  assert.equal(result.previewTabs[0].tabId,4);
});

test('unknown, duplicate, or grouped sites never reach template generation', async () => {
  for (const requestedSites of [['美国站'],['荷兰站','NL'],['欧盟地区']]) {
    const result = await prepareHostedTemuExcelBySite({ ...scope, requestedSites }, {
      discover: async () => discovery, prepare: () => assert.fail('out of scope'),
    });
    assert.equal(result.status,'unavailable');
  }
});

test('site failures are preserved alongside successful previews and missing topics remain visible', async () => {
  const result = await prepareHostedTemuExcelBySite({ ...scope, requestedSites:labels.slice(0,2) }, {
    discover: async () => ({ ...discovery, missingTopicCount:1 }),
    createTab: async () => ({id:5}), prepare: async args => {
      if(args.tabId===5) throw Error('Temu 超时');
      return outcome;
    },
  });
  assert.equal(result.importBatchCount,1);
  assert.equal(result.status,'partial');
  assert.deepEqual(result.siteResults.map(r=>r.tabId),[4,5]);
  assert.match(result.issue,/专题/);
  assert.match(result.issue,/意大利站.*Temu 超时/);
});

test('the site receipt exposes the correlated native export failure without retry or size fallback', async () => {
  const exportFailure = { stage:'template-export', platformCode:'4000000', reason:'Temu 生成模板失败（错误码 4000000），系统异常。' };
  let checks = 0;
  const result = await prepareHostedTemuExcelBySite({ ...scope, requestedSites:['荷兰站'] }, {
    discover: async () => discovery,
    createTab: () => assert.fail('native export rejection may not open another tab'),
    prepare: async () => { checks++; return { status:'unavailable', submitted:false, failureCode:'template-export-rejected',
      exportFailure, issue:exportFailure.reason }; },
  });
  assert.equal(checks,1);
  assert.equal(result.status,'partial');
  assert.deepEqual(result.siteResults[0].exportFailure,exportFailure);
  assert.match(result.issue,/荷兰站.*4000000/);
});

test('deadline retains completed and interrupted tabs and leaves untouched sites unstarted', async () => {
  let id=4;
  const controller=new AbortController();
  const result=await prepareHostedTemuExcelBySite({ ...scope, signal:controller.signal }, {
    discover: async () => discovery,
    createTab: async () => ({id:++id}), prepare: async args => {
      if(args.tabId===4) {
        controller.abort();
        return outcome;
      }
      args.signal.throwIfAborted();
    },
  });
  assert.equal(result.status,'partial');
  assert.equal(result.importBatchCount,1);
  assert.equal(result.previewTabs[0].tabId,4);
  assert.equal(result.siteResults.length,7);
  assert.ok(result.siteResults.some(row=>row.issue?.includes('尚未开始')));
});

test('only proven oversize before upload falls back to independent country batches; unknown receipts are preserved', async () => {
  const ids = Array.from({length:1299},(_,i)=>String(100+i));
  const pages = [];
  let id = 4;
  const result = await prepareHostedTemuExcelBySite({...scope,policy:{kind:"workbookReference"},requestedSites:labels.slice(0,2)},{
    discover:async()=>discovery,createTab:async()=>({id:++id}),prepare: async input=>{
      pages.push(input);
      if (input.requestedSites[0] === labels[1])
        return {...outcome,importStatus:'unknown',issue:'平台校验尚未返回',batchFallbackReason:'TEMU_WORKBOOK_UPLOAD_LIMIT'};
      if(!input.batchProductIds) return {status:'unavailable',submitted:false,templateProductCount:ids.length,templateProductIds:ids,
        batchFallbackReason:'TEMU_WORKBOOK_UPLOAD_LIMIT',issue:'文件过大'};
      const count=input.batchProductIds.length;
      return {...outcome,templateProductIds:input.batchProductIds,templateProductCount:count,filledCount:count*2,
        qualifyingSkuCount:count*2,importItemCount:count,importAccepted:count,importRejected:0};
    }});
  assert.equal(pages.length,5);
  assert.deepEqual(result.siteResults[0].batches.map(b=>b.batchProductCount),[500,500,299]);
  assert.deepEqual(pages.slice(2).flatMap(p=>p.batchProductIds),ids);
  assert.equal(result.siteResults[0].tabId,4);
  assert.equal(result.siteResults[0].validated,true);
  assert.equal(result.siteResults[1].batches,undefined);
  assert.equal(result.previewTabs.length,4);
  assert.equal(result.validatedSiteCount,1);
  assert.equal(result.importBatchCount,3);
  assert.equal(result.status,'partial');
});

test('native file rejection splits only with verified terminal rejection before acceptance', async()=>{
  const ids=Array.from({length:520},(_,i)=>String(100+i));
  for(const [fileDeclined, count] of [[true,2],[false,0]]) {
    let batches=0,id=5;
    await prepareHostedTemuExcelBySite({...scope,policy:{kind:'workbookReference'},requestedSites:[labels[0]]},{
      discover:async()=>discovery,createTab:async()=>({id:++id}),prepare:async input=>{
        if(input.batchProductIds){batches++;return {status:'no-match',templateProductIds:input.batchProductIds};}
        return {status:'qualified',submitted:false,templateProductIds:ids,templateProductCount:ids.length,
          batchFallbackReason:'TEMU_NATIVE_FILE_SIZE',fileDeclined,issue:'文件过大'};
      }});
    assert.equal(batches,count);
  }
});

test('fully verified sites stay completed when other catalog topics are absent from the complete native picker',async()=>{
  const result=await prepareHostedTemuExcelBySite({...scope,requestedSites:[labels[0]]},{
    discover:async()=>({...discovery,unavailableTopicCount:2,topicCoverage:{requested:5,matched:3,pickerRows:3,pickerTotal:3,unavailable:[]}}),
    createTab:async()=>({id:5}),prepare:async()=>outcome});
  assert.equal(result.status,'staged');
  assert.equal(result.unavailableTopicCount,2);
  assert.equal(result.missingTopicCount,0);
  assert.equal(result.topicCoverage.pickerTotal,3);
  assert.equal(result.issue,undefined);
});

test('new country tabs navigate directly; only a proven pre-export startup failure gets one new tab', async () => {
  const attempts = [], creations = [];
  const subset = ['法国站','爱尔兰站','捷克站','荷兰站'];
  const siteDiscovery = {...discovery, sites:subset};
  const startup = {status:'unavailable',submitted:false,failureCode:'site-tab-initialization',exportRequested:false};
  const result = await prepareHostedTemuExcelBySite({...scope,requestedSites:subset},{
    freshCountryTabs:true, discover:async()=>siteDiscovery,
    createTab:async target=>{assert.equal(target,url);const id=10+creations.length;creations.push(id);return {id};},
    prepare:async args=>{
      assert.equal(args.freshSiteTab,true);
      const site=args.requestedSites[0];const before=attempts.filter(v=>v.site===site).length;
      attempts.push({site,id:args.tabId});assert.notEqual(args.tabId,scope.tabId);
      if(site==='爱尔兰站' && !before)return startup;
      if(site==='捷克站')return startup;
      if(site==='荷兰站')return {...startup,exportRequested:true,importStatus:'pending'};
      return outcome;
    },
  });
  assert.deepEqual(subset.map(s=>attempts.filter(x=>x.site===s).length),[1,2,2,1]);
  assert.ok(result.preservedTabIds.includes(scope.tabId));
  for(const site of ['爱尔兰站','捷克站'])assert.ok(result.preservedTabIds.includes(attempts.find(x=>x.site===site).id));
  assert.equal(new Set(attempts.map(x=>x.id)).size,creations.length);
  assert.equal(result.siteResults.find(x=>x.site==='爱尔兰站').validated,true);
  assert.equal(result.siteResults.find(x=>x.site==='捷克站').complete,false);
  assert.equal(result.siteResults.find(x=>x.site==='荷兰站').complete,false);
});

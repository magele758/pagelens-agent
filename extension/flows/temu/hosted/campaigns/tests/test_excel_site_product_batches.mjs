import test from 'node:test';
import assert from 'node:assert/strict';
import {prepareHostedTemuSiteProductBatches,splitNativeSiteProducts} from '../excel-site-product-batches.js';
const ids=Array.from({length:1299},(_,i)=>String(30000+i)), scope={tabId:17,site:'欧盟地区',requestedSites:['法国站'],policy:{kind:'workbookReference'}};
const activities={activityTypes:['官方大促'],topics:[{topicName:'本期专题'}]};
function trial({onlyBatch,n=1299,fail}={}){
 const indexed=Array.from({length:n},(_,i)=>String(30000+i));const opened=[],assignments=[];let next=17,active=0,peak=0;
 const result=prepareHostedTemuSiteProductBatches(scope,{onlyBatch,createTab:async()=>({id:++next}),prepare:async input=>{
   if(input.discoverOnly) return {status:'discovered',sites:['法国站'],workbookActivities:activities};
   if(input.indexNativeProducts){assert.equal(input.independentSite,true);return {status:'indexed',templateProductCount:n,templateProductIds:indexed};}
   const batch=input.batchProductIds;assert.deepEqual(input.requestedSites,['法国站']);assert.deepEqual(input.workbookActivities,activities);
   opened.push(input.tabId);assignments.push(batch);peak=Math.max(peak,++active);await new Promise(r=>setTimeout(r,5));active--;
   return {status:'staged',submitted:false,importStatus:'validated',importItemCount:batch.length,importAccepted:batch.length,
     importRejected:0,filledCount:batch.length,qualifyingSkuCount:batch.length,templateProductIds:fail?batch.slice(1):batch};}});
 return {result,opened,assignments,peak:()=>peak};
}
test('native source of 1299 SPUs is fixed into 500, 500, 299 distinct country batches with unique preview tabs',async()=>{
 const run=trial();const r=await run.result;assert.equal(r.validatedBatches,3);assert.deepEqual(run.assignments.map(x=>x.length),[500,500,299]);
 assert.deepEqual(run.assignments.flat(),ids);assert.equal(new Set(run.opened).size,3);assert.equal(run.peak(),3);assert.equal(r.submitted,false);
});
test('only the requested trial batch is exported; changes to a product manifest never count as validated',async()=>{
 const run=trial({onlyBatch:2});const r=await run.result;assert.equal(r.validatedBatches,1);assert.deepEqual(run.assignments,[ids.slice(500,1000)]);
 assert.equal((await trial({fail:true}).result).validatedBatches,0);assert.throws(()=>splitNativeSiteProducts(['1','1']));
});
test('more than five product batches have at most five simultaneous workers and retain every distinct tab',async()=>{
 const run=trial({n:3564});const r=await run.result;assert.equal(r.totalBatches,8);assert.equal(new Set(run.opened).size,8);assert.equal(run.peak(),5);
});

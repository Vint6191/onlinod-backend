'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),{createRequire}=require('node:module');
const {enqueueUniqueCampaignFanRefreshes:enqueue,campaignFanRefreshIsFresh}=require('./campaign-fan-refresh-queue-service');
const {valueMetrics}=require('./campaign-read-projection-service');
const {requestExpiredCampaignValues}=require('./campaign-value-refresh-service');
const {CAMPAIGN_FAN_VALUE_FRESHNESS_MS:TTL}=require('./analytics-freshness-policy');
// Reuse the established semantic repository fixture without registering its tests.
const file=path.join(__dirname,'phase3-campaign-server-refresh-queue-int5-8a-4.test.js');
const context={module:{exports:{}},require:createRequire(file),__dirname,Date,Buffer,console,process};
vm.runInNewContext(fs.readFileSync(file,'utf8').split('\ntest("')[0]+'\nmodule.exports=queueHarness;',context);
const harness=context.module.exports,start=new Date('2026-10-03T00:00:00Z');
const input=h=>({db:h.db,planner:h.planner,job:{id:'campaign-job',agencyId:'agency-1',creatorId:'creator-1'},scanRunId:'run-1',scanStartedAt:start,now:start});
test('a first empty claimer page initializes the zero-count coverage already assigned by generation acceptance',async()=>{
 const h=harness();h.coverage.fanValueCoverageScanRunId='run-1';
 assert.equal(h.coverage.fanValueFreshnessStatus,'MISSING');
 const r=await enqueue({...input(h),candidates:[]});
 assert.equal(r.expected,0);assert.equal(h.coverage.fanValueExpected,0);assert.equal(h.coverage.fanValueFreshnessStatus,'COMPLETE');
 assert.equal(h.jobsByKey.size,0);assert.equal(h.demands.size,0);assert.equal(h.work.size,0);
});
for(const status of ['QUEUED','PARTIAL'])test('an empty later claimer page preserves existing '+status+' coverage',async()=>{
 const h=harness();Object.assign(h.coverage,{fanValueCoverageScanRunId:'run-1',fanValueFreshnessStatus:status,
  fanValueExpected:1,fanValueQueued:1,fanValueOutstanding:status==='QUEUED'?1:0,fanValueUnavailable:status==='PARTIAL'?1:0});
 await enqueue({...input(h),candidates:[]});
 assert.equal(h.coverage.fanValueFreshnessStatus,status);assert.equal(h.coverage.fanValueExpected,1);
 assert.equal(h.coverage.fanValueOutstanding,status==='QUEUED'?1:0);assert.equal(h.coverage.fanValueUnavailable,status==='PARTIAL'?1:0);
});
test('long traversal does not accept a newly encountered thirteen-hour-old value',async()=>{
 const h=harness(),r=await enqueue({...input(h),now:new Date(+start+8*3600000),candidates:[{onlyFansUserId:'fan',valueObservedAt:new Date(+start-5*3600000)}]});
 assert.equal(r.alreadyFresh,0);assert.equal(r.queued,1);assert.equal(h.jobsByKey.size,1);
});
test('embedded source flag cannot turn an aged canonical observation into fresh evidence',async()=>{
 const h=harness(),r=await enqueue({...input(h),candidates:[{onlyFansUserId:'fan',embeddedValueAvailable:true,valueObservedAt:new Date(+start-TTL-1)}]});
 assert.equal(r.queued,1);assert.equal(r.alreadyFresh,0);
});
test('exact live expiry requires refresh, a one-millisecond-younger known zero remains fresh',async()=>{
 const h=harness(),r=await enqueue({...input(h),candidates:[{onlyFansUserId:'expired',valueObservedAt:new Date(+start-TTL)},{onlyFansUserId:'young',valueObservedAt:new Date(+start-TTL+1)}]});
 assert.equal(r.queued,1);assert.equal(r.alreadyFresh,1);
 assert.equal(valueMetrics({fetchedAt:new Date(+start-TTL+1),availability:'AVAILABLE',totalNetCents:0},start).metrics.ofValueKnownFans,'1');
});
test('a new traversal preserves failed demand quarantine and accounts failed work without scheduling',async()=>{
 const h=harness();h.demands.set('creator-1|fan',{id:'demand',creatorId:'creator-1',agencyId:'agency-1',onlyFansUserId:'fan',status:'FAILED',requestedFreshnessCutoffAt:new Date(+start-TTL),requestedRevision:2,retryAttempts:5,quarantinedAt:start,lastError:'provider refused'});
 await enqueue({...input(h),candidates:[{onlyFansUserId:'fan'}]});
 assert.equal(h.jobsByKey.size,0);assert.equal(h.demands.get('creator-1|fan').status,'FAILED');assert.equal(h.demands.get('creator-1|fan').retryAttempts,5);
 assert.equal([...h.work.values()][0].status,'FAILED');assert.equal(h.coverage.fanValueFailed,1);assert.equal(h.coverage.fanValueOutstanding,0);assert.equal(h.coverage.fanValueFreshnessStatus,'PARTIAL');
});
test('unavailable value is fresh evidence with unknown money and a real expiration clock',()=>{
 const result=valueMetrics({fetchedAt:start,availabilityAuthorityVersion:start.toISOString()+'|0700|USER_PROFILE|digest',availability:'UNAVAILABLE',totalNetCents:999},start);
 assert.equal(result.fresh,true);assert.equal(result.metrics.ofValueKnownFans,'0');assert.equal(result.metrics.ofValueFreshFans,'1');assert.equal(+result.due,+start+TTL);
 const expired=valueMetrics({fetchedAt:start,availabilityAuthorityVersion:start.toISOString()+'|0700|USER_PROFILE|digest',availability:'UNAVAILABLE'},new Date(+start+TTL));assert.equal(expired.fresh,false);assert.equal(expired.metrics.ofValueStaleFans,'1');
});
test('future observation does not satisfy a present demand; invalid run fails before dereference',async()=>{
 assert.equal(campaignFanRefreshIsFresh(new Date(+start+300001),start,start),false);
 await assert.rejects(()=>enqueue({...input(harness()),scanStartedAt:null}),/QUEUE_SCOPE_INVALID/);
});
test('expiry batch bound rejects oversize work before any database operation',async()=>{
 await assert.rejects(()=>requestExpiredCampaignValues({reason:'MANUAL_REFRESH',tx:{$queryRawUnsafe(){throw Error('unexpected database call');}},agencyId:'a',creatorId:'c',fanIds:Array.from({length:101},(_,i)=>String(i)),now:start,freshnessMs:TTL}),/REFRESH_SCOPE_INVALID/);
});

test('refresh completion retains bounded provider failure diagnostics on the unsatisfied demand',async()=>{
 const h=harness();
 await enqueue({...input(h),candidates:[{onlyFansUserId:'404-fan'}]});
 const job=[...h.jobsByKey.values()][0];
 const {finalizeCampaignFanRefreshJob}=require('./campaign-fan-refresh-queue-service');
 const result=await finalizeCampaignFanRefreshJob({db:h.db,job,result:{errors:1,failures:[{fanId:'404-fan',code:'OF_HTTP_ERROR',status:404}]}});
 assert.equal(result.applied,1);
 const demand=h.demands.get('creator-1|404-fan');
 assert.equal(demand.status,'FAILED');
 assert.match(demand.lastError,/OF_HTTP_ERROR status=404 fan=404-fan/);
 assert.equal(h.coverage.fanValueSucceeded,0);
 assert.equal(h.coverage.fanValueFailed,1);
});

test('reading expired campaign values does not start profile scans',async()=>{
 const tx=new Proxy({}, {get(){throw Error('TTL reads cannot schedule work');}});
 assert.equal((await requestExpiredCampaignValues({tx,agencyId:'a',creatorId:'c',fanIds:['fan'],now:start,freshnessMs:TTL})).requested,0);
});

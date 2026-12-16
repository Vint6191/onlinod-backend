'use strict';
// Local synthetic provider values -> compiled Desktop -> real Dialogs ->
// Desktop transfer (including 268 if supplied) -> Core, two separate Prisma clients.
const { PrismaClient } = require('@prisma/client');
const { randomUUID } = require('node:crypto');
const { resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { schema } = require('../../src/services/conversation-storage/schema-contract');
const { DialogRepository } = require('../../src/services/conversation-storage/dialog-repository');
const { DialogReadModels } = require('../../src/services/conversation-storage/dialog-read-models');
const c = require('../../src/services/conversation-storage/common');

test('MU-01 MU-02 MU-05 DM-02 DM-05 | scan, lost ACK, unknowns, correction, immutable full date', async t => {
  const url = new URL(process.env.ONLINOD_NATIVE_TEST_DATABASE_URL);
  assert.ok(['127.0.0.1','localhost','[::1]'].includes(url.hostname) && /^\/onlinod_test_[a-z0-9_]+$/.test(url.pathname));
  const db = new PrismaClient({ datasourceUrl: url.href });
  require.cache[require.resolve('../../src/prisma')] = {exports:db};
  const {replaceUsageSources}=require('../../src/services/media-library-service');
  const {scope}=require('./analytics-traffic/fixture.cjs');
  const desktop = process.env.NOD_DESKTOP_ROOT || resolve(__dirname,'../../../desktop');
  const compiled = (file, root = desktop) => import(pathToFileURL(resolve(root,'apps/desktop/dist/electron/main/services/dialog-messages/'+file+'.js')));
  const {normalizeDialogMessage}=await compiled('dialog-messages-normalizer');
  const {DialogMessagesService}=await compiled('dialog-messages-service');
  const v2=await compiled('media-usage-fact-page');
  const ns='stack274_'+randomUUID().replaceAll('-','');
  url.searchParams.set('schema',ns);
  const dialogs=new PrismaClient({datasourceUrl:url.href});
  await dialogs.$executeRawUnsafe('CREATE SCHEMA '+ns);
  t.after(async()=>{try{await dialogs.$executeRawUnsafe('DROP SCHEMA '+ns+' CASCADE');}
    finally {await Promise.all([dialogs.$disconnect(),db.$disconnect()]);}});
  for(const sql of schema('dialogs').source.replaceAll('public.dialog_archive_', 'dialog_archive_').replace(/--.*$/gm,'').split(';'))
    if(sql.trim())await dialogs.$executeRawUnsafe(sql);
  const creatorId=randomUUID(), own={agencyId:'a'+creatorId,creatorId}, dialogId='42',platformCreatorId='127';
  await scope(db,{...own,userId:'u'+creatorId});
  await db.creatorMediaAsset.createMany({data:['301','302','303','304','305'].map(mediaId=>({...own,id:creatorId+mediaId,mediaId,catalogActive:true}))});
  const ctx={...own,platformCreatorId,deviceId:'pc1',scopeId:c.scopeId(own.agencyId,platformCreatorId)};
  const repo=new DialogRepository(dialogs), reader=new DialogReadModels(repo);
  const {epoch}=await repo.scope(ctx);
  await dialogs.$executeRawUnsafe("UPDATE dialog_archive_scope SET collection_from='2026-12-01'");
  const service=Object.create(DialogMessagesService.prototype);
  service.authorization={capturePermit:()=>({}),assertPermitCurrent(){}};
  service.store={ensureReady:async()=>true,readModels:{
    listMediaUsageFactPage:async args=>JSON.parse(JSON.stringify(await reader.listMediaUsageFactPage(ctx,args))),
    listVaultSalesRows:args=>reader.listVaultSalesRows(ctx,args),
  }};
  const createdAt='2026-12-12T01:00:00Z';
  const normalize=(id,media,extra,observation)=>normalizeDialogMessage({creatorId,dialogId,creatorOfUserId:platformCreatorId,
    source:'full_scan',observation,message:{fromUserId:platformCreatorId,id,createdAt,media:media.map(id=>({id})),...extra}});
  const start=await repo.beginObservation(ctx,{dialogId}),episode=start.observedAt;
  await repo.markState(ctx,{dialogId,storageEpoch:epoch,expectedEpisode:null,
    patch:{scanStartedAt:episode,scanMode:'full',scanHasMore:true,fullScanGeneration:'7'}});
  const page={dialogId,messages:[
    normalize('11',['301'],{isOpened:true},start),
    normalize('12',['302'],{price:'3.29'},start),
    normalize('13',['303','304','305'],{price:'10.01',isOpened:true},start),
    normalize('14',['305'],{isFree:true},start)],
    frontier:{episode,cursor:null,nextCursor:null,knownPage:null,observation:start,boundary:'end'},
    statePatch:{scanHasMore:false,fullScanDone:true,scanMode:null}};
  assert.ok(page.messages.every(Boolean));
  const id=c.newCommandId();
  const committed=await repo.commitScanPage(ctx,page,id);
  assert.deepEqual(await repo.commitScanPage(ctx,page,id),committed);
  const read=()=>service.readMediaLibraryUsageFactPage(creatorId,dialogId);
  const first=await read();
  assert.equal(first.coverage.complete,true);
  assert.equal(first.coverage.epoch,epoch);
  assert.equal(first.coverage.unknownCount,3);
  assert.equal(first.coverage.revision,committed.state.revision);
  assert.equal(first.facts[0].priceCents,null);
  assert.equal(first.facts[0].revenueCents,null);
  assert.deepEqual(first.facts.filter(f=>f.messageId==='13').map(f=>f.revenueCents),[334,334,333]);
  const list=await service.listLocalVaultSalesPurchases({creatorId});
  assert.equal(list.items.find(x=>x.sourceMessageId==='12').isOpened,null);
  const packet=(p,client=v2)=>JSON.parse(JSON.stringify(client.prepareMediaUsageFacts(p,client.beginMediaUsageFacts(p)).source));
  const send=(source)=>replaceUsageSources({...own,db,sources:[source]});
  const state=async()=> (await db.creatorMediaUsageSourceState.findUniqueOrThrow({where:{creatorId_sourceKey:{creatorId,sourceKey:first.sourceKey}}})).coverage;
  await send(packet(first));
  assert.equal((await send(packet(first))).staleSources,1);
  const saved=await state();
  assert.ok(saved.completedAt);
  assert.equal(saved.unknownMessageCount,3);
  if(process.env.NOD_268_ROOT) {
    const legacy=await compiled('media-usage-fact-page',process.env.NOD_268_ROOT);
    await send(packet(first,legacy));
    assert.equal((await state()).completedAt,saved.completedAt);
    t.diagnostic('Desktop 268 pass-through confirmed');
  }
  const newer=await repo.beginObservation(ctx,{dialogId});
  await repo.commitScanPage(ctx,{dialogId,statePatch:{},messages:[
    normalize('11',['301'],{priceCents:350},newer),
    normalize('12',['302'],{isOpened:false},newer),
    normalize('14',['305'],{isOpened:false},newer),
  ]},c.newCommandId());
  const updated=await read();
  assert.equal(updated.coverage.unknownCount,0);
  await send(packet(updated));
  const final=await state();
  assert.equal(final.completedAt,saved.completedAt);
  assert.equal(final.unknownMessageCount,0);
  assert.equal((await db.creatorMediaAsset.findFirstOrThrow({where:{creatorId,mediaId:'301'}})).soldCount,1);
  const daily=await reader.getDailyMessageMetricsRows(ctx,{startDate:'2026-12-12',endDate:'2026-12-12'});
  assert.equal(Number(daily.totalRows[0].ppv_purchased_cents),1351);
  assert.equal(Number(daily.totalRows[0].unknown_count),0);
});

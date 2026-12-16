// Dedicated local database only. Each invocation uses an isolated, disposable schema.
const { PrismaClient } = require('@prisma/client');
const { randomUUID } = require('node:crypto');
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { schema } = require('../../src/services/conversation-storage/schema-contract');
const { DialogRepository } = require('../../src/services/conversation-storage/dialog-repository');
const { DialogReadModels } = require('../../src/services/conversation-storage/dialog-read-models');
const c = require('../../src/services/conversation-storage/common');

test('DM-05 MU-01 MU-05 | real Dialogs, mixed legacy and v2, nullable facts and exact daily totals', async t => {
  const url = new URL(process.env.NOD274_TEST_DATABASE_URL);
  assert.ok(['localhost','127.0.0.1','[::1]'].includes(url.hostname));
  const namespace = 'read274_' + randomUUID().replaceAll('-', '');
  url.searchParams.set('schema', namespace);
  const db = new PrismaClient({datasourceUrl:url.href});
  await db.$executeRawUnsafe('CREATE SCHEMA '+namespace);
  t.after(async () => {try { await db.$executeRawUnsafe('DROP SCHEMA '+namespace+' CASCADE'); } finally {await db.$disconnect();}});
  for (const sql of schema('dialogs').source.replaceAll('public.dialog_archive_', 'dialog_archive_').replace(/--.*$/gm,'').split(';')) if (sql.trim()) await db.$executeRawUnsafe(sql);
  const repo = new DialogRepository(db);
  const read = new DialogReadModels(repo);
  const ctx={agencyId:'audit',platformCreatorId:'127',creatorId:'c127',deviceId:'pc1',scopeId:c.scopeId('audit','127')};
  const dialogId='504', day='2026-12-12';
  const scope=await repo.scope(ctx);
  await db.$executeRawUnsafe("UPDATE dialog_archive_scope SET collection_from='2026-12-01T00:00:00Z' WHERE scope_id=$1",ctx.scopeId);
  const createdAt=day+'T00:00:00.000Z';
  const messages=['11','12','13','14'].map((messageId,i)=>({
    messageId,dialogId,creatorId:ctx.creatorId,platformCreatorId:'127',platformAuthorId:'127',platformFanId:dialogId,
    sender:'creator',text:'',mediaIds:['82','83'],price:[0,3.29,10.01,0][i],opened:i===2?1:0,createdAt,
    firstSeenAt:createdAt,updatedAt:createdAt,source:'full_scan',
    ...(i===3?{priceCents:0, presentFields:['price','opened','mediaIds','createdAt'],isFree:true,providerOpened:false}:{}),
  }));
  await repo.commitScanPage(ctx,{dialogId,messages,statePatch:{}});
  // Simulate an untouched pre-v2 zero. Its amount is ambiguous, it must not become FREE.
  await db.$executeRawUnsafe(`UPDATE dialog_archive_message SET price_cents=0, data=(data-'moneyVersion'-'providerOpened'-'priceCents')||'{"price":0}'::jsonb
    WHERE scope_id=$1 AND message_id='11'`,ctx.scopeId);
  const page=await read.listVaultSalesRows(ctx,{});
  const byId=id=>page.rows.find(r=>r.message_id===id);
  assert.equal(byId('11').price,null);
  assert.equal(byId('12').opened,null);
  assert.equal(byId('13').price_cents,1001);
  assert.deepEqual((await read.listVaultSalesRows(ctx,{status:'UNKNOWN'})).rows.map(r=>r.message_id).sort(),['11','12']);
  assert.equal((await read.listVaultSalesRows(ctx,{status:'FREE'})).count,1);
  const fp=await read.listMediaUsageFactPage(ctx,{dialogId});
  assert.equal(fp.coverage.complete,false);
  assert.equal(fp.facts.find(x=>x.messageId==='11').revenueCents,null);
  assert.equal(fp.facts.find(x=>x.messageId==='12').notOpenedCount,0);
  assert.deepEqual(fp.facts.filter(x=>x.messageId==='13').map(x=>x.revenueCents),[501,500]);
  const proof={epoch:scope.epoch,fromAt:'2026-12-01T00:00:00.000Z',boundary:'window',episode:'a',generation:'8',completedAt:createdAt,revision:'4'};
  await db.$executeRawUnsafe(`UPDATE dialog_archive_thread SET state=jsonb_build_object('coverageProof',$2::jsonb,'collectionComplete',true),updated_at=clock_timestamp() WHERE scope_id=$1`,ctx.scopeId,JSON.stringify(proof));
  const complete=await read.listMediaUsageFactPage(ctx,{dialogId});
  assert.equal(complete.coverage.complete,true);
  assert.equal(complete.coverage.boundary,'window');
  assert.equal(complete.coverage.generation,'8');
  await assert.rejects(read.listMediaUsageFactPage(ctx,{dialogId,revision:fp.revision}),{code:'MEDIA_USAGE_INPUT_CONFLICT'});
  await db.$executeRawUnsafe(`UPDATE dialog_archive_day SET unknown_count=1 WHERE scope_id=$1`,ctx.scopeId);
  const metrics=await read.getDailyMessageMetricsRows(ctx,{startDate:day,endDate:day});
  for(const r of [metrics.rows[0],metrics.totalRows[0]]){
    assert.equal(Number(r.ppv_purchased_cents),1001);
    assert.equal(Number(r.unknown_count),2);
  }
});

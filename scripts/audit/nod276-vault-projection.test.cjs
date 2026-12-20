"use strict";
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const path = require("node:path");
const root = process.env.NOD276_DELETE_ROOT || path.resolve(__dirname, "../..");
const load = name => require(path.join(root, "src/services", name));
const url = process.env.ONLINOD_NATIVE_TEST_DATABASE_URL;
if (!url) {
  test("VW-05 | native PostgreSQL", { skip: "Local Core fixture required" }, () => {});
  return;
}
const target = new URL(url);
assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(target.hostname) && /^\/onlinod_test_[a-z0-9_]+$/.test(target.pathname));
const db = new (require(path.join(root, "node_modules/@prisma/client")).PrismaClient)({ datasourceUrl: url });
require.cache[require.resolve(path.join(root, "src/prisma"))] = { exports: db };
const { scope } = require(path.join(root, "scripts/audit/analytics-traffic/fixture.cjs"));
const { deleteMediaAssets } = load('media-library-service');
const { checkProtectedVaultMedia } = load('vault-directory-service');
after(()=>db.$disconnect());
async function fixture() {
  const creatorId=randomUUID(), own={creatorId,agencyId:'a'+creatorId};
  await scope(db,{...own,userId:'u'+creatorId});
  const asset=await db.creatorMediaAsset.create({data:{...own,mediaId:'41',catalogActive:true}});
  return {...own,db,mediaIds:['41'],asset};
}
test('VW-05 | stale delete guard cannot delete a new instance, even with the same media ID',async()=>{
  const f=await fixture();
  const first=await checkProtectedVaultMedia({...f,operation:'hide_media',withDeleteFence:true});
  await deleteMediaAssets(f);
  const next=await db.creatorMediaAsset.create({data:{agencyId:f.agencyId,creatorId:f.creatorId,mediaId:'41',catalogActive:true}});
  await assert.rejects(deleteMediaAssets({...f,deleteFence:first.deleteFence}),e=>e?.status===409&&e.code==='MEDIA_DELETE_GENERATION_CHANGED');
  assert.equal(await db.creatorMediaAsset.count({where:{id:next.id}}),1);
  const fresh=await checkProtectedVaultMedia({...f,operation:'hide_media',withDeleteFence:true});
  assert.match(fresh.deleteFence,/^[a-f0-9]{64}$/);
  assert.notEqual(first.deleteFence,fresh.deleteFence);
  assert.equal((await deleteMediaAssets({...f,deleteFence:fresh.deleteFence})).deleted,1);
});
test('VW-05 | batch guard binds absent rows, scope and deletion revision',async()=>{
  const f=await fixture(),g=await fixture();
  const read=async f=>(await checkProtectedVaultMedia({...f,operation:'hide_media',withDeleteFence:true})).deleteFence;
  const deleteFence=await read(f);
  await assert.rejects(deleteMediaAssets({...g,deleteFence}),{code:'MEDIA_DELETE_GENERATION_CHANGED'});
  await assert.rejects(deleteMediaAssets({...f,mediaIds:['41','42'],deleteFence}),{code:'MEDIA_DELETE_GENERATION_CHANGED'});
  const empty={...f,mediaIds:['42']}, before=await read(empty);
  assert.equal((await deleteMediaAssets({...empty,deleteFence:before})).deleted,0);
  await assert.rejects(deleteMediaAssets({...empty,deleteFence:before}),{code:'MEDIA_DELETE_GENERATION_CHANGED'});
  assert.equal(await read(f),deleteFence,'unrelated deletion does not reject an unchanged batch');
});

test('VW-05 | native HTTP + PostgreSQL commit, lost response, exact replay after reappearance',async t=>{
  const f=await fixture();
  const {executeManagementCommand}=load('management-command-service');
  const actorMember=await db.agencyMember.findFirst({where:{agencyId:f.agencyId}});
  const input={commandId:randomUUID(),action:'media.delete',targetId:f.creatorId,
    payload:{mediaIds:f.mediaIds,batchId:randomUUID(),deleteFence:(await checkProtectedVaultMedia({...f,operation:'hide_media',withDeleteFence:true})).deleteFence}};
  let drop=true;
  const server=require('node:http').createServer(async(req,res)=>{
    let body='';
    for await(const chunk of req)body+=chunk;
    try {
      const result=await executeManagementCommand({...f,userId:actorMember.userId,actorMember,input:JSON.parse(body)});
      if(drop){drop=false;res.destroy();return;}
      res.end(JSON.stringify(result));
    } catch(error) {
      res.statusCode=error.status||500;
      res.end(JSON.stringify({code:error.code,finalId:error.finalAutomationCommandId,message:error.message}));
    }
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const send=body=>fetch('http://127.0.0.1:'+server.address().port,{method:'POST',body:JSON.stringify(body)});
  await assert.rejects(send(input));
  assert.equal(await db.creatorMediaAsset.count({where:{id:f.asset.id}}),0);
  const revived=await db.creatorMediaAsset.create({data:{creatorId:f.creatorId,agencyId:f.agencyId,mediaId:'41',catalogActive:true}});
  const replay=await (await send(input)).json();
  assert.equal(replay.replayed,true,JSON.stringify(replay));
  assert.equal(replay.commandId,input.commandId);
  assert.equal(replay.result.deleted,1);
  const second={...input,commandId:randomUUID()}, declined=await send(second);
  assert.equal(declined.status,409);
  assert.deepEqual((await declined.json()).finalId,second.commandId);
  assert.equal(await db.creatorMediaAsset.count({where:{id:revived.id}}),1);
});

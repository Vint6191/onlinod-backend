"use strict";
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const path = require("node:path");
const root = process.env.NOD275_PAIR_ROOT || path.resolve(__dirname, "../..");
const load = name => require(path.join(root, "src/services", name));
const url = process.env.ONLINOD_NATIVE_TEST_DATABASE_URL;
if (!url) {
  test("VW-02 | native PostgreSQL", { skip: "Local Core fixture required" }, () => {});
  return;
}
const target = new URL(url);
assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(target.hostname) && /^\/onlinod_test_[a-z0-9_]+$/.test(target.pathname));
const db = new (require(path.join(root, "node_modules/@prisma/client")).PrismaClient)({ datasourceUrl: url });
require.cache[require.resolve(path.join(root, "src/prisma"))] = { exports: db };
const { scope } = require(path.join(root, "scripts/audit/analytics-traffic/fixture.cjs"));
const { PROTOCOL, resolveFolderIntent, fenceFolderReadback, settleFolderIntent } = load("vault-folder-pair-authority-service");
const { deleteMediaAssets } = load("media-library-service");
after(() => db.$disconnect());

async function fixture(intent = false) {
  const own = { agencyId: randomUUID(), creatorId: randomUUID() };
  const userId = randomUUID();
  await scope(db, { ...own, userId });
  const i = { ...own, userId, db, deviceId: "pc-a", protocol: PROTOCOL, mediaId: "41", folderId: "5",
    intentId: intent ? "old" : "observation:3", revision: 3 };
  await db.creatorMediaAsset.create({ data: { ...own, mediaId: "41", catalogActive: true, folderIds: ["5"] } });
  await db.$executeRawUnsafe(`INSERT INTO "VaultFolderPair" ("agencyId","creatorId","mediaId","folderId",revision,present,"activeIntentId")
    VALUES ($1,$2,'41','5',3,true,$3)`, i.agencyId, i.creatorId, intent ? i.intentId : null);
  if (!intent) {
    await db.$executeRawUnsafe(`INSERT INTO "VaultFolderObservation" ("agencyId","creatorId","mediaId","folderId",revision,"observedPresent","observedJobId")
      VALUES ($1,$2,'41','5',3,false,'catalog')`, i.agencyId, i.creatorId);
  } else {
    await db.$executeRawUnsafe(`INSERT INTO "VaultFolderIntent" ("agencyId","creatorId","intentId","folderId",action,"deviceId","userId","gatePermitId","requestDigest",expected)
      VALUES ($1,$2,'old','5','add','pc-a',$3,$4,'digest','[]'::jsonb)`, i.agencyId, i.creatorId, userId, randomUUID());
    await db.$executeRawUnsafe(`INSERT INTO "VaultFolderIntentPair" ("agencyId","creatorId","intentId","mediaId",revision,state,"grantExpiresAt")
      VALUES ($1,$2,'old','41',3,'UNKNOWN',timezone('UTC',clock_timestamp())-interval '1 minute')`, i.agencyId, i.creatorId);
  }
  return i;
}
const state = async i => (await db.$queryRawUnsafe(`SELECT revision,present,"folderIds" FROM "VaultFolderPair"
 JOIN "CreatorMediaAsset" USING ("agencyId","creatorId","mediaId")
 WHERE "agencyId"=$1 AND "creatorId"=$2 AND "mediaId"='41' AND "folderId"='5'`,i.agencyId,i.creatorId))[0];
async function read(i, present=false) {
  const {resolutionFence} = await fenceFolderReadback({...i, readbackVersion:2});
  return {...i, resolutionFence, resolution:"READBACK", present,
    evidence:{version:2, creatorId:i.creatorId, folderId:i.folderId, mediaId:i.mediaId, revision:i.revision,
      kind:present?"FOUND":"COMPLETE",foundId:present?i.mediaId:null,pages:2,rows:3,pageSizes:[2,1],
      startOffset:0,endOffset:3,droppedCount:0,terminalConfirmed:!present}};
}
const unchanged = {revision:3,present:true,folderIds:["5"]};
test("VW-02 | old automatic absence leaves pair, revision and projection untouched", async () => {
  const i = await fixture();
  const {evidence,...legacy} = await read(i);
  await assert.rejects(resolveFolderIntent(legacy), {code:"VAULT_READBACK_EVIDENCE_INVALID"});
  assert.deepEqual(await state(i),unchanged);
});
test("VW-02 | malformed or mismatched evidence cannot establish absence", async () => {
  const i = await fixture();
  const input = await read(i);
  for (const patch of [{version:1},{mediaId:"42"},{folderId:"7"},{creatorId:"other"},{revision:2},
    {pages:1},{rows:4},{pageSizes:[0,3]},{pageSizes:[2,2]},{startOffset:1},{endOffset:4},
    {droppedCount:1},{terminalConfirmed:false},{kind:"FOUND",foundId:"41"},{unknown:true}]) {
    await assert.rejects(resolveFolderIntent({...input,evidence:{...input.evidence,...patch}}),{code:"VAULT_READBACK_EVIDENCE_INVALID"});
  }
  assert.deepEqual(await state(i),unchanged);
  const resolved=await resolveFolderIntent(input);
  assert.equal(resolved.accepted,true);
  assert.deepEqual(await resolveFolderIntent(input),resolved);
  assert.deepEqual(await state(i),{revision:4,present:false,folderIds:[]});
});
test("VW-02 | a new fence supersedes the previous one, including on another PC", async () => {
  const i=await fixture(true);
  const first=await read(i);
  const second=await read({...i,deviceId:"pc-b"},true);
  await assert.rejects(resolveFolderIntent(first),{code:"VAULT_READBACK_FENCE_REQUIRED"});
  await assert.rejects(resolveFolderIntent({...second,deviceId:"pc-a"}),{code:"VAULT_READBACK_FENCE_REQUIRED"});
  await assert.rejects(resolveFolderIntent({...second,evidence:{...second.evidence,foundId:"42"}}),{code:"VAULT_READBACK_EVIDENCE_INVALID"});
  assert.deepEqual(await state(i),unchanged);
  assert.equal((await resolveFolderIntent(second)).accepted,true);
  assert.deepEqual(await state(i),{revision:4,present:true,folderIds:["5"]});
});
test("VW-02 | manual resolution remains independent", async () => {
  const i=await fixture();
  const auto=await read(i);
  assert.equal((await resolveFolderIntent({...i,present:true,resolution:"USER"})).method,"USER");
  await assert.rejects(resolveFolderIntent(auto),{code:"VAULT_RESOLUTION_CONFLICT"});
  assert.deepEqual(await state(i),{revision:4,present:true,folderIds:["5"]});
});
test("VC-03 | deletion fences an old readback and preserves late receipt without projection",async()=>{
  const i=await fixture(true);
  const auto=await read(i,true);
  const own={agencyId:i.agencyId,creatorId:i.creatorId};
  await deleteMediaAssets({...own,db,mediaIds:["41"]});
  await db.creatorMediaAsset.create({data:{...own,mediaId:"41",catalogActive:true,folderIds:["6"]}});
  await assert.rejects(resolveFolderIntent(auto),{code:"VAULT_RESOLUTION_SUPERSEDED"});
  const receipt={...i,results:[{mediaId:"41",revision:3,outcome:"APPLIED",receipt:{status:200}}]};
  const acknowledgement=await settleFolderIntent(receipt);
  assert.equal(acknowledgement.pairs[0].accepted,true);
  assert.equal(acknowledgement.pairs[0].projected,false);
  assert.deepEqual(await settleFolderIntent(receipt),acknowledgement);
  assert.deepEqual(await state(i),{revision:4,present:null,folderIds:["6"]});
});

test("VC-03 | deletion supersedes an unprepared zero-revision capture, including after reuse",async()=>{
  const i={...await fixture(),folderId:"6",mediaIds:["41"]};
  const { snapshotFolderPairs, prepareFolderIntent }=load("vault-folder-pair-authority-service");
  const capture=async()=> (await snapshotFolderPairs(i)).pairs[0].revision;
  const remove=async()=>deleteMediaAssets(i);
  const prepare=async revision=>{
    const gatePermitId=randomUUID();
    await db.$executeRawUnsafe(`INSERT INTO "OfProviderRequestGatePermit" ("permitId","agencyId","creatorId","deviceId","userId",capability,
      "grantedAt","expiresAt","reportUntil","retainUntil")
      SELECT $1,$2,$3,$4,$5,'write',t,t+interval '15 seconds',t+interval '2 minutes',t+interval '1 day'
      FROM (SELECT clock_timestamp() AT TIME ZONE 'UTC' AS t) x`,gatePermitId,i.agencyId,i.creatorId,i.deviceId,i.userId);
    return (await prepareFolderIntent({...i,intentId:randomUUID(),action:"add",expected:[{mediaId:"41",revision}],gatePermitId})).pairs[0];
  };
  const before=await capture();
  assert.equal(before,0);
  await remove();
  assert.equal((await prepare(before)).status,"SUPERSEDED");
  const fresh=await capture();
  assert.ok(fresh>before);
  await remove();
  assert.equal((await prepare(fresh)).status,"SUPERSEDED");
  assert.equal((await prepare(await capture())).status,"GRANTED");
});

test("VW-02 | HTTP strict envelope preserves USER and accepts only versioned automatic evidence",async t=>{
  const i=await fixture();
  const express=require(path.join(root,"node_modules/express"));
  const membership=await db.agencyMember.findFirstOrThrow({where:{userId:i.userId,agencyId:i.agencyId}});
  const app=express();
  app.use(express.json());
  app.use((req,res,next)=>{req.auth={userId:i.userId,agencyId:i.agencyId,deviceId:i.deviceId,membership};next();});
  app.use("/api/server/media-library",require(path.join(root,"src/routes/media-library")));
  const server=app.listen(0,"127.0.0.1");
  await require("node:events").once(server,"listening");
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const post=async (action,values={})=>{
    const body={deviceId:i.deviceId,intentId:i.intentId,folderId:i.folderId,mediaId:i.mediaId,revision:i.revision,protocol:i.protocol,...values};
    const url=`http://127.0.0.1:${server.address().port}/api/server/media-library/${i.creatorId}/folders/authority-v1/${action}`;
    const response=await fetch(url,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)});
    return {status:response.status,data:await response.json()};
  };
  const legacy=await post("resolution-fence");
  assert.equal(legacy.status,426,JSON.stringify(legacy));
  const fence=await post("resolution-fence",{readbackVersion:2});
  assert.equal(fence.status,200,JSON.stringify(fence));
  assert.equal(fence.data.readbackVersion,2);
  const resolution={resolutionFence:fence.data.resolutionFence,resolution:"READBACK",present:false};
  assert.equal((await post("resolve",resolution)).status,400);
  const evidence={version:2,creatorId:i.creatorId,folderId:"5",mediaId:"41",revision:3,
    kind:"COMPLETE",foundId:null,pages:1,rows:0,pageSizes:[0],startOffset:0,endOffset:0,droppedCount:0,terminalConfirmed:true};
  assert.equal((await post("resolve",{...resolution,evidence:{...evidence,wrong:true}})).status,400);
  assert.deepEqual(await state(i),unchanged);
  const confirmed=await post("resolve",{...resolution,evidence});
  assert.equal(confirmed.status,200,JSON.stringify(confirmed));
  assert.deepEqual(confirmed.data.evidence,evidence);
  assert.deepEqual(await state(i),{revision:4,present:false,folderIds:[]});
  assert.equal((await post("resolve",{resolution:"USER",present:true})).status,409);
});

test("VC-05 | unresolved grant never turns an unknown folder field into a negative observation",async()=>{
  const i={...await fixture(),folderId:"7",intentId:randomUUID(),action:"remove",expected:[{mediaId:"41",revision:0}],gatePermitId:randomUUID()};
  const [column]=await db.$queryRawUnsafe(`SELECT 1 FROM information_schema.columns
    WHERE table_schema='public' AND table_name='CreatorMediaAsset' AND column_name='folderMembershipKnown'`);
  if(column) await db.$executeRawUnsafe(`UPDATE "CreatorMediaAsset" SET "folderMembershipKnown"=false
    WHERE "agencyId"=$1 AND "creatorId"=$2 AND "mediaId"='41'`,i.agencyId,i.creatorId);
  await db.$executeRawUnsafe(`INSERT INTO "OfProviderRequestGatePermit" ("permitId","agencyId","creatorId","deviceId","userId",capability,
    "grantedAt","expiresAt","reportUntil","retainUntil")
    SELECT $1,$2,$3,$4,$5,'write',t,t+interval '15 seconds',t+interval '2 minutes',t+interval '1 day'
    FROM (SELECT clock_timestamp() AT TIME ZONE 'UTC' AS t) x`,i.gatePermitId,i.agencyId,i.creatorId,i.deviceId,i.userId);
  const pair=await load("vault-folder-pair-authority-service").prepareFolderIntent(i);
  assert.equal(pair.pairs[0].status,"GRANTED");
  const [pending]=await db.$queryRawUnsafe(`SELECT present FROM "VaultFolderPair" WHERE "agencyId"=$1 AND "creatorId"=$2
    AND "mediaId"='41' AND "folderId"='7'`,i.agencyId,i.creatorId);
  assert.equal(pending.present,null);
});

// NOD_276: exercise the actual routers and Core transaction boundary. Only
// authentication is supplied by the local fixture, no OF endpoint is used.
async function localRoutes(t, i) {
  const express = require("express");
  const membership = await db.agencyMember.findFirstOrThrow({ where: { agencyId:i.agencyId,userId:i.userId } });
  await db.agency.update({where:{id:i.agencyId},data:{trialEndsAt:new Date(Date.now()+86400000)}});
  const devices = [randomUUID(),randomUUID()];
  for(const id of devices) await db.workerDevice.create({data:{id,agencyId:i.agencyId,userId:i.userId,lastSeenAt:new Date()}});
  const app = express();
  app.use(express.json(), (req,res,next)=>{
    req.auth={userId:i.userId,agencyId:i.agencyId,deviceId:devices[Number(req.get("X-PC"))],membership};
    next();
  });
  app.use("/media",require("../../src/routes/media-library"));
  app.use("/writes",require("../../src/routes/programmatic-of-writes"));
  const server=app.listen(0,"127.0.0.1");
  await require("node:events").once(server,"listening");
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  return async (route,body,pc=0)=>{
    const response=await fetch("http://127.0.0.1:"+server.address().port+route,{
      method:"POST",headers:{"Content-Type":"application/json","X-PC":String(pc)},
      body:JSON.stringify({...body,deviceId:devices[pc]})});
    const data=await response.json();
    assert.equal(response.status,200,data.code+" "+data.error);
    return data;
  };
}

for(const intent of [true,false])for(const present of [true,false]){
  test("VW-03 | committed HTTP readback lost, PC2 recovers "+(intent?"intent":"observation")+" "+present,async t=>{
    const i=await fixture(intent), post=await localRoutes(t,i);
    const base="/media/"+i.creatorId+"/folders/authority-v1/";
    const identity={protocol:PROTOCOL,intentId:i.intentId,folderId:i.folderId,mediaId:i.mediaId,revision:i.revision};
    const {resolutionFence}=await post(base+"resolution-fence",{...identity,readbackVersion:2});
    const evidence={version:2,creatorId:i.creatorId,folderId:i.folderId,mediaId:i.mediaId,revision:i.revision,
      kind:present?"FOUND":"COMPLETE",foundId:present?"41":null,pages:1,rows:2,pageSizes:[2],
      startOffset:0,endOffset:2,droppedCount:0,terminalConfirmed:true};
    await post(base+"resolve",{...identity,resolutionFence,present,resolution:"READBACK",evidence});
    const restored=await post(base+"resolution-fence",{...identity,readbackVersion:2},1);
    assert.equal(restored.resolved,true);
    assert.equal(restored.resolutionFence,undefined);
    assert.equal(restored.resolution.method,"READBACK");
    assert.equal(restored.resolution.present,present);
    assert.equal((await state(i)).revision,4);
  });
}

async function listLease(t){
  const i=await fixture(), post=await localRoutes(t,i);
  const params={creatorId:i.creatorId,kind:"VAULT_CREATE_LIST"};
  const reserve=pc=>post("/writes/reserve",{...params,leaseMs:600000,
    payloadFingerprint:"sha256:123456789",idempotencyKey:"vault-create-list:"+i.creatorId+":request"},pc);
  const issued=await reserve(0),id=issued.delivery.id;
  const step=(name,result=issued,body={},pc=0)=>post("/writes/"+id+"/"+name,{...params,
    leaseToken:result.lease.token,leaseRevision:result.lease.revision,...body},pc);
  return {issued,reserve,id,step,i};
}

test("VW-01 | DB clock drives HTTP start, renewal and maintenance despite host skew",async t=>{
  const {issued,id,step,i}=await listLease(t);
  const real=Date.now();
  t.mock.timers.enable({apis:["Date"],now:real+660000});
  assert.equal((await step("start")).delivery.status,"RUNNING");
  const {sweepExpiredProgrammaticWriteLeases}=load("programmatic-of-write-authority-service");
  assert.equal(await sweepExpiredProgrammaticWriteLeases({db,agencyId:i.agencyId,now:new Date()}),0);
  await step("checkpoint",issued,{result:{vaultListPreflight:{ids:[]}}});
  await step("prepare-exact-write",issued,{protocol:"EXACT_OF_RECEIPT_V1"});
  const failed=await step("fail",issued,{failureCode:"write_outcome_unknown"});
  const waited=await step("reconcile",failed,{outcome:"WAIT_FOR_READBACK"});
  for(const [item,ttl] of [[issued,600000],[failed,180000],[waited,180000]]) {
    assert.equal(Date.parse(item.lease.until)-Date.parse(item.lease.serverNow),ttl);
  }
  assert.equal((await db.automationDelivery.findUnique({where:{id}})).writeCommitRevision,1);
});

test("VW-01 | PC2 never extends 30 minute readback limit across takeover or maintenance",async t=>{
  const {issued,reserve,id,step,i}=await listLease(t);
  await step("start");
  await step("prepare-exact-write",issued,{protocol:"EXACT_OF_RECEIPT_V1"});
  await step("fail",issued,{failureCode:"write_outcome_unknown"});
  const original=new Date(Date.now()-29*60000);
  await db.automationDelivery.update({where:{id},data:{writeCommitAt:original,claimUntil:new Date(Date.now()-1000)}});
  const claimed=await reserve(1);
  const waited=await step("reconcile",claimed,{outcome:"WAIT_FOR_READBACK"},1);
  for(const result of [claimed,waited])assert.equal(Date.parse(result.lease.until),original.getTime()+1800000);
  const {sweepExpiredProgrammaticWriteLeases}=load("programmatic-of-write-authority-service");
  await db.automationDelivery.update({where:{id},data:{writeCommitAt:new Date(Date.now()-31*60000)}});
  await sweepExpiredProgrammaticWriteLeases({db,agencyId:i.agencyId,now:new Date(1)});
  const final=await reserve(0);
  assert.equal(final.delivery.result.outcomeState,"UNRESOLVED_DO_NOT_RETRY");
  assert.equal(final.lease,null);
});

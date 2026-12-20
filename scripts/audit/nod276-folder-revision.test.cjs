"use strict";

const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const express = require("express");
const url = process.env.ONLINOD_NATIVE_TEST_DATABASE_URL;
if (!url) {
  test("VC-07 | native PostgreSQL", { skip: "Local Core fixture required" }, () => {});
  return;
}
const target = new URL(url);
assert.ok(["127.0.0.1","localhost","[::1]"].includes(target.hostname) && /^\/onlinod_test_[a-z0-9_]+$/.test(target.pathname));
const db = new (require("@prisma/client").PrismaClient)({ datasourceUrl: url });
require.cache[require.resolve("../../src/prisma")] = { exports: db };
const { scope } = require("./analytics-traffic/fixture.cjs");
const { readFolderState, assertFolderAtCommit, denyBeforeGrant } = require("../../src/services/vault-folder-revision");
const { runDbTransaction } = require("../../src/services/db-transaction-service");
const { deleteMediaAssets } = require("../../src/services/media-library-service");
after(() => db.$disconnect());

async function fixture() {
  const creatorId = randomUUID(), own = { creatorId, agencyId:"a"+creatorId };
  await scope(db, { ...own, userId:"u"+creatorId });
  const generation = randomUUID(), verifiedAt = new Date().toISOString();
  await db.vaultUnsortedSnapshot.create({data:{...own,payload:{
    catalogProof:{version:2,sourceKind:"MESSAGES",generation,jobId:randomUUID(),messagesFolderId:"777",count:2,verifiedAt},
    messagesFolderId:"777", lastFullScanAt:verifiedAt, scan:{status:"COMPLETED",catalogVerified:true},
  }}});
  await db.creatorMediaAsset.createMany({data:["41","42"].map(mediaId=>({...own,mediaId,catalogActive:true,
    catalogGeneration:generation,folderIds:["100"],sortingStatus:"SORTED",folderMembershipKnown:true}))});
  return own;
}
const read = (own,folderId="100",mediaIds=["41","42"]) => readFolderState(db,{...own,folderId,mediaIds});
const edit = (own,data) => db.creatorMediaAsset.updateMany({where:{...own,mediaId:"41"},data});
function grant(own,state) {
  const identity={creatorId:own.creatorId,customOrderId:"order",submissionId:"sub",dialogId:"77"};
  const payload={...identity,actorUserId:"u"+own.creatorId,permissionRequestId:randomUUID(),requestDigest:randomUUID(),
    attemptedMediaIds:["41","42"], folderProof:{...identity,version:1,folderId:state.folderId,
      revision:state.revision,generation:state.generation,mediaIds:["41","42"],multiPage:true,signature:"a".repeat(64)}};
  const binding = {...own,...payload,deviceId:"pc"};
  return {
    attempt:()=>runDbTransaction(db,tx=>assertFolderAtCommit(tx,{...own,payload,sourceDeviceId:"pc"},{executionVaultFolderId:state.folderId})),
    deny:()=>denyBeforeGrant(db,binding,"FOLDER_CHANGED"),
  };
}

test("VC-07 | one statement revision, both move endpoints, ABA and unchanged unrelated usage", async()=>{
  const own=await fixture(), original=await read(own);
  assert.equal(original.revision,"1");
  assert.equal(original.projected,true);
  const other=await read(own,"200");
  const attempt=grant(own,original);
  await edit(own,{sentCount:20});
  assert.deepEqual(await read(own),original);
  await edit(own,{folderIds:["200"]});
  assert.equal((await read(own)).reason,"FOLDER_CONFLICT");
  assert.notEqual((await read(own,"200")).revision,other.revision);
  await edit(own,{folderIds:["100"]});
  assert.notEqual((await read(own)).revision,original.revision);
  await assert.rejects(attempt.attempt(),{reason:"FOLDER_CHANGED"});
  await assert.rejects(attempt.deny(),{reason:"FOLDER_CHANGED",deniedBeforeGrant:true});
  await assert.rejects(attempt.deny(),{reason:"FOLDER_CHANGED",deniedBeforeGrant:true});
  await grant(own,await read(own)).attempt();
});

test("VC-07 | generation, All, missing membership, unresolved pair and R2 deletion", async()=>{
  const own=await fixture();
  await edit(own,{folderMembershipKnown:false});
  assert.equal((await read(own)).reason,"MEMBERSHIP_UNKNOWN");
  await assert.rejects(grant(own,await read(own)).attempt(),{reason:"MEMBERSHIP_UNKNOWN"});
  const all=await read(own,"all");
  assert.equal(all.projected,true);
  await grant(own,all).attempt();
  await edit(own,{folderMembershipKnown:true,catalogGeneration:"old"});
  assert.equal((await read(own,"all")).projected,false);
  await edit(own,{catalogGeneration:all.generation});
  await db.$executeRawUnsafe(`INSERT INTO "VaultFolderPair" ("agencyId","creatorId","mediaId","folderId",revision,present,"activeIntentId")
    VALUES ($1,$2,'99','100',1,true,'pending')`, own.agencyId,own.creatorId);
  assert.equal((await read(own)).reason,"FOLDER_BUSY");
  await db.$executeRawUnsafe(`UPDATE "VaultFolderPair" SET "activeIntentId"=NULL WHERE "creatorId"=$1`,own.creatorId);
  assert.equal((await read(own)).projected,true);
  const unsorted=()=>db.$queryRawUnsafe(`SELECT revision FROM "VaultFolderRevision" WHERE "creatorId"=$1 AND "folderId"=':unsorted'`,own.creatorId);
  const version=await unsorted();
  await deleteMediaAssets({...own,db,mediaIds:["41"]});
  assert.equal((await read(own)).reason,"MEDIA_DELETED");
  assert.deepEqual(await unsorted(),version);
});

test("VC-07 | grant and final denial compete for exactly one identity, rollback leaves neither", async()=>{
  const own=await fixture(), state=await read(own);
  const denied=grant(own,state);
  await assert.rejects(denied.deny(),{deniedBeforeGrant:true});
  await assert.rejects(denied.attempt(),{reason:"FOLDER_CHANGED"});
  const won=grant(own,state);
  await won.attempt();
  await assert.rejects(won.deny(),{code:"CUSTOM_DELIVERY_PERMISSION_REQUEST_CONFLICT"});
  const race=grant(own,state);
  const [grantResult,denyResult]=await Promise.allSettled([race.attempt(),race.deny()]);
  assert.equal(denyResult.status,"rejected");
  assert.equal(grantResult.status==="fulfilled",denyResult.reason.deniedBeforeGrant!==true);
  await assert.rejects(runDbTransaction(db,async tx=>{
    await tx.creatorMediaAsset.updateMany({where:own,data:{folderIds:[]}});
    throw Error("rollback");
  }),/rollback/);
  assert.deepEqual(await read(own),state);
});

test("VC-07 | HTTP state is device-bound and scoped to the current model", async()=>{
  const own=await fixture(), other=await fixture();
  const member=await db.agencyMember.findFirst({where:{agencyId:own.agencyId}});
  const app=express();
  app.use(express.json(),(req,res,next)=>{
    req.auth={agencyId:own.agencyId,membership:member,userId:member.userId,deviceId:"pc"}; next();
  },require("../../src/routes/custom-orders"));
  const server=app.listen(0,"127.0.0.1");
  await require("node:events").once(server,"listening");
  try {
    const post=(patch={})=>fetch("http://127.0.0.1:"+server.address().port+"/ready-deliveries/folder-state",{
      method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({...own,deviceId:"pc",
        folderId:"100",mediaIds:["41","42"],...patch}),
    });
    const response=await post();
    assert.deepEqual(await response.json(),await read(own));
    assert.equal((await post({deviceId:"other"})).status,403);
    assert.ok([403,404].includes((await post(other)).status));
    assert.equal((await post({mediaIds:["41","41"]})).status,400);
  } finally { server.close(); }
});

test("VC-07 | HTTP old client classification, partial pinned set, lost grant response and exact recovery", async()=>{
  const own=await fixture();
  const {agencyId,creatorId}=own;
  const member=await db.agencyMember.findFirst({where:{agencyId}});
  const userId=member.userId,deviceId=randomUUID(),dialogId="777",folderId="100";
  await db.workerDevice.create({data:{agencyId,userId,id:deviceId}});
  await db.$executeRawUnsafe(`UPDATE "Agency" SET "trialEndsAt"=clock_timestamp()+interval '1 hour' WHERE id=$1`,agencyId);
  const {id:customOrderId}=await db.customOrder.create({data:{...own,dialogId,createdByMemberId:member.id,scenario:"test",priceCents:1000}});
  const mediaIds=["41","42"];
  const {vaultSettlementFingerprint}=require("../../src/services/custom-content-pipeline-authority-service");
  const {id:submissionId}=await db.customContentSubmission.create({data:{...own,customOrderId,ofMediaIds:mediaIds,telegramMessageIds:[41,42],
    executionVaultFolderId:folderId,executionProfileRevision:1,executionPinnedAt:new Date(),vaultSettlementFolderId:folderId,
    vaultSettlementProfileRevision:1,vaultSettlementMediaFingerprint:vaultSettlementFingerprint({folderId,profileRevision:1,mediaIds}),
    vaultSettlementConfirmedAt:new Date(),vaultSettlementConfirmedByDeviceId:deviceId,reviewStatus:"APPROVED",reviewedAt:new Date(),reviewedByMemberId:member.id}});
  await db.creatorMediaAsset.updateMany({where:own,data:{source:"CUSTOM",customSubmissionId:submissionId,customOrderId,customFullPriceCents:1000}});
  const app=express();
  app.use(express.json(),(req,res,next)=>{
    req.auth={agencyId,membership:member,userId,deviceId}; next();
  },require("../../src/routes/custom-orders"));
  const server=app.listen(0,"127.0.0.1");
  await require("node:events").once(server,"listening");
  try {
    const post=async(path,body)=> {
      const response=await fetch("http://127.0.0.1:"+server.address().port+"/ready-deliveries/"+path,{
        method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body),
      });
      return {status:response.status,...await response.json()};
    };
    const old={creatorId,deviceId,dialogId,mediaIds:["41"],commitAuthorityVersion:"CUSTOM_MANUAL_V2"};
    const ordinary=await post("preflight",{...old,mediaIds:["99"]});
    assert.equal(ordinary.matched,false,JSON.stringify(ordinary));
    const upgrade=await post("preflight",old);
    assert.equal(upgrade.code,"CUSTOM_DELIVERY_CLIENT_UPGRADE_REQUIRED",JSON.stringify(upgrade));
    const liveProtocol="CUSTOM_MANUAL_LIVE_V1";
    assert.equal((await post("preflight",{...old,folderProofVersion:1})).code,"CUSTOM_DELIVERY_CLIENT_UPGRADE_REQUIRED");
    const fresh=await post("preflight",{...old,folderProofVersion:1,liveProtocol});
    assert.equal(fresh.allow,true,JSON.stringify(fresh));
    const state=await read(own);
    const request={...old,liveProtocol,priceCents:1000,networkRequestId:randomUUID(),permissionRequestId:randomUUID(),folderProof:{
      creatorId,folderId,customOrderId,submissionId,dialogId,mediaIds:old.mediaIds,version:1,signature:"a".repeat(64),
      revision:state.revision,generation:state.generation,multiPage:false,
    }};
    // A change on another PC (ABA) after the last live read must block the
    // stale operation, without consuming the phase or blocking a new identity.
    await edit(own,{folderIds:["200"]});
    await edit(own,{folderIds:["100"]});
    request.requestDigest=(await post("intent-live",request)).requestDigest;
    const stale=await post("commit-live",request);
    assert.equal(stale.code,"CUSTOM_DELIVERY_FOLDER_CONFLICT",JSON.stringify(stale));
    assert.equal(stale.deniedBeforeGrant,true);
    assert.equal(stale.permissionRequestId,request.permissionRequestId);
    const rejected=await post("permission-status",request);
    assert.equal(rejected.stage,"NOT_ISSUED");
    assert.equal(rejected.reason,stale.reason);
    assert.equal((await post("commit-live",request)).stage,"NOT_ISSUED");
    delete request.requestDigest;
    request.permissionRequestId=randomUUID();
    request.networkRequestId=randomUUID();
    request.folderProof.revision=(await read(own)).revision;
    request.requestDigest=(await post("intent-live",request)).requestDigest;
    const first=await post("commit-live",request);
    assert.equal(first.stage,"HELD",JSON.stringify(first));
    assert.equal(first.allow,false);
    await edit(own,{folderIds:[]});
    const replay=await post("permission-status",request);
    assert.equal(replay.allow,false);
    assert.equal(replay.commit?.settlementToken,undefined);
    assert.equal(replay.commit?.writeId,first.commit.writeId,JSON.stringify(replay));
    assert.equal(replay.commit.writeCommitRevision,first.commit.writeCommitRevision);
    const changed=await post("permission-status",{...request,folderProof:{...request.folderProof,revision:"123"}});
    assert.equal(changed.code,"CUSTOM_DELIVERY_PERMISSION_REQUEST_CONFLICT");
    assert.equal(await db.automationDelivery.count({where:{...own,actionType:"CUSTOM_MANUAL_SEND"}}),1);
  } finally {server.close();}
});

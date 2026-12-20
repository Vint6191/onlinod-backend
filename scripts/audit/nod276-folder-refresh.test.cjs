"use strict";
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const path = require("node:path");
const root = process.env.NOD276_REFRESH_ROOT || path.resolve(__dirname, "../..");
const load = name => require(path.join(root, "src/services", name));
const url = process.env.ONLINOD_NATIVE_TEST_DATABASE_URL;
if (!url) {
  test("VC-07 | native PostgreSQL", { skip: "Local Core fixture required" }, () => {});
  return;
}
const target = new URL(url);
assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(target.hostname) && /^\/onlinod_test_[a-z0-9_]+$/.test(target.pathname));
const db = new (require(path.join(root, "node_modules/@prisma/client")).PrismaClient)({ datasourceUrl: url });
require.cache[require.resolve(path.join(root, "src/prisma"))] = { exports: db };
const { scope } = require(path.join(root, "scripts/audit/analytics-traffic/fixture.cjs"));
const express = require("express");
const { once } = require("node:events");
const { PROTOCOL } = load("vault-folder-pair-authority-service");
const mock = (file,fn) => {require.cache[require.resolve(path.join(root,"src",file))]={exports:fn};};
mock("middleware/automation-permissions",{automationCreatorParamRequired:()=> (_req,_res,next)=>next()});
mock("middleware/product-access",{
  requireProductDevice(req,id){assert.equal(id,req.auth.deviceId);},
  requireProductPermission(req,key){assert.equal(key,"content.manage_vault");if(!req.auth.allowed)throw Object.assign(Error("no"),{status:403,code:"DENIED"});},
  currentAccessEpoch(){return 1;}
});
mock("services/execution-access-fence-service",{assertExecutionAccessFence:async i=>assert.equal(i.lock,true)});
const app=express();
app.use(express.json());
const identities=new Map();
app.use((req,_res,next)=>{req.auth=identities.get(req.headers["x-actor"]);next();});
app.use("/",require(path.join(root,"src/routes/media-library")));
const server=app.listen(0,"127.0.0.1"),ready=once(server,"listening");
after(async()=>{server.close();await db.$disconnect();});

async function fixture(){
  await ready;
  const own={agencyId:randomUUID(),creatorId:randomUUID()},userId=randomUUID(),deviceId="pc";
  await scope(db,{...own,userId});
  identities.set(userId,{...own,userId,deviceId,allowed:true});
  const generation=randomUUID(), verifiedAt=new Date().toISOString();
  for(const mediaId of ["41","42","43"]) await db.creatorMediaAsset.create({data:{...own,mediaId,catalogActive:true,catalogGeneration:generation,folderIds:["8"],folderMembershipKnown:false}});
  await db.vaultUnsortedSnapshot.create({data:{...own,payload:{scan:{status:"COMPLETED",catalogVerified:true},lastFullScanAt:verifiedAt,messagesFolderId:"9",catalogProof:{version:2,generation,verifiedAt,jobId:"job",sourceKind:"MESSAGES",messagesFolderId:"9",count:3}}}});
  const body={protocol:PROTOCOL,deviceId,folderId:"5",mediaIds:["41","42"]};
  async function send(extra={},status=200) {
    const res=await fetch("http://127.0.0.1:"+server.address().port+"/"+own.creatorId+"/folders/authority-v1/delivery-refresh",{
      method:"POST",headers:{"content-type":"application/json","x-actor":userId},body:JSON.stringify({...body,...extra})});
    const txt=await res.text();assert.equal(res.status,status,txt);return JSON.parse(txt);
  }
  return {own,userId,generation,send};
}
const attest=s=>({proof:{revision:s.revision,generation:s.generation,signature:"a".repeat(64),count:42,challenge:s.challenge}});
test("VC-07 | current generation unknown membership becomes usable after queued complete read, preserving unrelated media",async()=>{
  const {own,send,generation,userId}=await fixture(),before=await send();
  assert.equal(before.generation,generation);assert.equal(before.projected,false);
  const after=await send(attest(before));
  assert.equal(after.projected,true);assert.notEqual(after.revision,before.revision);
  const all=await db.creatorMediaAsset.findMany({where:own,orderBy:{mediaId:"asc"}});
  assert.deepEqual(all.map(r=>r.folderIds),[["8","5"],["8","5"],["8"]]);
  assert.equal((await send()).projected,true);
  identities.get(userId).allowed=false;
  await send({},403);
});
test("VC-07 | late read does not resurrect a deletion or transfer proof to another folder",async()=>{
 const {own,send}=await fixture(),before=await send();
 await send({...attest(before),folderId:"7"},409);
 await send({...attest(before),mediaIds:["43"]},409);
 await load("media-library-service").deleteMediaAssets({...own,db,mediaIds:["41"]});
 await send(attest(before),409);
 assert.equal(await db.creatorMediaAsset.count({where:{...own,mediaId:"41"}}),0);
 assert.deepEqual((await db.creatorMediaAsset.findFirst({where:{...own,mediaId:"42"}})).folderIds,["8"]);
});

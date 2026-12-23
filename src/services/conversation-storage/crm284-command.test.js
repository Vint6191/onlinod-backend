"use strict";
const {test} = require("node:test");
const assert = require("node:assert/strict");
const {randomUUID} = require("node:crypto");
const {readFileSync} = require("node:fs");
const {join} = require("node:path");
const c = require("./common");
const {lookupReceipt} = require("./receipt-lookup");
const {CrmRepository} = require("./crm-repository");
const id = ms => "cs1:" + ms + ":" + randomUUID();
const ctx = {scopeId:c.scopeId("agency","123"), agencyId:"agency", creatorId:"model", platformCreatorId:"123", deviceId:"pc", actorId:"actor"};
const args = {creatorId:"model", dialogId:"42", patch:{preferredName:"Alice"}, appendNotes:["one note"],baseRevision:0};
const body = {target:"crmProfiles",method:"updateProfile",args:[args],expectedPlatformCreatorId:"123"};

test("CM-01 | command admission uses both inclusive clock edges, receipt syntax has no age restriction", async () => {
  const ms = 1800000000000;
  const db = {$queryRawUnsafe:async sql=>{assert.match(sql,/clock_timestamp/);return [{ms:BigInt(ms)}]}};
  for(const delta of [-86400000,-86399999,0,299999,300000]) {
    const key=id(ms+delta);
    assert.equal(await c.admitCommand(db,key),key);
  }
  for(const delta of [-86400001,300001]) {
    const key=id(ms+delta);
    assert.equal(c.commandSyntax(key),key);
    await assert.rejects(c.admitCommand(db,key),{code:"CONVERSATION_COMMAND_EXPIRED"});
  }
  assert.throws(()=>c.commandSyntax("bad"));
  await assert.rejects(c.admitCommand({$queryRawUnsafe:async()=>[]},id(ms)),{code:"CONVERSATION_CLOCK_UNAVAILABLE"});
});

test("CM-01 | future receipt miss is UNKNOWN, no write, mismatched binding rejected",async()=>{
  let calls=0;
  const runtime={check:async()=>{},db:{crm:{$queryRawUnsafe:async sql=>{calls++; assert.match(sql,/^SELECT/);return []}}}};
  const commandId=id(9900000000000);
  assert.equal((await lookupReceipt(runtime,ctx,{commandId,body})).status,"UNKNOWN");
  await assert.rejects(lookupReceipt(runtime,ctx,{commandId,body:{...body,expectedPlatformCreatorId:"999"}}),{code:"DIALOG_CREATOR_IDENTITY_MISMATCH"});
  assert.equal(calls,1);
});

const url=process.env.NOD284_CRM_TEST_DATABASE_URL;
test("CM-01 | PostgreSQL CRM lost reply, skewed Node, future and past receipt, replay, CAS, single note",{skip:!url&&"NOD284_CRM_TEST_DATABASE_URL required"}, async()=>{
  const target = new URL(url);
  assert.ok(["127.0.0.1","localhost","[::1]"].includes(target.hostname));
  const {PrismaClient}=require("@prisma/client");
  const client = uri => new PrismaClient({datasources:{db:{url:uri}}});
  const admin=client(url), name="crm284_"+randomUUID().replaceAll("-","");
  await admin.$executeRawUnsafe("CREATE DATABASE "+name);
  target.pathname="/"+name;
  const db=client(target.href);
  const saved=Date.now;
  try {
    for(const sql of readFileSync(join(__dirname,"sql/crm-v1.sql"),"utf8").replace(/^\s*--.*$/gm,"").split(";"))
      if(sql.trim())await db.$executeRawUnsafe(sql);
    const repo=new CrmRepository(db,{});
    repo.getPanelSnapshot=async()=>({ok:true,creatorId:ctx.creatorId,dialogId:"42",profile:{revision:1}});
    const runtime={check:async()=>{},db:{crm:db}};
    const [{ms}]=await db.$queryRawUnsafe("SELECT floor(extract(epoch FROM clock_timestamp())*1000)::bigint AS ms");
    const key=id(Number(ms));
    Date.now=()=>Number(ms)-3600000;
    await runHttpChecks(db, repo, key);
    // The response to the first write is intentionally not used for recovery.
    const receipt=await lookupReceipt(runtime,ctx,{body,commandId:key});
    assert.equal(receipt.status,"COMMITTED");
    assert.equal(receipt.result.revision,1);
    assert.equal(receipt.creatorId,"model");
    assert.equal(receipt.dialogId,"42");
    await assert.rejects(lookupReceipt(runtime,{...ctx, deviceId:"other"},{body, commandId:key}),{code:"CONVERSATION_RECEIPT_IDENTITY_CONFLICT"});
    Date.now=()=>Number(ms)+3*86400000;
    assert.equal((await repo.updateProfile(ctx,args,key)).mutation.committedRevision,1);
    for (const delta of [-86400001,3600000]) await assert.rejects(repo.updateProfile(ctx,args,id(Number(ms)+delta)),{code:"CONVERSATION_COMMAND_EXPIRED"});
    const conflict=id(Number(ms));
    await assert.rejects(repo.updateProfile(ctx,args,conflict),{code:"CRM_EDIT_CONFLICT"});
    assert.equal((await lookupReceipt(runtime,ctx,{body,commandId:conflict})).status,"REJECTED");
    assert.deepEqual(await db.$queryRawUnsafe("SELECT revision,(SELECT count(*) FROM crm_note) AS notes FROM crm_profile"),[{revision:1n,notes:1n}]);
    await db.$executeRawUnsafe("DELETE FROM crm_command_receipt WHERE command_id=$1::text",key);
    assert.equal((await lookupReceipt(runtime,ctx,{body,commandId:key})).status,"UNKNOWN");
    assert.deepEqual(await db.$queryRawUnsafe("SELECT revision,(SELECT count(*) FROM crm_note) AS notes FROM crm_profile"),[{revision:1n,notes:1n}]);
  }finally{
    Date.now=saved;
    await db.$disconnect();
    await admin.$executeRawUnsafe("DROP DATABASE "+name);
    await admin.$disconnect();
  }
});

// Mount the production call route. Only the membership/catalog fixture and
// independent panel projection are synthetic. Writes and receipts use Prisma.
async function runHttpChecks(db, repo, key) {
  const express=require("express");
  const {once}=require("node:events");
  const remote=require("./runtime");
  const prismaId=require.resolve("../../prisma"), originalDb=require.cache[prismaId];
  const routeId=require.resolve("../../routes/conversation-storage"), originalRoute=require.cache[routeId];
  const originalRuntime=remote.runtime;
  const membership={
    id:ctx.actorId,userId:"user",agencyId:ctx.agencyId, role:"CHATTER", roleKey:"supervisor",
    assignedCreators:[ctx.creatorId], accessEpoch:1, permissions:{"chats.read":true,"money.view_earnings":false},
  };
  const catalog={
    creatorAccount:{findFirst:async ({where})=>where.id===ctx.creatorId&&where.agencyId===ctx.agencyId
      ?{id:ctx.creatorId,agencyId:ctx.agencyId,remoteId:ctx.platformCreatorId}:null},
    agencyRoleOverride:{findUnique:async()=>null},agencySubPermissionOverride:{findMany:async()=>[]},
  };
  let server;
  try {
    const runtime=Object.assign(Object.create(remote.ConversationRuntime.prototype),{
      check:async()=>{},crm:repo,db:{crm:db},core:db,
    });
    require.cache[prismaId]={id:prismaId,filename:prismaId,loaded:true,exports:catalog};
    delete require.cache[routeId];
    remote.runtime=()=>runtime;
    const app=express();
    app.use(express.json(),(req,_res,next)=>{
      req.auth={membership,agencyId:ctx.agencyId,userId:membership.userId,deviceId:ctx.deviceId};
      next();
    });
    app.use("/api/conversation-storage",require(routeId));
    server=app.listen(0,"127.0.0.1");await once(server,"listening");
    const post=async (input,status=200)=>{
      const response=await fetch("http://127.0.0.1:"+server.address().port+"/api/conversation-storage/creators/model/call",{
        method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(input),
      });
      const data=await response.json();
      assert.equal(response.status,status,JSON.stringify(data));
      return data;
    };
    const identity=await post({target:"scope",method:"getIdentity",args:[{creatorId:ctx.creatorId}]});
    assert.equal(identity.value.crmCommandProtocol,2);
    const update={...body,commandId:key,args:[{...args,intentId:key}]};
    const lookup=(commandId,request=body)=>({target:"receipts",method:"lookupReceipt",args:[{body:request,commandId}],expectedPlatformCreatorId:"123"});
    const future=id(identity.value.dbNowMs+3600000);
    assert.equal((await post(lookup(future))).value.status,"UNKNOWN");
    assert.equal((await post({...body,commandId:future},409)).code,"CONVERSATION_COMMAND_EXPIRED");
    // Same identity racing the first request. A single effect is checked below in SQL.
    const replies=await Promise.all([post(update),post(update)]);
    assert.deepEqual(replies.map(r=>r.value.mutation.committedRevision),[1,1]);
    assert.equal((await post(lookup(key))).value.status,"COMMITTED");
    const changed={...body,args:[{...args,appendNotes:["changed"]}]};
    assert.equal((await post(lookup(key,changed),409)).code,"CONVERSATION_RECEIPT_IDENTITY_CONFLICT");
    membership.permissions["chats.read"]=false;
    assert.equal((await post(lookup(key),403)).code,"CHATS_READ_FORBIDDEN");
  } finally {
    if (server) await new Promise(resolve=>server.close(resolve));
    remote.runtime=originalRuntime;
    if(originalDb)require.cache[prismaId]=originalDb;else delete require.cache[prismaId];
    if(originalRoute)require.cache[routeId]=originalRoute;else delete require.cache[routeId];
  }
}

"use strict";
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const express = require("express");
const sharp = require("sharp");
const url = process.env.ONLINOD_NATIVE_TEST_DATABASE_URL;
if (!url) {
  test("ST-11 | native PostgreSQL", {skip:"Local Core fixture required"}, () => {});
  return;
}
const target = new URL(url);
assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(target.hostname) && /^\/onlinod_test_[a-z0-9_]+$/.test(target.pathname));
const db = new (require("@prisma/client").PrismaClient)({ datasourceUrl: url });
require.cache[require.resolve("../../src/prisma")] = { exports: db };
const { scope } = require("./analytics-traffic/fixture.cjs");
const handler = require("../../src/routes/management-commands").stack.find(r => r.route?.path === "/v1").route.stack.at(-1).handle;
process.env.PUBLIC_BASE_URL = "https://fixture.invalid";
after(() => db.$disconnect());
async function context(t, creator) {
  const key = randomUUID();
  const ids = {userId:"u"+key,agencyId:"a"+key,creatorId:"c"+key};
  await scope(db,ids);
  const membership = await db.agencyMember.findUnique({where:{id:"member-"+ids.agencyId}});
  const app = express();
  app.post("/api/management/commands/v1",express.json({limit:"4400kb"}),(req,res) => {
    req.auth = {...ids,deviceId:"pc-1",membership};
    return handler(req,res);
  });
  const server = await new Promise(resolve => { const s=app.listen(0,"127.0.0.1",()=>resolve(s)); });
  t.after(() => new Promise(r=>server.close(r)));
  const api = "http://127.0.0.1:"+server.address().port+"/api/management/commands/v1";
  const send = async (data,expectedRevision,commandId=randomUUID(),mime="image/png") => {
    const response = await fetch(api,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({
      action:creator ? "creator.avatar" : "account.avatar",commandId,targetId:creator ? ids.creatorId : "",
      payload:{expectedRevision,mimeType:data ? mime : null,dataBase64:data?.toString("base64") ?? null}
    })});
    return {status:response.status,...await response.json()};
  };
  const current = () => (creator ? db.creatorAccount : db.user).findUnique({
    where:{id:creator ? ids.creatorId : ids.userId},select:{avatarUrl:true,avatarRevision:true}
  });
  return {send,current};
}
const image = (colour) => sharp({create:{width:8,height:8,channels:3,background:colour}}).png().toBuffer();
for (const creator of [false,true]) test("ST-11 | "+(creator?"model":"account")+" bad PNG cannot change URL, revision or asset, retry and removal stay exact", async t=>{
  const {send,current}=await context(t,creator);
  const good=await image("#aaff88"), bad=good.subarray(0,8);
  const id=randomUUID();
  const created=await send(good,0,id);
  assert.equal(created.status,200,JSON.stringify(created));
  const previous=await current();
  assert.equal(previous.avatarRevision,1);
  const stored=await db.avatarAsset.findUnique({where:{id:previous.avatarUrl.split("/").pop()}});
  assert.deepEqual(Buffer.from(stored.bytes),good);
  const count=await db.avatarAsset.count(), rejectedId=randomUUID();
  const rejected=await send(bad,1,rejectedId);
  assert.equal(rejected.status,400);
  assert.equal(rejected.code,"AVATAR_INVALID");
  assert.equal(rejected.final,true);
  assert.equal(rejected.commandId,rejectedId);
  assert.equal((await send(bad,1,rejectedId)).code,"AVATAR_INVALID");
  assert.equal((await send(good,0,id)).replayed,true);
  assert.deepEqual(await current(),previous);
  assert.equal(await db.avatarAsset.count(),count);
  assert.equal((await send(good,0)).status,409);
  assert.equal((await send(await image("#1122ee"),1)).status,200);
  assert.equal((await send(null,2)).status,200);
  assert.deepEqual(await current(),{avatarRevision:3,avatarUrl:null});
});
test("ST-11 | forced deadline and resource failure keep old photo, server alive and same ID retryable",async t=>{
  const {send,current}=await context(t,false);
  assert.equal((await send(await image("#eeeeee"),0)).status,200);
  const previous=await current(),count=await db.avatarAsset.count();
  const d=require("../../src/services/avatar-image-decode");
  const original=d.validate;
  const next=await image("#94abff"),id=randomUUID();
  const expired=t.mock.method(d,"validate",(bytes,mime)=>original(bytes,mime,1));
  const response=await send(next,1,id);
  expired.mock.restore();
  assert.equal(response.status,503);
  assert.equal(response.code,"AVATAR_DECODE_TIMEOUT");
  assert.notEqual(response.final,true);
  const stopped=t.mock.method(require("node:child_process"),"spawn",()=>{throw Object.assign(new Error("resource"),{code:"ENOMEM"});});
  const unavailable=await send(next,1,id);
  stopped.mock.restore();
  assert.equal(unavailable.status,503);
  assert.equal(unavailable.code,"AVATAR_UNAVAILABLE");
  assert.notEqual(unavailable.final,true);
  assert.deepEqual(await current(),previous);
  assert.equal(await db.avatarAsset.count(),count);
  assert.equal((await send(next,1,id)).status,200);
  assert.equal((await current()).avatarRevision,2);
});

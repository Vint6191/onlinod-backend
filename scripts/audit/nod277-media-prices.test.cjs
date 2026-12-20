"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const url = process.env.ONLINOD_NATIVE_TEST_DATABASE_URL;

test("ML-01 | metadata PUT and management receipt preserve exact cents on PostgreSQL", {
  skip: !url && "Local Core fixture required"
}, async t => {
  const target = new URL(url);
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(target.hostname) && /^\/onlinod_test_[a-z0-9_]+$/.test(target.pathname));
  const db = new (require("@prisma/client").PrismaClient)({ datasourceUrl:url });
  t.after(() => db.$disconnect());
  require.cache[require.resolve("../../src/prisma")] = { exports: db };
  const { scope } = require("./analytics-traffic/fixture.cjs");
  const own = await scope(db, {agencyId:randomUUID(), creatorId:randomUUID(), userId:randomUUID()});
  const actorMember = await db.agencyMember.findFirst({where:{agencyId:own.agencyId}});
  const {executeManagementCommand} = require("../../src/services/management-command-service");
  const express = require("express"), app = express();
  app.use(express.json(), (req, res, next) => { req.auth = {...own, membership:actorMember}; next(); });
  app.use("/media", require("../../src/routes/media-library"));
  const server = await new Promise(resolve => {const s = app.listen(0,"127.0.0.1",()=>resolve(s));});
  t.after(() => server.close());
  const send = (path,body,method="PUT") => fetch("http://127.0.0.1:"+server.address().port+"/media/"+own.creatorId+"/assets/"+path,
    {method,body:JSON.stringify(body),headers:{"Content-Type":"application/json"}});
  const data = {mediaType:"photo", description:"abc", manualTags:[], visibleBodyParts:[], accessType:"paid", minPrice:1.005, idealPrice:10.075};
  const read = async mediaId => {
    const row = await db.creatorMediaAsset.findUniqueOrThrow({where:{creatorId_mediaId:{creatorId:own.creatorId,mediaId}}});
    return [row.minPriceCents,row.idealPriceCents];
  };
  const command = (metadata, old=null) => ({commandId:randomUUID(), action:"media.metadata",targetId:own.creatorId,
    payload:{mediaId:"52",expectedAssetId:old?.id??null,expectedUpdatedAt:old?.updatedAt??null,metadata}});
  const execute = input => executeManagementCommand({...own,db,actorMember,input});
  await t.test("PUT + query | both prices, limits and unchanged description-only save",async()=>{
    for (const [minPrice,idealPrice,expected] of [[1.005,10.075,[101,1008]], [1.004,0.005,[100,1]], [1.01,10.08,[101,1008]], [0,20000000,[0,2000000000]]]) {
      const saved = await send("51/metadata",{...data,minPrice,idealPrice});
      assert.equal(saved.status,200,await saved.text());
      assert.deepEqual(await read("51"),expected);
      const [item]=(await (await send("query",{mediaIds:["51"]},"POST")).json()).items;
      assert.deepEqual([item.minPrice,item.idealPrice],expected.map(c=>c/100));
      assert.equal((await send("51/metadata",{...data,description:"edited",minPrice:item.minPrice,idealPrice:item.idealPrice})).status,200);
      assert.deepEqual(await read("51"),expected);
      await require("../../src/services/media-library-service").upsertMediaMetadata({...own, db,
        mediaId:"51", input:{description:"text only"}});
      assert.deepEqual(await read("51"),expected);
    }
    for (const minPrice of [-0.001,20000000.001,"1.005",null])
      assert.equal((await send("51/metadata",{...data,minPrice})).status,400);
  });
  await t.test("command | lost response, replay, stale CAS, delete and new incarnation",async()=>{
    const op = command(data), wire = JSON.stringify(op);
    await execute(op);
    const replay = await execute(JSON.parse(wire));
    assert.equal(replay.replayed,true);
    assert.deepEqual(await read("52"),[101,1008]);
    const old = replay.result.item;
    const edits = await Promise.allSettled(["a","b"].map(description=>execute(command({...data,description},old))));
    assert.equal(edits.filter(x=>x.status==="fulfilled").length,1);
    assert.equal(edits.find(x=>x.status==="rejected").reason.code,"MEDIA_METADATA_VERSION_CONFLICT");
    assert.deepEqual(await read("52"),[101,1008]);
    await require("../../src/services/media-library-service").deleteMediaAssets({...own,db,mediaIds:["52"]});
    await db.creatorMediaAsset.create({data:{agencyId:own.agencyId,creatorId:own.creatorId,mediaId:"52",catalogActive:true}});
    await assert.rejects(execute(command(data,old)),{code:"MEDIA_METADATA_VERSION_CONFLICT"});
    assert.deepEqual(await read("52"),[0,0]);
  });
});

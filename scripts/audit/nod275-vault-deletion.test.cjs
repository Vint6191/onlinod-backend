"use strict";
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const path = require("node:path");
const root = process.env.NOD275_DELETE_ROOT || path.resolve(__dirname, "../..");
const load = name => require(path.join(root, "src/services", name));
const url = process.env.ONLINOD_NATIVE_TEST_DATABASE_URL;
if (!url) {
  test("VC-03 | native PostgreSQL", { skip: "Local Core fixture required" }, () => {});
  return;
}
const target = new URL(url);
assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(target.hostname) && /^\/onlinod_test_[a-z0-9_]+$/.test(target.pathname));
const db = new (require(path.join(root, "node_modules/@prisma/client")).PrismaClient)({ datasourceUrl: url });
require.cache[require.resolve(path.join(root, "src/prisma"))] = { exports: db };
const { scope } = require(path.join(root, "scripts/audit/analytics-traffic/fixture.cjs"));
const { deleteMediaAssets, upsertMediaMetadata } = load("media-library-service");
const { runDbTransaction } = load("db-transaction-service");
after(() => db.$disconnect());

async function fixture(live) {
  const creatorId = randomUUID(), own = { creatorId, agencyId: "a" + creatorId };
  await scope(db, { ...own, userId: "u" + creatorId });
  if (live) await db.creatorMediaAsset.create({ data: { ...own, mediaId: "41", catalogActive: true, folderIds: ["5"] } });
  await db.mediaLibraryScanItem.create({ data: { ...own, mediaId: "41", jobId: "job-" + creatorId } });
  await db.vaultUnsortedSnapshot.create({ data: { ...own, payload: { scan: { catalogVerified: true, status:"COMPLETED" } } } });
  await db.$executeRawUnsafe(`INSERT INTO "VaultFolderPair"
    ("agencyId","creatorId","mediaId","folderId",revision,present,"activeIntentId") VALUES ($1,$2,'41','5',3,true,'old')`,
    own.agencyId, creatorId);
  return own;
}
const remove = (own, tx = db) => deleteMediaAssets({ ...own, db: tx, mediaIds: ["41"] });
const pair = own => db.$queryRawUnsafe(`SELECT revision,present,"activeIntentId" FROM "VaultFolderPair"
    WHERE "agencyId"=$1 AND "creatorId"=$2`, own.agencyId, own.creatorId);
const snapshot = async own => (await db.vaultUnsortedSnapshot.findFirst({ where: own })).payload.scan;
for (const live of [false,true]) test(`VC-03 | delete ${live ? "live and staged" : "staged only"} media invalidates catalog and detaches old pair`, async () => {
  const own = await fixture(live), other = await fixture(true);
  assert.equal((await remove(own)).deleted, +live);
  assert.equal(await db.mediaLibraryScanItem.count({ where: own }), 1);
  assert.equal((await snapshot(own)).catalogVerified, false);
  assert.deepEqual(await pair(own), [{ revision: 4, present: null, activeIntentId: null }]);
  assert.equal((await snapshot(other)).catalogVerified, true);
  assert.deepEqual(await pair(other), [{ revision: 3, present: true, activeIntentId: "old" }]);
  assert.equal(await db.creatorMediaAsset.count({ where: other }), 1);
  const fence = load("vault-deletion-authority");
  const first = await fence.deletionRevision(db,own);
  assert.ok(BigInt(first) > 0n);
  const deleted = revision => fence.deletedMediaIds(db, { ...own, params:{deletionRevision: revision} }, ["41","43"]);
  assert.deepEqual(await deleted("0"), new Set(["41"]));
  assert.deepEqual(await deleted(first), new Set());
  assert.deepEqual(await deleted(undefined), new Set(["41"]));
  await remove(own);
  assert.deepEqual(await deleted(first), new Set(["41"]));
  assert.equal(await db.$queryRawUnsafe('SELECT * FROM "VaultAssetDeletion" WHERE "creatorId"=$1',own.creatorId).then(r=>r.length), 1);
});

test("VC-03 | a late metadata write cannot re-create an explicitly deleted item", async () => {
  const own = await fixture(true);
  await remove(own);
  await assert.rejects(upsertMediaMetadata({ ...own, db, mediaId:"41", input:{ description: "late" } }), { code:"MEDIA_METADATA_VERSION_CONFLICT" });
  assert.equal(await db.creatorMediaAsset.count({ where: own }), 0);
});

test("VC-03 | failure before receipt rolls back asset, pair and deletion revision", async () => {
  const own = await fixture(true);
  await assert.rejects(runDbTransaction(db,async tx=>{await remove(own,tx);throw Error("abort");}),/abort/);
  assert.equal((await snapshot(own)).catalogVerified, true);
  assert.equal(await db.creatorMediaAsset.count({ where: own }), 1);
  assert.deepEqual(await pair(own), [{ revision: 3, present: true, activeIntentId: "old" }]);
  assert.equal(await load("vault-deletion-authority").deletionRevision(db,own), "0");
});

async function management(own) {
  const actorMember = await db.agencyMember.findFirst({ where: { agencyId: own.agencyId } });
  const { executeManagementCommand } = load("management-command-service");
  const input = { action:"media.delete", commandId:randomUUID(), targetId:own.creatorId, payload:{mediaIds:["41"]} };
  return () => executeManagementCommand({ ...own, actorMember, db, userId:actorMember.userId, input });
}

async function publish(tx, own, revision, ids, full = false) {
  const { lockCatalog } = load("vault-catalog-authority");
  const catalog = load("vault-catalog-items");
  await lockCatalog(tx,own);
  const [clock] = await tx.$queryRawUnsafe("SELECT clock_timestamp() AS now");
  const job = { ...own, id:randomUUID(), params:{catalogGeneration:randomUUID(),deletionRevision:revision} };
  const rows = ids.map(mediaId => ({ ...own, mediaId, id:randomUUID(), jobId:job.id,
    mediaType:"photo", sortingStatus:"UNSORTED", durationSec:0, seenAt:clock.now,
    folderIds:[],presentFields:["folderIds","mediaType"], createdAt:clock.now,updatedAt:clock.now }));
  if (full) await catalog.stage(tx,rows);
  return catalog.publish(tx, job, clock.now, full ? null : rows);
}

test("VC-03 | committed delete receipt survives loss, rediscovery, late full and incremental pages", async () => {
  const own = await fixture(true);
  const execute = await management(own);
  const first = await execute();
  assert.equal(first.result.deleted,1);
  const { deletionRevision } = load("vault-deletion-authority");
  const revision = await deletionRevision(db,own);
  for (const full of [true,false]) {
    const ids = ["41",full ? "42" : "43"];
    const applied = await runDbTransaction(db,tx=>publish(tx,own,"0",ids,full));
    assert.equal(applied.count,1);
    assert.equal(await db.creatorMediaAsset.count({where:{...own,mediaId:"41"}}),0);
  }
  assert.equal((await runDbTransaction(db,tx=>publish(tx,own,revision,["41"],true))).count,1);
  const current = await db.creatorMediaAsset.findFirst({where:{...own,mediaId:"41"}});
  assert.deepEqual(current.folderIds,[]);
  assert.equal((await runDbTransaction(db,tx=>publish(tx,own,undefined,["41"]))).count,0);
  const replay = await execute();
  assert.equal(replay.replayed,true);
  assert.deepEqual(replay.result,first.result);
  assert.equal(await deletionRevision(db,own),revision);
  assert.equal(await db.creatorMediaAsset.count({where:{...own,id:current.id,catalogActive:true}}),1);
  await assert.rejects(upsertMediaMetadata({...own,db,mediaId:"41",input:{description:"stale"}}),
    {code:"MEDIA_METADATA_VERSION_CONFLICT"});
  const fresh = await upsertMediaMetadata({...own,db,mediaId:"41",expectedAssetId:current.id,input:{description:"new"}});
  assert.equal(fresh.item.description,"new");
});

test("VC-03 | usage proof invalidated only for sources losing facts, including in-flight manifests", async () => {
  const own = await fixture(true);
  await db.creatorMediaAsset.create({ data:{ ...own,mediaId:"42",catalogActive:true,folderMembershipKnown:true } });
  await db.vaultUnsortedSnapshot.updateMany({where:own,data:{itemsCount:2,unsortedCount:2}});
  const coverage = {version:2,latest:{complete:true,delivered:true},fullCoverage:{complete:true},
    completedAt:"2026-02-01T12:00:00.000Z",runs:[{runId:"in-flight"}],expected:{epoch:"sqlite:test"}};
  for (const sourceKey of ["d1","d2"]) {
    await db.creatorMediaUsageSourceState.create({data:{...own,sourceKey,sourceRevision:"1",factProtocol:2,coverage}});
    await db.creatorMediaUsageFact.create({data:{...own,sourceKey,sourceRevision:"1",sourceMessageId:"997",
      mediaId:sourceKey==="d1"?"41":"42",payload:{}}});
  }
  await remove(own);
  assert.deepEqual(await db.vaultUnsortedSnapshot.findFirst({where:own,select:{itemsCount:true,unsortedCount:true}}),
    {itemsCount:1,unsortedCount:1});
  const rows = await db.creatorMediaUsageSourceState.findMany({where:own,orderBy:{sourceKey:"asc"}});
  assert.deepEqual(rows[0].coverage,{version:2,latest:{complete:false,delivered:false,reason:"VAULT_MEDIA_DELETED"},
    expected:coverage.expected,runs:[]});
  assert.deepEqual(rows[1].coverage,coverage);
  const facts = await db.creatorMediaUsageFact.findMany({where:own,select:{mediaId:true}});
  assert.deepEqual(facts,[{mediaId:"42"}]);
});

test("VC-03 | live Custom rejects deletion, archived submission cannot reproject on a new incarnation", async () => {
  const own = await fixture(true);
  const old = await db.customContentSubmission.create({data:{...own,ofMediaIds:["41"]}});
  await db.creatorMediaAsset.updateMany({where:own,data:{source:"CUSTOM",customSubmissionId:old.id}});
  await assert.rejects(remove(own),{code:"MEDIA_LIBRARY_CUSTOM_PIPELINE_OWNED"});
  const { requireCurrentSubmission, deletionRevision } = load("vault-deletion-authority");
  assert.equal(await deletionRevision(db,own),"0");
  assert.equal((await snapshot(own)).catalogVerified,true);
  await db.customContentSubmission.update({where:{id:old.id},data:{pipelineDisposition:"ARCHIVED"}});
  await remove(own);
  const check = submissionId => runDbTransaction(db,tx=>requireCurrentSubmission(tx,{...own,submissionId,mediaIds:["41"]}));
  await assert.rejects(check(old.id),{code:"CUSTOM_CONTENT_LIBRARY_ASSET_DELETED"});
  const current = await db.customContentSubmission.create({data:{...own}});
  await check(current.id);
});

// Hold the first transaction until the second backend is actually waiting on
// the advisory lock. No sleep-based assumptions about scheduling or PC clocks.
async function waitForCatalogWaiter(own) {
  const key = JSON.stringify(["vault-catalog-v1",own.agencyId,own.creatorId]);
  for (let i=0; i<120; i++) {
    const rows = await db.$queryRawUnsafe(`SELECT 1 FROM pg_locks
      WHERE locktype='advisory' AND NOT granted AND objsubid=1
        AND objid::bigint=(hashtext($1)::bigint & 4294967295::bigint) LIMIT 1`,key);
    if (rows.length) return;
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  throw Error("Second writer did not reach the shared catalog lock");
}
for (const deleteFirst of [false,true]) test(`VC-03 | concurrent first publication and delete, ${deleteFirst?"delete":"scan"} commits first`, async () => {
  const own = await fixture(false);
  const execute = await management(own);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const first = runDbTransaction(db, async tx => {
    const outcome = deleteFirst ? await remove(own,tx) : await publish(tx,own,"0",["41"]);
    entered.resolve(outcome);
    await release.promise;
    return outcome;
  });
  first.catch(entered.reject);
  const initial = await entered.promise;
  const second = deleteFirst ? runDbTransaction(db,tx=>publish(tx,own,"0",["41"])) : execute();
  const pending = Promise.all([first,second]);
  try {
    await Promise.race([waitForCatalogWaiter(own),second.then(()=>{throw Error("Catalog lock bypassed");})]);
  } finally {
    release.resolve();
    await pending;
  }
  if (deleteFirst) {
    assert.equal(initial.deleted,0);
    assert.equal((await second).count,0);
  } else {
    assert.equal(initial.count,1);
    assert.equal((await second).result.deleted,1);
  }
  assert.equal(await db.creatorMediaAsset.count({where:own}),0);
  assert.equal(await load("vault-deletion-authority").deletionRevision(db,own),"1");
});

test("VC-03 | two PCs retrying one command commit a single revision", async () => {
  const own = await fixture(true);
  const execute = await management(own);
  const results = await Promise.all([execute(),execute()]);
  assert.deepEqual(results.map(row=>row.replayed).sort(),[false,true]);
  assert.deepEqual(results.map(row=>row.result.deleted),[1,1]);
  assert.equal(await load("vault-deletion-authority").deletionRevision(db,own),"1");
});

test("VC-03 | a late usage page must restart, replayed facts stay inactive until rediscovery", async () => {
  const own = await fixture(true);
  const { replaceUsageSources } = load("media-library-service");
  const { hashCanonicalJson } = load("realtime-receipt-hash");
  const sourceKey="paged", localRevision="proof1", capturedAt="2026-10-21T10:00:00.000Z";
  const runId = require("node:crypto").createHash("sha256").update(JSON.stringify([sourceKey,localRevision])).digest("hex");
  function page(pageNumber, previousHash, mediaId) {
    const facts=[{messageId:String(pageNumber),mediaId,sentCount:1,soldCount:0,notOpenedCount:1,
      freeCount:0,revenueCents:0,uniqueBuyers:0,lastSoldAt:null}];
    return {protocolVersion:2,sourceKey,sourceRevision:localRevision,capturedAt,
      coverage:{version:1,complete:true,localRevision,messageCount:2,oldestMessageAt:capturedAt,newestMessageAt:capturedAt},
      facts,factPage:{runId,pageNumber,previousHash,pageHash:hashCanonicalJson(facts),done:pageNumber===2,
        ...(pageNumber===2?{totalFacts:2}:{})}};
  }
  const first=page(1,null,"41"), last=page(2,first.factPage.pageHash,"42");
  const send = source=>replaceUsageSources({...own,db,sources:[source]});
  const asset = ()=>db.creatorMediaAsset.findFirst({where:{...own,mediaId:"41"},select:{catalogActive:true,sentCount:true}});
  await send(first);
  await remove(own);
  await assert.rejects(send(last),{code:"MEDIA_USAGE_FACT_RUN_RESTART_REQUIRED"});
  assert.equal(await asset(),null);
  await send(first);
  await send(last);
  assert.deepEqual(await asset(),{catalogActive:false,sentCount:1});
  const latest = await load("vault-deletion-authority").deletionRevision(db,own);
  await runDbTransaction(db,tx=>publish(tx,own,latest,["41"],true));
  assert.deepEqual(await asset(),{catalogActive:true,sentCount:1});
});

test("ML-02 | late usage, delayed metadata and command replay do not reactivate deleted IDs", async () => {
  const own = await fixture(true);
  const {getMediaMetadata,searchMediaLibrary,replaceUsageSources,listStorylines,deleteMediaAssets} = load("media-library-service");
  const {executeManagementCommand} = load("management-command-service");
  const actorMember = await db.agencyMember.findFirst({where:{agencyId:own.agencyId}});
  const metadata = {mediaType:"photo",description:"sunrise",manualTags:["sunrise"],visibleBodyParts:[],
    minPrice:0,idealPrice:0,accessType:"free",storylineName:"sunrise"};
  const send = (commandId,mediaId,expected=null) => executeManagementCommand({...own,db,actorMember,userId:actorMember.userId,
    input:{action:"media.metadata",targetId:own.creatorId,commandId,payload:{mediaId,metadata,
      expectedAssetId:expected?.id??null,expectedUpdatedAt:expected?.updatedAt??null}}});
  const query = () => getMediaMetadata({...own,db,mediaIds:["41","42","43"]});
  const search = () => searchMediaLibrary({...own,db,query:"sunrise",limit:1});
  const oldId=randomUUID();
  await send(randomUUID(),"41");
  const old=(await send(oldId,"42")).result.item;
  for(let i=0;i<2;i++) await deleteMediaAssets({...own,db,mediaIds:["41","42"]});
  await assert.rejects(send(randomUUID(),"42"),{code:"MEDIA_METADATA_VERSION_CONFLICT"});
  assert.deepEqual((await search()).items,[]);
  assert.deepEqual((await listStorylines({...own,db})).storylines,[]);
  await send(randomUUID(),"43");
  const facts=[{messageId:"1",mediaId:"42",sentCount:1,soldCount:0,notOpenedCount:1,freeCount:0,
    revenueCents:0,uniqueBuyers:0,lastSoldAt:null}];
  const sourceKey="late42",localRevision="r42",capturedAt="2026-10-21T10:00:00.000Z";
  const runId = require("node:crypto").createHash("sha256").update(JSON.stringify([sourceKey,localRevision])).digest("hex");
  await replaceUsageSources({...own,db,sources:[{protocolVersion:2,sourceKey,sourceRevision:localRevision,capturedAt,
    coverage:{version:1,complete:true,localRevision,messageCount:1,oldestMessageAt:capturedAt,newestMessageAt:capturedAt},
    facts,factPage:{runId,pageNumber:1,previousHash:null,pageHash:load("realtime-receipt-hash").hashCanonicalJson(facts),done:true,totalFacts:1}}]});
  assert.equal(await db.creatorMediaAsset.count({where:{...own,mediaId:"42",catalogActive:false,sentCount:1}}),1);
  assert.equal((await send(oldId,"42")).resultUnavailable,true);
  assert.deepEqual((await query()).items.map(r=>r.onlyfansMediaId),["43"]);
  assert.deepEqual((await query()).deletedMediaIds,["41","42"]);
  // Simulate stale metadata retained in an inactive projection. The SQL count
  // and first page must both exclude it, while a pre-scan edit is visible.
  await db.creatorMediaAsset.updateMany({where:{...own,mediaId:"42"},data:{
    description:"sunrise",metadataUpdatedAt:new Date("2020-01-01"),lastSeenAt:new Date("2099-01-01"),storylineName:"stale"}});
  const visible=await search();
  assert.equal(visible.count,1); assert.equal(visible.items[0].mediaId,"43");
  assert.deepEqual((await listStorylines({...own,db})).storylines,[]);
  const revision=await load("vault-deletion-authority").deletionRevision(db,own);
  await runDbTransaction(db,tx=>publish(tx,own,revision,["42"],true));
  const next=(await query()).items[0];
  assert.notEqual(next.id,old.id);
  assert.equal((await send(oldId,"42")).resultUnavailable,true);
  await assert.rejects(send(randomUUID(),"42",old),{code:"MEDIA_METADATA_VERSION_CONFLICT"});
  assert.equal((await send(randomUUID(),"42",next)).result.item.id,next.id);
});

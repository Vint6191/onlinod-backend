"use strict";
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { once } = require("node:events");
const { resolve } = require("node:path");
const root = process.env.NOD277_HISTORY_ROOT || resolve(__dirname, "../..");
const load = name => require(resolve(root, name));
const url = process.env.ONLINOD_NATIVE_TEST_DATABASE_URL;
if (!url) {
  test("DM-06 | PostgreSQL history", { skip: "Requires local migrated Core with CREATEDB" }, () => {});
  return;
}
const target = new URL(url);
assert.ok(["127.0.0.1","localhost","[::1]"].includes(target.hostname) && /^\/onlinod_test_[a-z0-9_]+$/.test(target.pathname));
process.env.DATABASE_URL = url;
const dialogDb = "history277_" + randomUUID().replaceAll("-", "");
target.pathname = "/" + dialogDb;
process.env.DIALOGS_DATABASE_URL = target.href;
target.pathname += "_unused";
process.env.CRM_DATABASE_URL = target.href;
const db = load("src/prisma");
const c = load("src/services/conversation-storage/common");
const { getDatabases } = load("src/services/conversation-storage/databases");
const { withFixtureAuthorities } = load("scripts/test-support/phase2-postgres-integration-authority");
const { install } = load("scripts/database/install-conversation-stores");
const { runRootCommit } = load("src/services/db-commit-kernel");
const { publishCanonicalSales } = load("src/services/creator-entity-change-service");
const express = load("node_modules/express");
const agencyId = randomUUID(), creatorId = randomUUID(), other = randomUUID(), userId = randomUUID(), deviceId = randomUUID();
const scope = { agencyId, creatorId }, createdAt = new Date("2026-12-15T10:00:00Z");
const scopeId = c.scopeId(agencyId, "100");
let server, stores, owner;
const end = (dialogId, terminal = "FAN_DELETED", generation = 3) => ({
  ...scope, dialogId, generation, status: "UNAVAILABLE", lastError: "DIALOG_TERMINAL:" + terminal,
  dialogRetryState: { generation, usageDialogId: dialogId, knownCount: 1, terminal },
});
const evidence = (creatorMediaIds, excludedMediaIds = []) => ({ version: 1, complete: true, creatorMediaIds, excludedMediaIds });
async function message(dialog, id, ids, proof, amount = 1001) {
  const archive = stores.dialogs;
  await archive.$executeRawUnsafe("INSERT INTO dialog_archive_thread(scope_id,dialog_id,platform_fan_id) VALUES($1,$2,$2) ON CONFLICT DO NOTHING", scopeId, dialog);
  await archive.$executeRawUnsafe(`INSERT INTO dialog_archive_message(scope_id,dialog_id,message_id,platform_creator_id,
    platform_fan_id,platform_author_id,created_at,sender,price_cents,provider_opened,data,content_hash,storage_bytes,revision)
    VALUES ($1,$2,$3,'100',$2,'100',$4,'creator',$5,true,$6::jsonb,'fixture',100,1)`, scopeId, dialog, id, createdAt, amount,
    JSON.stringify({ mediaIds: ids, mediaEvidence: proof, moneyVersion: 2, providerOpened: true }));
}
async function payment(messageId, status, category = "messages", model = creatorId) {
  const id = randomUUID(), own = { creatorId: model, agencyId };
  await runRootCommit(db, async ({ tx }) => {
    await load("src/services/earnings-generation-service").lock(tx, model);
    await tx.creatorSale.create({ data: { ...own, id, externalTransactionId: id, fanOnlyFansUserIdAtEvent: "42",
      saleType:"MESSAGE", messageId, eventFingerprint:c.hash(id), netCents:0, transactionStatus:status, purchasedAt:createdAt } });
    if (status !== "unknown") await tx.creatorEarningsLedgerEntry.create({ data: { ...own, transactionId:id, category, status,
      occurredAt:createdAt, observedAt:createdAt, netCents:0n, fanOnlyFansUserId:"42" } });
    await publishCanonicalSales({ db:tx, ...own, saleIds:[id] });
  });
  return id;
}
before(async () => {
  await db.$executeRawUnsafe("CREATE DATABASE " + dialogDb);
  stores = getDatabases();
  await install(stores.dialogs, "dialogs");
  await withFixtureAuthorities(db, { team:true, creator:true }, async tx => {
    await tx.agency.create({ data:{id:agencyId,name:"DM-06"} });
    await tx.user.create({ data:{id:userId,email:userId+"@example.test",passwordHash:"fixture"} });
    owner = await tx.agencyMember.create({ data:{ agencyId, userId, role:"OWNER", roleKey:"owner", assignedCreators:"all" } });
    await tx.workerDevice.create({ data:{ agencyId, userId, id:deviceId } });
    await tx.creatorAccount.createMany({ data:[creatorId,other].map((id,i) =>
      ({ id, agencyId, displayName:id, remoteId:String(100+i), status:"READY" })) });
  });
  await stores.dialogs.$executeRawUnsafe(`INSERT INTO dialog_archive_scope(scope_id,agency_id,platform,platform_creator_id,epoch)
    VALUES($1,$2,'onlyfans','100','e')`, scopeId, agencyId);
  await message("43","99",["21"],evidence(["21"]),null);
  await message("42","98",["21"],evidence(["21"]));
  await message("42","14",["22"]);
  await message("42","13",["21","23"],evidence(["21"],["701"]));
  await message("42","12",["22","21"],evidence(["21","22"],["702"]));
  await message("42","11",[],evidence([],["703"]));
  await message("43","12",["21"],evidence(["21"]));
  await message("44","12",["21"],evidence(["21"]));
  await message("45","12",["21"],evidence(["21"]));
  const app = express();
  app.use(express.json());
  app.use((req,res,next) => {
    const role = req.get("x-test-role");
    const membership = role === "owner" ? owner : { ...owner, role:"CHATTER",roleKey:"chatter",
      permissions:{"chats.read":role === "chat","money.view_earnings":false} };
    req.auth = { userId,agencyId,deviceId,membership,accessEpoch:owner.accessEpoch,memberId:owner.id };
    next();
  });
  app.use(load("src/routes/conversation-storage"));
  server = app.listen(0,"127.0.0.1");
  await once(server,"listening");
});
after(async () => {
  server?.close();
  if (stores) {
    await Promise.all(Object.values(stores).map(client => client.$disconnect()));
    await db.$executeRawUnsafe("DROP DATABASE " + dialogDb);
  }
  await db.$disconnect();
});
async function read(status, input = {}, role = "owner", expected = 200) {
  const res = await fetch("http://127.0.0.1:"+server.address().port+"/creators/"+creatorId+"/call",{
    method:"POST",headers:{"Content-Type":"application/json","x-test-role":role},
    body:JSON.stringify({ target:"readModels",method:"listVaultSalesRows",args:[{ creatorId,status,...input }] }),
  });
  const data = await res.json();
  assert.equal(res.status,expected,JSON.stringify(data).slice(0,300));
  return expected === 200 ? data.value : data.code;
}
test("DM-06 | HTTP, mixed and excluded-only history, exact proof coverage", async () => {
  const page = await read("EXCLUDED_FAN_MEDIA",{limit:1});
  assert.equal(page.count,2);
  assert.deepEqual(page.rows.map(r => [r.message_id,r.excluded_fan_media_count,r.opened]),[["12",1,1]]);
  assert.ok(!JSON.stringify(page).includes("702"));
  assert.deepEqual((await read("EXCLUDED_FAN_MEDIA",{offset:1})).rows.map(r => r.media_ids_json),["[]"]);
  assert.equal((await read("EXCLUDED_FAN_MEDIA",{assetId:"703"})).count,0);
  assert.equal((await read(null)).count,8);
  assert.equal((await read("SOLD")).count,7);
  assert.equal((await read("UNKNOWN")).count,1);
});
test("DM-06 | partial ID coverage and old rows, excluding unknown price alone", async () => {
  const page = await read("UNRESOLVED_MEDIA");
  assert.deepEqual(page.rows.map(r => [r.message_id,r.unresolved_media]),[["14",true],["13",true]]);
  assert.equal((await read("UNRESOLVED_MEDIA",{assetId:"23"})).count,1);
});
test("DM-06 | current terminal generation and exact dialog, stable continuation and recovery", async () => {
  const run = await db.dialogScanRun.create({ data:{ ...scope, dialogId:"__dialog_discovery__",mode:"full",
    generation:3,status:"COMPLETED",completedAt:createdAt,pagesProcessed:1,progress:{hasMore:false,dialogsFound:3} } });
  await db.dialogScanState.createMany({ data:[end("42"),end("43","FAN_BLOCKED"),end("44","FAN_DELETED",2),end("45","ACCESS_CLOSED")] });
  const page = await read("DELETED_USER",{limit:1});
  assert.equal(page.rows.length,1);
  assert.ok(page.nextCursor && page.hasMore && !page.countExact);
  const next = { cursor:page.nextCursor,offset:page.nextOffset };
  const rest = await read("DELETED_USER",next);
  assert.deepEqual([...page.rows,...rest.rows].map(r => [r.dialog_id,r.buyer_deleted,r.opened]),Array(4).fill(["42",true,1]));
  assert.equal(new Set([...page.rows,...rest.rows].map(r => r.message_id)).size,4);
  assert.equal(await read("DELETED_USER",{...next,assetId:"22"},"owner",400),"VAULT_SALES_CURSOR_INVALID");
  await db.dialogScanState.updateMany({where:{...scope,dialogId:"42"},data:{status:"READY"}});
  assert.equal((await read("DELETED_USER")).rows.length,0);
  assert.equal(await read("DELETED_USER",next,"owner",409),"VAULT_SALES_EVIDENCE_CHANGED");
  await db.dialogScanRun.update({where:{id:run.id},data:{generation:4}});
  assert.equal(await read("DELETED_USER",next,"owner",409),"VAULT_SALES_EVIDENCE_CHANGED");
});
test("DM-06 | five bounded batches, empty intermediate page advances by last inspected key", async () => {
  await db.dialogScanRun.create({data:{...scope,dialogId:"__dialog_discovery__",mode:"full",generation:5,status:"COMPLETED",
    completedAt:createdAt,pagesProcessed:1,progress:{hasMore:false,dialogsFound:1001}}});
  const keys = Array.from({length:1001},(_,i)=>String(50000+i));
  await db.dialogScanState.createMany({ data:keys.map(id => end(id,"FAN_DELETED",5)) });
  await message(keys.at(-1),"1",["28"],evidence(["28"]));
  const page = await read("DELETED_USER");
  assert.deepEqual(page.rows,[]);
  assert.ok(page.hasMore && !page.countExact && page.nextCursor);
  const next = await read("DELETED_USER",{cursor:page.nextCursor,offset:0});
  assert.deepEqual(next.rows.map(r => r.dialog_id),[keys.at(-1)]);
  assert.equal(next.hasMore,false);
});
test("DM-06 | multiple payments, active refund, cancelled refund and no invented missing row", async () => {
  await payment("12","done");
  const id = await payment("12","undo");
  await payment("13","done");
  await payment("14","undo","tips");
  await payment("98","unknown");
  await payment("98","undo","messages",other);
  await payment("999","undo");
  const page = await read("REFUNDED");
  assert.deepEqual(page.rows.map(r => [r.dialog_id,r.message_id,r.refunded,r.opened]),[["42","12",true,1]]);
  assert.equal(page.countExact,false);
  await runRootCommit(db,async ({tx})=>{
    await load("src/services/earnings-generation-service").lock(tx,creatorId);
    await tx.creatorEarningsLedgerEntry.updateMany({where:{...scope,transactionId:id},data:{status:"done"}});
  });
  assert.deepEqual((await read("REFUNDED")).rows,[]);
});
test("DM-06 | denied money, denied chat and removed statuses fail explicitly", async () => {
  assert.equal(await read("REFUNDED",{canViewMoney:true},"chat",403),"MONEY_VIEW_FORBIDDEN");
  const allowed = await read(null,{},"chat");
  assert.ok(!allowed.supportedFilters.includes("REFUNDED"));
  assert.ok(!allowed.rows.some(r=>r.refunded));
  assert.ok(allowed.rows.every(r=>r.price === null && r.price_cents === null && r.revenue_restricted === true));
  assert.ok((await read("SOLD",{},"chat")).rows.every(r=>r.offer_status === "SOLD"));
  assert.equal(await read(null,{},"denied",403),"CHATS_READ_FORBIDDEN");
  for (const status of ["INVALID","DELETED_MESSAGE","UNRESOLVED_MESSAGE"]) {
    assert.equal(await read(status,{},"owner",400),"VAULT_SALES_FILTER_UNAVAILABLE");
  }
});
test("DM-06 | active generation replaces legacy refunds, revoked link and unavailable proof", async () => {
  const legacy = await payment("13","undo");
  const id = await payment("14","undo");
  const generation = randomUUID();
  await runRootCommit(db,async ({tx})=>{
    await load("src/services/earnings-generation-service").lock(tx,creatorId);
    await tx.creatorEarningsGeneration.create({data:{ ...scope,id:generation,runId:generation,state:"ACTIVE",phase:"READY",
      fromAt:createdAt,throughAt:createdAt,snapshotAt:createdAt,publishedAt:createdAt,fullScan:true }});
    await tx.creatorEarningsGenerationEntry.createMany({data:[legacy,id].map(transactionId=>({
      generation,transactionId,category:"messages",occurredAt:createdAt,observedAt:createdAt,
      netCents:0,status:transactionId===legacy?"done":"undo",fanOnlyFansUserId:"42" }))});
    await tx.creatorEarningsLedgerProof.create({data:{ ...scope,generation,activeGeneration:generation,fromAt:createdAt,
      throughAt:createdAt,proofPolicyVersion:3 }});
  });
  const page = await read("REFUNDED");
  assert.deepEqual(page.rows.map(r=>r.message_id),["14"]);
  await db.creatorMediaSaleLink.update({where:{saleId:id},data:{proofActive:false}});
  const missing = await read("REFUNDED");
  assert.deepEqual(missing.rows,[]);
  assert.equal(missing.countExact,false);
  await runRootCommit(db,async ({tx})=>{
    await load("src/services/earnings-generation-service").lock(tx,creatorId);
    await tx.creatorEarningsLedgerProof.update({where:{creatorId},data:{proofPolicyVersion:0}});
  });
  assert.equal(await read("REFUNDED",{},"owner",409),"VAULT_SALES_EVIDENCE_UNAVAILABLE");
});

"use strict";
const { test, after, before } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { once } = require("node:events");
const path = require("node:path");
const root = process.env.NOD277_SALES_ROOT || path.resolve(__dirname, "../..");
const url = process.env.ONLINOD_NATIVE_TEST_DATABASE_URL;
if (!url) {
  test("VS-03, MU-06 | native PostgreSQL", { skip: "Migrated local Core fixture required" }, () => {});
  return;
}
const target = new URL(url);
assert.ok(["127.0.0.1","localhost","[::1]"].includes(target.hostname) && /^\/onlinod_test_[a-z0-9_]+$/.test(target.pathname));
process.env.DATABASE_URL = url;
const load = file => require(path.join(root, file));
if (process.env.NOD277_SALES_COST === "1") process.env.PRISMA_QUERY_LOG = "1";
const db = load("src/prisma");
const { withFixtureAuthorities } = load("scripts/test-support/phase2-postgres-integration-authority");
const express = load("node_modules/express");
const { deleteMediaAssets } = load("src/services/media-library-service");
const agencyId = randomUUID(), userId = randomUUID(), deviceId = randomUUID();
const creators = Array.from({ length: 11 }, () => randomUUID());
const timestamp = new Date("2026-12-14T10:00:00.391Z");
let server, membership, restricted;
const viewer = randomUUID(), otherDevice = randomUUID();
before(async () => {
  await withFixtureAuthorities(db, { team: true, creator: true }, async tx => {
    await tx.agency.create({ data: { id: agencyId, name: "VS-03" } });
    await tx.user.create({ data: { id: userId, email: userId + "@example.test", passwordHash: "fixture" } });
    membership = await tx.agencyMember.create({ data: { agencyId, userId, role: "OWNER", roleKey: "owner", assignedCreators: "all" } });
    await tx.workerDevice.create({ data: { agencyId, userId, id: deviceId } });
    await tx.user.create({ data: { id: viewer, email: viewer + "@example.test", passwordHash: "fixture" } });
    restricted = await tx.agencyMember.create({ data: { agencyId, userId: viewer, role: "OPERATOR", roleKey: "chatter", assignedCreators: "all" } });
    await tx.workerDevice.create({ data: { agencyId, userId: viewer, id: otherDevice } });
    await tx.creatorAccount.createMany({ data: creators.map(id => ({ id, agencyId, displayName: id, status: "READY" })) });
  });
  const app = express();
  app.use(express.json());
  app.use((req,res,next) => {
    req.auth = { userId, agencyId, deviceId, membership, accessEpoch: membership.accessEpoch, memberId: membership.id };
    if (req.get("x-viewer")) req.auth = { userId: viewer, agencyId, deviceId: otherDevice, membership: restricted,
      accessEpoch: restricted.accessEpoch, memberId: restricted.id };
    next();
  });
  app.use("/vault", load("src/routes/vault-directory"));
  app.use("/library", load("src/routes/media-library"));
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
});
after(async () => { server?.close(); await db.$disconnect(); });

const { sourceKey } = load("src/services/media-financial-projection-service");
const sold = new Date("2026-10-01T01:00:00.000Z");
function fixture(index, viewOnly = false) {
  const creatorId = creators[index], scope = { creatorId, agencyId };
  const request = async (prefix, path, body) => {
    const res = await fetch("http://127.0.0.1:" + server.address().port + "/" + prefix + "/" + creatorId + "/" + path, {
      method: body ? "POST" : "GET", body: JSON.stringify(body), headers: { "Content-Type": "application/json", ...(viewOnly ? { "x-viewer": "limited" } : {}) },
    });
    const data = await res.json();
    assert.equal(res.status, 200, JSON.stringify(data).slice(0, 350));
    return data;
  };
  // Fixture represents the persisted effective projection. Deliberately poison
  // the pre-upgrade rollup dates to exercise the read contract before a rescan.
  async function message(dialogId, messageId, ids, { at = sold, net = 803, manifest = true } = {}) {
    const source = { ...scope, sourceKey: sourceKey(creatorId, dialogId) };
    const canonical = { ...source, dialogId, messageId };
    if (at) await db.creatorMediaMessageFinancialState.create({ data: {
      ...canonical, proofActive: true, dirty: false, purchasedAt: at, version: "1", netCents: net,
    } });
    if (manifest) await db.creatorMediaMessageEvidence.create({ data: { ...canonical, dirty: false, pendingFacts: false,
      manifestHash: "v1", creatorMediaIds: [...ids].sort(), excludedMediaIds: ["999"] } });
    for (const [i, mediaId] of [...ids].sort().entries()) {
      const data = { soldCount: 1, sentCount: 1, revenueCents: Math.floor(net / ids.length) + Number(i < net % ids.length),
        revenueUnknownCount: net === null ? 1 : 0, lastSoldAt: timestamp };
      const update = { ...Object.fromEntries(Object.entries(data).filter(([k]) => k !== "lastSoldAt").map(([k,v]) => [k, { increment: v }])) };
      const asset = await db.creatorMediaAsset.upsert({
        where: { creatorId_mediaId: { creatorId, mediaId } },
        create: { ...scope, mediaId, mediaType: mediaId === "101" ? "video" : "photo", catalogActive: true, ...data }, update,
      });
      const identity = { creatorId, mediaId, sourceKey: source.sourceKey };
      await db.creatorMediaUsageContribution.upsert({
        where: { creatorId_sourceKey_mediaId: identity },
        create: { ...source, mediaId, assetId: asset.id, sourceRevision: "1", factBaseline: { legacyPending: false }, ...data }, update,
      });
      await db.creatorMediaUsageFact.create({ data: { ...source, mediaId, sourceMessageId: messageId, purchased: true,
        sourceRevision: "1", payload: { messageId, mediaId, allocationCount: ids.length, allocationIndex: i, ...data } } });
    }
    return source;
  }
  return { scope, message, summary: async () => (await request("library", "sales/summary")).summary,
    page: (body = {}) => request("library", "sales/assets", body),
    info: (body = {}) => request("vault", "intelligence", { coverageVersion: 2, mediaIds: ["101", "102"], ...body }) };
}

test("VS-03 | HTTP summaries, filtering, partial deletion and reuse of a media ID", async () => {
  const { scope, message, summary, page, info } = fixture(0);
  await message("42", "11", ["102", "101"]);
  const directory = await info();
  for (const value of [directory.summary, await summary(), await summary()]) {
    assert.equal(value.totalSales, 1);
    assert.equal(value.opened, 1);
    assert.equal(value.uniqueBuyers, 1);
    assert.equal(value.soldAssets, 2);
    assert.equal(value.knownNetCents, 803);
    assert.equal(value.salesVersion, 2);
    assert.equal(value.saleCountsComplete, true);
    assert.equal(value.lastSaleAt, sold.toISOString());
    assert.equal(value.saleTimeComplete, true);
  }
  for (const rows of [(await page()).items, directory.topAssets, directory.analytics]) {
    assert.deepEqual(rows.map(row => [row.bundleSaleCount, row.lastSoldAt, row.knownNetCents]), [[1,sold.toISOString(),402],[1,sold.toISOString(),401]]);
  }
  assert.equal((await page({ mediaType: "photo" })).items[0].bundleSaleCount, 1);
  await deleteMediaAssets({ db, ...scope, mediaIds: ["101"] });
  await db.creatorMediaAsset.create({ data: { ...scope, mediaId: "101", catalogActive: true } });
  assert.equal((await page()).items[0].bundleSaleCount, 1);
  assert.equal((await summary()).knownNetCents, 401);
  assert.equal((await summary()).totalSales, 1);
  await deleteMediaAssets({ db, ...scope, mediaIds: ["102"] });
  assert.equal((await summary()).totalSales, 0);
});

test("VS-03 | distinct source + message, mixed sales, refund, unpriced, separate creator, allocation indices", async () => {
  const { scope, message, summary, page } = fixture(1);
  await fixture(2).message("42", "11", ["101"]);
  await message("42", "11", ["103","102","101"], { net: 1001, manifest: false });
  await message("42", "12", ["101"], { net: 0 });
  await message("43", "11", ["101"], { net: null });
  const s = await summary();
  assert.equal(s.totalSales, 3);
  assert.equal(s.uniqueBuyers, 2);
  assert.equal(s.knownNetCents, 1001);
  assert.deepEqual((await page()).items.map(x => [x.mediaId, x.knownNetCents, x.bundleSaleCount]), [["101",334,1],["102",334,1],["103",333,1]]);
  await db.creatorMediaUsageFact.updateMany({ where: { ...scope, mediaId: "103" }, data: { payload: { allocationIndex: 1, allocationCount: 3 } } });
  assert.equal((await page()).items[0].bundleSaleCount, null);
});

test("MU-06 | invisible legacy dates, pre-limit ordering, partial freshness, inactive canonical link", async () => {
  const { scope, message, summary, page, info } = fixture(3);
  await message("40", "11", ["101"], { at: null, net: 0 });
  assert.equal((await summary()).lastSaleAt, null);
  assert.equal((await info()).freshness, null);
  await message("41", "11", ["102"], { net: 0 });
  assert.equal((await page({ limit: 1 })).items[0].mediaId, "102");
  assert.equal((await page({ limit: 1, offset: 1 })).items[0].lastSoldAt, null);
  const directory = await info();
  assert.equal(directory.topAssets[0].mediaId, "102");
  assert.equal(directory.summary.lastSaleAt, sold.toISOString());
  assert.equal(directory.summary.saleTimeComplete, false);
  assert.equal(directory.freshness, null);
  await db.creatorMediaMessageFinancialState.updateMany({ where: scope, data: { proofActive: false } });
  assert.equal((await summary()).lastSaleAt, null);
});

test("VS-03 | opaque legacy sources remain buyers without manufacturing message identities", async () => {
  const { scope, message, summary, page } = fixture(4);
  await message("42", "11", ["101"]);
  await db.creatorMediaUsageFact.deleteMany({ where: scope });
  const s = await summary();
  assert.equal(s.uniqueBuyers, 1);
  assert.equal(s.saleCountsComplete, false);
  assert.ok(s.saleCountsReason);
  assert.equal(s.saleTimeComplete, false);
  assert.equal((await page()).items[0].bundleSaleCount, null);
});

test("VS-03 | R2 plan alias cannot duplicate money, identity or bundle participation", async () => {
  const { message, page, summary, info } = fixture(5);
  const plan = await message("40", "11", ["101", "102"]);
  const current = await message("42", "11", ["101", "102"]);
  await db.creatorMediaUsageSourceState.create({ data: { ...current, sourceRevision: "1", factProtocol: 2,
    coverage: { expected: { planKey: plan.sourceKey, generation: "2" } } } });
  const s = await summary();
  assert.deepEqual((await info()).analytics.map(x => x.sentCount), [1, 1]);
  assert.deepEqual([s.totalSales, s.uniqueBuyers, s.knownNetCents], [1, 1, 803]);
  assert.deepEqual((await page()).items.map(x => [x.soldCount, x.bundleSaleCount, x.knownNetCents]), [[1,1,402],[1,1,401]]);
});

test("VS-03 | HTTP viewer with no earnings permission has a non-monetary ranking", async () => {
  const { message, page } = fixture(6);
  await message("42", "11", ["101"], { net: 1 });
  await message("42", "12", ["102"], { net: 999 });
  assert.equal((await page()).items[0].mediaId, "102");
  const restricted = fixture(6, true);
  const directory = await restricted.info();
  assert.equal(directory.topAssets[0].mediaId, "101");
  assert.equal(directory.topAssets[0].rank, null);
  assert.equal((await restricted.page()).items[0].mediaId, "101");
  for (const row of [await restricted.summary(), directory.summary, ...directory.topAssets,
    ...directory.analytics, ...(await restricted.page()).items]) {
    assert.equal(row.revenueRestricted, true);
    assert.equal(row.knownNetCents, null);
    assert.equal(row.revenueAvailable, false);
  }
});

test("VS-07 | continuation uses full message allocation across HTTP batches without repeating totals", async () => {
  const { message, info } = fixture(7);
  await message("42", "11", ["101","102"], { manifest: false });
  const first = await info({ mediaIds: ["101"] });
  const next = await info({ mediaIds: ["102"], coverageRevision: first.coverageRevision, includePipeline: false, analyticsOnly: true });
  assert.equal(next.summary, null);
  assert.deepEqual(next.topAssets, []);
  assert.equal(next.analytics[0].bundleSaleCount, 1);
  assert.equal(next.analytics[0].coverageRevision, first.coverageRevision);
  assert.equal((await info({ mediaIds: ["102"], coverageRevision: "old", includePipeline: false, analyticsOnly: true })).ok, false);
  const res = await fetch("http://127.0.0.1:" + server.address().port + "/vault/" + creators[7] + "/intelligence", {
    method: "POST", body: JSON.stringify({ mediaIds: Array.from({ length: 5001 }, (_, n) => String(n)) }),
    headers: { "Content-Type": "application/json" },
  });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).code, "MEDIA_IDS_INVALID");
});

test("VS-03, MU-06 | held baseline and pending projection do not certify exact sales or freshness", async () => {
  const { scope, message, summary, info } = fixture(9);
  await message("42", "11", ["101"], { net: null });
  await db.creatorMediaUsageContribution.updateMany({ where: scope, data: { factBaseline: { legacyPending: true } } });
  const held = await summary();
  assert.equal(held.saleCountsComplete, false);
  assert.equal(held.saleTimeComplete, false);
  assert.equal(held.lastSaleAt, null);
  await db.creatorMediaUsageContribution.updateMany({ where: scope, data: { factBaseline: { legacyPending: false } } });
  await db.creatorMediaMessageFinancialState.updateMany({ where: scope, data: { dirty: true } });
  const pending = await info();
  assert.equal(pending.summary.saleCountsComplete, false);
  assert.equal(pending.freshness, null);
  await db.creatorMediaMessageFinancialState.updateMany({ where: scope, data: { dirty: false } });
  const active = await info();
  assert.equal(active.summary.saleCountsComplete, true);
  assert.equal(active.summary.totalSales, 1);
  assert.equal(active.freshness, sold.toISOString());
  await db.creatorMediaUsageFact.updateMany({ where: scope, data: { payload: { purchaseEvidence: "PROVIDER" } } });
  await db.creatorMediaMessageFinancialState.updateMany({ where: scope, data: { proofActive: false } });
  const independent = await summary();
  assert.equal(independent.totalSales, 1);
  assert.equal(independent.saleTimeComplete, false);
  assert.equal(independent.lastSaleAt, null);
});

test("VS-03 | PostgreSQL plan and bounded read over 100003 buyers", { skip: process.env.NOD277_SALES_COST !== "1" }, async () => {
  const sample = fixture(10);
  const ids = Array.from({ length: 5001 }, (_, i) => String(101 + i));
  await sample.message("42","11",["101","102"]);
  const statements = [];
  db.$on("query", ({ query }) => statements.push(query));
  async function measure(kind, read) {
    statements.length = 0;
    const start = performance.now();
    const result = await read();
    const payloads = statements.filter(sql => sql.includes("media_sales_v2"));
    assert.equal(payloads.length, 1);
    console.log(JSON.stringify({ kind, sql: statements.length, salesPayloads: payloads.length, ms: performance.now() - start }));
    return result;
  }
  assert.equal((await measure("one-message-summary", sample.summary)).totalSales, 1);
  await db.$executeRawUnsafe(`INSERT INTO "CreatorMediaAsset"(id,"agencyId","creatorId","mediaId","catalogActive","updatedAt")
    SELECT $2||n,$1,$2,n::text,true,clock_timestamp() FROM generate_series(103,5101) n`, sample.scope.agencyId,sample.scope.creatorId);
  const first = await measure("first-5000", () => sample.info({ mediaIds: ids.slice(0,5000) }));
  const tail = await measure("continuation-1", () => sample.info({
    mediaIds: ids.slice(5000), coverageRevision: first.coverageRevision, analyticsOnly: true, includePipeline: false,
  }));
  assert.equal(first.summary.totalSales, 1);
  assert.equal(first.analytics.length + tail.analytics.length, 5001);
  assert.equal(tail.summary, null);
  const { scope } = fixture(8), n = 100003;
  const asset = await db.creatorMediaAsset.create({ data: { ...scope, mediaId: "101", soldCount: n, sentCount: n, catalogActive: true } });
  await db.$executeRawUnsafe(`INSERT INTO "CreatorMediaUsageContribution"
    (id,"agencyId","creatorId","assetId","mediaId","sourceKey","sourceRevision","soldCount","updatedAt")
    SELECT $2||n,$1,$2,$3,'101','opaque-'||n,'1',1,clock_timestamp() FROM generate_series(1,$4::int) n`,
    scope.agencyId,scope.creatorId,asset.id,n);
  await db.$executeRawUnsafe(`INSERT INTO "CreatorMediaUsageFact"
    (id,"agencyId","creatorId","sourceKey","sourceMessageId","mediaId",payload,purchased,"sourceRevision","updatedAt")
    SELECT $2||n,$1,$2,'opaque-'||n,'11','101','{"allocationCount":1,"allocationIndex":0}'::jsonb,true,'1',clock_timestamp()
    FROM generate_series(1,$3::int) n`, scope.agencyId,scope.creatorId,n);
  for (const table of ["CreatorMediaUsageFact","CreatorMediaUsageContribution","CreatorMediaAsset"])
    await db.$executeRawUnsafe('ANALYZE "' + table + '"');
  let queries = 0, plan;
  const trace = { async $queryRawUnsafe(sql,...args) {
    queries++;
    if (sql.includes("media_sales_v2")) {
      if (process.env.NOD277_PLAN) console.log((await db.$queryRawUnsafe("EXPLAIN " + sql,...args)).map(o => o["QUERY PLAN"]).join("\n"));
      const rows = await db.$queryRawUnsafe("EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) " + sql,...args);
      plan = rows[0]["QUERY PLAN"][0];
    }
    return db.$queryRawUnsafe(sql,...args);
  } };
  const { totals, page } = await load("src/services/media-sales-read").readSales(trace, { ...scope, ids: ["101"], limit: 100 });
  assert.equal(Number(totals.uniqueBuyers), n);
  assert.equal(Number(totals.totalSales), n);
  assert.equal(page[0].bundleSaleCount, 0);
  assert.equal(queries, 2);
  console.log(JSON.stringify({ n, queries, ms: plan["Execution Time"], sharedHits: plan.Plan["Shared Hit Blocks"],
    tempWrites: plan.Plan["Temp Written Blocks"] }));
  if (process.env.NOD277_PLAN) console.log(JSON.stringify(plan));
});
